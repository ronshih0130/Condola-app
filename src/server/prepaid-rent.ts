import { createHash } from "node:crypto";
import type { Client } from "pg";
import { stableStringify } from "@/idempotency";
import { displaySampleName } from "@/sample-name";
import type { Locale } from "../i18n";
import { parseRecordMethod, recordDigestPayload, type RecordMethod } from "./b078-record-method";
import { asService } from "./b109b-run-split";
import { assertCustomAuthorityOn, guardEffectiveSession, withEffectiveAuthority, withEffectiveReadAuthority } from "./b017-custom-role-governance";
import { maybe, one, tx } from "./db";
import { recordStaffPaymentOn } from "./domain";
import { FlowError, logServerError, sqlStateForLog } from "./errors";
import { fullBillRequestId } from "./j32-full-bill-generate";
import type { ExcludedItem } from "./j32-full-bill-view";
import { scheduleLineSend } from "./line/send-now";
import { toMinor } from "./money";
import { lockLeaseReports, waitingReportsOn } from "./one-transfer";
import { requireOrgScope } from "./org-guard";
import { lockOwnerMonths } from "./owner-open-month";
import { companyDaySql } from "./paid-date";
import { ALLOCATION_BILLS_SQL } from "./payment-allocation";
import { lockPaymentResultContext } from "./payment-result-events";
import { can } from "./perms";
import { mayPrepay, prepaidSwitchesOn } from "./prepaid-rent-access";
import { planMonths } from "./prepaid-rent-plan";
import { firstNewMonth, lastWholeMonth, monthInBetween, monthsToChoose, newBills, restsOf, splitPayment, totalOf, undoneState, voidedToName,
  type NewBill, type OpenBill, type PlannedMonth, type Split } from "./prepaid-rent-rules";
import { questionOn, type RecordingQuestion } from "./recording-question";
import { isUuid } from "./repair-rules";
import type { Session } from "./types";

/**
 * MGT-245 「記錄預繳租金」: the missing bills and the payment in one database transaction, or nothing. The bills come from the
 * writer behind 「帳單預覽」 (app.j32_full_bill_issue), the payment from the one behind 「記錄收到的錢」 (recordStaffPaymentOn).
 * 「下一步」 does the same work and takes all of it back, so every amount, refusal and question is the one of saving itself.
 */
/** A month that can't be billed. item: the part 「帳單預覽」 wants checked first. */
export type PrepaidBlocked = { month: string; reason: string; item?: ExcludedItem };
export type PrepaidLease = { leaseId: string; tenant: string; spaceLabel: string; propertyName: string };
export type PrepaidWhy =
  /** The rent goes to the owner (sentence 19). */ | { why: "owner" }
  /** A move-out day or notice (14). */ | { why: "moveOut" }
  /** A report waits (15). */ | { why: "report"; paymentId: string }
  /** No whole month left (20). */ | { why: "noMonth"; endDate: string }
  /** Never billed, in between (17). */ | { why: "between"; month: string }
  /** Money of the tenant's that no bill has taken yet. */ | { why: "credit"; amountMinor: string; currency: string }
  /** The planner refuses the first new month (16). reason: its own code. */ | { why: "month" } & PrepaidBlocked
  | { why: "notFound" };
export type PrepaidMonth = { month: string; dueDate: string; totalMinor: string; /** Everything up to this month, with the open bills. */ dueMinor: string;
  /** Stands for what the page showed up to this month. */ shown: string };
export type PrepaidForm = {
  leaseId: string; currency: string; today: string; endDate: string | null;
  /** Sentence 7: the latest month, when the lease is what stops it. */ latest: string | null;
  /** A later month that can't be billed, after the last one offered (16). */ blocked: PrepaidBlocked | null;
  voided: string[]; open: { month: string; balanceMinor: string }[]; months: PrepaidMonth[];
  /** Sentence 10: electricity of this lease is charged by Condola. */ electricity: boolean;
};
export type PrepaidRead = { state: "forbidden" | "unavailable" } | ({ state: "no"; leaseId: string } & PrepaidWhy) | ({ state: "ready" } & PrepaidForm);
export type PrepaidInput = { leaseId: string; until: string; amountMajor: number; paidOn: string; last5: string; reference: string; method?: RecordMethod;
  requestId: string; shown: string; recordedShown?: string };
