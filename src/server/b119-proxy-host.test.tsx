import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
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

test("save posts exactly the frozen attempt: no client time, no evidence, absent values null", async () => {
  const calls: { url: string; init: RequestInit }[] = [];
  assert.equal(await saveVendorAcceptance(TICKET, JOB, attempt(), fake(200, { status: "recorded", replayed: false }, calls)), "recorded");
  assert.equal(calls[0].url, VENDOR_ACCEPTANCE_ENDPOINT);
  assert.equal(calls[0].init.method, "POST");
  assert.deepEqual(JSON.parse(String(calls[0].init.body)),
    { ticketId: TICKET, jobId: JOB, requestId: REQUEST, source: null, agreedOn: null, note: null });
  await saveVendorAcceptance(TICKET, JOB, attempt({ source: "line", completionOn: "2026-12-20", note: " 電話確認 ",
    evidence: { name: "x.png" } as unknown as File }), fake(200, { status: "recorded", replayed: true }, calls));
  assert.deepEqual(JSON.parse(String(calls[1].init.body)),
    { ticketId: TICKET, jobId: JOB, requestId: REQUEST, source: "line", agreedOn: "2026-12-20", note: " 電話確認 " });
  assert.doesNotMatch(String(calls[1].init.body), /evidence|occurred|recordedAt|time/);
});

test("save maps every gateway answer onto the dialog outcomes", async () => {
  assert.equal(await saveVendorAcceptance(TICKET, JOB, attempt(), fake(400, { status: "rejected_invalid" })), "invalid");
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

test("host: one entry, the uncertain attempt is re-sent before reopening, no evidence before B2", () => {
  const host = readFileSync("src/components/v3/m/tickets/vendor-acceptance-host.tsx", "utf8");
  assert.match(host, /師傅已接（代記錄）/);
  assert.match(host, /evidence=\{false\}/);
  assert.match(host, /const pending=uncertain\.current;\n  if\(!pending\)\{setFailed\(false\);setOpen\(true\);return;\}/);
  assert.match(host, /const outcome=await save\(ticketId,jobId,pending\);/);
  assert.match(host, /if\(outcome==="retry"\)\{setFailed\(true\);return;\}/);
  assert.doesNotMatch(host, /Date\.now|new Date|localStorage|sessionStorage/);
});

test("page wiring: brand_v3 relay, admin/manager with tickets.update, SQL context owns eligibility", () => {
  const page = readFileSync("src/app/m/tickets/[id]/page.tsx", "utf8");
  assert.match(page, /const proxyAcceptance = relay && canWrite && session\.kind==="staff" && \["admin","manager"\]\.includes\(session\.role\?\?""\)\n    \? await loadProxyAcceptanceContext\(session, ticket\.id\)\.catch\(\(\) => null\) : null;/);
  assert.match(page, /<TicketRelayV3[^\n]*\/>\n        \{proxyAcceptance\?\.eligible \? <VendorAcceptanceHost ticketId=\{ticket\.id\} jobId=\{proxyAcceptance\.jobId\}/);
  const file = readFileSync("src/app/api/ticket-vendor-acceptance/route.ts", "utf8");
  const route = file.slice(file.indexOf("export async function POST"));
  const order = ["origin\")!==", "guardEffectiveSession", "requireCurrentConsent", "session.role===\"admin\"", "readCapped", "parseProxyAcceptanceInput", "recordProxyAcceptance"]
    .map(marker => route.indexOf(marker));
  assert.ok(order.every(i => i > 0), "every guard present");
  assert.deepEqual([...order].sort((a, b) => a - b), order, "guards before body, body before write");
  assert.match(file, /Cache-Control":"private, no-store"/);
  assert.doesNotMatch(file, /eventId/, "the event id stays server-side");
});
