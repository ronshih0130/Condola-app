import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";
import * as governance from "./b017-custom-role-governance";
import * as consentModule from "./consent";
import * as db from "./db";
import * as errors from "./errors";
import * as money from "./money";
import * as payNote from "./pay-note";
import * as repairRules from "./repair-rules";
import * as historyRules from "./tenant-payment-history-rules";
import * as monthlyDue from "./tenant-monthly-due-rules";
import * as leaseDue from "./tenant-lease-due";
import * as samePayments from "./same-payment-reader";
import { withF20TenantHistory } from "./f20-privacy-expectations";
import { tenantPayView } from "./b090-tenant-pay";
import { tenantPayRead } from "./b090-tenant-pay-reader";
import { buildStoredConsent } from "./consent";
import { recordPayment } from "./domain";
import { query } from "./db";
import { tenantPaymentHistory } from "./tenant-payment-history";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";

// B-090 slice 2 re-land, RT-PAY / RT-REPORT (TEN-52, TEN-53; PENDING-RON PR-043). The 繳款 facts come from the v3-only
// reader (b090-tenant-pay-reader.ts) under the tenant's own RLS: the lease-wide waiting total (the B-087 guard's
// predicate), the caller's own last 帳號末五碼, the property's date and complete per-month totals of the caller's own
// reports. The form posts to the existing recordPayment; the server's B-087 guard accepts exactly the rest the page
// shows. The shared tenantPaymentHistory reader is checked against origin/main's on this database for the brand_v3 OFF
// /t/pay calls. Synthetic data only.

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
let historySetting: unknown;
const savedBrandV2 = process.env.BRAND_V2;
test.before(async () => {
  delete process.env.BRAND_V2;
  historySetting = (await query<{ value: unknown }>(`SELECT value FROM platform_settings WHERE key = 'tenant_payment_history'`)).rows[0]?.value ?? null;
});
test.after(async () => {
  if (savedBrandV2 === undefined) delete process.env.BRAND_V2; else process.env.BRAND_V2 = savedBrandV2;
  if (historySetting === null) await query(`DELETE FROM platform_settings WHERE key = 'tenant_payment_history' AND value->>'b090_test' = 'true'`);
  else await query(`UPDATE platform_settings SET value = $1::jsonb WHERE key = 'tenant_payment_history'`, [JSON.stringify(historySetting)]);
});

