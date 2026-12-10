import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { loadStaffReopenOffer, type VendorDone } from "./b097-vendor-close";
import { TicketReopenV3, createReopenSaver } from "../components/v3/m/tickets/ticket-reopen";
import type { OrgRole } from "./types";

// RM-REOPEN, screens row 989; MGT-146-AC3/AC4/AC5, VEN-29-AC2.
const ticketId = "11111111-1111-4111-8111-111111111111";
const token = "a".repeat(43); // synthetic fixture; never a real bearer
const job = { link: `https://example.test/v/${token}`, linkOpen: true, sharing: { approved: true, photos: [] } };
const done: VendorDone = {
  company: "安居物業", closed: true, accepted: true, afterPhotos: [], closedByThisJob: true,
  closedAt: "2026-12-01T00:00:00Z", reopenUntil: "2026-12-08T00:00:00Z",
};
const base = { brandV3: true, canWrite: true, kind: "staff" as const, role: "admin" as OrgRole, status: "closed", job };
const read = async () => done;
const show = (offer: Awaited<ReturnType<typeof loadStaffReopenOffer>>) => renderToStaticMarkup(<TicketReopenV3 ticketId={ticketId} locale="zh-TW" offer={offer} />);

test("RM-REOPEN: server close window, day 6 23:59, exclusive day 7, day 7 + one minute", async () => {
  const at = (iso: string) => loadStaffReopenOffer(base, read, () => new Date(iso));
  const before = show(await at("2026-12-07T23:59:00Z"));
  for (const text of ["重開", "還有 1 天可以重開", "重開這一案", "原因", "師傅看得到原因，租客看不到。", "確定重開"]) assert.ok(before.includes(text), text);
  assert.match(before, /<textarea[^>]*required=""[^>]*maxLength="500"/);
  assert.match(show(await at("2026-12-08T00:00:00Z")), /結案超過 7 天，要再修請新增報修。/);
  const expired = show(await at("2026-12-08T00:01:00Z"));
  assert.match(expired, /結案超過 7 天，要再修請新增報修。/);
  assert.match(expired, /href="\/m\/tickets\?new=1#new-ticket">新增報修/);
  assert.doesNotMatch(expired, /<button|<dialog|還有 /);
});

test("RM-REOPEN: ADM/MGR only with effective tickets.update; flag off, no current vendor close or failed read draws nothing", async () => {
  let calls = 0;
  const load = async () => { calls++; return done; };
  const clock = () => new Date("2026-12-07T00:00:00Z");
  for (const role of ["admin", "manager"] as const) assert.match(show(await loadStaffReopenOffer({ ...base, role }, load, clock)), /還有 1 天可以重開/);
  assert.equal(calls, 2);
  for (const change of [{ role: "accountant" }, { role: "maintenance" }, { canWrite: false }, { brandV3: false }, { status: "in_progress" }, { job: null }] as const) {
    assert.equal(show(await loadStaffReopenOffer({ ...base, ...change }, load, clock)), "");
  }
  assert.equal(calls, 2, "denied controls do not read the vendor view");
  for (const unavailable of [async () => null, async () => ({ ...done, closedByThisJob: false }), async () => { throw Error("read failed"); }]) {
    assert.equal(show(await loadStaffReopenOffer(base, unavailable, clock)), "");
  }
});

test("RM-REOPEN: refuse empty, whitespace-only and >500 before route; route success refreshes and retry reuses request id", async () => {
  let refreshed = 0, ids = 0;
  const bodies: unknown[] = [];
  const saver = createReopenSaver({ newId: () => `id-${++ids}`, refreshed: () => { refreshed++; }, fetch: async (url, init) => {
    assert.equal(url, "/api/repairs/reopen");
    assert.equal(init.method, "POST");
    bodies.push(JSON.parse(String(init.body)));
    return bodies.length === 1 ? new Response(JSON.stringify({ status: "busy" }), { status: 503 }) : new Response(JSON.stringify({ status: "reopened", replayed: false }), { status: 200 });
  } });
  for (const reason of ["", "  \n  ", "a".repeat(501)]) assert.equal(await saver.submit(ticketId, reason), "invalid");
  assert.equal(bodies.length, 0);
  assert.equal(await saver.submit(ticketId, "  仍漏水  "), "retry");
  assert.equal(await saver.submit(ticketId, "仍漏水"), "reopened");
  assert.equal(refreshed, 1);
  assert.deepEqual(bodies, [{ ticketId, requestId: "id-1", reason: "仍漏水" }, { ticketId, requestId: "id-1", reason: "仍漏水" }]);
});

