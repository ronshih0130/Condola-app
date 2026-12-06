import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";
import * as errors from "./errors";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { evidenceHash, openProxyEvidence, prepareProxyEvidence, receiveEvidence, uploadProxyEvidence } from "./b119-proxy-evidence";
import { saveVendorAcceptance, VENDOR_ACCEPTANCE_ENDPOINT, VENDOR_EVIDENCE_ENDPOINT } from "../components/v3/m/tickets/vendor-acceptance-host";
import type { VendorRecordInput } from "../components/v3/m/record-on-behalf/dialog";
import { presentAuditV3, type RawAuditV3 } from "./b073-audit";
import { AuditView, entryText } from "../components/v3/m/settings/audit";
import type { Session } from "./types";

// B-119 B2 (MGT-152-AC4 截圖或照片（選填）, MGT-152-AC5 操作紀錄; CoS 12/05). No network, no database.
const ORG = "10000000-0000-4000-8000-000000000001", TICKET = "11111111-1111-4111-8111-111111111111";
const JOB = "22222222-2222-4222-8222-222222222222", REQUEST = "33333333-3333-4333-8333-333333333333";
const INTENT = "44444444-4444-4444-8444-444444444444", EVENT = "55555555-5555-4555-8555-555555555555";
const staff: Session = { userId: ORG, sessionId: ORG, orgId: ORG, liveOrgId: ORG, environment: "live", kind: "staff", role: "manager",
  email: "", name: "", locale: "zh-TW", calendar: "gregorian", leaseId: null } as Session;
const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 1, 2, 3]);
const hash = createHash("sha256").update(png).digest("hex");
const path = `org/${ORG}/tickets/${TICKET}/proxy-evidence/${INTENT}/sealed`;
const meta = { status: "ready", path, mime: "image/png", size: png.length, sha256: hash };
function stub(answers: unknown[], seen: unknown[][] = []) {
  return { transaction: (async (_user: unknown, fn: (c: unknown) => Promise<unknown>) => fn({ query: async (_sql: string, params: unknown[]) => {
    seen.push(params); return { rows: [{ r: answers.shift() }] }; } })) as never };
}

test("bytes: exactly the declared size, a matching type signature, then the hash", () => {
  assert.equal(evidenceHash(png, "image/png", png.length), hash);
  assert.throws(() => evidenceHash(png, "image/png", png.length + 1));
  assert.throws(() => evidenceHash(png, "image/jpeg", png.length), "a PNG is not a JPEG");
  assert.throws(() => evidenceHash(Buffer.from("not an image"), "image/png", 12));
  assert.throws(() => evidenceHash(png, "image/gif", png.length));
});

test("body: lied lengths and over-cap bodies are refused", async () => {
  const request = (body: Uint8Array, n: number) => new Request("https://app.test", { method: "PUT", body: Buffer.from(body), headers: { "content-length": String(n) } });
  assert.deepEqual(await receiveEvidence(request(png, png.length)), new Uint8Array(png));
  await assert.rejects(receiveEvidence(request(png, png.length - 1)));
  await assert.rejects(receiveEvidence(request(png, png.length + 1)));
  await assert.rejects(receiveEvidence(request(png, 5 * 1024 * 1024 + 1)));
});

test("prepare: invalid input never reaches the database; the gateway answer is mapped", async () => {
  const form = { ticketId: TICKET, jobId: JOB, requestId: REQUEST, mime: "image/png", size: png.length };
  for (const bad of [{ ...form, mime: "image/gif" }, { ...form, size: 0 }, { ...form, size: 5 * 1024 * 1024 + 1 }, { ...form, jobId: "x" }])
    assert.deepEqual(await prepareProxyEvidence(staff, bad, stub([])), { status: "rejected_invalid" });
  const seen: unknown[][] = [];
  assert.deepEqual(await prepareProxyEvidence(staff, form, stub([{ status: "prepared", intentId: INTENT, replayed: false }], seen)), { status: "prepared", intentId: INTENT });
  assert.deepEqual(seen[0].slice(5), [TICKET, JOB, REQUEST, "image/png", png.length]);
  assert.deepEqual(await prepareProxyEvidence(staff, form, stub([{ status: "rejected_state" }])), { status: "rejected_state" });
  await assert.rejects(prepareProxyEvidence(staff, form, stub([{ status: "prepared", intentId: "x" }])));
  await assert.rejects(prepareProxyEvidence({ ...staff, kind: "owner" } as Session, form, stub([])));
});

