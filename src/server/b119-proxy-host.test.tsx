import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import ts from "typescript";
import * as httpBody from "./http-body";
import * as errors from "./errors";
import { parseProxyAcceptanceInput } from "./b119-vendor-acceptance";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { RecordOnBehalfDialog, type VendorRecordInput } from "../components/v3/m/record-on-behalf/dialog";
import { saveVendorAcceptance, VENDOR_ACCEPTANCE_ENDPOINT } from "../components/v3/m/tickets/vendor-acceptance-host";

// B-119 B3 (MGT-152-AC4; CoS 12/05: B3 ships before B2, so the optional screenshot is hidden until private evidence).
const TICKET = "11111111-1111-4111-8111-111111111111", JOB = "22222222-2222-4222-8222-222222222222";
const REQUEST = "33333333-3333-4333-8333-333333333333";
const attempt = (over: Partial<VendorRecordInput> = {}): VendorRecordInput =>
  Object.freeze({ source: null, completionOn: null, note: "", evidence: null, requestId: REQUEST, ...over });
function fake(status: number, body: unknown, calls: { url: string; init: RequestInit }[] = []) {
  return async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return { ok: status >= 200 && status < 300, status, json: async () => { if (body === undefined) throw new SyntaxError("no body"); return body; } };
  };
}

test("save posts exactly the frozen attempt: no client time, absent values null, no file means no upload", async () => {
  const calls: { url: string; init: RequestInit }[] = [];
  assert.equal(await saveVendorAcceptance(TICKET, JOB, attempt(), fake(200, { status: "recorded", replayed: false }, calls)), "recorded");
  assert.equal(calls[0].url, VENDOR_ACCEPTANCE_ENDPOINT);
  assert.equal(calls[0].init.method, "POST");
  assert.deepEqual(JSON.parse(String(calls[0].init.body)),
    { ticketId: TICKET, jobId: JOB, requestId: REQUEST, source: null, agreedOn: null, note: null });
  await saveVendorAcceptance(TICKET, JOB, attempt({ source: "line", completionOn: "2026-12-20", note: " 電話確認 " }),
    fake(200, { status: "recorded", replayed: true }, calls));
  assert.equal(calls.length, 2, "no upload without a file");
  assert.deepEqual(JSON.parse(String(calls[1].init.body)),
    { ticketId: TICKET, jobId: JOB, requestId: REQUEST, source: "line", agreedOn: "2026-12-20", note: " 電話確認 " });
  assert.doesNotMatch(String(calls[1].init.body), /evidence|occurred|recordedAt|time/);
});

test("save maps every gateway answer onto the dialog outcomes", async () => {
  assert.equal(await saveVendorAcceptance(TICKET, JOB, attempt(), fake(400, { status: "rejected_invalid" })), "invalid");
  // Gemini MAJOR 2: a request the server refused as too large or malformed is released for editing, never re-sent.
  for (const code of [400, 413, 415]) assert.equal(await saveVendorAcceptance(TICKET, JOB, attempt(), fake(code, undefined)), "invalid", String(code));
  for (const status of ["rejected_state", "rejected_closed", "rejected_conflict"])
    assert.equal(await saveVendorAcceptance(TICKET, JOB, attempt(), fake(409, { status })), "changed", status);
  for (const code of [401, 403, 404]) assert.equal(await saveVendorAcceptance(TICKET, JOB, attempt(), fake(code, undefined)), "changed", String(code));
  assert.equal(await saveVendorAcceptance(TICKET, JOB, attempt(), fake(503, { status: "busy" })), "retry");
  assert.equal(await saveVendorAcceptance(TICKET, JOB, attempt(), fake(503, { status: "unavailable" })), "retry");
  assert.equal(await saveVendorAcceptance(TICKET, JOB, attempt(), fake(200, { status: "other" })), "retry");
  assert.equal(await saveVendorAcceptance(TICKET, JOB, attempt(), fake(500, undefined)), "retry");
  assert.equal(await saveVendorAcceptance(TICKET, JOB, attempt(), async () => { throw new TypeError("offline"); }), "retry");
});