export type PrepaidResult =
  | { ok: true; step: "check"; bills: number; rests: { month: string | null; restMinor: string }[] }
  | { ok: true; step: "saved"; bills: number; paymentId: string; reportMonth: string | null; reportStart: string | null }
  | { ok: true; step: "same" }
  /** unknown: the connection broke while saving, so nobody knows yet (13b). The same press again tells. */
  | { ok: false; error: "high" | "low" | "changed" | "failed" | "unknown" }
  | { ok: false; error: "no"; no: PrepaidWhy }
  | { ok: false; error: "question"; question: RecordingQuestion }
  | { ok: false; error: "flow"; key: string };

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

/** AC1: administrators and accountants, who may both make bills and record payments. The planner and both writers ask again. */
async function requirePrepaid(input: Session): Promise<Session> {
  const session = await guardEffectiveSession(await guardEffectiveSession(input, "pay.record"), "stmt.generate");
  if (!mayPrepay(session) || !session.orgId || !session.liveOrgId || !session.sessionId || !session.userId || !await prepaidSwitchesOn(session.orgId)) throw new FlowError("errors.forbidden");
  return session;
}

type LeaseRow = { status: string; currency: string; startDate: string; endDate: string | null; leaves: boolean; today: string; electricity: boolean; company: boolean };
const LEASE_SQL = `SELECT l.status::text, btrim(l.currency) AS currency, l.start_date::text AS "startDate", l.end_date::text AS "endDate", l.moved_out_on IS NOT NULL OR l.terminated_on IS NOT NULL AS leaves,
    (SELECT ${companyDaySql("clock_timestamp()")} FROM organizations WHERE id=l.org_id)::text AS today,
    coalesce(r.electricity_method::text,u.electricity_method::text) IN ('submeter','by_reading','even') AS electricity,
    app.b074_can_record_money(l.org_id,l.id) AS company
  FROM leases l JOIN properties p ON p.org_id=l.org_id AND p.id=l.property_id AND p.archived_at IS NULL
  JOIN units u ON u.org_id=l.org_id AND u.id=l.unit_id LEFT JOIN rooms r ON r.org_id=l.org_id AND r.id=l.target_room_id
 WHERE l.org_id=$1 AND l.id=$2`;
/** The months that have rent on a bill. A move-in bill without a period is the month the lease starts, as the planner reads it. */
const MONTHS_SQL = `SELECT DISTINCT to_char(m.day,'YYYY-MM') AS month, i.status::text IN ('void','written_off') AS voided
  FROM invoices i JOIN invoice_lines il ON il.org_id=i.org_id AND il.invoice_id=i.id AND il.charge_type='rent' JOIN leases l ON l.org_id=i.org_id AND l.id=i.lease_id
  CROSS JOIN LATERAL generate_series(date_trunc('month',coalesce(lower(il.service_period),l.start_date)::timestamp),
    coalesce((upper(il.service_period)-1),l.start_date)::timestamp,interval '1 month') AS m(day)
 WHERE i.org_id=$1 AND i.lease_id=$2 AND i.status::text<>'draft'`;
const OPEN_SQL = `SELECT id::text, to_char(coalesce(period_start,due_date),'YYYY-MM') AS month, due_date::text AS "dueDate", period_start::text AS "periodStart", balance_minor::text AS "balanceMinor"
  FROM invoices WHERE org_id=$1 AND lease_id=$2 AND ${ALLOCATION_BILLS_SQL}`;

