import { guardEffectiveSession, withEffectiveAuthority } from "@/server/b017-custom-role-governance";
import { brandV3ReadForOrg } from "./brand-v3";
import { tx } from "./db";
import { billingPreviewsEnabled } from "./billing-preview-rules";
import { assertPerm } from "./perms";
import { previewLeft } from "./report-left-over";
import { calculateStatement } from "./statement-calculation";
import type { Session } from "./types";
import { readBillHomes } from "./report-charge-rows";

export async function statementPreview(session: Session, ownerId: string, month: string) {
  session = await guardEffectiveSession(session, "stmt.view");
  assertPerm(session,"stmt.view");
  const v3 = await brandV3ReadForOrg(session.orgId);
  return tx(session.userId, async (client) => withEffectiveAuthority(client, session, "stmt.view", async () => {
    if (!(await billingPreviewsEnabled(client,session.orgId))) return null;
    const calc = await calculateStatement(client,session.orgId,ownerId,month);
    // MGT-228: what this report can't deduct. Staff read it before they issue it, under 3.0.
    // The homes of 「已記錄的費用明細」 stay beside the calculation: inside it they would change its fingerprint and the issued report.
    return { ...calc, left: v3 ? await previewLeft(client, calc) : null, homes: v3 ? await readBillHomes(client, calc) : null };
  }), {orgId:session.orgId,environment:session.environment}, {isolation:"repeatable read",readOnly:true});
}
