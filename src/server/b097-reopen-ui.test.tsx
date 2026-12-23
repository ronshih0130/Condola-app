import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { loadStaffReopenOffer, type StaffCloseWindow } from "./b097-vendor-close";
import { TicketReopenV3, createReopenSaver } from "../components/v3/m/tickets/ticket-reopen";
import type { OrgRole, Session } from "./types";

// RM-REOPEN, screens row 989; MGT-146-AC3/AC4/AC5, VEN-29-AC2.
const ticketId = "11111111-1111-4111-8111-111111111111";
const token = "a".repeat(43); // synthetic fixture only
const staff = { kind: "staff", role: "admin" } as Session;
const done: StaffCloseWindow = { closedAt: "2026-12-01T00:00:00Z", reopenable: true, daysLeft: 1, canVendorSeeReason: true };
const base = { brandV3: true, canWrite: true, session: staff, status: "closed", ticketId };
const show = (offer: Awaited<ReturnType<typeof loadStaffReopenOffer>>) => renderToStaticMarkup(<TicketReopenV3 ticketId={ticketId} locale="zh-TW" offer={offer} />);

// Spec-Change: CoS 2026-12-11 RM-REOPEN r16 tone (Ron 11/23)
test("RM-REOPEN: render server close window and exclusive expiry (SQL owns clock and days)", async () => {
  const at = (iso: string) => loadStaffReopenOffer(base, async () => iso < "2026-12-08T00:00:00Z" ? done : { ...done, reopenable: false, daysLeft: 0 });
  const before = show(await at("2026-12-07T23:59:00Z"));
  for (const text of ["重開", "還有 1 天可以重開", "重開本案", "原因", "師傅看得到原因，租客看不到。", "確定重開"]) assert.ok(before.includes(text), text);
  assert.match(before, /<textarea[^>]*required=""[^>]*maxLength="500"/);
  assert.match(show(await at("2026-12-08T00:00:00Z")), /結案超過 7 天，要再修請新增報修。/);
  const expired = show(await at("2026-12-08T00:01:00Z"));
  assert.match(expired, /結案超過 7 天，要再修請新增報修。/);
  // Spec-Change: CoS 2026-12-11 RM-REOPEN review fix, MGT-146-AC5 text button.
  assert.match(expired, /class="btn txt" href="\/m\/tickets\?new=1#new-ticket">新增報修/);
  assert.doesNotMatch(expired, /<button|<dialog|還有 /);
});

test("RM-REOPEN: unavailable vendor link hides the staff dialog promise and its description reference", async () => {
  const html = show(await loadStaffReopenOffer(base, async () => ({ ...done, canVendorSeeReason: false })));
  assert.match(html, /<textarea/);
  assert.doesNotMatch(html, /師傅看得到原因|aria-describedby/);
});