async function user(tag: string) {
  const id = randomUUID();
  await query(`INSERT INTO auth.users (id, email, raw_user_meta_data, email_confirmed_at, role, aud) VALUES ($1, $2, '{}'::jsonb, now(), 'authenticated', 'authenticated')`, [id, `${tag}.${id}@example.test`]);
  return id;
}
async function sessionRow(userId: string) {
  const id = randomUUID();
  await query(`INSERT INTO auth_sessions (id, user_id, token_hash, expires_at) VALUES ($1, $2, $3, clock_timestamp() + interval '1 hour')`, [id, userId, randomUUID()]);
  return id;
}
type Org = { orgId: string; property: string };
async function makeOrg(opts: { history?: boolean; v3?: boolean } = {}): Promise<Org> {
  const tag = `b090pay.${Date.now().toString(36)}.${randomUUID().slice(0, 8)}`;
  const orgId = (await query<{ id: string }>(`INSERT INTO organizations (name, country_code, default_currency) VALUES ($1, 'TW', 'TWD') RETURNING id::text`, [tag])).rows[0].id;
  const property = (await query<{ id: string }>(`INSERT INTO properties (org_id, name, country_code, currency, timezone) VALUES ($1, $2, 'TW', 'TWD', 'Asia/Taipei') RETURNING id::text`, [orgId, `${tag} 樓`])).rows[0].id;
  if (opts.history !== false) {
    await query(
      `INSERT INTO platform_settings (key, value) VALUES ('tenant_payment_history', jsonb_build_object('enabled', true, 'allowed_org_ids', jsonb_build_array($1::text), 'b090_test', true))
       ON CONFLICT (key) DO UPDATE SET value = jsonb_set(jsonb_set(platform_settings.value, '{enabled}', 'true'::jsonb),
         '{allowed_org_ids}', coalesce(platform_settings.value->'allowed_org_ids', '[]'::jsonb) || jsonb_build_array($1::text))`, [orgId]);
    await query(`UPDATE organizations SET feature_flags = feature_flags || '{"tenant_payment_history":true}'::jsonb WHERE id = $1`, [orgId]);
  }
  if (opts.v3) await query(`UPDATE organizations SET feature_flags = feature_flags || '{"brand_v2":true,"brand_v3":true}'::jsonb WHERE id = $1`, [orgId]);
  return { orgId, property };
}
type Tenant = { s: Session; contact: string; userId: string };
async function makeTenant(orgId: string, existingUser?: string): Promise<Tenant> {
  const userId = existingUser ?? await user("tenant");
  const consent = buildStoredConsent("signup");
  if (!existingUser) await query(`INSERT INTO consents (user_id, accepted_at, terms_version, privacy_version, source) VALUES ($1, $2, $3, $4, $5)`, [userId, consent.accepted_at, consent.terms_version, consent.privacy_version, consent.source]);
  const contact = (await query<{ id: string }>(`INSERT INTO contacts (org_id, user_id, is_tenant, display_name) VALUES ($1, $2, true, 'Synthetic tenant') RETURNING id::text`, [orgId, userId])).rows[0].id;
  const s: Session = { userId, sessionId: await sessionRow(userId), email: "", name: "Synthetic", kind: "tenant", role: null, orgId, liveOrgId: orgId, environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null, consent };
  return { s, contact, userId };
}
let seq = 0;
async function makeLease(o: Org, parties: Tenant[], amount = 1_850_000) {
  const unit = (await query<{ id: string }>(`INSERT INTO units (org_id, property_id, label, rental_mode) VALUES ($1, $2, $3, 'by_room') RETURNING id::text`, [o.orgId, o.property, `F${seq++}`])).rows[0].id;
  const room = (await query<{ id: string }>(`INSERT INTO rooms (org_id, unit_id, label) VALUES ($1, $2, 'A') RETURNING id::text`, [o.orgId, unit])).rows[0].id;
  const lease = (await query<{ id: string }>(
    `INSERT INTO leases (org_id, property_id, unit_id, target_room_id, status, esign_status, start_date, end_date, currency, rent_amount_minor)
     VALUES ($1, $2, $3, $4, 'active', 'imported', '2020-01-01', '2090-12-31', 'TWD', 0) RETURNING id::text`, [o.orgId, o.property, unit, room])).rows[0].id;
  for (const [i, t] of parties.entries()) await query(`INSERT INTO lease_parties (org_id, lease_id, contact_id, role) VALUES ($1, $2, $3, $4)`, [o.orgId, lease, t.contact, i === 0 ? "primary" : "co_tenant"]);
  const id = (await query<{ id: string }>(`INSERT INTO invoices (org_id, property_id, lease_id, invoice_number, currency, due_date, period_start, status) VALUES ($1, $2, $3, $4, 'TWD', '2090-03-05', '2090-03-01', 'open') RETURNING id::text`,
    [o.orgId, o.property, lease, randomUUID()])).rows[0].id;
  await query(`INSERT INTO invoice_lines (org_id, invoice_id, line_no, charge_type, description, unit_amount_minor, amount_minor) VALUES ($1, $2, 1, 'rent', 'Synthetic rent', $3, $4)`, [o.orgId, id, amount, amount]);
  return { lease, invoice: id, o };
}
type L = Awaited<ReturnType<typeof makeLease>>;
let minute = 0;
async function report(l: L, t: Tenant, amount: number, status: "submitted" | "rejected" | "confirmed" = "submitted", last5: string | null = null, paidOn = "2090-01-10") {
  return (await query<{ id: string }>(
    `INSERT INTO payments (org_id, property_id, lease_id, payer_contact_id, currency, amount_minor, paid_on, method, status, source, submitted_by, submitted_at, rejected_reason, payer_account_last5, confirmed_by, confirmed_at)
     VALUES ($1, $2, $3, $4, 'TWD', $5, $6, 'bank_transfer', $7::payment_status, 'tenant_portal', $8, $9::timestamptz, $10, $11,
       CASE WHEN $7 = 'confirmed' THEN $8::uuid END, CASE WHEN $7 = 'confirmed' THEN now() END) RETURNING id::text`,
    [l.o.orgId, l.o.property, l.lease, t.contact, amount, paidOn, status, t.userId, new Date(Date.UTC(2090, 0, 10, 0, minute++)).toISOString(), status === "rejected" ? "Synthetic reason" : null, last5])).rows[0].id;
}
async function pay(t: Tenant, lease: string) {
  const r = await tenantPayRead(t.s, lease);
  assert.equal(r.state, "ready", `pay read ${r.state}`);
  if (r.state !== "ready") throw new Error("no pay facts");
  return { ...r.pay, leasePendingMinor: r.facts.pendingMinor };
}
const taipeiToday = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Taipei", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());