// Presentational contracts for the two audiences. The server must supply an
// authorized B097 reopen projection: the current gateways do not yet do so.
test("RV-REOPENED (VEN-29-AC5, row 990): reason, 待約時間 and one scheduling primary; photos remain", async () => {
  const { VendorCaseView } = await import("../components/v3/vendor/vendor-case");
  const html = renderToStaticMarkup(<VendorCaseView locale="zh-TW" token={token} heading="漏水" company="安居物業"
    stage="open" presetDate={null} scheduledOn={null} ownerWaitVersion={null} estimates={false} report
    reopened={{ date: "12/2", reason: "仍漏水" }} />);
  assert.match(html, /安居物業 12\/2 重開了這一案：仍漏水/);
  assert.match(html, />待約時間</);
  assert.match(html, /class="v-token-primary[^"]*" href="\/v\/[^/]+\/time"[^>]*>約時間<\/a>/);
  assert.equal((html.match(/class="v-token-primary/g) ?? []).length, 1);
  assert.match(html, /href="\/v\/[^/]+\/photos">處理前／後照片/);
  assert.doesNotMatch(html, /data-testid="vendor-case-report"/);
});

test("RM-REOPEN tenant projection (VEN-29-AC5): working lead, no reason or completion mark", async () => {
  const { TenantRepairProgressV3 } = await import("../components/v3/tenant/repair");
  const { repairSteps } = await import("./b090-tenant-lease-repair");
  const html = renderToStaticMarkup(<TenantRepairProgressV3 locale="zh-TW" calendar="gregorian" company="安居物業"
    repair={{ id: ticketId, number: "1", title: "漏水", description: null, category: "plumbing", status: "in_progress",
      stage: "working", steps: repairSteps("working", null), reopened: true }}
    notices={null} category={{ label: "", value: "" }} cancel={null} thread={null} />);
  assert.match(html, /安居物業重開了這一案，會再安排處理。/);
  assert.match(html, /class="now" aria-current="step"><i aria-hidden="true"><\/i>處理中/);
  assert.match(html, /class="todo"><i aria-hidden="true"><\/i>已完成/);
  assert.doesNotMatch(html, /仍漏水|✓|v-case-tick/);
});

test("RM-REOPEN maps the existing route outcomes and blocks a concurrent submit", async () => {
  const responses: [number, string | undefined, string][] = [
    [400, "rejected_invalid", "invalid"], [409, "rejected_expired", "expired"],
    [409, "rejected_conflict", "changed"], [409, "rejected_state", "changed"],
    [403, undefined, "forbidden"], [401, undefined, "forbidden"],
    [503, "busy", "retry"], [200, "reopened", "reopened"],
  ];
  let refresh = 0;
  for (const [status, body, expected] of responses) {
    const saver = createReopenSaver({ refreshed: () => { refresh++; }, fetch: async () =>
      new Response(body ? JSON.stringify({ status: body }) : null, { status }) });
    assert.equal(await saver.submit(ticketId, "a".repeat(500)), expected);
  }
  assert.equal(refresh, 1);
  const consent = createReopenSaver({ refreshed: () => assert.fail("not saved"), fetch: async () =>
    new Response(JSON.stringify({ error: "errors.consentRequired" }), { status: 403 }) });
  assert.equal(await consent.submit(ticketId, "仍漏水"), "consent");
  let resolve!: (response: Response) => void;
  let writes = 0;
  const saver = createReopenSaver({ refreshed: () => { refresh++; }, fetch: () => {
    writes++;
    return new Promise<Response>(r => { resolve = r; });
  } });
  const first = saver.submit(ticketId, "仍漏水");
  assert.equal(await saver.submit(ticketId, "仍漏水"), "busy");
  resolve(new Response(JSON.stringify({ status: "reopened", replayed: true }), { status: 200 }));
  assert.equal(await first, "reopened");
  assert.equal(await saver.submit(ticketId, "仍漏水"), "busy");
  assert.equal(writes, 1);
});