test("upload: authority before the body; seal the verified bytes; claim the same hash after", async () => {
  let receives = 0;
  const receive = async () => { receives++; return png; };
  const seals: unknown[][] = [];
  const seen: unknown[][] = [];
  assert.deepEqual(await uploadProxyEvidence(staff, INTENT, receive, { ...stub([{ ...meta, sha256: null }, meta], seen),
    seal: async (...args) => { seals.push(args); } }), { status: "verified", intentId: INTENT });
  assert.deepEqual(seals, [[path, png, "image/png", hash]]);
  assert.deepEqual(seen.map(p => p.at(-1)), [null, hash], "read first, claim the hash after sealing");
  // A refused intent: nothing read, nothing sealed.
  receives = 0;
  await assert.rejects(uploadProxyEvidence(staff, INTENT, receive, { transaction: (async () => { throw Object.assign(new Error("x"), { code: "42501" }); }) as never,
    seal: async () => assert.fail("sealed") }));
  assert.equal(receives, 0);
  // A path that is not this intent's or another org's: refused before sealing.
  for (const bad of [{ ...meta, path: path.replace(INTENT, JOB) }, { ...meta, path: path.replace(ORG, JOB) }])
    await assert.rejects(uploadProxyEvidence(staff, INTENT, receive, { ...stub([bad]), seal: async () => assert.fail("sealed") }));
  // Other bytes for an intent already claimed with another hash: a terminal conflict, nothing sealed (Gemini B2 MINOR 4).
  assert.deepEqual(await uploadProxyEvidence(staff, INTENT, receive, { ...stub([{ ...meta, sha256: "a".repeat(64) }]), seal: async () => assert.fail("sealed") }),
    { status: "rejected_conflict" });
  // The same race answered by the database after sealing.
  assert.deepEqual(await uploadProxyEvidence(staff, INTENT, receive, { ...stub([{ ...meta, sha256: null }, { status: "rejected_conflict" }]), seal: async () => undefined }),
    { status: "rejected_conflict" });
  // An upper-case intent id is the same intent (Gemini B2 NIT 5).
  assert.deepEqual(await uploadProxyEvidence(staff, INTENT.toUpperCase(), receive, { ...stub([{ ...meta, sha256: null }, meta]), seal: async () => undefined }),
    { status: "verified", intentId: INTENT });
  // Bytes that are not the declared image.
  await assert.rejects(uploadProxyEvidence(staff, INTENT, async () => Buffer.from("x".repeat(png.length)), { ...stub([{ ...meta, sha256: null }]),
    seal: async () => assert.fail("sealed") }));
});

test("open: bytes only after the hash matches and authority is read again", async () => {
  assert.deepEqual((await openProxyEvidence(staff, EVENT, { ...stub([meta, meta]), read: async () => png }))?.bytes, png);
  assert.equal(await openProxyEvidence(staff, EVENT, { ...stub([null]), read: async () => assert.fail("storage read without a file") }), null);
  assert.equal(await openProxyEvidence(staff, EVENT, { ...stub([meta, null]), read: async () => png }), null, "revoked meanwhile");
  assert.equal(await openProxyEvidence(staff, EVENT, { transaction: (async () => { throw Object.assign(new Error("x"), { code: "42501" }); }) as never }), null);
  await assert.rejects(openProxyEvidence(staff, EVENT, { ...stub([meta]), read: async () => Buffer.from("corrupt") }));
  assert.equal(await openProxyEvidence(staff, "x", stub([])), null);
});

type Call = { url: string; init: RequestInit };
function server(answers: Record<string, [number, unknown]>, calls: Call[]) {
  return async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const key = url === VENDOR_EVIDENCE_ENDPOINT ? "prepare" : url.startsWith(VENDOR_EVIDENCE_ENDPOINT) ? "upload" : "record";
    const [status, body] = answers[key];
    return { ok: status >= 200 && status < 300, status, json: async () => body };
  };
}
const file = (type = "image/png", size = png.length) => ({ name: "line.png", type, size }) as unknown as File;
const attempt = (evidence: File | null): VendorRecordInput => Object.freeze({ source: "line", completionOn: null, note: "", evidence, requestId: REQUEST });