test("TEN-53-AC4 / AC1: lease-wide waiting total; own last 末五碼 only; the property's date", async () => {
  const o = await makeOrg();
  const alice = await makeTenant(o.orgId), bob = await makeTenant(o.orgId), stranger = await makeTenant(o.orgId);
  const shared = await makeLease(o, [alice, bob]);
  const other = await makeLease(o, [stranger]);
  // Spec-Change (B-117, TEN-53-AC8 / Round 10 batch 2 Q36–Q38): the v3 pay facts also carry the caller's own waiting reports,
  // and each billing month's state; PR-061 a: and the latest refused report's reason (the TEN-51 redo line, read without
  // paging the history).
  const empty = await pay(alice, shared.lease);
  assert.deepEqual(empty, { leasePendingMinor: 0, lastLast5: null, today: taipeiToday(), months: [], olderMonths: false,
    ownPending: [], billMonths: empty.billMonths, redoReason: null }, "nothing stored: no prefill");
  await report(shared, alice, 1_000_000, "submitted", "11111");
  await report(shared, alice, 100, "rejected", "22222");
  await report(shared, alice, 50, "submitted", null);
  await report(shared, bob, 500_000, "submitted", "99999");
  await report(other, stranger, 1_850_000, "submitted", "77777");
  // the B-087 predicate: every waiting tenant report on this lease (a co-tenant's included), never a refused one or another lease's
  assert.equal((await pay(alice, shared.lease)).leasePendingMinor, 1_500_050);
  assert.equal((await pay(bob, shared.lease)).leasePendingMinor, 1_500_050);
  assert.equal((await pay(stranger, other.lease)).leasePendingMinor, 1_850_000);
  // the newest stored 末五碼 the caller typed (a refused report counts as "typed"); a co-tenant's never
  assert.equal((await pay(alice, shared.lease)).lastLast5, "22222");
  assert.equal((await pay(bob, shared.lease)).lastLast5, "99999");
  // the shared reader is unchanged: it never returns pay facts
  const plain = await tenantPaymentHistory(alice.s, shared.lease, { view: "current", turn: true });
  assert.equal(plain.state === "ready" && ("pay" in plain || "home" in plain), false);
});

test("TEN-52 / TEN-53 isolation: two tenants, two orgs; a tenant reads only their own lease and org; a co-tenant's 末五碼 never leaks", async () => {
  const o1 = await makeOrg({ v3: true }), o2 = await makeOrg({ v3: true });
  const alice = await makeTenant(o1.orgId), bob = await makeTenant(o1.orgId), stranger = await makeTenant(o1.orgId);
  const shared = await makeLease(o1, [alice, bob]), theirs = await makeLease(o1, [stranger]);
  // alice also rents in a second org (same person, another org's contact and lease)
  const aliceThere = await makeTenant(o2.orgId, alice.userId), carol = await makeTenant(o2.orgId);
  const there = await makeLease(o2, [aliceThere, carol]);
  await report(shared, bob, 1_000, "submitted", "99999", "2090-01-03");
  await report(theirs, stranger, 2_000, "confirmed", "77777", "2090-01-04");
  await report(there, carol, 3_000, "confirmed", "55555", "2090-01-05");
  await report(there, aliceThere, 4_000, "submitted", "44444", "2090-01-06");
  // alice on the shared lease: bob's waiting report counts lease-wide (B-087), but bob's 末五碼 and his months are not hers
  const mine = await pay(alice, shared.lease);
  assert.deepEqual([mine.leasePendingMinor, mine.lastLast5, mine.months.length], [1_000, null, 0]);
  const v = await tenantPayView(alice.s, shared.lease);
  assert.deepEqual(v.state === "ready" && [v.lastLast5, v.history.length, v.pay.pendingMinor], [null, 0, 1_000]);
  assert.equal((await pay(bob, shared.lease)).lastLast5, "99999");
  // another tenant's lease in the same org, and a lease in the other org through this org's session: nothing
  assert.equal((await tenantPayRead(alice.s, theirs.lease)).state, "unavailable");
  assert.equal((await tenantPayView(alice.s, theirs.lease)).state, "error");
  assert.equal((await tenantPayRead(alice.s, there.lease)).state, "unavailable");
  // the session in the other org reads only that org's lease, and only alice's own 末五碼 there (never carol's)
  const elsewhere = { ...aliceThere.s, sessionId: alice.s.sessionId };
  assert.equal((await tenantPayRead(elsewhere, shared.lease)).state, "unavailable");
  const second = await pay({ ...aliceThere, s: elsewhere }, there.lease);
  assert.deepEqual([second.leasePendingMinor, second.lastLast5, second.months.map(m => [m.month, m.countedMinor])], [4_000, "44444", [["2090-03", 4_000]]],
    "Spec-Change (TEN-52-AC3, H10): under the month of the bill it is for, not the month of the transfer");
  assert.equal((await pay(carol, there.lease)).lastLast5, "55555");
  // a staff session or a foreign session id reads nothing
  assert.equal((await tenantPayRead({ ...alice.s, kind: "staff" } as Session, shared.lease)).state, "unavailable");
  assert.equal((await tenantPayRead({ ...alice.s, sessionId: bob.s.sessionId }, shared.lease)).state, "unavailable");
});

