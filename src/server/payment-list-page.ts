import { effectiveReadOptions, guardEffectiveSession, withEffectiveReadAuthority } from "./b017-custom-role-governance";
import { PENDING_TENANT_REPORT_SQL } from "./b3-payment-eligibility";
import { many, maybe, tx } from "./db";
import { requireOrgScope } from "./org-guard";
import { assertPerm } from "./perms";
import type { Session } from "./types";

export const PAYMENT_PAGE_SIZE = 40;
export type PaymentRow = { id: string; status: string; amount: string; currency: string; paid_on: string; last5: string | null; tenant: string; place: string };
/** Where a page starts: after (or before) one entry, in the order of the moment the first page was read. */
export type PaymentMark = { way: "after" | "before"; at: string; id: string };
export type PaymentListPage = { rows: PaymentRow[]; waiting: number; here: PaymentMark | null; previous: PaymentMark | null; next: PaymentMark | null; picked: PaymentRow | null };

/** The columns of listPayments (queries.ts, pinned): payment-list-panel.integration.test.ts compares the two. */
const COLUMNS = `p.id::text, p.status::text, p.amount_minor::text AS amount, p.currency, p.paid_on::text,
       p.payer_account_last5 AS last5, c.display_name AS tenant, pr.name || coalesce(' ' || r.label, '') AS place`;
const JOINS = `JOIN leases l ON l.id = p.lease_id
  JOIN properties pr ON pr.id = l.property_id
  LEFT JOIN rooms r ON r.id = l.target_room_id
  LEFT JOIN contacts c ON c.id = p.payer_contact_id`;
const MOMENT = "timestamptz 'epoch' + $2::bigint * interval '1 microsecond'";
/** Did the report wait at that moment? One that was answered since keeps its place on the pages opened from the same first
 * page, so it is neither listed twice nor left out. Its status is the one of now. */
const WAITED = `(p.source = 'tenant_portal' AND p.created_at <= ${MOMENT}
  AND (p.status = 'submitted' OR coalesce(p.confirmed_at, p.tenant_changed_at, p.updated_at) > ${MOMENT}))`;

/** Brand 4.0 繳款紀錄: the reports that wait (PENDING_TENANT_REPORT_SQL) first, then newest first, by pages of 40.
 * `pick`: the one payment whose panel is open, also when it stands on another page by now. */
export async function paymentListPage(input: Session, mark: PaymentMark | null, pick?: string): Promise<PaymentListPage> {
  const session = await guardEffectiveSession(input, "pay.record");
  assertPerm(session, "pay.record");
  return tx(session.userId, client => withEffectiveReadAuthority(client, session, "pay.record", async () => {
    const [{ now, waiting }] = await many<{ now: string; waiting: number }>(client,
      `SELECT (extract(epoch FROM now()) * 1000000)::bigint::text AS now, (SELECT count(*)::int FROM payments p WHERE ${PENDING_TENANT_REPORT_SQL}) AS waiting`, [session.orgId]);
    // An entry of this company, and a moment of the last day. Anything else is the first page.
    const age = mark ? Number(BigInt(now) - BigInt(mark.at)) : -1, from = mark && age >= 0 && age <= 86_400e6
      ? await maybe<{ waited: boolean; created: string }>(client, `SELECT ${WAITED} AS waited, p.created_at::text AS created FROM payments p WHERE p.org_id = $1::uuid AND p.id = $3::uuid`, [session.orgId, mark.at, mark.id]) : null;
    const read = (at: string, way: "after" | "before", start: { waited: boolean; created: string; id: string } | null) => {
      const order = way === "after" ? "DESC" : "ASC";
      return many<PaymentRow>(client, `SELECT ${COLUMNS} FROM payments p ${JOINS} WHERE p.org_id = $1::uuid
        ${start ? `AND (${WAITED}, p.created_at, p.id) ${way === "after" ? "<" : ">"} ($4::boolean, $5::timestamptz, $6::uuid)` : ""}
        ORDER BY ${WAITED} ${order}, p.created_at ${order}, p.id ${order} LIMIT $3`,
      [session.orgId, at, PAYMENT_PAGE_SIZE + 1, ...(start ? [start.waited, start.created, start.id] : [])]);
    };
    let here = from ? mark : null, rows = here ? await read(here.at, here.way, { ...from!, id: here.id }) : [];
    // Nothing after the entry, or a page before it that wouldn't be full: the first page.
    if (!here || !rows.length || here.way === "before" && rows.length <= PAYMENT_PAGE_SIZE) { here = null; rows = await read(now, "after", null); }
    const more = rows.length > PAYMENT_PAGE_SIZE, at = here?.at ?? now; rows = rows.slice(0, PAYMENT_PAGE_SIZE);
    if (here?.way === "before") rows.reverse();
    const picked = pick ? rows.find(row => row.id === pick) ?? await maybe<PaymentRow>(client, `SELECT ${COLUMNS} FROM payments p ${JOINS} WHERE p.org_id = $1::uuid AND p.id = $2::uuid`, [session.orgId, pick]) : null;
    return { rows, waiting, here, picked, previous: here ? { way: "before", at, id: rows[0].id } : null,
      next: more || here?.way === "before" ? { way: "after", at, id: rows[rows.length - 1].id } : null };
  }), requireOrgScope(session), effectiveReadOptions(session));
}
