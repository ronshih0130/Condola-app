// MGT-233-AC4: 今天 and the bill preview give the same number of leases without a bill, for one company with every kind of lease, on both ways
// 今天 is read. A cloned disposable database, synthetic data only.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { mock } from "node:test";
import { Client } from "pg";
import { MonthNote } from "../components/v3/m/money/month-note";
import { decisionSession } from "./b062-owner-payments.test.fixture";
import { enableFullBillForTest } from "./fixtures/j32-full-bill";
import { USERS } from "./ids";
import { readMoneyPage } from "./money-page";
import { readFullBillPreview } from "./j32-full-bill-preview";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import { inRequest } from "./test-request-cache";
import { readTodayPage } from "./today-page-load";
import { readTodayMonthlyTurn } from "./today-v3";
import type { Session } from "./types";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const ORG = randomUUID(), OTHER = randomUUID(), EMPTY = randomUUID(), ORGS = [ORG, OTHER, EMPTY];
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined, db: Client;
let days: { month: string; first: string; last: string; before: string; next: string };
const q = async <T extends object = { id: string }>(sql: string, values: unknown[] = []) => (await db.query(sql, values)).rows as T[];
const flag = async (key: string, on: boolean) => {
  await q("INSERT INTO platform_settings(key,value) VALUES($1,jsonb_build_object('enabled',true,'allowed_org_ids',to_jsonb($2::text[]))) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value", [key, ORGS]);
  await q("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object($2::text,$3::boolean) WHERE id=ANY($1::uuid[])", [ORGS, key, on]);
};

test.before(async () => {
  clone = await cloneTestDatabase(); db = new Client({ connectionString: clone.url }); await db.connect();
  for (const id of ORGS) {
    await q("INSERT INTO organizations(id,name,country_code,default_currency,timezone,environment) VALUES($1,'Synthetic','TW','TWD','Asia/Taipei','live')", [id]);
    await q("INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,'admin','active'),($1,$3,'manager','active'),($1,$4,'accountant','active')", [id, USERS.admin, USERS.manager, USERS.accountant]);
  }
  for (const key of ["brand_v2", "brand_v3", "today_home", "today_dash", "lease_end_invoices", "billing_previews"]) await flag(key, true);
  await enableFullBillForTest(db, ORG, [OTHER, EMPTY]);
  days = (await q<typeof days>(`SELECT to_char(d,'YYYY-MM') AS month, d::text AS first, (d+interval '1 month - 1 day')::date::text AS last,
    (d-1)::text AS before, (d+interval '1 month')::date::text AS next FROM (SELECT date_trunc('month',(now() AT TIME ZONE 'Asia/Taipei')::date)::date AS d) t`))[0];
});
test.after(async () => { try { await db?.end(); } finally { await clone?.cleanup(); } });