test("save with a file: prepare (bound to the request), upload, then record naming the intent", async () => {
  const calls: Call[] = [];
  const ok = { prepare: [200, { status: "prepared", intentId: INTENT }], upload: [200, { status: "verified", intentId: INTENT }],
    record: [200, { status: "recorded", replayed: false }] } as Record<string, [number, unknown]>;
  assert.equal(await saveVendorAcceptance(TICKET, JOB, attempt(file()), server(ok, calls)), "recorded");
  assert.deepEqual(calls.map(c => [c.url, c.init.method]), [[VENDOR_EVIDENCE_ENDPOINT, "POST"], [`${VENDOR_EVIDENCE_ENDPOINT}/${INTENT}`, "PUT"], [VENDOR_ACCEPTANCE_ENDPOINT, "POST"]]);
  assert.deepEqual(JSON.parse(String(calls[0].init.body)), { ticketId: TICKET, jobId: JOB, requestId: REQUEST, mime: "image/png", size: png.length });
  assert.equal((calls[1].init.headers as Record<string, string>)["content-type"], "image/png");
  assert.deepEqual(JSON.parse(String(calls[2].init.body)), { ticketId: TICKET, jobId: JOB, requestId: REQUEST, source: "line", agreedOn: null, note: null, evidenceId: INTENT });
  // Outcomes at each step.
  const cases: [Record<string, [number, unknown]>, string, number][] = [
    [{ ...ok, prepare: [409, { status: "rejected_state" }] }, "changed", 1],
    [{ ...ok, prepare: [409, { status: "rejected_conflict" }] }, "changed", 1],
    [{ ...ok, prepare: [409, { status: "rejected_closed" }] }, "changed", 1],
    [{ ...ok, prepare: [503, { status: "busy" }] }, "retry", 1],
    [{ ...ok, upload: [409, { status: "rejected_conflict" }] }, "changed", 2],
    [{ ...ok, upload: [413, { status: "too_large" }] }, "invalid", 2],
    [{ ...ok, upload: [400, { status: "rejected_invalid" }] }, "invalid", 2],
    [{ ...ok, upload: [503, { status: "unavailable" }] }, "retry", 2],
    [{ ...ok, record: [400, { status: "rejected_invalid" }] }, "invalid", 3],
  ];
  for (const [answers, expected, steps] of cases) {
    const seen: Call[] = [];
    assert.equal(await saveVendorAcceptance(TICKET, JOB, attempt(file()), server(answers, seen)), expected, JSON.stringify(answers));
    assert.equal(seen.length, steps, JSON.stringify(answers));
  }
  // A file the server would refuse is refused before any request.
  for (const bad of [file("image/gif"), file("image/png", 0), file("image/png", 5 * 1024 * 1024 + 1)]) {
    const seen: Call[] = [];
    assert.equal(await saveVendorAcceptance(TICKET, JOB, attempt(bad), server(ok, seen)), "invalid");
    assert.equal(seen.length, 0);
  }
  assert.equal(await saveVendorAcceptance(TICKET, JOB, attempt(file()), async () => { throw new TypeError("offline"); }), "retry");
});

const row = (over: Partial<RawAuditV3> = {}): RawAuditV3 => ({ id: "9", occurred_key: "k", occurred_at: "2026-12-05 15:02", actor_name: "王怡君", has_actor: true,
  table_name: "maintenance_tickets", row_id: TICKET, action: "update", event_type: "vendor_acceptance_recorded", changed_cols: null, reason: null,
  proxy_source: "phone", proxy_event: EVENT, proxy_file: true, proxy_vendor: "林師傅", ...over } as RawAuditV3);
const NOW = Date.parse("2026-12-05T08:00:00Z");

test("MGT-152-AC5 操作紀錄: the recorder, what was recorded, the source and the protected file link", () => {
  const zh = { locale: "zh-TW", calendar: "gregorian" } as Pick<Session, "locale" | "calendar">;
  const entry = presentAuditV3(row(), null, zh, NOW);
  assert.deepEqual(entry.event, { kind: "proxy_accept", vendor: "林師傅", source: "phone", fileHref: `/api/ticket-vendor-acceptance/file/${EVENT}` });
  assert.equal(entryText("zh-TW", entry), "王怡君代記錄：林師傅已接這一件・電話");
  assert.equal(entryText("zh-TW", presentAuditV3(row({ proxy_source: null, proxy_file: false }), null, zh, NOW)), "王怡君代記錄：林師傅已接這一件");
  assert.equal(presentAuditV3(row({ proxy_file: false }), null, zh, NOW).event?.kind === "proxy_accept"
    && (presentAuditV3(row({ proxy_file: false }), null, zh, NOW).event as { fileHref: string | null }).fileHref, null);
  assert.equal(entryText("zh-TW", presentAuditV3(row({ proxy_vendor: null }), null, zh, NOW)), "王怡君代記錄：師傅已接這一件・電話");
  // Unknown source values and malformed event ids are dropped, never printed or linked.
  const odd = presentAuditV3(row({ proxy_source: "<b>x</b>", proxy_event: "../x" }), null, zh, NOW);
  assert.deepEqual(odd.event, { kind: "proxy_accept", vendor: "林師傅", source: null, fileHref: null });
  // Another event type on the same table keeps today's labels.
  assert.equal(presentAuditV3(row({ event_type: null }), null, zh, NOW).event, undefined);
  const html = renderToStaticMarkup(<AuditView locale="zh-TW" page={{ entries: [entry], filters: { actorId: null, item: null, from: null, to: null },
    actors: [], next: null, prev: null } as never} />);
  assert.match(html, new RegExp(`<a href="/api/ticket-vendor-acceptance/file/${EVENT}" target="_blank" rel="noopener noreferrer" data-testid="audit-v3-proxy-file">截圖或照片</a>`));
  assert.match(html, /王怡君代記錄：林師傅已接這一件・電話/);
});

