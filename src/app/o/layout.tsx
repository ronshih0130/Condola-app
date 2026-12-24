import { isOwnerPaymentPersona, ownerPaymentsEnabled } from "@/server/b062-owner-payment-context";
import { m176Enabled } from "@/server/mgt176-payee";
import { readLineSwitchForShell } from "@/server/line/shell-switch";
import { OwnerShellV3 } from "@/components/v3/shell/owner-shell";
import { brandV3EnabledForOrg } from "@/server/brand-v3";
import { ownerPrivacy } from "@/server/auth";
import { centerSessionAdmission } from "@/server/notification-center";
import { ownerReceiptTitleView } from "@/server/owner-finance-replies";
import { notificationLineHref } from "@/server/line/tenant-entry";
import { ownerNavigationV3 } from "@/server/nav-v3";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { ownerRepairPolicyEntryIds } from "@/server/repair-owner-policy";
import { OwnerNav } from "@/components/owner-nav";
import { brandV2EnabledForOrg } from "@/server/brand-v2";
import { requireCurrentConsent } from "@/server/consent-gate";
import { ownerPropertyNames } from "@/server/queries";
import { repairApprovalsEnabled } from "@/server/repair-approval";
import { ownerRulesAvailable } from "@/server/b094-owner-rules";
import { ownerHomeV1EnabledForOrg, ownerOverviewLayoutBypass } from "@/server/b062-owner-overview";
import { getSession, readSession } from "@/server/session";
import { OWNER_SIGNING_MAIL_PATH, signingMailTarget } from "@/lib/signing-mail";
import { ownerPaymentLink } from "@/lib/pay-link";

export const dynamic = "force-dynamic";

export default async function OwnerLayout({ children }: { children: React.ReactNode }) {
  // OWN-37-AC1: a signing mail sent earlier (/o/leases/<lease>/esign?caseId&versionId) keeps its target through sign-in and consent.
  const request = await headers();
  const mail = signingMailTarget(request.get("x-signing-mail"), OWNER_SIGNING_MAIL_PATH);
  // So does a reminder's link to the payment to be confirmed.
  const kept = mail || ownerPaymentLink(request.get("x-pay-link"));
  if (kept && !await readSession()) redirect(`/login?next=${encodeURIComponent(kept)}`);
  const session = await getSession();
  const v2 = await brandV2EnabledForOrg(session.orgId);
  if (session.kind !== "owner") redirect("/m");
  const path = request.get("x-pathname") || "";
  await requireCurrentConsent(session, "page", kept || path || "/o");
  // Whichever company is open: the route finds the signing's own company and asks that one's setting.
  if (mail) redirect(mail);
  // B-062 (B-071 S2 precedent): static 總覽 route identity before any layout data read; OFF → the page alone (its 404).
  if (await ownerOverviewLayoutBypass(session.orgId, path)) return children;
  if ((path === "/o/payee" || path === "/o/payee/") && (!(await brandV3EnabledForOrg(session.orgId)) || !(await m176Enabled(session)))) return children;
  const properties = await ownerPropertyNames(session);
  const repairPolicyIds = await ownerRepairPolicyEntryIds(session, properties.map(property => property.id));
  if (await brandV3EnabledForOrg(session.orgId)) {
    const firm = await ownerPrivacy(session.orgId);
    const admission = await centerSessionAdmission(session);
    const receiptTitle = await ownerReceiptTitleView(session);
    // RO-MORE / OV-SH-MORE: 核准紀錄 only while its page is live for the org; a failed read hides it.
    const decided = await repairApprovalsEnabled(session.orgId).catch(() => false);
    // RO-MORE: 授權規則 only while owner_rules is live for this owner; a failed read hides it.
    const rules = await ownerRulesAvailable(session);
    // B-062 O-OVW: the 總覽 tab only while owner_home_v1 is on (brand_v3 is already on here); a failed read hides it.
    const overview = await ownerHomeV1EnabledForOrg(session.orgId);
    return <OwnerShellV3 {...await readLineSwitchForShell(session.orgId, "owner")} locale={session.locale} name={session.name} firm={firm.name}
      canSwitchToTenant={Boolean(session.portals?.owner && session.portals.tenant)}
      navigation={ownerNavigationV3(session, properties, repairPolicyIds, admission, Boolean(receiptTitle), decided, rules, overview, await m176Enabled(session), isOwnerPaymentPersona(session) && await ownerPaymentsEnabled(session), await notificationLineHref(session.orgId, "owner"))}>{children}</OwnerShellV3>;
  }
  return <OwnerNav properties={properties} repairPolicyIds={repairPolicyIds} {...(v2 ? { v2: true } : {})}>{children}</OwnerNav>;
}
