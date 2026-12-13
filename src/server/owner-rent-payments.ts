import { ownerPropertyScope, ownerStatementScope } from "./owner-scope";
import { guardEffectiveSession, withEffectiveReadAuthority } from "@/server/b017-custom-role-governance";
import { maybe, tx } from "./db";
import { requireOrgScope } from "./org-guard";
import type { Session } from "./types";

/**
 * MGT-156-AC5 / R10-OWN-SHOT (J3): the confirmed payments behind an owner statement's rent, one item per payment.
 * Tier 2 read-only SQL; no new SQL objects, no RLS bypass. It lives outside queries.ts so that file stays pinned to its
 * reviewed edits (today-v3 and B-090 reader pins).
 *
 * OWNER_RENT_ATTRIBUTION is ownerStatementRentSource's attribution CTE (queries.ts) plus three read-only columns.
 * CALC-S1 keeps gross rent intact. Only rent lines enter the sum, including when the statement has zero-applied
 * expense links. owner-report-v3.test.tsx asserts that, apart from paid_on, currency and source, the CTE is
 * byte-identical to the one inside ownerStatementRentSource, and that the `complete` rule is the same. So the list
 * can never disagree with the 「{n} 筆・{date}」 source line: the list is returned only when that line would be, and
 * only when it has exactly that many payments.
 * Screenshot presence is not read here: B-086's existing gateway admits it per payment (screenshotListed, owner view).
 */
export const OWNER_RENT_ATTRIBUTION = `WITH attributed_lines AS (
         SELECT sl.id AS line_id, sl.amount_minor, s.rent_received_minor, o.timezone,
                p.id AS payment_id, p.amount_minor AS payment_amount, p.confirmed_at,
                p.paid_on, p.currency, p.source,
                sum(sl.amount_minor) OVER (PARTITION BY p.id) AS attributed_minor
           FROM owner_statements s JOIN contacts c ON c.id=s.owner_contact_id
           JOIN organizations o ON o.id=s.org_id
           JOIN owner_statement_lines sl ON sl.statement_id=s.id AND sl.org_id=s.org_id AND sl.line_type='rent'
           LEFT JOIN payments p ON p.ledger_transaction_id=sl.ledger_transaction_id
            AND p.org_id=s.org_id AND p.property_id=sl.property_id AND p.currency=s.currency
            AND p.status='confirmed' AND NOT p.is_deposit
            AND p.paid_on BETWEEN s.period_start AND s.period_end
            AND p.confirmed_at<=s.issued_at AND p.updated_at<=s.issued_at
            AND ${ownerPropertyScope("p.property_id")}
          WHERE s.id=$1 AND s.org_id=$2 AND ${ownerStatementScope}
       )`;
/** The `complete` aggregate, byte-identical to ownerStatementRentSource's (asserted by the parity test). */
export const OWNER_RENT_COMPLETE = `(count(line_id)>0 AND count(line_id)=count(DISTINCT line_id)
               AND bool_and(payment_id IS NOT NULL AND amount_minor>0
                            AND attributed_minor>0 AND attributed_minor<=payment_amount)
               AND sum(amount_minor)=rent_received_minor) AS complete`;

export type OwnerRentPayment = { paymentId: string; date: string; amountMinor: string; currency: string; fromTenantReport: boolean };

/** paid_on is the transfer date shown on the R10 owner frame (「11/12・NT$12,000・租客回報」). Owner sessions only. */
export async function ownerStatementRentPayments(session: Session, id: string): Promise<OwnerRentPayment[] | null> {
  session = await guardEffectiveSession(session, "stmt.view");
  if (session.kind !== "owner") return null;
  return tx(session.userId, async client => withEffectiveReadAuthority(client, session, "stmt.view", async () => {
    const row = await maybe<{ count: string; date: string | null; complete: boolean; payments: OwnerRentPayment[] | null }>(client,
      `${OWNER_RENT_ATTRIBUTION}
       SELECT count, date, complete, payments FROM (
         SELECT count(DISTINCT payment_id)::text AS count,
                (max(confirmed_at) AT TIME ZONE timezone)::date::text AS date,
                ${OWNER_RENT_COMPLETE},
                (SELECT jsonb_agg(jsonb_build_object(
                   'paymentId', d.payment_id::text, 'date', d.paid_on::text,
                   'amountMinor', d.payment_amount::text, 'currency', d.currency,
                   'fromTenantReport', d.source='tenant_portal') ORDER BY d.paid_on, d.payment_id)
                   FROM (SELECT DISTINCT payment_id, paid_on, payment_amount, currency, source
                           FROM attributed_lines WHERE payment_id IS NOT NULL) d) AS payments
           FROM attributed_lines
          GROUP BY rent_received_minor, timezone
       ) rent_source`, [id, session.orgId]);
    const count = Number(row?.count);
    const sourceShown = row?.complete === true && row.date && Number.isSafeInteger(count) && count > 0;
    return sourceShown && row.payments?.length === count ? row.payments : null;
  }), requireOrgScope(session), { isolation: "repeatable read", readOnly: true });
}
