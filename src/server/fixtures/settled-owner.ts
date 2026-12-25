// MGT-236: a move-out settlement that is really sent, and the owner's reports that are really issued. Made-up data on a disposable clone.
// Amounts are whole NT$ here; the database has cents.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { OwnerPart } from "../../lib/owner-report-part";
import { receiptAction } from "../b011-receipts";
import { r3moAction } from "../b011-r3mo";
import { query, svc, tx } from "../db";
import { addUnpaidBill, finalizeSettlement } from "../deposit-settlement";
import { generateStatement, recordPayment } from "../domain";
import { ORG_ID, USERS } from "../ids";
import { recordDepositTopup } from "../mf3-deposit-topup";
import { saveOwnerFee } from "../owner-fee";
import { calculateStatement } from "../statement-calculation";
import type { Session } from "../types";

export const staff: Session = { userId: USERS.admin, sessionId: randomUUID(), email: "admin@example.invalid", name: "Synthetic", kind: "staff", role: "admin", orgId: ORG_ID,
  liveOrgId: ORG_ID, environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null };
export const one = async <T extends object>(sql: string, values: unknown[] = []) => (await query<T>(sql, values)).rows[0];
export const insert = async (sql: string, values: unknown[]) => (await query<{ id: string }>(`${sql} RETURNING id::text`, values)).rows[0].id;
export const saved = <T extends { ok: boolean }>(r: T) => { assert.ok(r.ok, JSON.stringify(r)); return r; };
const cents = (amount: number) => String(amount * 100), whole = (minor: unknown) => Number(minor) / 100;

/** `last` is over. `now` is the month in which everything here is sent; the reports of `now`, `next` and `third` are issued one after the other. */
export type Months = { today: string; last: string; now: string; next: string; third: string };
export async function startSettledOwner(): Promise<Months> {
  await query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 day')", [staff.sessionId, staff.userId, randomUUID()]);
  await query(`UPDATE organizations SET feature_flags=feature_flags||'{"brand_v2":true,"brand_v3":true,"b135b_custodian_settings":true}'::jsonb WHERE id=$1`, [ORG_ID]);
  for (const key of ["deposit_settlement", "deposit_settles_bills", "owner_net_ledger", "monthly_report_delivery"]) {
    await query(`INSERT INTO platform_settings(key,value) VALUES($1,jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($2::text))) ON CONFLICT (key) DO UPDATE SET value=excluded.value`, [key, ORG_ID]);
    await query("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object($2::text,true) WHERE id=$1", [ORG_ID, key]);
  }
  // Previews of bills and reports are asked for by the page, not here.
  await query("UPDATE organizations SET feature_flags=feature_flags||'{\"billing_previews\":false}'::jsonb WHERE id=$1", [ORG_ID]);
  await query("DELETE FROM month_closes WHERE org_id=$1", [ORG_ID]);
  const back = (n: number) => `to_char(d+interval '${n} month','YYYY-MM')`;
  return one<Months>(`SELECT to_char(d,'YYYY-MM-DD') AS today, ${back(-1)} AS last, ${back(0)} AS now, to_char(date_trunc('month',d)+interval '1 month','YYYY-MM') AS next,
    to_char(date_trunc('month',d)+interval '2 months','YYYY-MM') AS third FROM (SELECT clock_timestamp() AT TIME ZONE 'Asia/Taipei' AS d) x`);
}

type Fee = { kind: "percent"; percent: string } | { kind: "fixed"; amount: string } | { kind: "none" };
export const TEN: Fee = { kind: "percent", percent: "10" };
export async function newOwner(fee: Fee = TEN) {
  const id = await insert("INSERT INTO contacts(org_id,display_name,is_owner) VALUES($1,'Synthetic owner',true)", [ORG_ID]);
  await setFee(id, fee); return id;
}
export const setFee = async (ownerId: string, fee: Fee, month?: string) => assert.deepEqual(await saveOwnerFee(staff, { ownerId, ...fee, ...month && { month } }), { ok: true });
export const owns = (property: string, owner: string, from = "2020-01-01") =>
  query("INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from) VALUES($1,$2,$3,$4)", [ORG_ID, property, owner, from]);