type Prepared = { form: PrepaidForm; open: OpenBill[]; planned: PlannedMonth[]; bills: NewBill[] };
/** What the page shows for one lease, or why it makes nothing. Reads only; saving calls it again under its locks. */
async function prepareOn(client: Client, session: Session, leaseId: string): Promise<{ no: PrepaidWhy } | Prepared> {
  const ids = [session.orgId, leaseId];
  const lease = await maybe<LeaseRow>(client, LEASE_SQL, ids);
  if (lease && lease.leaves && ["ended", "terminated"].includes(lease.status)) return { no: { why: "moveOut" } };
  if (!lease || lease.status !== "active") return { no: { why: "notFound" } };
  if (!lease.company) return { no: { why: "owner" } };
  const notice = await asService(client, () => client.query("SELECT 1 FROM app.read_effective_move_out_notice($1,$2,$3::date) n WHERE n.planned_on IS NOT NULL", [...ids, lease.today]));
  if (lease.leaves || notice.rows.length) return { no: { why: "moveOut" } };
  const [report] = await waitingReportsOn(client, session.orgId, [leaseId]);
  if (report) return { no: { why: "report", paymentId: report.id } };
  // A credit is a bill of its own below zero, and no payment takes it. The tenant owes less than the bills say.
  const credit = await maybe<{ amount: string | null }>(client, "SELECT (-sum(balance_minor))::text AS amount FROM invoices WHERE org_id=$1 AND lease_id=$2 AND status IN ('open','partially_paid') AND balance_minor<0", ids);
  if (credit?.amount) return { no: { why: "credit", amountMinor: credit.amount, currency: lease.currency } };

  const rows = (await client.query<{ month: string; voided: boolean }>(MONTHS_SQL, ids)).rows, current = lease.today.slice(0, 7);
  const billed = { billed: rows.filter(row => !row.voided).map(row => row.month), voided: rows.filter(row => row.voided).map(row => row.month) };
  const between = monthInBetween(billed, current);
  if (between) return { no: { why: "between", month: between } };
  const first = firstNewMonth(billed, current), { months, leaseIsLimit } = monthsToChoose(first, lease.endDate, lease.today);
  // The lease's first month isn't a whole one: its bill is made in 「帳單預覽」, as today (17).
  if (first === lease.startDate.slice(0, 7) && !lease.startDate.endsWith("-01")) return { no: { why: "between", month: first } };
  if (!months.length) return { no: { why: "noMonth", endDate: lease.endDate! } };
  const plans = await planMonths(client, session, leaseId, months, lease.today), stop = plans.find(plan => !plan.ready);
  const refused = stop && !stop.ready ? { month: stop.month, reason: stop.reason, ...(stop.item ? { item: stop.item } : {}) } : null;
  if (refused?.month === first) return { no: { why: "month", ...refused } };
  const planned = plans.slice(0, stop ? plans.indexOf(stop) : undefined).map(plan => plan.ready!);
  const open = (await client.query<OpenBill>(OPEN_SQL, ids)).rows, bills = newBills(planned);
  // What the page and its confirmation say: the bills with their parts, and the lease's last day and electricity (sentence 10).
  const shown = (count: number) => sha256(JSON.stringify([session.orgId, leaseId.toLowerCase(), lease.endDate, lease.electricity === true, open.map(bill => [bill.id, bill.balanceMinor]),
    bills.slice(0, count).map(bill => [bill.month, bill.dueDate, bill.totalMinor, bill.parts.map(part => [part.kind, part.amountMinor])])]));
  return { planned, open, bills, form: { leaseId, currency: lease.currency, today: lease.today, endDate: lease.endDate, blocked: refused, voided: voidedToName(billed, current),
    latest: leaseIsLimit && !refused ? lastWholeMonth(lease.endDate) : null, open: open.map(bill => ({ month: bill.month!, balanceMinor: bill.balanceMinor })), electricity: lease.electricity === true,
    months: bills.map((bill, i) => ({ month: bill.month, dueDate: bill.dueDate, totalMinor: bill.totalMinor, dueMinor: totalOf(open, bills.slice(0, i + 1)), shown: shown(i + 1) })) } };
}

