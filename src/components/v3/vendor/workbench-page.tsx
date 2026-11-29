import { readLineSwitchForShell } from "../../../server/line/shell-switch";
import React, { Suspense } from "react";
import { notFound, redirect } from "next/navigation";
import type { Locale } from "../../../i18n";
import { VENDOR_WORKBENCH, VENDOR_WORKBENCH_CONSENT, VENDOR_WORKBENCH_LOGIN } from "../../../lib/vendor-workbench-paths";
import { currentVendorWorkbench, currentVendorWorkbenchView, type VendorWorkbenchScope } from "../../../server/vendor-workbench";
import { VendorAccountSync } from "./account-sync";
import { vendorBellAdmitted } from "../../../server/vendor-notification-access";
import { VendorShellV3 } from "./workbench-shell";
import { VendorHome, VendorJobs, VendorNoPerm, VendorPayments, VendorWorkbenchError, VendorWorkbenchLoading, type VendorWorkbenchScreenId } from "./workbench";

/** The rows are read inside Suspense so the shell and the skeleton show first (VEN-14-AC5). */
async function VendorWorkbenchContent({ scope, screen, locale }: { scope: VendorWorkbenchScope; screen: VendorWorkbenchScreenId; locale: Locale }) {
  const view = await currentVendorWorkbenchView(scope.orgId, locale);
  if (view.status !== "ready") return <VendorWorkbenchError locale={locale} retryHref={VENDOR_WORKBENCH[screen]} />;
  if (screen === "jobs") return <VendorJobs jobs={view.jobs} locale={locale} />;
  if (screen === "payments") return <VendorPayments payments={view.payments} locale={locale} />;
  return <VendorHome jobs={view.jobs} payments={view.payments} locale={locale} />;
}

export async function VendorWorkbenchScreen({ scope, screen, locale, notice, hideContent = false }: {
  scope: VendorWorkbenchScope; screen: VendorWorkbenchScreenId; locale: Locale;
  /** B-064: a notification landing's line (or N-DEEP, with hideContent). */
  notice?: React.ReactNode; hideContent?: boolean;
}) {
  // B-064 OV-SH-NOTI: the bell and 通知 tab only when the vendor's notification center admits this account.
  return <VendorShellV3 {...await readLineSwitchForShell(scope.orgId, "vendor")} locale={locale} name={scope.name} company={scope.company} notifications={await vendorBellAdmitted(scope.orgId)}>
    {notice}
    {hideContent ? null : <Suspense fallback={<VendorWorkbenchLoading screen={screen} locale={locale} />}>
      <VendorWorkbenchContent scope={scope} screen={screen} locale={locale} />
    </Suspense>}
    {screen === "home" ? <VendorAccountSync /> : null}
  </VendorShellV3>;
}

/**
 * Admission for the /vendor-account/* routes, which exist only while the workbench is open. No account
 * session (a job token alone included, VEN-14-AC7): sign in. Terms not current: the consent step. Signed in as
 * someone who is not a vendor account: B1-NOPERM. A vendor whose workbench is not open: 404.
 */
export async function vendorWorkbenchRoute(locale: Locale): Promise<{ scope: VendorWorkbenchScope } | { page: React.ReactElement }> {
  const access = await currentVendorWorkbench();
  if (access.state === "on") return { scope: access.scope };
  if (access.state === "anonymous") redirect(VENDOR_WORKBENCH_LOGIN);
  if (access.state === "consent") redirect(VENDOR_WORKBENCH_CONSENT);
  if (access.state === "other") return { page: <VendorNoPerm locale={locale} /> };
  notFound();
}
