// B001-S3b flag-OFF table for the paper routes (AGENTS.md §7, REVIEW-CHECKLIST 13): with paper admission OFF (env kill,
// org flag, brand_v3, or a failed lookup — all folded into paperContractAvailableFor), each handler returns an empty 404 after
// consent → session, with no params, header or body read, no gateway call, no write and no audit. Also: an 8 MiB file reaches
// the stage gateway through PUT (design r2 §4), a longer or mismatched body does not, and the admission predicate itself.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import ts from "typescript";
import { readCappedJson } from "./read-capped-json";
import { PAPER_MAX_BYTES, paperContractAvailableFor, paperVoidReasonValid } from "./paper-contract-v3";

const requireHere = createRequire(import.meta.url);
const ROUTES = {
  write: "src/app/api/paper-contract/[leaseId]/route.ts",
  file: "src/app/api/paper-contract/[leaseId]/[fileId]/route.ts",
  void: "src/app/api/paper-contract/[leaseId]/void/route.ts",
  history: "src/app/api/paper-contract/[leaseId]/voided/route.ts",
};
type Handler = (request: unknown, context: unknown) => Promise<Response>;

function load(path: string, on: boolean | "failed", calls: string[]) {
  const code = ts.transpileModule(readFileSync(path, "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const exports: Record<string, Handler> = {};
  const gateway = (name: string) => async (_s: unknown, input: { bytes?: Uint8Array }) => { calls.push(`${name}:${input?.bytes?.length ?? ""}`); return { ok: true }; };
  const mocks: Record<string, unknown> = {
    "@/server/b017-custom-role-governance": { guardEffectiveSession: async (s: unknown) => { calls.push("guard"); return s; } },
    "@/server/consent-gate": { requireCurrentConsent: async () => { calls.push("consent"); return null; } },
    "@/server/session": { getSession: async () => { calls.push("session"); return { orgId: "o", userId: "u", kind: "staff", role: "admin" }; } },
    "@/server/read-capped-json": { readCappedJson: async (request: Request, limit: number) => { calls.push("body"); return readCappedJson(request, limit); } },
    "@/server/paper-contract-v3": {
      PAPER_MAX_BYTES,
      paperContractAvailableFor: async () => { calls.push("admission"); return on === "failed" ? paperContractAvailableFor({ orgId: "00000000-0000-4000-8000-000000000001" }, { env: { PAPER_CONTRACT_V3_ENABLED: "true" }, lookupFlag: async () => { throw new Error("lookup failed"); } }) : on; },
      voidPaperContract3: gateway("void"), paperVoidHistory3: gateway("history"),
      stagePaperFile3: gateway("stage"), unstagePaperFile3: gateway("unstage"), recordPaperContract3: gateway("record"),
      paperContractFile3: async () => { calls.push("file"); return { name: "a.pdf", mime: "application/pdf", bytes: Buffer.from("%PDF") }; },
    },
  };
  new Function("require", "exports", code)((name: string) => (name in mocks ? mocks[name] : requireHere(name)), exports);
  return exports;
}
const poison = (label: string) => new Proxy({}, { get: (_t, key) => { if (key === "then") return undefined; throw new Error(`${label} read: ${String(key)}`); } });

test("paper routes: admission OFF is an empty 404 after consent → session → guard → admission, before any params, header or body read", async () => {
  const handlers: [string, string][] = [[ROUTES.write, "PUT"], [ROUTES.write, "POST"], [ROUTES.file, "GET"], [ROUTES.void, "POST"], [ROUTES.history, "GET"]];
  const exported = Object.values(ROUTES).flatMap((p) => [...readFileSync(p, "utf8").matchAll(/^export async function (\w+)/gm)].map((m) => `${p}#${m[1]}`)).sort();
  assert.deepEqual(exported, handlers.map(([p, m]) => `${p}#${m}`).sort(), "every paper handler is in this flag-OFF table");
  for (const mode of [false, "failed"] as const) for (const [path, method] of handlers) {
    const calls: string[] = [];
    const response = await load(path, mode, calls)[method](poison("request"), poison("context"));
    assert.equal(response.status, 404, `${method} ${path}`);
    assert.equal(await response.text(), "", `${method} ${path}: empty body`);
    assert.deepEqual(calls, ["consent", "session", "guard", "admission"], `${method} ${path}: ${calls.join(",")}`);
  }
});

test("PUT stage: an 8 MiB raw body reaches the gateway; 8 MiB + 1, a missing length and a length mismatch do not", async () => {
  const put = (bytes: Uint8Array, length: string | null) => {
    const calls: string[] = [];
    const headers = new Headers({ "x-request-id": "r", "x-file-name": encodeURIComponent("合約.pdf") });
    if (length !== null) headers.set("content-length", length);
    const request = new Request("http://localhost/api/paper-contract/l", { method: "PUT", body: bytes, headers, duplex: "half" } as RequestInit);
    Object.defineProperty(request, "headers", { value: headers });
    return load(ROUTES.write, true, calls).PUT(request, { params: Promise.resolve({ leaseId: "l" }) }).then((r) => ({ status: r.status, calls }));
  };
  const exact = new Uint8Array(PAPER_MAX_BYTES); exact.set([0x25, 0x50, 0x44, 0x46]);
  const ok = await put(exact, String(PAPER_MAX_BYTES));
  assert.equal(ok.status, 200);
  assert.ok(ok.calls.includes(`stage:${PAPER_MAX_BYTES}`), ok.calls.join(","));
  const over = new Uint8Array(PAPER_MAX_BYTES + 1);
  for (const [bytes, length] of [[over, String(PAPER_MAX_BYTES + 1)], [exact, null], [exact, String(PAPER_MAX_BYTES - 1)], [over, String(PAPER_MAX_BYTES)]] as const) {
    const r = await put(bytes, length);
    assert.equal(r.status, 409, `${bytes.length} declared ${length}`);
    assert.ok(!r.calls.some((x) => x.startsWith("stage")), r.calls.join(","));
  }
});

test("paperContractAvailableFor: env kill exactly 'true', org flag strict JSON true, brand_v3 read; any failure is OFF", async () => {
  const on = { PAPER_CONTRACT_V3_ENABLED: "true" };
  const org = { orgId: "00000000-0000-4000-8000-000000000001" };
  const yes = { lookupFlag: async () => true, brand: async () => true };
  assert.equal(await paperContractAvailableFor(org, { env: on, ...yes }), true);
  assert.equal(await paperContractAvailableFor(org, { env: {}, ...yes }), false);
  assert.equal(await paperContractAvailableFor(org, { env: { PAPER_CONTRACT_V3_ENABLED: "TRUE" }, ...yes }), false);
  for (const flag of [false, "true", 1, null, undefined, {}]) {
    assert.equal(await paperContractAvailableFor(org, { env: on, lookupFlag: async () => flag, brand: async () => true }), false, String(flag));
  }
  assert.equal(await paperContractAvailableFor(org, { env: on, lookupFlag: async () => { throw new Error("db"); }, brand: async () => true }), false);
  assert.equal(await paperContractAvailableFor(org, { env: on, lookupFlag: async () => true, brand: async () => false }), false);
  assert.equal(await paperContractAvailableFor(org, { env: on, lookupFlag: async () => true, brand: async () => { throw new Error("db"); } }), false);
  assert.equal(await paperContractAvailableFor({ orgId: "not-a-uuid" }, { env: on, ...yes }), false);
  assert.equal(await paperContractAvailableFor(null, { env: on, ...yes }), false);
});


test("AC25: paper route enumeration is complete in the successor flag-OFF registry", () => {
  const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap(e => e.isDirectory() ? walk(`${dir}/${e.name}`) : e.name === "route.ts" ? [`${dir}/${e.name}`] : []);
  assert.deepEqual(walk("src/app/api/paper-contract").sort(), Object.values(ROUTES).sort());
});

test("AC25 shared blank reason/code-point rule", () => {
  for (const reason of [null, undefined, "", " \t\r\n", "\u3000", "\u00a0\ufeff\u200a", "😀".repeat(2001), "x\u0000"]) assert.equal(paperVoidReasonValid(reason), false);
  for (const reason of ["理由", " 😀\n", "😀".repeat(2000), "a".repeat(2000)]) assert.equal(paperVoidReasonValid(reason), true);
});


test("AC25 admitted void: same-origin before body; JSON budget accepts 2000 escaped astral code points", async () => {
  const payload = `{"requestId":"00000000-0000-4000-8000-000000000001","contractId":"00000000-0000-4000-8000-000000000002","reason":"${"\\ud83d\\ude00".repeat(2000)}"}`;
  const calls: string[] = [];
  const makeRequest = (origin: string) => new Request("https://example.test/api/paper-contract/l/void", {
    method: "POST", body: payload, headers: { origin, host: "example.test", "content-type": "application/json" },
  });
  const denied = await load(ROUTES.void, true, calls).POST(makeRequest("https://other.test"), { params: Promise.resolve({ leaseId: "l" }) });
  assert.equal(denied.status, 403); assert.deepEqual(calls, ["consent", "session", "guard", "admission"]);
  calls.length = 0;
  const accepted = await load(ROUTES.void, true, calls).POST(makeRequest("https://example.test"), { params: Promise.resolve({ leaseId: "l" }) });
  assert.equal(accepted.status, 200); assert.deepEqual(calls, ["consent", "session", "guard", "admission", "body", "void:"]);
});