test("TEN-53-AC4: the page's rest is exactly what the server's B-087 guard accepts, through the existing recordPayment", async () => {
  const o = await makeOrg({ v3: true });
  const alice = await makeTenant(o.orgId), bob = await makeTenant(o.orgId);
  const l = await makeLease(o, [alice, bob]);
  await report(l, bob, 1_500_000, "submitted", "99999");
  const view = await tenantPayView(alice.s, l.lease);
  assert.equal(view.state, "ready");
  if (view.state !== "ready") return;
  assert.deepEqual([view.pay.restMinor, view.pay.canReport, view.pay.waiting], [350_000, true, { pendingMinor: 1_500_000, restMinor: 350_000 }]);
  assert.deepEqual(view.account, { kind: "none" }, "no payee account set: 「管理方還沒提供匯款帳戶」");
  // one dollar over the rest: refused by the server (「金額超過尚未回報的部分」), nothing written
  const before = (await query(`SELECT count(*)::int n FROM payments WHERE lease_id = $1`, [l.lease])).rows[0];
  await assert.rejects(recordPayment(alice.s, { leaseId: l.lease, amountMajor: 3_501, paidOn: view.today, last5: "54321", reference: "" }), (e: unknown) => (e as { key?: string }).key === "errors.amountOverUnreported");
  assert.deepEqual((await query(`SELECT count(*)::int n FROM payments WHERE lease_id = $1`, [l.lease])).rows[0], before);
  // exactly the rest: saved as a waiting report with the typed 末五碼 and 備註
  const saved = await recordPayment(alice.s, { leaseId: l.lease, amountMajor: 3_500, paidOn: view.today, last5: "54321", reference: "分兩次匯" });
  assert.equal(saved.status, "submitted");
  const row = (await query<{ amount: string; last5: string; reference: string; status: string; paid_on: string }>(`SELECT amount_minor::text amount, payer_account_last5 last5, reference, status::text, paid_on::text FROM payments WHERE id = $1`, [saved.paymentId])).rows[0];
  assert.deepEqual(row, { amount: "350000", last5: "54321", reference: "分兩次匯", status: "submitted", paid_on: view.today });
  // all reported now: no 「回報已繳」, only the waiting line; the next form would prefill the 末五碼 just used
  const after = await tenantPayView(alice.s, l.lease);
  assert.equal(after.state === "ready" && after.pay.canReport, false);
  assert.deepEqual(after.state === "ready" && after.pay.waiting, { pendingMinor: 1_850_000, restMinor: 0 });
  assert.equal(after.state === "ready" && after.lastLast5, "54321");
  await assert.rejects(recordPayment(alice.s, { leaseId: l.lease, amountMajor: 1, paidOn: view.today, last5: "54321", reference: "" }), (e: unknown) => (e as { key?: string }).key === "errors.amountOverUnreported");
});

