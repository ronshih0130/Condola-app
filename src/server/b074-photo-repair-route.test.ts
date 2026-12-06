import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";
import { readCappedJson } from "./read-capped-json";

// B-074 A3 / MGT-143-AC3: POST /api/m/photo-repair once both flags are ON (the flag-OFF 404s are in
// b073-flag-off-endpoints.test.tsx). The real withFlagGate wrapper is compiled with the same mocks.
const ID = "00000000-0000-4000-8000-0000000000a3";
const read = (p: string) => readFileSync(p, "utf8");
function compile(source: string, mocks: Record<string, unknown>): Record<string, unknown> {
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const exports: Record<string, unknown> = {};
  new Function("require", "exports", code)((name: string) => {
    if (name === "@/server/flag-gate") return compile(read("src/server/flag-gate.ts"), mocks);
    if (name in mocks) return mocks[name];
    throw new Error(`Unmocked dependency: ${name}`);
  }, exports);
  return exports;
}

type Scenario = { allowed?: boolean; guard?: "throw"; contentType?: string; body?: string; result?: unknown; origin?: string };
async function run(sc: Scenario) {
  const calls: string[] = [];
  const session = { orgId: ID, userId: ID, kind: "staff", role: "manager" };
  const route = compile(read("src/app/api/m/photo-repair/route.ts"), {
    "@/server/consent-gate": { requireCurrentConsent: async () => { calls.push("consent"); return null; } },
    "@/server/session": { readSession: async () => { calls.push("session"); return session; } },
    "@/server/errors": { logServerError: () => { calls.push("log"); } },
    "@/server/brand-v3": { brandV3EnabledForOrg: async () => { calls.push("flag"); return true; } },
    "@/server/b017-custom-role-governance": { guardEffectiveSession: async (s: unknown, key: string) => {
      calls.push(`guard:${key}`); if (sc.guard === "throw") throw new Error("errors.forbidden"); return s; } },
    "@/server/b074-photo-repair": {
      photoRepairEnabledForOrg: async () => { calls.push("item-flag"); return true; },
      photoRepairAllowed: () => { calls.push("permission"); return sc.allowed !== false; },
      createPhotoRepair: async (_s: unknown, body: unknown) => { calls.push(`save:${JSON.stringify(body)}`); return sc.result ?? { ok: true, ticketId: ID }; },
    },
    "@/server/read-capped-json": { readCappedJson: (request: Request, limit?: number) => { calls.push(`body:${limit}`); return readCappedJson(request, limit); } },
  });
  const body = sc.body ?? JSON.stringify({ requestId: ID, unitId: ID, description: "漏水" });
  const request = new Request("http://localhost/api/m/photo-repair", {
    method: "POST", body,
    headers: { origin: sc.origin ?? "http://localhost", "content-type": sc.contentType ?? "application/json", "content-length": String(new TextEncoder().encode(body).length) },
  });
  const response = await (route.POST as (r: Request) => Promise<Response>)(request);
  const text = await response.text();
  return { status: response.status, json: text ? JSON.parse(text) : null, calls, cache: response.headers.get("cache-control") };
}

test("MGT-143-AC3: the route admits in order (consent, session, origin, both flags, permission, type, body) and creates", async () => {
  const ok = await run({});
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.json, { ok: true, ticketId: ID });
  assert.equal(ok.cache, "private, no-store");
  assert.deepEqual(ok.calls, ["consent", "session", "flag", "item-flag", "guard:tickets.update", "permission", "body:4096",
    `save:${JSON.stringify({ requestId: ID, unitId: ID, description: "漏水" })}`]);
});

test("MGT-143-AC2: no tickets.update (guard refuses) or no ticket photos is a 403 before the body; nothing is created", async () => {
  for (const sc of [{ guard: "throw" as const }, { allowed: false }]) {
    const res = await run(sc);
    assert.equal(res.status, 403);
    assert.deepEqual(res.json, { ok: false, error: "errors.forbidden" });
    assert.ok(!res.calls.some(c => c.startsWith("body") || c.startsWith("save")), res.calls.join(","));
  }
});

test("A cross-site origin is a 403 before the flags; a wrong type is a 415 and bad JSON a 400, before the writer", async () => {
  const cross = await run({ origin: "https://evil.example" });
  assert.equal(cross.status, 403);
  assert.deepEqual(cross.calls, ["consent", "session"]);
  const type = await run({ contentType: "text/plain" });
  assert.equal(type.status, 415);
  assert.ok(!type.calls.some(c => c.startsWith("body") || c.startsWith("save")));
  const bad = await run({ body: "{" });
  assert.equal(bad.status, 400);
  assert.ok(!bad.calls.some(c => c.startsWith("save")));
  const big = await run({ body: JSON.stringify({ requestId: ID, unitId: ID, description: "長".repeat(2000) }) });
  assert.equal(big.status, 413);
  assert.ok(!big.calls.some(c => c.startsWith("save")));
});

test("Q-M1 and errors: the writer's refusals map to 409 / 400 / 403 / 404 / 500 with the writer's body", async () => {
  for (const [error, status] of [["vacant", 409], ["multiple", 409], ["errors.invalid", 400], ["errors.forbidden", 403], ["errors.notFound", 404], ["errors.generic", 500]] as const) {
    const res = await run({ result: { ok: false, error } });
    assert.equal(res.status, status, error);
    assert.deepEqual(res.json, { ok: false, error }, error);
  }
});