export type Home = { property: string; unit: string; owner: string; lease: string; tenant: string };
type HomeInput = { /** Agreed, and received unless `received` says less. */ deposit?: number; received?: number; /** null: nobody chose who keeps deposits, and the deposit was recorded before the company used that setting. */ keeper?: "company" | "owner" | null; owner?: string | null; fee?: Fee; property?: string };
export async function settledHome({ deposit = 40000, received = deposit, keeper = "company", owner, fee = TEN, property }: HomeInput = {}): Promise<Home> {
  const place = property ?? await insert("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,$2,'TW','TWD','Asia/Taipei')", [ORG_ID, `Synthetic ${randomUUID().slice(0, 8)}`]);
  const id = owner === undefined ? await newOwner(fee) : owner;
  if (!property) {
    if (keeper) await query("INSERT INTO app.b135_property_custodian_versions(org_id,property_id,custodian,recorded_by,request_id) VALUES($1,$2,$3,$4,$5)", [ORG_ID, place, keeper, USERS.admin, randomUUID()]);
    if (id) await owns(place, id);
  }
  const unit = await insert("INSERT INTO units(org_id,property_id,label,rental_mode) VALUES($1,$2,$3,'whole_unit')", [ORG_ID, place, randomUUID().slice(0, 6)]);
  const lease = await insert(`INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,currency,rent_amount_minor,deposit_amount_minor)
    VALUES($1,$2,$3,$3,'active','imported','2026-01-01','TWD',2000000,$4)`, [ORG_ID, place, unit, cents(deposit)]);
  const tenant = await insert("INSERT INTO contacts(org_id,display_name,is_tenant) VALUES($1,'Synthetic tenant',true)", [ORG_ID]);
  await query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [ORG_ID, lease, tenant]);
  const home = { property: place, unit, owner: id ?? "", lease, tenant };
  // Today nothing is recorded without a keeper. Such a receipt is one from before: the setting was off, and the database stored its default.
  if (received && keeper === null && !property) {
    await custodianSetting(false);
    try { await receiveDeposit(home, received); } finally { await custodianSetting(true); }
  } else if (received) await receiveDeposit(home, received);
  return home;
}
const custodianSetting = (on: boolean) => query("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object('b135b_custodian_settings',$2::boolean) WHERE id=$1", [ORG_ID, on]);
export async function receiveDeposit(x: Home, amount: number) {
  const answer = await receiptAction(staff, async () => ({ action: "record", form: { requestId: randomUUID(), leaseId: x.lease, amountMinor: cents(amount), receivedOn: "2026-01-01" } }));
  assert.equal(answer.status, "saved", JSON.stringify(answer));
}
export type Charge = [type: "rent" | "utility" | "late_fee" | "add_on", amount: number];
export async function bill(x: Home, month: string, ...charges: Charge[]) {
  const id = await insert(`INSERT INTO invoices(org_id,property_id,lease_id,bill_to_contact_id,invoice_number,currency,due_date,period_start,status,source)
    VALUES($1,$2,$3,$4,$5,'TWD',$6::date,$6::date,'open','recurring')`, [ORG_ID, x.property, x.lease, x.tenant, randomUUID(), `${month}-01`]);
  for (const [n, [type, amount]] of charges.entries())
    await query("INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,quantity,unit_amount_minor,amount_minor) VALUES($1,$2,$3,$4::charge_type,$4::text,1,$5::bigint,$5::bigint)", [ORG_ID, id, n + 1, type, cents(amount)]);
  return id;
}
export const leave = (x: Home, day: string) => query("UPDATE leases SET status='ended',moved_out_on=$2::date WHERE id=$1", [x.lease, day]);
/** An ordinary payment of the tenant's bill. */
export const pays = (x: Home, amount: number, paidOn: string) => recordPayment(staff, { leaseId: x.lease, amountMajor: amount, paidOn, last5: "12345", reference: "", requestId: randomUUID() });

export type RawLine = { lineId: string; category: string; amountMinor: string; ownerPart?: string; sourceInvoiceId?: string | null };
export type OpenRent = { ownerId: string; rentMinor: string; netMinor: string };
export type Raw = { settlementId: string; revision: number; draft: { versionNo: number; snapshot: { lines: RawLine[]; totals: { depositMinor: string } } } | null;
  position: { remainingRefundMinor: string; remainingTopupMinor: string } | null;
  ownerReport?: { hasOwner: boolean; keeper?: string; ask?: string | null; parts?: boolean; openRent?: boolean; open: OpenRent[];
    counts: { lineId: string; months: string[]; direct: boolean; waitingMinor: string }[] } };
/** The gateway's own answer: what the page is built from. */
export const raw = (x: Home, who: Pick<typeof staff, "userId" | "sessionId" | "kind"> = staff) => svc(who.userId, async client => {
  await client.query("SELECT set_config('app.active_org_id',$1,true),set_config('app.env','live',true)", [ORG_ID]);
  return (await client.query<{ r: Raw }>("SELECT app.b011_view($1,$1,'live',$2,$3,$4) AS r", [ORG_ID, who.sessionId, who.kind, x.lease])).rows[0].r;
});
/** What is still to be refunded (above 0) or still owed by the tenant (below 0), with everything recorded so far. */
export const left = async (x: Home) => { const p = (await raw(x)).position!; return whole(p.remainingRefundMinor) - whole(p.remainingTopupMinor); };

