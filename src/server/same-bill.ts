import type { BillPeriod } from "../lib/bill-period";
import { isDay } from "../lib/bill-period";
import { guardEffectiveSession, withEffectiveAuthority } from "./b017-custom-role-governance";
import { brandV3ReadForOrg } from "./brand-v3";
import { maybe, tx } from "./db";
import { requireOrgScope } from "./org-guard";
import { assertPerm } from "./perms";
import { isUuid } from "./repair-rules";
import { readTaipowerPayer } from "./taipower-bill";
import { parseAmountCents } from "./expense-amount";
import type { Session } from "./types";

export type ExpenseAsked = { propertyId: string; unitId: string; category: string; note: string; day: string };
/** 水電 covers water too, so a text that says water is never the Taipower bill. */
export const maybeTaipower = ({ category, note }: Pick<ExpenseAsked, "category" | "note">) => !/水費|自來水/.test(note) && (category === "utility" || /台電|電費/.test(note));

/**
 * MGT-198-AC7: a Taipower bill that this new expense may be again. "owner": the owner pays Taipower, so no such bill belongs in the expenses.
 * Otherwise a bill in force that is deducted from the owner, as last corrected, with a day in the month of the expense or in the month before it,
 * because a bill arrives after its last day. The chosen unit's first, then the latest.
 */
export async function sameTaipowerBill(session: Session, asked: ExpenseAsked): Promise<{ days: BillPeriod; amountMinor: number; currency: string } | "owner" | null> {
  if (!maybeTaipower(asked) || !isUuid(asked.propertyId) || !isDay(asked.day) || !await brandV3ReadForOrg(session.orgId)) return null;
  session = await guardEffectiveSession(session, "exp.add");
  assertPerm(session, "exp.add");
  return tx(session.userId, client => withEffectiveAuthority(client, session, "exp.add", async () => {
    if (!await maybe(client, "SELECT 1 FROM properties WHERE org_id = $1 AND id = $2", [session.orgId, asked.propertyId])) return null;
    if (await readTaipowerPayer(client, session.orgId, asked.propertyId) === "owner") return "owner" as const;
    const bill = await maybe<BillPeriod & { amount: string; currency: string }>(client, `SELECT e.period_start::text AS start, e.period_end::text AS "end", coalesce(c.amount_minor, e.amount_minor)::text AS amount, e.currency::text
      FROM expenses e LEFT JOIN utility_allocation_runs r ON r.id = e.utility_run_id AND r.org_id = e.org_id LEFT JOIN LATERAL app.expense_correction_latest(e.org_id, e.id) c ON true
      WHERE e.org_id = $1 AND e.property_id = $2 AND e.status IN ('approved', 'posted') AND e.period_start IS NOT NULL
        AND e.period_start < date_trunc('month', $3::date::timestamp) + interval '1 month' AND e.period_end >= date_trunc('month', $3::date::timestamp) - interval '1 month'
        AND coalesce(c.bill_to, e.bill_to::text) = 'owner' AND coalesce(c.amount_minor, e.amount_minor) > 0
      ORDER BY coalesce(r.unit_id, e.unit_id)::text = $4 DESC NULLS LAST, e.period_end DESC, e.id LIMIT 1`, [session.orgId, asked.propertyId, asked.day, asked.unitId]);
    return bill && { days: { start: bill.start, end: bill.end }, amountMinor: Number(bill.amount), currency: bill.currency.trim() };
  }), requireOrgScope(session), { statementLimitMs: 2_000 }); // A slow answer never holds up the saving.
}

/** MGT-237-AC2: the expense in force with the same property, unit, category, amount and date that this person recorded within the last 10 minutes, or null. */
export async function sameExpenseJustNow(session: Session, asked: ExpenseAsked & { amount: string }): Promise<{ day: string; amountMinor: number; currency: string } | null> {
  const amount = parseAmountCents(asked.amount);
  if (!amount || !Number.isInteger(amount) || !isUuid(asked.propertyId) || asked.unitId && !isUuid(asked.unitId) || !isDay(asked.day)) return null;
  session = await guardEffectiveSession(session, "exp.add");
  assertPerm(session, "exp.add");
  return tx(session.userId, client => withEffectiveAuthority(client, session, "exp.add", async () => {
    // A registered Taipower bill has its own question.
    const found = await maybe<{ day: string; amount: string; currency: string }>(client, `SELECT incurred_on::text AS day, amount_minor::text AS amount, currency::text FROM expenses
      WHERE org_id = $1 AND property_id = $2 AND unit_id IS NOT DISTINCT FROM NULLIF($3, '')::uuid AND category = $4 AND amount_minor = $5 AND incurred_on = $6::date
        AND created_by = $7 AND created_at > now() - interval '10 minutes' AND status NOT IN ('void', 'rejected') AND period_start IS NULL
      ORDER BY created_at DESC LIMIT 1`, [session.orgId, asked.propertyId, asked.unitId, asked.category, amount, asked.day, session.userId]);
    return found && { day: found.day.slice(0, 10), amountMinor: Number(found.amount), currency: found.currency.trim() };
  }), requireOrgScope(session), { statementLimitMs: 2_000 });
}