test("the dialog hides the optional screenshot when evidence is false and keeps it by default", () => {
  const props = { recordKey: "k", contextText: "林師傅・測試物件", vendorName: "林師傅",
    save: async () => { assert.fail("render must not save"); }, onClose: () => {}, onSaved: () => {} };
  const off = renderToStaticMarkup(<RecordOnBehalfDialog mode="vendor" {...props} evidence={false} />);
  assert.doesNotMatch(off, /type="file"|截圖或照片|選擇檔案/);
  assert.match(off, /來源/); assert.match(off, /約定完工日/); assert.match(off, /說明/);
  assert.match(off, /記下來/); assert.match(off, /確認林師傅已同意接下這件維修？/);
  const on = renderToStaticMarkup(<RecordOnBehalfDialog mode="vendor" {...props} />);
  assert.match(on, /type="file"/); assert.match(on, /截圖或照片/);
});

const requireHere = createRequire(import.meta.url);
function load<T>(file: string, mocks: Record<string, unknown>): T {
  const code = ts.transpileModule(readFileSync(file, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
  }).outputText;
  const exports = {} as T;
  new Function("require", "exports", code)((name: string) => {
    if (name in mocks) return mocks[name];
    if (name === "react/jsx-runtime") return requireHere(name);
    throw Error(`unexpected import ${name}`);
  }, exports);
  return exports;
}
type El = React.ReactElement<Record<string, unknown>>;
function all(node: unknown): El[] {
  if (Array.isArray(node)) return node.flatMap(all);
  if (!node || typeof node !== "object" || !("props" in (node as object))) return [];
  const el = node as El;
  return [el, ...all(el.props.children)];
}
/** Gemini MAJOR 3: the real host with isolated hooks, an injected save and a counting router; no network. */
function hostHarness(save: (t: string, j: string, a: VendorRecordInput) => Promise<string>) {
  const cells: unknown[] = []; let cursor = 0; const refreshes = { n: 0 };
  const hooks = { ...React, useState(value: unknown) { const i = cursor++; if (!(i in cells)) cells[i] = value;
      return [cells[i], (v: unknown) => { cells[i] = typeof v === "function" ? (v as (o: unknown) => unknown)(cells[i]) : v; }]; },
    useRef(value: unknown) { const i = cursor++; if (!(i in cells)) cells[i] = { current: value }; return cells[i]; } };
  const api = load<{ VendorAcceptanceHost: (p: Record<string, unknown>) => React.ReactNode }>(
    "src/components/v3/m/tickets/vendor-acceptance-host.tsx",
    { react: hooks, "next/navigation": { useRouter: () => ({ refresh() { refreshes.n++; } }) },
      "../record-on-behalf/dialog": { RecordOnBehalfDialog: "Dialog" } });
  const render = (ticketId = TICKET, jobId = JOB) => { cursor = 0;
    return all(api.VendorAcceptanceHost({ ticketId, jobId, vendorName: "林師傅", place: "測試物件", save })); };
  const entry = (tree: El[]) => tree.find(e => e.props["data-testid"] === "b119-vendor-acceptance-open");
  const dialog = (tree: El[]) => tree.find(e => e.type === "Dialog");
  const alert = (tree: El[]) => tree.filter(e => e.props.role === "alert").map(e => e.props.children);
  return { render, entry, dialog, alert, refreshes };
}

test("host: opens the dialog with the optional screenshot; a clean save refreshes once and the entry goes away", async () => {
  const calls: VendorRecordInput[] = [];
  const h = hostHarness(async (_t, _j, a) => { calls.push(a); return "recorded"; });
  let tree = h.render();
  assert.equal(h.entry(tree)?.props.children, "師傅已接（代記錄）");
  assert.equal(h.dialog(tree), undefined);
  await (h.entry(tree)!.props.onClick as () => Promise<void>)();
  tree = h.render();
  const d = h.dialog(tree)!;
  assert.equal(d.props.evidence, undefined, "B2: the optional screenshot is offered");
  assert.equal(d.props.recordKey, `vendor-acceptance:${TICKET}:${JOB}`);
  assert.equal(d.props.contextText, "林師傅・測試物件");
  assert.equal(h.entry(tree)!.props.disabled, true, "no second entry while the dialog is open");
  assert.equal(await (d.props.save as (a: VendorRecordInput) => Promise<string>)(attempt()), "recorded");
  (d.props.onSaved as () => void)();
  tree = h.render();
  assert.equal(h.dialog(tree), undefined);
  assert.equal(h.entry(tree), undefined, "done: the entry is gone until the page refresh removes it");
  assert.equal(h.refreshes.n, 1);
  assert.equal(calls.length, 1);
});