test("TEN-52-AC3: 「之前的繳款」 lists the tenant's own reports; a roommate's that no bill counts is not listed", async () => {
  const o = await makeOrg();
  const alice = await makeTenant(o.orgId), bob = await makeTenant(o.orgId);
  const l = await makeLease(o, [alice, bob]);
  await report(l, alice, 1_850_000, "confirmed", "11111", "2090-01-04");
  await report(l, alice, 1_850_000, "rejected", "11111", "2090-02-04");
  await report(l, bob, 1_850_000, "confirmed", "99999", "2090-02-05");
  const view = await tenantPayView(alice.s, l.lease);
  assert.deepEqual(view.state === "ready" && view.history.map(h => [h.month, h.status, h.amountMinor, h.reason]), [
    ["2090-02", "rejected", 1_850_000, "Synthetic reason"], ["2090-01", "confirmed", 1_850_000, null],
  ], "a co-tenant's report is not listed as the caller's");
});

test("TEN-52-AC3: month totals cover every listed payment (more than one 50-report page); the newest 12 months are listed", async () => {
  const o = await makeOrg();
  const alice = await makeTenant(o.orgId), bob = await makeTenant(o.orgId);
  const l = await makeLease(o, [alice, bob]);
  // 12 older months, one report each (2089-01 … 2089-12), then February 2090 with 15 reports, then March 2090 with 45.
  for (let m = 1; m <= 12; m++) await report(l, alice, 10_000 + m, "confirmed", null, `2089-${String(m).padStart(2, "0")}-15`);
  for (let i = 0; i < 15; i++) await report(l, alice, 100_000, i === 0 ? "rejected" : "confirmed", null, `2090-02-${String(i + 1).padStart(2, "0")}`);
  for (let i = 0; i < 45; i++) await report(l, alice, 20_000, i % 2 ? "submitted" : "confirmed", null, `2090-03-${String((i % 28) + 1).padStart(2, "0")}`);
  await report(l, bob, 999_999, "confirmed", null, "2090-02-20");
  // the old source: the 50 newest reports split February (only 5 of its 15 are on that page)
  const page = await tenantPaymentHistory(alice.s, l.lease, { view: "current" });
  assert.equal(page.state === "ready" && page.reports.length, 50);
  assert.equal(page.state === "ready" && page.reports.filter(r => r.current.paidOn.startsWith("2090-02")).length, 5);
  const view = await tenantPayView(alice.s, l.lease);
  assert.equal(view.state, "ready");
  if (view.state !== "ready") return;
  assert.equal(view.history.length, 12, "the newest 12 months");
  assert.deepEqual(view.history.slice(0, 3).map(h => [h.month, h.status, h.amountMinor, h.count, h.reports.length]), [
    ["2090-03", "submitted", 45 * 20_000, 45, 20], ["2090-02", "confirmed", 14 * 100_000, 15, 15], ["2089-12", "confirmed", 10_012, 1, 1],
  ], "complete totals for the split month; a co-tenant's report never counts");
  assert.equal(view.history[11].month, "2089-03");
  assert.equal(view.olderMonths, true, "2089-01 and 2089-02 exist beyond the list");
  assert.deepEqual(view.history[1].reports.slice(0, 2).map(r => r.paidOn), ["2090-02-15", "2090-02-14"], "a line's reports, newest 匯款日期 first");
  // bob sees only his own month
  const theirs = await tenantPayView(bob.s, l.lease);
  assert.deepEqual(theirs.state === "ready" && theirs.history.map(h => [h.month, h.amountMinor]), [["2090-02", 999_999]]);
  assert.equal(theirs.state === "ready" && theirs.olderMonths, false);
});

test("TEN-52: with tenant_payment_history off the view is 'off' (the existing body renders)", async () => {
  const o = await makeOrg({ history: false });
  const t = await makeTenant(o.orgId);
  const l = await makeLease(o, [t]);
  assert.equal((await tenantPayView(t.s, l.lease)).state, "off");
});

test("TEN-52: the v3 reader writes nothing (read-only transaction, no audit row)", async () => {
  const o = await makeOrg({ v3: true });
  const t = await makeTenant(o.orgId);
  const l = await makeLease(o, [t]);
  await report(l, t, 1_000, "submitted", "12345");
  const count = async () => (await query<{ n: number }>(`SELECT (SELECT count(*) FROM audit_log WHERE org_id = $1)::int + (SELECT count(*) FROM payments WHERE org_id = $1)::int n`, [o.orgId])).rows[0].n;
  const before = await count();
  assert.equal((await tenantPayRead(t.s, l.lease)).state, "ready");
  assert.equal(await count(), before);
});