/** The running leases of the list, also those with nothing open. Without those whose rent goes to the owner. */
const LEASES_SQL = `SELECT l.id::text AS "leaseId", coalesce(pt.names,'') AS tenant, u.label||coalesce('-'||r.label,'') AS "spaceLabel", p.name AS "propertyName"
  FROM leases l JOIN properties p ON p.org_id=l.org_id AND p.id=l.property_id AND p.archived_at IS NULL
  JOIN units u ON u.org_id=l.org_id AND u.id=l.unit_id LEFT JOIN rooms r ON r.org_id=l.org_id AND r.id=l.target_room_id
  LEFT JOIN LATERAL (SELECT string_agg(c.display_name,'、' ORDER BY c.display_name,c.id) AS names FROM lease_parties lp JOIN contacts c ON c.org_id=lp.org_id AND c.id=lp.contact_id
    WHERE lp.org_id=l.org_id AND lp.lease_id=l.id AND lp.role='primary') pt ON true
 WHERE l.org_id=$1 AND l.status='active' AND app.b074_can_record_money(l.org_id,l.id) ORDER BY p.name,3,l.id`;

export async function prepaidLeases(input: Session): Promise<{ state: "forbidden" | "unavailable" } | { state: "ready"; leases: PrepaidLease[] }> {
  try {
    const session = await requirePrepaid(input);
    return await reading(session, async client => ({ state: "ready" as const,
      leases: (await client.query<PrepaidLease>(LEASES_SQL, [session.orgId])).rows.map(row => ({ ...row, tenant: displaySampleName(row.tenant) })) }));
  } catch (error) { return unread("mgt245_leases", error); }
}

export async function readPrepaid(input: Session, leaseId: string): Promise<PrepaidRead> {
  if (!isUuid(leaseId)) return { state: "no", leaseId, why: "notFound" };
  try {
    const session = await requirePrepaid(input);
    return await reading<PrepaidRead>(session, async client => {
      const prepared = await prepareOn(client, session, leaseId);
      return "no" in prepared ? { state: "no", leaseId, ...prepared.no } : { state: "ready", ...prepared.form };
    });
  } catch (error) { return unread("mgt245_read", error); }
}

const reading = <T>(session: Session, fn: (client: Client) => Promise<T>): Promise<T> =>
  tx(session.userId, client => withEffectiveReadAuthority(client, session, "pay.record", () => withEffectiveReadAuthority(client, session, "stmt.generate", async () => {
    await client.query("SET LOCAL statement_timeout='5s'");
    return fn(client);
  })), requireOrgScope(session), { isolation: "repeatable read", readOnly: true });
function unread(label: string, error: unknown): { state: "forbidden" | "unavailable" } {
  if (error instanceof FlowError && error.key === "errors.forbidden") return { state: "forbidden" };
  logServerError(label, error);
  return { state: "unavailable" };
}

/** Ends the transaction with an answer and without a trace: a FlowError passes tx() as it is, after its ROLLBACK. */
class TakenBack extends FlowError {
  constructor(readonly answer: PrepaidResult) { super("errors.generic"); }
}
const refuse = (error: "high" | "low" | "changed" | "failed"): never => { throw new TakenBack({ ok: false, error }); };

/** 「下一步」: all of it, then taken back. */
export const checkPrepaid = (input: Session, body: unknown, locale: Locale) => run(input, body, locale, "check");
/** 「產生帳單並記錄」. The same confirmed press again answers with the first result. */
export const savePrepaid = (input: Session, body: unknown, locale: Locale) => run(input, body, locale, "save");
/** 「是同一筆」: nothing is recorded; true while the payment the person saw still counts. */
export const samePrepaid = (input: Session, body: unknown, locale: Locale) => run(input, body, locale, "same");

