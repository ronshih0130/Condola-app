import type { Client } from "pg";
import type { MatchAbout } from "../i18n/lanes/bank-suggestion";
import { asService } from "./b109b-run-split";
import { guardEffectiveSession, withEffectiveReadAuthority } from "./b017-custom-role-governance";
import { tx } from "./db";
import { FlowError } from "./errors";
import { requireOrgScope } from "./org-guard";
import { ALLOCATION_BILLS_SQL, planPaymentAllocation, type AllocationInvoice } from "./payment-allocation";
import { can } from "./perms";
import { listMatches } from "./queries";
import type { Session } from "./types";

/**
 * 銀行對帳 after 「是同一筆」 (MGT-226; CoS 2026-12-24). A bank line can be suggested for a tenant's report that was then closed as money
 * the company had already recorded. The suggestion then stands for that recorded payment, if the payment can take the line. If it can't,
 * nothing changes: the row stays and says what it is about, because the line may be money that nobody has recorded.
 *
 * For each of these reports: the one payment it was closed as. Not when those were several, or the owner collected it: that money didn't
 * come to the company. Read as the server role, because only that role may read the table, and for this company only; the caller
 * reads the payment itself as the person.
 */
async function recordedInstead(client: Client, orgId: string, reportIds: readonly string[]): Promise<Map<string, string>> {
  if (!reportIds.length) return new Map();
  const { rows } = await asService(client, () => client.query<{ report: string; payment: string }>(
    `WITH one AS (SELECT s.report_id AS report, min(s.payment_id::text)::uuid AS payment FROM app.payment_report_same s
        WHERE s.org_id=$1::uuid AND s.report_id=ANY($2::uuid[]) GROUP BY s.report_id HAVING count(*)=1 AND count(s.payment_id)=1)
      SELECT report::text, payment::text FROM one WHERE payment<>ALL(ARRAY(SELECT o FROM app.b010_owner_collected_payments($1::uuid,ARRAY(SELECT payment FROM one)) o))`, [orgId, reportIds]));
  return new Map(rows.map(row => [row.report, row.payment]));
}

/** The recorded payment `r` can take the line `b`: it still counts, it is of the same lease, no line is tied to it, it wasn't cash,
 * and the bank received exactly that amount. */
const TAKES_LINE = `r.org_id=p.org_id AND r.lease_id=p.lease_id AND r.status='confirmed' AND r.bank_transaction_id IS NULL
  AND r.method IS DISTINCT FROM 'cash' AND r.amount_minor=b.amount_minor AND r.currency=b.currency`;

/** For approving one suggestion: the recorded payment it stands for, or null when it stands for the payment it names. A closed report
 * without such a payment gives null too; approving is then refused as for every closed report. Call it again under the locks. */
export async function recordedForMatch(client: Client, orgId: string, suggestionId: string): Promise<string | null> {
  const { rows: [report] } = await client.query<{ id: string }>(
    `SELECT p.id::text FROM bank_match_suggestions s JOIN payments p ON p.org_id=s.org_id AND p.id=s.payment_id
      WHERE s.org_id=$1::uuid AND s.id=$2::uuid AND p.status='rejected'`, [orgId, suggestionId]);
  const recorded = report && (await recordedInstead(client, orgId, [report.id])).get(report.id);
  if (!recorded) return null;
  const { rows: [row] } = await client.query<{ id: string }>(
    `SELECT r.id::text FROM bank_match_suggestions s JOIN bank_transactions b ON b.org_id=s.org_id AND b.id=s.bank_transaction_id
       JOIN payments p ON p.org_id=s.org_id AND p.id=s.payment_id JOIN payments r ON r.id=$3::uuid AND ${TAKES_LINE}
      WHERE s.org_id=$1::uuid AND s.id=$2::uuid`, [orgId, suggestionId, recorded]);
  return row?.id ?? null;
}

type Suggested = { id: string; line: string; payment: string; closed: boolean };
type Shown = { id: string; status: string; amount: string; lease: string; place: string | null; months: string[] };

/** The rows of 銀行對帳 without `bank_matching`: listMatches, and for each what it is about. */
export async function bankMatchRows(input: Session) {
  const matches = await listMatches(input);
  if (!matches.length) return [];
  const session = await guardEffectiveSession(input, "bank.reconcile");
  if (session.kind !== "staff" || !can(session, "bank.reconcile")) throw new FlowError("errors.forbidden");
  const about = await tx(session.userId, client => withEffectiveReadAuthority(client, session, "bank.reconcile", () => aboutMatches(client, session.orgId, matches.map(match => match.id))),
    requireOrgScope(session), { readOnly: true });
  return matches.flatMap(match => { const row = about.get(match.id); return row ? [{ ...match, about: row }] : []; });
}

