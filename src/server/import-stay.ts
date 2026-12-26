import { billingPreviewsEnabled } from "./billing-preview-rules";
import { tx } from "./db";
import { fullBillEnabledForOrg } from "./j32-full-bill-preview";
import { requireOrgScope } from "./org-guard";
import type { SameOwners } from "./owner-import";
import type { Session } from "./types";

/**
 * 「仍住在這裡」 counts only where the page asks it (src/app/m/import/page.tsx): where complete bills keep such a lease going until a
 * move-out day is recorded. Elsewhere the row is refused as before, also when a request brings the answer along or the setting can't be read.
 */
export async function countedAnswers(session: Session, answers: SameOwners | undefined): Promise<SameOwners | undefined> {
  if (answers?.stay === undefined) return answers;
  const bills = await fullBillEnabledForOrg(session.orgId) && await tx(session.userId, (client) => billingPreviewsEnabled(client, session.orgId),
    requireOrgScope(session), { readOnly: true }).then(Boolean, () => false);
  return bills ? answers : { ...answers, stay: undefined };
}