// Gemini B2 MINOR 1/2: the real file and upload routes with a mocked session, consent and gateway.
function loadRoute<T>(file: string, mocks: Record<string, unknown>): T {
  const code = ts.transpileModule(readFileSync(file, "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const exports = {} as T;
  new Function("require", "exports", code)((name: string) => { if (name in mocks) return mocks[name]; throw Error(`unexpected import ${name}`); }, exports);
  return exports;
}
type RouteOpts = { session?: unknown; consent?: Response | null; open?: unknown; upload?: unknown };
const routeMocks = (o: RouteOpts) => ({
  "@/server/session": { readSession: async () => o.session === undefined ? { kind: "staff", role: "manager" } : o.session },
  "@/server/b017-custom-role-governance": { guardEffectiveSession: async (s: unknown) => s },
  "@/server/consent-gate": { requireCurrentConsent: async () => o.consent ?? null },
  "@/server/errors": errors,
  "@/server/b119-proxy-evidence": {
    openProxyEvidence: async () => { if (o.open instanceof Error) throw o.open; return o.open ?? null; },
    uploadProxyEvidence: async () => { if (o.upload instanceof Error) throw o.upload; return o.upload; },
    receiveEvidence: async () => png,
  },
});
const ctx = (key: string) => ({ params: Promise.resolve({ [key]: EVENT }) });

test("file route: everyone not admitted, with or without a file, gets the same private 404; a file is served private and nosniff", async () => {
  const get = (o: RouteOpts) => loadRoute<{ GET: (r: Request, c: unknown) => Promise<Response> }>(
    "src/app/api/ticket-vendor-acceptance/file/[eventId]/route.ts", routeMocks(o)).GET(new Request("https://app.test/x"), ctx("eventId"));
  for (const [label, o] of [["no session", { session: null }], ["no consent", { consent: new Response(null, { status: 428 }) }],
    ["accountant", { session: { kind: "staff", role: "accountant" } }], ["owner", { session: { kind: "owner", role: null } }],
    ["no file or not admitted", { open: null }]] as [string, RouteOpts][]) {
    const res = await get(o);
    assert.equal(res.status, 404, label);
    assert.equal(res.headers.get("cache-control"), "private, no-store", label);
    assert.equal(res.headers.get("x-content-type-options"), "nosniff", label);
  }
  const ok = await get({ open: { bytes: png, mime: "image/png" } });
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get("content-type"), "image/png");
  assert.equal(ok.headers.get("cache-control"), "private, no-store");
  assert.equal(ok.headers.get("x-content-type-options"), "nosniff");
  assert.deepEqual(Buffer.from(await ok.arrayBuffer()), png);
  assert.equal((await get({ open: new Error("storage down") })).status, 503);
});

test("upload route: other bytes for a claimed intent are 409 (terminal), storage trouble 503, wrong type 400, too large 413", async () => {
  const put = (o: RouteOpts, origin = "https://app.test") => loadRoute<{ PUT: (r: Request, c: unknown) => Promise<Response> }>(
    "src/app/api/ticket-vendor-acceptance/evidence/[intentId]/route.ts", routeMocks(o)).PUT(
    new Request("https://app.test/api/ticket-vendor-acceptance/evidence/x", { method: "PUT", body: png, headers: { origin } }), ctx("intentId"));
  assert.equal((await put({ upload: { status: "verified", intentId: EVENT } })).status, 200);
  const conflict = await put({ upload: { status: "rejected_conflict" } });
  assert.equal(conflict.status, 409); assert.deepEqual(await conflict.json(), { status: "rejected_conflict" });
  assert.equal((await put({ upload: new errors.FlowError("errors.photoStorage") })).status, 503);
  assert.equal((await put({ upload: new errors.FlowError("errors.photoType") })).status, 400);
  assert.equal((await put({ upload: new errors.FlowError("errors.photoSize") })).status, 413);
  assert.equal((await put({ upload: { status: "verified", intentId: EVENT } }, "https://evil.test")).status, 403);
});