test("RM-REOPEN: ADM/MGR only with effective tickets.update; flag off, no current vendor close or failed read draws nothing", async () => {
  let calls = 0;
  const load = async (session: Session, id: string) => { calls++; assert.equal(id, ticketId); assert.equal(session.kind, "staff"); return done; };
  for (const role of ["admin", "manager"] as const) assert.match(show(await loadStaffReopenOffer({ ...base, session: { ...staff, role } }, load)), /還有 1 天可以重開/);
  assert.equal(calls, 2);
  for (const change of [{ session: { ...staff, role: "accountant" as OrgRole } }, { session: { ...staff, role: "maintenance" as OrgRole } }, { session: { ...staff, kind: "tenant" as const, role: null } }, { session: { ...staff, kind: "owner" as const, role: null } }, { canWrite: false }, { brandV3: false }, { status: "in_progress" }] as const) {
    assert.equal(show(await loadStaffReopenOffer({ ...base, ...change }, load)), "");
  }
  assert.equal(calls, 2, "denied controls do not read the staff view");
  for (const unavailable of [async () => null, async () => ({ ...done, reopenable: false, daysLeft: 1 }), async () => { throw Error("read failed"); }]) {
    assert.equal(show(await loadStaffReopenOffer(base, unavailable)), "");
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

// Presentational contracts for the two audiences; the scoped SQL projections are exercised in rm-reopen.integration.test.ts.
// Spec-Change: CoS 2026-12-11 RM-REOPEN r16 tone (Ron 11/23)
test("RV-REOPENED (VEN-29-AC5, row 990): reason, 待約時間 and one scheduling primary; photos remain", async () => {
  const { VendorCaseView } = await import("../components/v3/vendor/vendor-case");
  const html = renderToStaticMarkup(<VendorCaseView locale="zh-TW" token={token} heading="漏水" company="安居物業"
    stage="open" presetDate={null} scheduledOn={null} ownerWaitVersion={null} estimates={false} report
    reopened={{ date: "12/2", reason: "仍漏水" }} />);
  assert.match(html, /安居物業已於 12\/2 重開本案：仍漏水/);
  assert.match(html, />待約時間</);
  assert.match(html, /class="v-token-primary[^"]*" href="\/v\/[^/]+\/time"[^>]*>約時間<\/a>/);
  assert.equal((html.match(/class="v-token-primary/g) ?? []).length, 1);
  assert.match(html, /href="\/v\/[^/]+\/photos">處理前／後照片/);
  assert.doesNotMatch(html, /data-testid="vendor-case-report"/);
});

test("VEN-29-AC6: a reopened case that waits for the tenant says so, and nothing else about a time", async () => {
  const { VendorCaseView } = await import("../components/v3/vendor/vendor-case");
  type Props = Parameters<typeof VendorCaseView>[0];
  const show = (over: Partial<Props>) => renderToStaticMarkup(<VendorCaseView locale="zh-TW" token={token} heading="漏水" company="安居物業"
    stage="open" presetDate={null} scheduledOn={null} ownerWaitVersion={null} estimates={false} report visitWaits {...over} />);
  const waits = "本案已重開。租客確認方便的時段後，即可再約時間。";
  const agreed: Props["visit"] = { choice: "home", slots: ["weekend"], state: "agreed", start: "2026-12-10T02:00:00Z", phoneAgreed: false, timezone: "Asia/Taipei", blocker: "no_choice" };
  const reopened = { date: "12/2", reason: "仍漏水" }, dispatch = { address: "台北市", contactWindow: "", status: "處理中" };
  // Whatever the page still knows: a visit that is over, an approved estimate, a reopen without recorded facts.
  for (const over of [{ reopened }, { reopened, dispatch }, {}, { visit: agreed, dispatch }, { visit: agreed, reopened }, { estimate: { kind: "approved" } }] as Partial<Props>[]) {
    const html = show(over);
    assert.equal(html.split(waits).length, 2, JSON.stringify(over));
    assert.doesNotMatch(html.replace(waits, ""), /href="[^"]*\/time"|約時間|2026-12-10|到場。|時間已確認/, JSON.stringify(over));
  }
  assert.match(show({}), new RegExp(`<h1>${waits}</h1>`));
  assert.ok(!show({ stage: "accept", reopened }).includes(waits), "first the vendor takes the work");
  // Not waiting: a time agreed with a tenant who left since stays on the page, with no new one to offer.
  const kept = show({ visitWaits: false, visit: agreed, dispatch });
  assert.match(kept, /2026-12-10 10:00/);
  assert.doesNotMatch(kept, /b095-case-visit/);
  assert.doesNotMatch(show({ visitWaits: false, visit: { ...agreed, state: "none", start: null }, dispatch }), /b095-case-visit/);
});

test("VEN-29-AC5: the re-dispatched case shows its reopen lead and still requires acceptance", async () => {
  const { VendorCaseView } = await import("../components/v3/vendor/vendor-case");
  const html = renderToStaticMarkup(<VendorCaseView locale="zh-TW" token={token} heading="漏水" company="安居物業"
    stage="accept" presetDate={null} scheduledOn={null} ownerWaitVersion={null} estimates={false}
    reopened={{ date: "12/2", reason: "仍漏水" }} />);
  assert.match(html, /<h1>安居物業已於 12\/2 重開本案：仍漏水<\/h1>/);
  assert.match(html, /下一步：決定是否接單。/);
  assert.match(html, /待接單/);
  assert.doesNotMatch(html, /data-testid="b095-case-visit"/);
});

// Spec-Change: CoS 2026-12-11 RM-REOPEN r16 tone (Ron 11/23)
test("RM-REOPEN tenant projection (VEN-29-AC5): working lead, no reason or completion mark", async () => {
  const { TenantRepairProgressV3 } = await import("../components/v3/tenant/repair");
  const { repairSteps } = await import("./b090-tenant-lease-repair");
  const html = renderToStaticMarkup(<TenantRepairProgressV3 locale="zh-TW" calendar="gregorian" company="安居物業"
    repair={{ id: ticketId, number: "1", title: "漏水", description: null, category: "plumbing", status: "in_progress",
      stage: "working", steps: repairSteps("working", null), reopened: true }}
    notices={null} category={{ label: "", value: "" }} cancel={null} thread={null} />);
  assert.match(html, /安居物業已重開本案，將再安排處理。/);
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

// Spec-Change: CoS 2026-12-11 RM-REOPEN expired-link rulings (a) and (b)
test("RM-REOPEN migration: exact latest B118 body preflight, private time state, three narrow readers and no history writes", async () => {
  const { readFileSync } = await import("node:fs");
  const { createHash } = await import("node:crypto");
  const prior = readFileSync("supabase/migrations/20261203130000_b118_auto_slot_agreement.sql", "utf8");
  const migration = readFileSync("supabase/migrations/20261231090000_rm_reopen.sql", "utf8");
  const sql = migration.slice(0, migration.indexOf("-- Compare the live CHECKs"));
  const hash = (source: string) => {
    const fn = source.match(/CREATE OR REPLACE FUNCTION app\.b088_time_state\([\s\S]*?AS \$\$([\s\S]*?)\$\$;/);
    assert.ok(fn);
    return createHash("md5").update(fn[1]).digest("hex");
  };
  assert.match(sql, new RegExp("IS DISTINCT FROM '" + hash(prior) + "'"));
  assert.match(sql, new RegExp(hash(prior) + " -> " + hash(sql)));
  assert.deepEqual([...sql.matchAll(/CREATE OR REPLACE FUNCTION app\.(\w+)/g)].map(m => m[1]), ["b088_time_state"]);
  assert.deepEqual([...sql.matchAll(/CREATE FUNCTION app\.(\w+)/g)].map(m => m[1]), [
    "rm_reopen_staff_close", "rm_reopen_for_job", "rm_reopen_vendor_facts", "rm_reopen_tenant_pending",
  ]);
  assert.equal((sql.match(/SECURITY DEFINER SET search_path=pg_catalog,pg_temp/g) ?? []).length, 4);
  assert.equal((sql.match(/FROM PUBLIC,anon,authenticated,service_role;/g) ?? []).length, 5);
  assert.equal((sql.match(/GRANT EXECUTE ON FUNCTION app\.rm_reopen_\w+\(.*\) TO service_role;/g) ?? []).length, 3);
  assert.doesNotMatch(sql, /\b(?:INSERT INTO|UPDATE app\.|DELETE FROM|TRUNCATE TABLE)\b/i);
  assert.match(sql, /app\.has_role\(p_org,ARRAY\['admin','manager'\]/);
  assert.match(sql, /app\.b105_read_job\(p_token_hash,p_env_v2\)/);
  assert.match(sql, /app\.tenant_owns_ticket\(p_ticket\)/);
  assert.match(sql, /a\.occurred_at>reopen_at AND a\.repair_vendor_job_id=current_job/);
  assert.match(sql, /g\.recorded_at>reopen_at/);
  assert.match(sql, /a\.recorded_at>reopen_at/);
  const tenant = sql.slice(sql.indexOf("CREATE FUNCTION app.rm_reopen_tenant_pending"));
  assert.match(tenant, /RETURNS boolean/);
  assert.doesNotMatch(tenant, /reopen_reason|jsonb_build_object/);
});

// Spec-Change: CoS 2026-12-11 RM-REOPEN expired-link ruling (a)
test("RM-REOPEN bell migration pins each source body and leaves the shared source hook to B-062", async () => {
  const { readFileSync } = await import("node:fs");
  const { createHash } = await import("node:crypto");
  const read = (file: string) => readFileSync(`supabase/migrations/${file}`, "utf8");
  const sql = read("20261231090000_rm_reopen.sql");
  const functions = [...sql.matchAll(/^CREATE OR REPLACE FUNCTION app\.(\w+)\([\s\S]*?AS \$\$([\s\S]*?)\$\$;/gm)];
  assert.equal(functions.length, 9);
  const md5 = (s: string) => createHash("md5").update(s).digest("hex");
  for (const [, name, body] of functions) {
    const origin = sql.match(new RegExp(`^--   app\\.${name}: (.+\\.sql):(\\d+)$`, "m"));
    assert.ok(origin, name);
    if (["b120_bell_emit", "b120_recipient_current"].includes(name)) assert.equal(origin[1], "20261229090000_b120_f1_bell_center.sql");
    const prior = read(origin[1]).split("\n").slice(Number(origin[2]) - 1).join("\n");
    const source = prior.match(new RegExp(`^CREATE (?:OR REPLACE )?FUNCTION app\\.${name}\\([\\s\\S]*?AS \\$\\$([\\s\\S]*?)\\$\\$;`));
    assert.ok(source, name);
    assert.match(sql, new RegExp(`IS DISTINCT FROM '${md5(source[1])}'`));
    assert.ok(sql.includes(`${md5(source[1])} -> ${md5(body)}.`), name);
  }
  assert.doesNotMatch(sql, /(?:CREATE|ALTER|DROP)[^;\n]*app\.b120_source_hook\(/);
  assert.equal((sql.match(/SECURITY DEFINER SET search_path=pg_catalog,pg_temp/g) ?? []).length, 13);
  assert.doesNotMatch(sql, /GRANT EXECUTE ON FUNCTION app\.rm_reopen_(bell_vars|for_job|dispatch_bell)/);
  assert.match(sql, /AFTER INSERT ON public\.repair_vendor_jobs DEFERRABLE INITIALLY DEFERRED/);
  assert.match(sql, /AND NOT deferred_reopen/);
});

// Spec-Change: CoS 2026-12-11 RM-REOPEN r16 tone (Ron 11/23)
test("VEN-29-AC5: a reopened vendor with no admitted scheduling destination sees the facts, not a dead primary", async () => {
  const { VendorCaseView } = await import("../components/v3/vendor/vendor-case");
  const html = renderToStaticMarkup(<VendorCaseView locale="zh-TW" token={token} heading="漏水" company="安居物業"
    stage="open" presetDate={null} scheduledOn={null} ownerWaitVersion={null} estimates={false} report
    reopened={{ date: "12/2", reason: "仍漏水" }} reopenCanSchedule={false} />);
  assert.match(html, /安居物業已於 12\/2 重開本案：仍漏水/);
  assert.doesNotMatch(html, /data-testid="b095-case-visit"|data-testid="vendor-case-report"/);
});