function inputOf(raw: unknown): PrepaidInput & { amount: number } {
  const body = (raw !== null && typeof raw === "object" ? raw : {}) as Record<string, unknown>, text = (key: string) => typeof body[key] === "string" ? body[key] as string : "";
  const amount = typeof body.amountMajor === "number" && Number.isFinite(body.amountMajor) ? toMinor(body.amountMajor) : 0;
  if (!(amount > 0) || !/^\d{4}-\d{2}-\d{2}$/.test(text("paidOn"))) throw new FlowError("errors.amount");
  if (!isUuid(text("leaseId")) || !isUuid(text("requestId")) || !MONTH.test(text("until")) || !/^[a-f0-9]{64}$/.test(text("shown"))) throw new FlowError("errors.generic");
  return { leaseId: text("leaseId"), until: text("until"), amountMajor: body.amountMajor as number, amount, paidOn: text("paidOn"), last5: text("last5"), reference: text("reference"),
    method: parseRecordMethod(body.method), requestId: text("requestId"), shown: text("shown"), ...(body.recordedShown === undefined ? {} : { recordedShown: text("recordedShown") }) };
}

async function run(input: Session, raw: unknown, locale: Locale, step: "check" | "save" | "same"): Promise<PrepaidResult> {
  try {
    const session = await requirePrepaid(input), body = inputOf(raw);
    const saved = await tx(session.userId, client => withEffectiveAuthority(client, session, "stmt.generate", () => withEffectiveAuthority(client, session, "pay.record",
      () => writeOn(client, session, body, locale, step))), requireOrgScope(session));
    scheduleLineSend("payment", saved.paymentId, session);
    return { ok: true, step: "saved", ...saved };
  } catch (error) {
    if (error instanceof TakenBack) return error.answer;
    if (error instanceof FlowError && error.key !== "errors.generic") return { ok: false, error: "flow", key: error.key };
    if (!(error instanceof FlowError)) logServerError("mgt245_prepaid", error);
    return { ok: false, error: step === "save" && !provesUndone(error) ? "unknown" : "failed" };
  }
}

/** Refused by a rule of ours, or by the database with a code that isn't about the connection or a shutdown: PostgreSQL then undid it all.
 * tx() wraps what the database or the connection says in a FlowError with a cause; a rule of ours has none. */
const provesUndone = (error: unknown) => (error instanceof FlowError && error.cause === undefined) || undoneState(sqlStateForLog(error) ?? "");

/** Every lock that others wait for is taken in their order: the owners' months, the lease's bills (paper lease correction, move-out
 * day, 帳單預覽), the lease's reports, its deposit (move-out settlement and receipts, which need the lease's row after it); then what the two
 * writers take. */