// ---------- PR-043: the shared reader runs origin/main's exact statements for the brand_v3 OFF /t/pay calls ----------
const BASE = "a0aa278e3e92732b066fdbd74bd8f7430d76df0b"; // origin/main before B-090 (the slice 1 parity base)
function historyFrom(source: string, log: unknown[][]) {
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const spy = (c: { query: (...a: unknown[]) => unknown }) => new Proxy(c, { get(target, key, receiver) {
    if (key !== "query") return Reflect.get(target, key, receiver);
    return (sql: unknown, params?: unknown) => { log.push([sql, params ?? null]); return target.query(sql, params); };
  } });
  const mocks: Record<string, unknown> = {
    "@/server/b017-custom-role-governance": governance, "./consent": consentModule, "./errors": errors, "./money": money, "./pay-note": payNote,
    "./repair-rules": repairRules, "./tenant-payment-history-rules": historyRules, "./tenant-monthly-due-rules": monthlyDue, "./tenant-lease-due": leaseDue, "./same-payment-reader": samePayments,
    "./db": { ...db, tx: (userId: string, fn: (c: never) => Promise<unknown>, ...rest: unknown[]) => (db.tx as (...a: unknown[]) => Promise<unknown>)(userId, (c: never) => fn(spy(c) as never), ...rest) },
  };
  const exports: Record<string, unknown> = {};
  new Function("require", "exports", code)((name: string) => { if (name in mocks) return mocks[name]; throw new Error(`Unmocked dependency: ${name}`); }, exports);
  return exports.tenantPaymentHistory as typeof tenantPaymentHistory;
}

test("PR-043 / OQ-107: on a real database the /t/pay flag-OFF calls to the shared reader issue origin/main's statements and results", async () => {
  const before = withF20TenantHistory(execFileSync("git", ["show", `${BASE}:src/server/tenant-payment-history.ts`], { encoding: "utf8" }));
  const now = readFileSync("src/server/tenant-payment-history.ts", "utf8");
  const o = await makeOrg(), gateOff = await makeOrg({ history: false });
  const alice = await makeTenant(o.orgId), bob = await makeTenant(o.orgId), carol = await makeTenant(gateOff.orgId);
  const l = await makeLease(o, [alice, bob]);
  const ids: string[] = [];
  for (let i = 0; i < 52; i++) ids.push(await report(l, alice, 1_000 + i, i % 3 === 0 ? "rejected" : i % 3 === 1 ? "confirmed" : "submitted", "11111", `2090-${String((i % 12) + 1).padStart(2, "0")}-10`));
  await report(l, bob, 500, "submitted", "99999");
  const off = await makeLease(gateOff, [carol]);
  // exactly what the OFF page passes: { view, cursor, reportId }, with a repeated query parameter arriving as "!"
  const runs: [Tenant, string, Parameters<typeof tenantPaymentHistory>[2]][] = [
    [alice, l.lease, { view: "current" }], [bob, l.lease, { view: "current" }],
    [alice, l.lease, { view: "current", cursor: ids[10], reportId: undefined }], [alice, l.lease, { view: "current", cursor: undefined, reportId: ids[51] }],
    [alice, l.lease, { view: "current", cursor: "!", reportId: undefined }], [alice, l.lease, { view: "current", cursor: undefined, reportId: "!" }],
    [bob, l.lease, { view: "current", cursor: undefined, reportId: ids[0] }], [carol, off.lease, { view: "current" }],
  ];
  for (const [t, lease, options] of runs) {
    const baseLog: unknown[][] = [], headLog: unknown[][] = [];
    const baseResult = await historyFrom(before, baseLog)(t.s, lease, { ...options });
    const headResult = await historyFrom(now, headLog)(t.s, lease, { ...options });
    const label = JSON.stringify(options);
    assert.deepEqual(headLog, baseLog, label);
    assert.deepEqual(headResult, baseResult, label);
    for (const [sql] of headLog) assert.doesNotMatch(String(sql), /period_start::text period_start|payer_account_last5|to_char\(p\.paid_on,'YYYY-MM'\)/, `${label}: no v3 read on the shared path`);
  }
  const page = await tenantPaymentHistory(alice.s, l.lease, { view: "current" });
  assert.equal(page.state === "ready" && page.nextCursor !== null, true, "the scenario exercised a second page");
});