type Lease = { id: string; property: string; contact: string | null };
/** `after`: the next lease of that lease's home. */
async function lease(extra: { after?: Lease; end?: string; org?: string; start?: string; status?: string; rent?: number; frequency?: string; currency?: string; payer?: boolean; deposit?: number; imported?: string } = {}): Promise<Lease> {
  const org = extra.org ?? ORG, currency = extra.currency ?? "TWD";
  const property = extra.after?.property ?? (await q("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,$2,'TW',$3,'Asia/Taipei') RETURNING id::text", [org, `Synthetic ${randomUUID().slice(0, 8)}`, currency]))[0].id;
  const unit = extra.after ? (await q("SELECT unit_id::text AS id FROM leases WHERE id=$1", [extra.after.id]))[0].id : (await q("INSERT INTO units(org_id,property_id,label,rental_mode) VALUES($1,$2,'3F','whole_unit') RETURNING id::text", [org, property]))[0].id;
  const id = (await q(`INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,end_date,currency,rent_amount_minor,rent_frequency,deposit_amount_minor,created_at)
    VALUES($1,$2,$3,$3,$4,'imported',$5,$11,$6,$7,$8,$9,$10) RETURNING id::text`, [org, property, unit, extra.status ?? "active", extra.start ?? "2025-01-01", currency, extra.rent ?? 1_200_000, extra.frequency ?? "monthly", extra.deposit ?? 0, extra.imported ?? "2025-01-01T00:00:00+08:00", extra.end ?? "2099-12-31"]))[0].id;
  if (extra.payer === false) return { id, property, contact: null };
  const contact = (await q("INSERT INTO contacts(org_id,display_name,is_tenant) VALUES($1,'Synthetic tenant',true) RETURNING id::text", [org]))[0].id;
  await q("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [org, id, contact]);
  return { id, property, contact };
}
async function bill(of: Lease, extra: { org?: string; charge?: string; month?: string; status?: string; until?: string } = {}) {
  const org = extra.org ?? ORG, first = extra.month ?? days.first, charge = extra.charge ?? "rent";
  const id = (await q(`INSERT INTO invoices(org_id,property_id,lease_id,invoice_number,currency,due_date,period_start,period_end,status) VALUES($1,$2,$3,$4,'TWD',$5::date,$5::date,($5::date+interval '1 month - 1 day')::date,'open') RETURNING id::text`,
    [org, of.property, of.id, `T-${randomUUID().slice(0, 12)}`, first]))[0].id;
  await q(`INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor,service_period)
    VALUES($1,$2,1,$3::charge_type,'Synthetic',1200000,1200000,CASE WHEN $3='rent' THEN daterange($4::date,coalesce($5::date,($4::date+interval '1 month')::date),'[)') END)`, [org, id, charge, first, extra.until ?? null]);
  // The real stop rows and the bill's status in one transaction: the guard on bills admits it. No guard is bypassed.
  if (extra.status) { const request = randomUUID(), kind = extra.status; await db.query("BEGIN");
    await q(`INSERT INTO app.b124_stop_commands(org_id,actor_id,request_id,lease_id,bill_month,kind,reason_digest,invoice_ids,outcome) VALUES($1,$2,$3,$4,$5,$6,$7,ARRAY[$8::uuid],'stopped')`, [org, USERS.admin, request, of.id, first, kind, "a".repeat(64), id]);
    await q(`INSERT INTO app.b124_invoice_stops(org_id,lease_id,invoice_id,bill_month,actor_id,request_id,kind,reason,amount_minor,currency,tx_id) VALUES($1,$2,$3,$4,$5,$6,$7,'Synthetic',1200000,'TWD',txid_current())`, [org, of.id, id, first, USERS.admin, request, kind]);
    await q("UPDATE invoices SET status=$2::invoice_status, voided_at=CASE WHEN $2='void' THEN clock_timestamp() END, void_reason=CASE WHEN $2='void' THEN 'b124:stopped' END WHERE id=$1", [id, kind]); await db.query("COMMIT"); }
  return id;
}
async function notice(of: Lease, on: string) {
  await db.query("BEGIN");
  await q("INSERT INTO app.lease_move_out_notices(org_id,lease_id,current_revision) VALUES($1,$2,1)", [ORG, of.id]);
  await q(`INSERT INTO app.lease_move_out_notice_versions(org_id,lease_id,revision,status,planned_move_out_on,source,giver_contact_id,giver_side,giver_party_key,notice_on,recorder_user_id)
    VALUES($1,$2,1,'active',$3,'tenant_app',$4,'tenant','tenant',$3::date-30,$5)`, [ORG, of.id, on, of.contact, USERS.tenant]);
  await db.query("COMMIT");
}
const session = (org = ORG, user: "admin" | "manager" | "accountant" = "admin") => decisionSession(db, USERS[user], "staff", user, org);
/** What 今天 says, asked both ways; the two must agree. */
async function today(as: Session) {
  const page = (await inRequest(() => readTodayPage(as))).monthly, alone = await inRequest(() => readTodayMonthlyTurn(as));
  assert.ok(page && alone.state === "ready"); assert.deepEqual(alone.data.counts, page.counts, "both ways of reading 今天");
  assert.deepEqual(alone.data.noBills, page.noBills);
  return page;
}
/** The preview makes no further bill beside one that covers a part of the month (`coverage_conflict`), so the lease has its bill. */
const PART = "a rent bill for part of the month";
const LEFT_OUT = ["next_lease_room", "next_lease_unit", "voided_month", "unsupported_frequency", "unsupported_currency", "zero_rent"], OVER = ["moved out last month", "announced for last month"];

test("one company with every kind of lease: 今天 counts what the preview would still bill or asks to put right", async () => {
  const kinds: Record<string, { counts: boolean; make: () => Promise<Lease> }> = {
    "no bill yet": { counts: true, make: () => lease() },
    "starts on the month's last day": { counts: true, make: () => lease({ start: days.last }) },
    "starts next month": { counts: false, make: () => lease({ start: days.next }) },
    "waits for signatures": { counts: false, make: () => lease({ status: "pending_signature" }) },
    "moved out last month": { counts: false, make: async () => { const l = await lease(); await q("UPDATE leases SET status='ended',moved_out_on=$2 WHERE id=$1", [l.id, days.before]); return l; } },
    "announced for last month": { counts: false, make: async () => { const l = await lease(); await notice(l, days.before); return l; } },
    "moves out this month": { counts: true, make: async () => { const l = await lease(); await notice(l, days.last); return l; } },
    "billed": { counts: false, make: async () => { const l = await lease(); await bill(l); return l; } },
    "voided": { counts: false, make: async () => { const l = await lease(); await bill(l, { status: "void" }); return l; } },
    "written off": { counts: false, make: async () => { const l = await lease(); await bill(l, { status: "written_off" }); return l; } },
    "billed last month only": { counts: true, make: async () => { const l = await lease(); await bill(l, { month: `${days.before.slice(0, 7)}-01` }); return l; } },
    "a bill for electricity only": { counts: true, make: async () => { const l = await lease(); await bill(l, { charge: "utility" }); return l; } },
    [PART]: { counts: false, make: async () => { const l = await lease(); await bill(l, { until: `${days.month}-11` }); return l; } },
    "paid every three months": { counts: false, make: () => lease({ frequency: "quarterly" }) },
    "rent 0": { counts: false, make: () => lease({ rent: 0 }) },
    "in another currency": { counts: false, make: () => lease({ currency: "USD" }) },
    "imported this month": { counts: false, make: () => lease({ imported: `${days.first}T00:00:00+08:00` }) },
    "imported on the last evening before": { counts: true, make: () => lease({ imported: `${days.before}T23:59:59+08:00` }) },
    // MGT-169 item 9. The next lease asks for no rent here, so only the first one can count.
    "over, and the next lease has started": { counts: false, make: async () => { const l = await lease({ end: days.before }); await lease({ after: l, start: days.last, rent: 0 }); return l; } },
    "over, and nobody came after": { counts: true, make: () => lease({ end: days.before }) },
    "over, and the next lease starts next month": { counts: true, make: async () => { const l = await lease({ end: days.before }); await lease({ after: l, start: days.next, rent: 0 }); return l; } },
    "over, and the next lease waits for signatures": { counts: true, make: async () => { const l = await lease({ end: days.before }); await lease({ after: l, start: days.first, rent: 0, status: "pending_signature" }); return l; } },
    "ends this month, and the next lease has started": { counts: true, make: async () => { const l = await lease({ end: days.first }); await lease({ after: l, start: days.last, rent: 0 }); return l; } },
    "over, moves out this month, and the next lease has started": { counts: true, make: async () => { const l = await lease({ end: days.before }); await notice(l, days.last); await lease({ after: l, start: days.last, rent: 0 }); return l; } },
    "nobody to bill": { counts: true, make: () => lease({ payer: false }) },
    "rent with cents": { counts: true, make: () => lease({ rent: 1_200_050 }) },
    "deposit still to confirm": { counts: true, make: async () => { const l = await lease({ deposit: 2_400_000 });
      assert.equal((await q<{ hold: string }>("SELECT deposit_hold AS hold FROM leases WHERE id=$1", [l.id]))[0].hold, "pending"); return l; } },
  };
  const made = new Map<string, string>(), bills = new Map<string, number>([["billed", 1], [PART, 1]]); let want = 0, billed = 0;
  const admin = await session();
  for (const [name, kind] of Object.entries(kinds)) {
    assert.ok(!(kind.counts && bills.has(name)), "no lease stands in both numbers");
    made.set((await kind.make()).id, name); want += Number(kind.counts); billed += bills.get(name) ?? 0;
    assert.deepEqual((await today(admin)).counts, { billed, missing: want }, name);
  }
  const preview = await inRequest(() => readFullBillPreview(admin, days.month)); assert.ok(preview.state === "ready", preview.state);
  const part = preview.rows.filter(row => made.get(row.leaseId) === PART);
  assert.deepEqual(part.map(row => [row.state === "generated", row.state === "ready", row.reason]), [[false, false, "coverage_conflict"]], "the preview offers no further bill");
  const toBill = preview.rows.filter(row => row.state !== "generated" && !part.includes(row) && !LEFT_OUT.includes(row.reason ?? "") && ![...OVER, "imported this month"].includes(made.get(row.leaseId) ?? ""));
  assert.deepEqual(toBill.map(row => made.get(row.leaseId)).sort(), Object.entries(kinds).filter(([, kind]) => kind.counts).map(([name]) => name).sort(), "the preview's own rows");
  assert.deepEqual((await today(admin)).counts, { billed: preview.rows.filter(row => row.state === "generated" && !OVER.includes(made.get(row.leaseId) ?? "")).length + part.length, missing: toBill.length });
  assert.deepEqual((await today(admin)).noBills, { preview: true, counts: { billed, missing: want } });
  assert.deepEqual((await today(await session(ORG, "manager"))).noBills, { preview: false, counts: { billed, missing: want } }, "the manager reads it without the link");
  for (const on of [false, true]) { await flag("lease_end_invoices", on); assert.deepEqual((await today(admin)).counts, { billed, missing: want }, `lease_end_invoices ${on}`); }
  await flag("billing_previews", false); assert.equal((await today(admin)).noBills, undefined); await flag("billing_previews", true);
});
test("another company's leases never count; two bills for one lease count once; all billed says nothing", async () => {
  const admin = await session(OTHER); const one = await lease({ org: OTHER }), two = await lease({ org: OTHER });
  assert.deepEqual((await today(admin)).counts, { billed: 0, missing: 2 }); assert.deepEqual((await today(admin)).noBills, { preview: true }, "no bill at all: the older sentence");
  await bill(one, { org: OTHER }); await bill(one, { org: OTHER, charge: "utility" });
  assert.deepEqual((await today(admin)).noBills, { preview: true, counts: { billed: 1, missing: 1 } });
  await bill(two, { org: OTHER }); const done = await today(admin);
  assert.deepEqual([done.counts, done.noBills], [{ billed: 2, missing: 0 }, undefined]);
  assert.deepEqual((await today(await session(EMPTY))).counts, { billed: 0, missing: 0 });
});
test("60 older leases and 10 imported this month, one bill missing in each group: 1 is missing, for 管理員 and 會計; from the next month the imported ones count too", async () => {
  const admin = await session(EMPTY), accountant = await session(EMPTY, "accountant");
  await lease({ org: EMPTY, imported: `${days.first}T00:00:00+08:00` });
  assert.equal((await today(admin)).noBills, undefined, "only imported this month and no bill at all: neither sentence");
  for (let n = 0; n < 9; n++) await bill(await lease({ org: EMPTY, imported: `${days.first}T09:00:00+08:00` }), { org: EMPTY });
  for (let n = 0; n < 59; n++) await bill(await lease({ org: EMPTY }), { org: EMPTY });
  await lease({ org: EMPTY });
  for (const as of [admin, accountant]) assert.deepEqual((await today(as)).noBills, { preview: true, counts: { billed: 68, missing: 1 } }, String(as.role));
  // What the first day of the next month sees: the imported leases are then from the month before.
  await q("UPDATE leases SET created_at=created_at-interval '1 month' WHERE org_id=$1", [EMPTY]);
  for (const as of [admin, accountant]) assert.deepEqual((await today(as)).noBills, { preview: true, counts: { billed: 68, missing: 2 } }, String(as.role));
});
test("the count runs into its limit of one second: 收款 keeps its list and amounts and only the sentence is missing, with one line in the log", async () => {
  const admin = await session(OTHER), show = () => inRequest(async () => {
    const page = await readMoneyPage(admin, { month: days.month, tab: "all" });
    return { bills: page.bills, note: await MonthNote({ session: admin, month: days.month, anyBill: true, instead: null }) };
  });
  await lease({ org: OTHER });
  const healthy = await show();
  assert.ok(healthy.bills.state === "ready" && healthy.bills.counts.all === 2);
  assert.match(JSON.stringify(healthy.note), /"missing":1/);
  const original = Client.prototype.query, lines: string[] = [];
  const slow = mock.method(Client.prototype, "query", function (this: Client, ...args: unknown[]) {
    return Reflect.apply(original, this, String(args[0]).includes("'missing'") ? ["SELECT pg_sleep(60)"] : args);
  } as never), log = mock.method(console, "error", (...line: unknown[]) => { lines.push(JSON.stringify(line)); });
  const started = Date.now();
  try {
    const late = await show();
    assert.deepEqual(late.bills, healthy.bills); assert.doesNotMatch(JSON.stringify(late.note), /missing/);
  } finally { slow.mock.restore(); log.mock.restore(); }
  assert.ok(Date.now() - started < 4_000, `${Date.now() - started} ms`);
  assert.equal(lines.filter(line => line.includes("leases_without_bill")).length, 1);
  assert.doesNotMatch(lines.join(), /Synthetic|1200000/);
});
