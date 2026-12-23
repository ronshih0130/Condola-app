import { readReceipts, type BillDepositState } from "./b011-receipts";
import { guardEffectiveSession, withEffectiveReadAuthority } from "./b017-custom-role-governance";
import { moneyMonthBills, moneyMonthReports } from "./b3-money-month";
import { depositRecordable } from "../lib/deposit-topup";
import { tx } from "./db";
import { logServerError } from "./errors";
import { moneyHref, moneyReadStatus, moneyTab, validMoneyMonth } from "./money-page";
import { requireOrgScope } from "./org-guard";
import { assertPerm } from "./perms";
import { isUuid } from "./repair-rules";
import type { Session } from "./types";

type HrefDeps = { reports?: typeof moneyMonthReports; bills?: typeof moneyMonthBills };

/**
 * MGT-195-AC2: where the 確認已繳款 panel leads after saving. While other payments of the month wait, the same list, if it
 * still has a row; otherwise 全部 of the same month, which has the bill just paid. A failed read also leads to 全部.
 */
export async function confirmedHref(session: Session, returnTo: string, paymentId: string, proxied: boolean, deps: HrefDeps = {}): Promise<string> {
  const query = new URL(returnTo, "http://localhost").searchParams;
  const month = query.get("month") ?? "", close = query.get("close") ?? undefined;
  let tab = moneyTab(query.get("tab") ?? undefined);
  if (!validMoneyMonth(month)) return returnTo;
  if (tab !== "all") {
    let stay = false;
    try {
      const reports = await (deps.reports ?? moneyMonthReports)(session, { month });
      // Not `yourTurn`: that also counts payments that fit no open bill, which this list shows in every month.
      stay = reports.state === "ready" && reports.attachedCount > 0;
      if (stay && tab !== "yours") {
        const bills = await (deps.bills ?? moneyMonthBills)(session, { month, status: moneyReadStatus(tab) });
        stay = bills.state === "ready" && bills.counts[moneyReadStatus(tab)!] > 0;
      }
    } catch (error) { stay = false; logServerError("mgt195_confirmed_list", error); }
    if (!stay) tab = "all";
  }
  return `${moneyHref(month, tab, undefined, close)}&${proxied ? "proxyDone" : "confirmed"}=${encodeURIComponent(paymentId)}`;
}

export type ConfirmedPayment = { leaseId: string; tenant: string | null; amountMinor: string; currency: string;
  /** The bill's month, or null when the payment went to several bills. */
  month: string | null;
  /** AC3: the deposit of the bills this payment completed, while less than it is recorded as received since. `rest`: part of
   * the agreed deposit was recorded before the signing, so the bill has only the rest (MGT-224-AC3). */
  deposit: { amountMinor: string; recordedMinor: string; rest?: true; canRecord: boolean } | null };
type ReadDeps = { transaction?: typeof tx; receipts?: typeof readReceipts };

/** $1 org, $2 payment, $3 the person who confirmed it. A bill counts as completed by its last confirmed payment only. */
export const CONFIRMED_PAYMENT_SQL = `SELECT p.lease_id::text AS "leaseId", c.display_name AS tenant, p.amount_minor::text AS "amountMinor", p.currency,
 ARRAY(SELECT to_char(i.period_start,'YYYY-MM') FROM payment_allocations a JOIN invoices i ON i.id=a.invoice_id AND i.org_id=a.org_id
   WHERE a.org_id=p.org_id AND a.payment_id=p.id ORDER BY i.due_date,i.id) AS months,
 (SELECT coalesce(sum(il.amount_minor),0)::text FROM payment_allocations a JOIN invoices i ON i.id=a.invoice_id AND i.org_id=a.org_id
   JOIN invoice_lines il ON il.invoice_id=i.id AND il.org_id=i.org_id
   WHERE a.org_id=p.org_id AND a.payment_id=p.id AND i.status='paid' AND il.charge_type='deposit'
    AND NOT EXISTS (SELECT 1 FROM payment_allocations later JOIN payments q ON q.id=later.payment_id AND q.org_id=later.org_id
      WHERE later.org_id=a.org_id AND later.invoice_id=a.invoice_id AND q.status='confirmed' AND (q.confirmed_at,q.id)>(p.confirmed_at,p.id))) AS deposit
 FROM payments p LEFT JOIN contacts c ON c.id=p.payer_contact_id AND c.org_id=p.org_id
 WHERE p.org_id=$1 AND p.id=$2 AND p.source='tenant_portal' AND p.status='confirmed' AND p.confirmed_by=$3`;

/** MGT-195-AC2/AC3: the line for the payment this person has just confirmed, always from what is stored. No row, no line. */
export async function confirmedPayment(input: Session, paymentId: string, deps: ReadDeps = {}): Promise<ConfirmedPayment | null> {
  if (!isUuid(paymentId)) return null;
  try {
    const session = await guardEffectiveSession(input, "pay.record");
    assertPerm(session, "pay.record");
    if (session.kind !== "staff" || session.needsSandbox) return null;
    const row = await (deps.transaction ?? tx)(session.userId, async client => {
      await client.query("SET LOCAL statement_timeout = '2s'");
      return withEffectiveReadAuthority(client, session, "pay.record", async () =>
        (await client.query<{ leaseId: string; tenant: string | null; amountMinor: string; currency: string; months: (string | null)[]; deposit: string }>(
          CONFIRMED_PAYMENT_SQL, [session.orgId, paymentId, session.userId])).rows[0]);
    }, requireOrgScope(session), { isolation: "repeatable read", readOnly: true });
    if (!row) return null;
    const { months, deposit, ...payment } = row;
    return { ...payment, month: months.length === 1 ? months[0] : null,
      deposit: BigInt(deposit) > BigInt(0) ? await openDeposit(session, row.leaseId, deposit, deps.receipts ?? readReceipts) : null };
  } catch (error) {
    logServerError("mgt195_confirmed", error);
    return null;
  }
}

/** The 押金 tab's own reader says what is recorded. Without that tab (its item is off) or its answer, nothing is claimed. */
async function openDeposit(session: Session, leaseId: string, amountMinor: string, read: typeof readReceipts): Promise<ConfirmedPayment["deposit"]> {
  const answer = await read(session, async () => leaseId);
  const lease = answer.lease as { state?: unknown } | undefined, bill = answer.billDeposit as BillDepositState | undefined;
  if (answer.status !== "ready" || !bill || BigInt(bill.unrecordedMinor) <= BigInt(0)) return null;
  return { amountMinor, recordedMinor: bill.recordedMinor, ...(bill.rest ? { rest: true as const } : {}), canRecord: typeof lease?.state === "string" && depositRecordable(lease.state) };
}