test("host: an uncertain dismissal is re-sent with the same request before the dialog can open again", async () => {
  for (const [answer, opens, notice, refreshes] of [
    ["retry", false, "沒有存成功，請再試一次。", 0], ["recorded", false, null, 1], ["changed", false, "狀態已變更，請重新整理。", 1], ["invalid", true, null, 0],
  ] as const) {
    const sent: { t: string; j: string; a: VendorRecordInput }[] = [];
    const h = hostHarness(async (t, j, a) => { sent.push({ t, j, a }); return answer; });
    let tree = h.render();
    await (h.entry(tree)!.props.onClick as () => Promise<void>)();
    tree = h.render();
    const uncertain = attempt({ source: "phone" });
    (h.dialog(tree)!.props.onClose as (p: VendorRecordInput | null) => void)(uncertain);
    tree = h.render();
    assert.equal(h.dialog(tree), undefined, answer);
    // A double click: the synchronous guard lets one re-send through (Gemini MINOR 4).
    const click = h.entry(tree)!.props.onClick as () => Promise<void>;
    await Promise.all([click(), click()]);
    assert.equal(sent.length, 1, answer);
    assert.deepEqual(sent[0], { t: TICKET, j: JOB, a: uncertain }, answer);
    tree = h.render();
    assert.equal(Boolean(h.dialog(tree)), opens, answer);
    assert.deepEqual(h.alert(tree), notice ? [notice] : [], answer);
    assert.equal(h.refreshes.n, refreshes, answer);
    if (answer === "retry") {
      await (h.entry(tree)!.props.onClick as () => Promise<void>)();
      assert.equal(sent.length, 2, "retry keeps the attempt"); assert.equal(sent[1].a.requestId, REQUEST);
    }
  }
});

test("host: an uncertain attempt is pinned to its ticket and job (Gemini MAJOR 1); a clean cancel only refreshes", async () => {
  const sent: string[] = [];
  const h = hostHarness(async (t, j) => { sent.push(`${t}:${j}`); return "retry"; });
  let tree = h.render();
  await (h.entry(tree)!.props.onClick as () => Promise<void>)();
  tree = h.render();
  (h.dialog(tree)!.props.onClose as (p: VendorRecordInput | null) => void)(attempt());
  const OTHER_JOB = "44444444-4444-4444-8444-444444444444";
  tree = h.render(TICKET, OTHER_JOB);
  await (h.entry(tree)!.props.onClick as () => Promise<void>)();
  assert.deepEqual(sent, [], "another job's attempt is never sent");
  tree = h.render(TICKET, OTHER_JOB);
  assert.ok(h.dialog(tree), "a fresh dialog opens for the new job");
  (h.dialog(tree)!.props.onClose as (p: VendorRecordInput | null) => void)(null);
  assert.equal(h.refreshes.n, 1);
  const page = readFileSync("src/app/m/tickets/[id]/page.tsx", "utf8");
  assert.match(page, /<VendorAcceptanceHost key=\{`\$\{ticket\.id\}:\$\{proxyAcceptance\.jobId\}`\}/);
  const host = readFileSync("src/components/v3/m/tickets/vendor-acceptance-host.tsx", "utf8");
  assert.doesNotMatch(host, /Date\.now|new Date|localStorage|sessionStorage/);
});

test("dialog: the note is capped at the server's 500 characters", () => {
  const dialog = readFileSync("src/components/v3/m/record-on-behalf/dialog.tsx", "utf8");
  assert.match(dialog, /maxLength=\{VENDOR_NOTE_MAX\}/);
});

