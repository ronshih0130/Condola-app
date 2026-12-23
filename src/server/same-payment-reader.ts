import type { Client } from "pg";
import { asService } from "./b109b-run-split";
import { reporterSigns } from "./one-transfer";

/**
 * MGT-226-AC6: which of the caller's own reports were closed as the same payment (app.payment_report_same). Read by the server
 * role, and only this leaves it: "the same money", whether that still holds, and the recorded amount only where the
 * sentence names it (string 8b): one payment with another amount, and the caller signed the lease. Somebody who lives there
 * without signing never gets it.
 * undone: a recorded payment, or one of several, was reversed or removed later. Then the line is 「確認已撤銷」 without a sentence.
 * Not when staff had typed the same payment twice and the other entry still counts (STILL_RECORDED).
 */
export type SameReport = { id: string; undone: boolean; amountMinor: string | null; company: string };

/** Another entry of the same money as the reversed payment `h` of report `r`: recorded by staff on this lease, with the same amount and a
 * date at most 7 days from it. It isn't what another report was closed as, and if it is stored for this report too, the two together are
 * more than the report, so they weren't two parts of it. */
const STILL_RECORDED = `EXISTS (SELECT 1 FROM public.payments t WHERE t.org_id=h.org_id AND t.lease_id=h.lease_id AND t.id<>h.id AND t.status='confirmed'
  AND t.source<>'tenant_portal' AND t.currency=h.currency AND t.amount_minor=h.amount_minor AND abs(t.paid_on-h.paid_on)<=7
  AND NOT EXISTS (SELECT 1 FROM app.payment_report_same o WHERE o.org_id=t.org_id AND o.payment_id=t.id AND (o.report_id<>r.id OR 2*t.amount_minor<=r.amount_minor)))`;

export async function sameReportsOf(client: Client, orgId: string, leaseId: string, userId: string): Promise<SameReport[]> {
  return asService(client, async () => (await client.query<SameReport>(
    `SELECT x.id, x.undone, o.name AS company, CASE WHEN x.n=1 AND NOT x.undone AND x.signs AND x.paid<>x.amount THEN x.paid::text END AS "amountMinor"
       FROM (SELECT r.id::text AS id, r.amount_minor AS amount, count(*) AS n, min(h.amount_minor) AS paid,
               bool_or(h.status IS DISTINCT FROM 'confirmed' AND NOT ${STILL_RECORDED}) AS undone, ${reporterSigns("r")} AS signs
          FROM app.payment_report_same s
          JOIN public.payments r ON r.org_id=s.org_id AND r.id=s.report_id AND r.status='rejected'
          LEFT JOIN public.payments h ON h.org_id=s.org_id AND h.id=s.payment_id
         WHERE s.org_id=$1::uuid AND s.lease_id=$2::uuid AND r.submitted_by=$3::uuid
         GROUP BY r.id, r.org_id, r.lease_id, r.payer_contact_id, r.amount_minor) x JOIN public.organizations o ON o.id=$1::uuid`, [orgId, leaseId, userId])).rows);
}

/** The lease's newest report that isn't accepted was closed as the same payment: nobody has to report again. */
export async function newestRejectedIsSame(client: Client, orgId: string, leaseId: string): Promise<boolean> {
  return asService(client, async () => (await client.query<{ same: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM app.payment_report_same s WHERE s.org_id=$1::uuid AND s.report_id=(
       SELECT p.id FROM public.payments p WHERE p.org_id=$1::uuid AND p.lease_id=$2::uuid AND p.source='tenant_portal' AND p.status='rejected'
        ORDER BY p.submitted_at DESC,p.id DESC LIMIT 1)) AS same`, [orgId, leaseId])).rows[0]?.same === true);
}