async function writeOn(client: Client, session: Session, input: PrepaidInput & { amount: number }, locale: Locale, step: "check" | "save" | "same") {
  await lockOwnerMonths(client, session.orgId);
  await client.query("SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))", [session.orgId, `monthly-rent:${input.leaseId.toLowerCase()}`]);
  await lockLeaseReports(client, session.orgId, input.leaseId);
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended('b011/lease/'||$1::uuid||'/'||$2::uuid,0))", [session.orgId, input.leaseId]);
  // Both rights again: they may have been taken away while we waited, and every answer below says something about the bills.
  for (const right of ["pay.record", "stmt.generate"] as const) await assertCustomAuthorityOn(client, session, right);
  const payment = { leaseId: input.leaseId, amountMajor: input.amountMajor, paidOn: input.paidOn, last5: input.last5, reference: input.reference, requestId: input.requestId,
    ...(input.method === undefined ? {} : { method: input.method }), recordedShown: input.recordedShown };
  const record = () => recordStaffPaymentOn(client, session, payment, { amount: input.amount, method: input.method, proxy: false });
  if (step === "save" && await savedBefore(client, session, input)) {
    const first = await record();
    return { bills: await billsMadeWith(client, session, first.paymentId, input.until), paymentId: first.paymentId, reportMonth: first.reportMonth, reportStart: first.reportStart };
  }

  const prepared = await prepareOn(client, session, input.leaseId);
  if ("no" in prepared) throw new TakenBack({ ok: false, error: "no", no: prepared.no });
  const at = prepared.form.months.findIndex(month => month.month === input.until);
  if (at < 0 || prepared.form.months[at].shown !== input.shown) refuse("changed");
  const bills = prepared.bills.slice(0, at + 1), split = splitPayment(String(input.amount), prepared.open, bills);
  if (split === "high" || split === "low") return refuse(split);
  // Whole dollars, as every page shows them: otherwise a rest of some cents would read as nothing. Only a total that has cents itself may have them.
  if (input.amount % 100 !== 0 && String(input.amount) !== split.totalMinor) throw new FlowError("errors.amount");
  if (bills[0].parts.some(part => part.kind === "deposit")) await assertKeeper(client, session, input.leaseId);

  await lockElectricityOn(client, session, input.leaseId);
  const ids: string[] = [];
  for (const bill of bills) ids.push(await issueOn(client, session, input, bill, prepared.form.today));
  const question = await questionOn(client, session, { leaseId: input.leaseId, amountMajor: input.amountMajor, paidOn: input.paidOn }, locale);
  if (step === "same") throw new TakenBack(question && question.shown === input.recordedShown ? { ok: true, step: "same" } : { ok: false, error: "changed" });
  if (question && question.shown !== input.recordedShown) throw new TakenBack({ ok: false, error: "question", question });
  const saved = await record();
  await assertSplit(client, session, input.leaseId, split, ids);
  if (step === "check") {
    // What would only be refused at COMMIT is refused here.
    await client.query("SET CONSTRAINTS ALL IMMEDIATE");
    throw new TakenBack({ ok: true, step: "check", bills: bills.length, rests: restsOf(split) });
  }
  return { bills: bills.length, paymentId: saved.paymentId, reportMonth: saved.reportMonth, reportStart: saved.reportStart };
}

/** AC5: the writer of the payment asks for the deposit's keeper only when its bill is paid in full. Here it's asked for in any case.
 * Where the setting isn't in use, or this person may not see it, the writer's own question stays the only one. */
async function assertKeeper(client: Client, session: Session, leaseId: string) {
  if (!can(session, "props.view")) return;
  const { answer } = await asService(client, () => one<{ answer: { status?: string; resolved?: string | null } }>(client,
    "SELECT app.b135b_read_custodian($1::uuid,$2::uuid,$3::text,$4::uuid,'property',(SELECT property_id FROM leases WHERE org_id=$1::uuid AND id=$5::uuid)) AS answer",
    [session.orgId, session.liveOrgId, session.environment, session.sessionId, leaseId]));
  if (answer.status === "ok" && !answer.resolved) throw new FlowError("errors.firstBillCustodianMissing");
}

/** The writer locks for each bill the home, then its electricity, then the company's row of bill numbers. From the second bill on we
 * hold that row already, so the home and all electricity of the lease are locked before the first one, in the same order: a neighbour's
 * bill from the same meter then never waits for us while we wait for it. Nothing can be registered meanwhile, since that needs the
 * owners' months. */
async function lockElectricityOn(client: Client, session: Session, leaseId: string) {
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended('mgt185a:'||unit_id::text,0)) FROM leases WHERE org_id=$1 AND id=$2", [session.orgId, leaseId]);
  await client.query(`SELECT pg_advisory_xact_lock(hashtext('utility-post:'||r.run_id::text)) FROM (SELECT DISTINCT run_id FROM utility_allocation_lines
    WHERE org_id=$1 AND lease_id=$2 AND posted_invoice_line_id IS NULL ORDER BY run_id OFFSET 0) r`, [session.orgId, leaseId]);
}