test("page wiring: brand_v3 relay, admin/manager with tickets.update, SQL context owns eligibility", () => {
  const page = readFileSync("src/app/m/tickets/[id]/page.tsx", "utf8");
  assert.match(page, /const proxyAcceptance = relay && canWrite && session\.kind==="staff" && \["admin","manager"\]\.includes\(session\.role\?\?""\)\n    \? await loadProxyAcceptanceContext\(session, ticket\.id\)\.catch\(/);
  // Spec-Change: CoS 2026-12-11 RM-REOPEN bell
  assert.match(page, /<TicketRelayV3[^\n]*\/>\n        \{reopenOffer \? <TicketReopenV3[^\n]*\/> : null\}\n        \{proxyAcceptance\?\.eligible \? <VendorAcceptanceHost /);
});

/** Gemini MAJOR 3: the real route with mocked session/consent/gateway; real body cap, parser and errors. */
function routeHarness(opts: { session?: unknown; guard?: "throw"; consent?: Response | null; result?: unknown; throws?: unknown } = {}) {
  const calls: unknown[] = [];
  const api = load<{ POST: (r: Request) => Promise<Response> }>("src/app/api/ticket-vendor-acceptance/route.ts", {
    "@/server/b119-vendor-acceptance": { parseProxyAcceptanceInput, recordProxyAcceptance: async (_s: unknown, input: unknown) => {
      calls.push(input); if (opts.throws) throw opts.throws; return opts.result ?? { status: "recorded", eventId: REQUEST, replayed: false }; } },
    "@/server/session": { readSession: async () => opts.session === undefined ? { kind: "staff", role: "manager" } : opts.session },
    "@/server/b017-custom-role-governance": { guardEffectiveSession: async (s: unknown) => { if (opts.guard) throw new errors.FlowError("errors.forbidden"); return s; } },
    "@/server/http-body": httpBody,
    "@/server/consent-gate": { requireCurrentConsent: async () => opts.consent ?? null },
    "@/server/errors": errors,
  });
  return { POST: api.POST, calls };
}
const body = { ticketId: TICKET, jobId: JOB, requestId: REQUEST, source: "phone", agreedOn: null, note: null };
const req = (init: { origin?: string; type?: string; body?: string } = {}) => new Request("https://app.test/api/ticket-vendor-acceptance", {
  method: "POST", body: init.body ?? JSON.stringify(body),
  headers: { origin: init.origin ?? "https://app.test", "content-type": init.type ?? "application/json" } });

test("route: guards answer before the body is read; no event id leaves the server", async () => {
  const cases: [string, ReturnType<typeof routeHarness>, Request, number][] = [
    ["cross-site", routeHarness(), req({ origin: "https://evil.test" }), 403],
    ["form post", routeHarness(), req({ type: "text/plain" }), 415],
    ["guard refuses", routeHarness({ guard: "throw" }), req(), 403],
    ["no session", routeHarness({ session: null }), req(), 401],
    ["consent", routeHarness({ consent: new Response(null, { status: 428 }) }), req(), 428],
    ["accountant", routeHarness({ session: { kind: "staff", role: "accountant" } }), req(), 403],
    ["owner", routeHarness({ session: { kind: "owner", role: null } }), req(), 403],
  ];
  for (const [name, h, r, status] of cases) {
    const res = await h.POST(r);
    assert.equal(res.status, status, name);
    assert.equal(h.calls.length, 0, name);
    assert.equal(r.bodyUsed, false, `${name}: body not read`);
  }
  const ok = routeHarness();
  const res = await ok.POST(req());
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("cache-control"), "private, no-store");
  assert.deepEqual(await res.json(), { status: "recorded", replayed: false });
  assert.deepEqual(ok.calls, [{ ...body, evidenceId: null }]);
});

test("route: size cap, malformed bodies and gateway answers map to the agreed statuses", async () => {
  const big = routeHarness();
  assert.equal((await big.POST(req({ body: JSON.stringify({ ...body, note: "長".repeat(1400) }) }))).status, 413);
  assert.equal(big.calls.length, 0);
  for (const bad of ["{", JSON.stringify({ ...body, occurredAt: "2026-12-01T00:00:00Z" }), JSON.stringify({ ...body, ticketId: "x" })]) {
    const h = routeHarness(); const res = await h.POST(req({ body: bad }));
    assert.equal(res.status, 400, bad); assert.deepEqual(await res.json(), { status: "rejected_invalid" }); assert.equal(h.calls.length, 0);
  }
  for (const [status, http] of [["rejected_state", 409], ["rejected_closed", 409], ["rejected_conflict", 409], ["rejected_invalid", 400], ["busy", 503]] as const) {
    const res = await routeHarness({ result: { status } }).POST(req());
    assert.equal(res.status, http, status); assert.deepEqual(await res.json(), { status });
  }
  assert.equal((await routeHarness({ throws: new errors.FlowError("errors.forbidden") }).POST(req())).status, 403);
  const broken = await routeHarness({ throws: new Error("db down") }).POST(req());
  assert.equal(broken.status, 503); assert.deepEqual(await broken.json(), { status: "unavailable" });
});