async function aboutMatches(client: Client, orgId: string, ids: string[]): Promise<Map<string, MatchAbout>> {
  const suggested = (await client.query<Suggested>(
    `SELECT s.id::text, s.bank_transaction_id::text AS line, s.payment_id::text AS payment, p.status='rejected' AS closed
       FROM bank_match_suggestions s JOIN payments p ON p.org_id=s.org_id AND p.id=s.payment_id WHERE s.org_id=$1::uuid AND s.id=ANY($2::uuid[])`, [orgId, ids])).rows;
  const recordedFor = await recordedInstead(client, orgId, suggested.filter(row => row.closed).map(row => row.payment));
  const instead = suggested.flatMap(row => { const recorded = recordedFor.get(row.payment); return recorded ? [{ id: row.id, recorded }] : []; });
  const takes = new Set(instead.length ? (await client.query<{ id: string }>(
    `SELECT s.id::text FROM unnest($2::uuid[],$3::uuid[]) AS x(id,recorded) JOIN bank_match_suggestions s ON s.org_id=$1::uuid AND s.id=x.id
       JOIN bank_transactions b ON b.org_id=s.org_id AND b.id=s.bank_transaction_id JOIN payments p ON p.org_id=s.org_id AND p.id=s.payment_id
       JOIN payments r ON r.id=x.recorded AND ${TAKES_LINE}`, [orgId, instead.map(row => row.id), instead.map(row => row.recorded)])).rows.map(row => row.id) : []);
  // One row per line and recorded payment: a row for that payment itself comes first.
  const there = new Set(suggested.map(row => `${row.line} ${row.payment}`)), shows = new Map<string, string>();
  for (const row of suggested) {
    const recorded = takes.has(row.id) ? recordedFor.get(row.payment) : undefined;
    if (!recorded) { shows.set(row.id, row.payment); continue; }
    if (there.has(`${row.line} ${recorded}`)) continue;
    there.add(`${row.line} ${recorded}`); shows.set(row.id, recorded);
  }
  const payments = new Map((await client.query<Shown>(
    `SELECT p.id::text, p.status::text, p.amount_minor::text AS amount, p.lease_id::text AS lease, pr.name||' '||u.label||coalesce(' '||r.label,'') AS place,
            ARRAY(SELECT DISTINCT to_char(i.period_start,'YYYY-MM') FROM payment_allocations a JOIN invoices i ON i.org_id=a.org_id AND i.id=a.invoice_id
                   WHERE a.org_id=p.org_id AND a.payment_id=p.id AND i.period_start IS NOT NULL ORDER BY 1) AS months
       FROM payments p JOIN leases l ON l.org_id=p.org_id AND l.id=p.lease_id LEFT JOIN properties pr ON pr.org_id=l.org_id AND pr.id=l.property_id
       LEFT JOIN units u ON u.org_id=l.org_id AND u.id=l.unit_id LEFT JOIN rooms r ON r.org_id=l.org_id AND r.id=l.target_room_id
      WHERE p.org_id=$1::uuid AND p.id=ANY($2::uuid[])`, [orgId, [...new Set(shows.values())]])).rows.map(row => [row.id, row]));
  const waiting = [...new Set([...payments.values()].filter(payment => payment.status === "submitted").map(payment => payment.lease))];
  const open = waiting.length ? (await client.query<AllocationInvoice & { lease: string }>(
    `SELECT i.id::text, i.balance_minor::text, i.period_start::text, l.id::text AS lease FROM unnest($2::uuid[]) AS l(id)
       CROSS JOIN LATERAL (SELECT b.*, row_number() OVER () AS place FROM (SELECT id, balance_minor, period_start FROM invoices
         WHERE org_id=$1::uuid AND lease_id=l.id AND ${ALLOCATION_BILLS_SQL}) b) i ORDER BY l.id, i.place`, [orgId, waiting])).rows : [];
  return new Map([...shows].flatMap(([id, payment]) => {
    const shown = payments.get(payment);
    return shown ? [[id, { place: shown.place ?? "", months: shown.status === "submitted" ? wouldPay(shown, open.filter(bill => bill.lease === shown.lease)) : shown.months }] as const] : [];
  }));
}

/** The months approving would pay now, the oldest bill first; none when it is more than is owed. */
function wouldPay(payment: Shown, bills: AllocationInvoice[]): string[] {
  try { return [...new Set(planPaymentAllocation(payment.amount, bills).flatMap(part => part.periodStart?.slice(0, 7) ?? []))].sort(); }
  catch (error) { if (error instanceof FlowError) return []; throw error; }
}
