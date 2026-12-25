import { effectiveReadOptions, guardEffectiveSession, withEffectiveReadAuthority } from "./b017-custom-role-governance";
import { many, maybe, tx } from "./db";
import { requireOrgScope } from "./org-guard";
import { assertPerm } from "./perms";
import type { Session } from "./types";

export const PAYMENT_PAGE_SIZE = 40;
export type PaymentRow = { id: string; status: string; amount: string; currency: string; paid_on: string; last5: string | null; tenant: string; place: string };
export type PaymentListPage = { rows: PaymentRow[]; waiting: number; page: number; last: number; picked: PaymentRow | null };

/** The rows of listPayments (src/server/queries.ts), which is pinned: payment-list-panel.integration.test.ts compares the two. */
const ROWS = `SELECT p.id::text, p.status::text, p.amount_minor::text AS amount, p.currency, p.paid_on::text,
         p.payer_account_last5 AS last5, c.display_name AS tenant, pr.name || coalesce(' ' || r.label, '') AS place
    FROM payments p
    JOIN leases l ON l.id = p.lease_id
    JOIN properties pr ON pr.id = l.property_id
    LEFT JOIN rooms r ON r.id = l.target_room_id
    LEFT JOIN contacts c ON c.id = p.payer_contact_id
   WHERE p.org_id = $1::uuid`;

/** Brand 4.0 繳款紀錄: today's rows by pages, the reports that wait first, and how many of them the company has.
 * `pick`: the one payment whose panel is open, also when it stands on another page by now. */
export async function paymentListPage(input: Session, page: number, pick?: string): Promise<PaymentListPage> {
  const session = await guardEffectiveSession(input, "pay.record");
  assertPerm(session, "pay.record");
  return tx(session.userId, client => withEffectiveReadAuthority(client, session, "pay.record", async () => {
    const [count] = await many<{ total: number; waiting: number }>(client,
      "SELECT count(*)::int AS total, (count(*) FILTER (WHERE status = 'submitted'))::int AS waiting FROM payments WHERE org_id = $1::uuid", [session.orgId]);
    const last = Math.max(1, Math.ceil(count.total / PAYMENT_PAGE_SIZE)), at = Math.min(Math.max(1, page), last);
    const rows = await many<PaymentRow>(client, `${ROWS} ORDER BY (p.status = 'submitted') DESC, p.created_at DESC, p.id DESC LIMIT $2 OFFSET $3`,
      [session.orgId, PAYMENT_PAGE_SIZE, (at - 1) * PAYMENT_PAGE_SIZE]);
    const picked = pick ? rows.find(row => row.id === pick) ?? await maybe<PaymentRow>(client, `${ROWS} AND p.id = $2::uuid`, [session.orgId, pick]) : null;
    return { rows, waiting: count.waiting, page: at, last, picked };
  }), requireOrgScope(session), effectiveReadOptions(session));
}