/** 退租結算 of one lease, step by step, as staff do it. */
export async function settlement(x: Home) {
  const opened = await r3moAction(staff, async () => ({ action: "open", form: { requestId: randomUUID(), leaseId: x.lease } }));
  assert.ok(opened.ok, JSON.stringify(opened));
  const target = async () => { const v = await raw(x); return { leaseId: x.lease, settlementId: v.settlementId, requestId: randomUUID(), expectedRevision: String(v.revision) }; };
  const edit = async (form: object) => r3moAction(staff, async () => ({ action: "edit", form: { ...await target(), ...form } as never }));
  const lines = async () => (await raw(x)).draft!.snapshot.lines;
  const form = async () => {
    const { lines: rows, totals } = (await raw(x)).draft!.snapshot;
    const source = await one<{ n: string }>("SELECT coalesce((SELECT r.source_revision::text FROM app.deposit_receipt_state r WHERE r.org_id=$1 AND r.lease_id=$2),'0') AS n", [ORG_ID, x.lease]);
    return { ...await target(), expectedReceiptSourceRevision: source.n, expectedDepositMinor: totals.depositMinor, expectedTotalDeductionMinor: String(rows.reduce((sum, row) => sum + Number(row.amountMinor), 0)), expectedLineCount: rows.length };
  };
  const send = async () => finalizeSettlement(staff, await form());
  return {
    target, edit, lines, form, send,
    async take(...invoices: string[]) { for (const invoiceId of invoices) saved(await addUnpaidBill(staff, { ...await target(), invoiceId })); },
    /** A line typed by hand; `part` answers 「此筆扣款屬於」. */
    async type(category: string, amount: number, part?: OwnerPart) { saved(await edit({ op: "save_line", category, amountMinor: cents(amount), ...part && { ownerPart: part } })); },
    /** Another amount for a line, or null to take it out. */
    async change(which: string, amount: number | null, part?: OwnerPart) {
      const line = (await lines()).find(row => row.sourceInvoiceId === which || row.category === which); assert.ok(line, which);
      saved(await edit(amount === null ? { op: "remove_line", lineId: line.lineId }
        : { op: "save_line", lineId: line.lineId, category: line.category, amountMinor: cents(amount), ...part && { ownerPart: part } }));
    },
    async correct(work: () => Promise<unknown>) { saved(await edit({ op: "begin_correction" })); await work(); saved(await send()); },
  };
}
/** 「租客應補」: money the tenant paid after the settlement. */
export async function topUp(x: Home, amount: number, receivedOn: string) {
  return saved(await recordDepositTopup(staff, { leaseId: x.lease, settlementId: (await raw(x)).settlementId, requestId: randomUUID(), amountMinor: cents(amount), receivedOn }));
}
export async function refund(x: Home, amount: number, paidOn: string) {
  const form = { leaseId: x.lease, settlementId: (await raw(x)).settlementId, requestId: randomUUID(), amountMinor: cents(amount), paidOn, method: "cash" as const };
  return saved(await r3moAction(staff, async () => ({ action: "refund", form })));
}
/** Everything that has counted for owners so far, by kind, less what was taken back. */
export async function counted(x: Home) {
  const rows = (await query<{ kind: string; sum: string }>("SELECT kind,sum(amount_minor)::text AS sum FROM app.deposit_report_entries WHERE lease_id=$1 AND collector='company' GROUP BY kind HAVING sum(amount_minor)<>0 ORDER BY kind", [x.lease])).rows;
  return Object.fromEntries(rows.map(row => [row.kind, whole(row.sum)]));
}

/** [rent, electricity and other charges, management fee, costs, what the owner gets of this month]. */
export type Figures = [rent: number, other: number, fee: number, costs: number, gets: number];
/** The report as it would be issued now. */
export const report = (owner: string, month: string) => tx(staff.userId, client => calculateStatement(client, ORG_ID, owner, month), { orgId: ORG_ID, environment: "live" });
export async function shows(owner: string, month: string): Promise<Figures> {
  const c = await report(owner, month), figures = [c.rent, c.other, c.fee, c.expenseTotal].map(whole);
  return [figures[0], figures[1], figures[2], figures[3], figures[0] + figures[1] - figures[2] - figures[3]];
}
/** Issues the report and reads back what is stored. */
export async function issue(owner: string, month: string): Promise<Figures> {
  const { statementId } = await generateStatement(staff, { ownerContactId: owner, month });
  return stored(statementId);
}
export async function stored(statement: string): Promise<Figures> {
  const r = await one<{ rent: string; other: string; fee: string; costs: string }>(`SELECT rent_received_minor::text AS rent,other_income_minor::text AS other,management_fee_minor::text AS fee,
    expenses_minor::text AS costs FROM owner_statements WHERE id=$1`, [statement]);
  return [whole(r.rent), whole(r.other), whole(r.fee), whole(r.costs), whole(r.rent) + whole(r.other) - whole(r.fee) - whole(r.costs)];
}
