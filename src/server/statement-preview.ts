import { guardEffectiveSession, withEffectiveAuthority } from "@/server/b017-custom-role-governance";
import { many, tx } from "./db";
import { billingPreviewsEnabled } from "./billing-preview-rules";
import { assertPerm } from "./perms";
import { calculateStatement } from "./statement-calculation";
import type { LeftOver } from "./expense-correction-view";
import { displaySampleName } from "./sandbox-data";
import type { Session } from "./types";

export async function statementPreview(session: Session, ownerId: string, month: string) {
  session = await guardEffectiveSession(session, "stmt.view");
  assertPerm(session,"stmt.view");
  return tx(session.userId, async (client) => withEffectiveAuthority(client, session, "stmt.view", async () => {
    if (!(await billingPreviewsEnabled(client,session.orgId))) return null;
    const calc = await calculateStatement(client,session.orgId,ownerId,month), open = calc.expenses.filter(e => e.open > BigInt(0));
    // MGT-198-AC5: what this report can't deduct. Staff read it before they issue it.
    const places = open.length ? await many<{ id: string; property: string; unit: string | null; bill: boolean }>(client,
      `SELECT e.id::text, p.name AS property, u.label AS unit, e.period_end IS NOT NULL AS bill FROM expenses e JOIN properties p ON p.org_id=e.org_id AND p.id=e.property_id
        LEFT JOIN units u ON u.org_id=e.org_id AND u.id=e.unit_id WHERE e.org_id=$1 AND e.id=ANY($2::uuid[])`, [session.orgId, open.map(e => e.id)]) : [];
    const leftOver: LeftOver[] = open.flatMap(e => places.filter(p => p.id === e.id).map(p => ({ property: displaySampleName(p.property), unit: p.unit && displaySampleName(p.unit),
      name: e.description?.trim() || e.category, bill: p.bill, assessed: String(e.assessed), applied: String(e.applied), open: String(e.open) })));
    return { ...calc, leftOver };
  }), {orgId:session.orgId,environment:session.environment}, {isolation:"repeatable read",readOnly:true});
}
