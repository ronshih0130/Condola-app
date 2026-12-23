import { assertCustomAuthorityOn, guardEffectiveSession, withEffectiveAuthority, withEffectiveReadAuthority } from "./b017-custom-role-governance";
import { many, maybe, tx } from "./db";
import { FlowError } from "./errors";
import { requireOrgScope } from "./org-guard";
import { lockOwnerMonths } from "./owner-open-month";
import { assertPerm, can } from "./perms";
import { ownerShareOfPayments } from "./statement-calculation";
import { isUuid } from "./repair-rules";
import type { Session } from "./types";

/** MGT-200-AC8: money already saved that is in no owner's report and will be in none. `month` (YYYY-MM) is the first one that can still take it.
 * `amount` is what the report gains: of a payment, only the part that isn't a deposit. */
export type UnreportedItem = {
  kind: "payment" | "expense"; id: string; day: string; currency: string; amount: string; month: string;
  property: string; unit: string | null; owners: string[]; text: string | null; category: string | null;
};

export async function listUnreportedItems(input: Session): Promise<UnreportedItem[]> {
  const session = await guardEffectiveSession(input, "stmt.view");
  if (session.kind !== "staff" || !can(session, "stmt.view")) throw new FlowError("errors.forbidden");
  return tx(session.userId, (client) => withEffectiveReadAuthority(client, session, "stmt.view", async () => {
    const rows = await many<UnreportedItem & { turn: string | null }>(client,
      `SELECT i.kind, i.item::text AS id, i.day::text, i.currency, i.amount::text, to_char(i.month,'YYYY-MM') AS month, p.name AS property, u.label AS unit,
              ARRAY(SELECT c.display_name FROM public.contacts c WHERE c.org_id=$1 AND c.id=ANY(i.owners) ORDER BY c.display_name) AS owners,
              nullif(btrim(i.text),'') AS text, i.category, i.turn::text
         FROM app.unreported_owner_items($1::uuid) i
         JOIN public.properties p ON p.org_id=$1 AND p.id=i.property_id
         LEFT JOIN public.units u ON u.org_id=$1 AND u.id=i.unit_id
        ORDER BY i.day, p.name, i.item`, [session.orgId]);
    const shares = new Map<string, bigint>();
    for (const currency of new Set(rows.filter((r) => r.turn).map((r) => r.currency))) {
      const payments = rows.flatMap((r) => r.turn && r.currency === currency ? [{ id: r.id, turn: r.turn }] : []);
      for (const [id, share] of await ownerShareOfPayments(client, session.orgId, currency, payments)) shares.set(id, share);
    }
    return rows.flatMap(({ turn, ...item }) => {
      const amount = turn ? shares.get(item.id) ?? BigInt(0) : BigInt(item.amount);
      return amount === BigInt(0) ? [] : [{ ...item, amount: amount.toString() }];
    });
  }), requireOrgScope(session), { isolation: "repeatable read", readOnly: true });
}

/** 「計入 {月2} 月的報表」. `month` is the one staff confirmed: when it is no longer the open one, nothing is saved and they see the new one. */
export async function countUnreportedItem(input: Session, item: { kind: string; id: string; month: string }, reason: string) {
  const session = await guardEffectiveSession(input, "stmt.generate");
  assertPerm(session, "stmt.generate");
  if (session.kind !== "staff") throw new FlowError("errors.forbidden");
  if (!isUuid(item.id) || !["payment", "expense"].includes(item.kind) || !/^\d{4}-\d{2}$/.test(item.month)) throw new FlowError("errors.required");
  return tx(session.userId, (client) => withEffectiveAuthority(client, session, "stmt.generate", async () => {
    await assertCustomAuthorityOn(client, session, "stmt.generate");
    await lockOwnerMonths(client, session.orgId);
    const found = await maybe<{ month: string; turn: string | null }>(client,
      "SELECT i.month::text, i.turn::text FROM app.unreported_owner_items($1::uuid,$2::uuid) i WHERE i.kind=$3", [session.orgId, item.id, item.kind]);
    if (!found || found.month.slice(0, 7) !== item.month) throw new FlowError("errors.statementPreviewChanged");
    // The change record keeps who and when; this is what they chose.
    await client.query("SELECT set_config('app.change_reason',$1,true)", [reason]);
    const saved = item.kind === "payment"
      ? await client.query("UPDATE payments SET report_month=$3::date, bill_turn_on=$4::date WHERE org_id=$1 AND id=$2", [session.orgId, item.id, found.month, found.turn])
      : await client.query("UPDATE expenses SET report_month=$3::date WHERE org_id=$1 AND id=$2", [session.orgId, item.id, found.month]);
    if (saved.rowCount !== 1) throw new FlowError("errors.forbidden");
    return { month: item.month };
  }), requireOrgScope(session));
}