/** AC6: planned again after the bill before it exists. It must be exactly the one that was shown.
 * The request's name holds this press's own: 「產生」 in 帳單預覽 locks its request before the lease, and we hold the lease already. */
async function issueOn(client: Client, session: Session, { leaseId, requestId }: PrepaidInput, bill: NewBill, today: string): Promise<string> {
  const [plan] = await planMonths(client, session, leaseId, [bill.month], today);
  if (!plan.ready || plan.ready.totalMinor !== bill.totalMinor || plan.ready.dueDate !== bill.dueDate) return refuse("changed");
  const { digest } = plan.ready;
  const reply = await asService(client, async () => (await client.query<{ r: { status?: string; replay?: boolean; invoiceId?: string } }>(
    "SELECT app.j32_full_bill_issue($1::uuid,$2::uuid,$3::text,$4::uuid,$5::uuid,$6::uuid,$7::date,$8::text) AS r",
    [session.orgId, session.liveOrgId, session.environment, session.sessionId, fullBillRequestId(session.orgId, bill.month, leaseId, `${requestId}:${digest}`), leaseId, `${bill.month}-01`, digest])).rows[0]?.r);
  if (reply?.status !== "created" || reply.replay || !reply.invoiceId) return refuse("changed");
  return reply.invoiceId;
}

/** After saving: every bill got what the page said, the new ones among them. */
async function assertSplit(client: Client, session: Session, leaseId: string, split: Split, created: readonly string[]) {
  const left = new Map((await client.query<{ id: string; month: string | null; rest: string }>(
    `SELECT id::text, to_char(period_start,'YYYY-MM') AS month, balance_minor::text AS rest FROM invoices WHERE org_id=$1 AND lease_id=$2 AND id=ANY($3::uuid[])`,
    [session.orgId, leaseId, [...created, ...split.bills.flatMap(bill => bill.id ?? [])]])).rows.map(row => [row.id, row]));
  let at = 0;
  const fresh = new Map(split.bills.filter(bill => bill.id === null).map(bill => bill.month!).sort().map(month => [month, created[at++]]));
  if (split.bills.some(bill => left.get(bill.id ?? fresh.get(bill.month!)!)?.rest !== bill.restMinor)) refuse("changed");
}

/** The same press again: B-010's look-up, before anything is made. recordStaffPaymentOn then answers with the first payment. */
async function savedBefore(client: Client, session: Session, input: PrepaidInput & { amount: number }): Promise<boolean> {
  if (!await lockPaymentResultContext(client, session, input.leaseId)) throw new FlowError("errors.generic");
  const { currency } = await one<{ currency: string }>(client, "SELECT currency FROM leases WHERE id=$1 AND org_id=$2", [input.leaseId, session.orgId]);
  const { id } = await one<{ id: string | null }>(client, "SELECT app.b010_payment_command_lookup($1,$2,$3,$4,$5,$6,$7,$8)::text AS id",
    [session.orgId, session.liveOrgId, session.environment, session.sessionId, input.leaseId, session.role, input.requestId, sha256(stableStringify(recordDigestPayload(input, input.amount, currency, input.method)))]);
  return id !== null;
}
/** How many bills the first press made: those of its own transaction, up to the same month. */
async function billsMadeWith(client: Client, session: Session, paymentId: string, until: string): Promise<number> {
  const { count, last } = await one<{ count: number; last: string | null }>(client, `SELECT count(*)::int AS count, max(to_char(i.period_start,'YYYY-MM')) AS last
    FROM payments p JOIN payment_allocations a ON a.org_id=p.org_id AND a.payment_id=p.id JOIN invoices i ON i.org_id=a.org_id AND i.id=a.invoice_id AND i.created_at=p.confirmed_at
   WHERE p.org_id=$1 AND p.id=$2`, [session.orgId, paymentId]);
  if (!count || last !== until) throw new FlowError("errors.generic");
  return count;
}
