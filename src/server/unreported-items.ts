import { assertCustomAuthorityOn, guardEffectiveSession, withEffectiveAuthority, withEffectiveReadAuthority } from "./b017-custom-role-governance";
import { many, maybe, tx } from "./db";
import { FlowError } from "./errors";
import { requireOrgScope } from "./org-guard";
import { lockOwnerMonths } from "./owner-open-month";
import { assertPerm, can } from "./perms";
import { isUuid } from "./repair-rules";
import type { Session } from "./types";

/** MGT-200-AC8: money already saved that is in no owner's report and will be in none. `month` (YYYY-MM) is the first one that can still take it. */
export type UnreportedItem = {
  kind: "payment" | "expense"; id: string; day: string; currency: string; amount: string; month: string;
  property: string; unit: string | null; owners: string; text: string | null; category: string | null;
};

export async function listUnreportedItems(input: Session): Promise<UnreportedItem[]> {
  const session = await guardEffectiveSession(input, "stmt.view");
  if (session.kind !== "staff" || !can(session, "stmt.view")) throw new FlowError("errors.forbidden");
  return tx(session.userId, (client) => withEffectiveReadAuthority(client, session, "stmt.view", () => many<UnreportedItem>(client,
    `SELECT i.kind, i.item::text AS id, i.day::text, i.currency, i.amount::text, to_char(i.month,'YYYY-MM') AS month, p.name AS property, u.label AS unit,
            (SELECT string_agg(c.display_name, '、' ORDER BY c.display_name) FROM public.contacts c WHERE c.org_id=$1 AND c.id=ANY(i.owners)) AS owners,
            nullif(btrim(i.text),'') AS text, i.category
       FROM app.unreported_owner_items($1::uuid) i
       JOIN public.properties p ON p.org_id=$1 AND p.id=i.property_id
       LEFT JOIN public.units u ON u.org_id=$1 AND u.id=i.unit_id
      ORDER BY i.day, p.name, i.item`, [session.orgId])), requireOrgScope(session), { isolation: "repeatable read", readOnly: true });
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
    const found = await maybe<{ month: string }>(client,
      "SELECT i.month::text FROM app.unreported_owner_items($1::uuid,$2::uuid) i WHERE i.kind=$3", [session.orgId, item.id, item.kind]);
    if (!found || found.month.slice(0, 7) !== item.month) throw new FlowError("errors.statementPreviewChanged");
    // The change record keeps who and when; this is what they chose.
    await client.query("SELECT set_config('app.change_reason',$1,true)", [reason]);
    const saved = await client.query(item.kind === "payment"
      ? "UPDATE payments SET report_month=$3::date, report_month_placed=true WHERE org_id=$1 AND id=$2"
      : "UPDATE expenses SET report_month=$3::date WHERE org_id=$1 AND id=$2", [session.orgId, item.id, found.month]);
    if (saved.rowCount !== 1) throw new FlowError("errors.forbidden");
    return { month: item.month };
  }), requireOrgScope(session));
}
