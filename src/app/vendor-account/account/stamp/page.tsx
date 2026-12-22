import { cookieName } from "@/lib/cookie-names";
import { cookies } from "next/headers";
import { notFound } from "next/navigation";
import { vendorWorkbenchRoute } from "@/components/v3/vendor/workbench-page";
import { VendorShellV3 } from "@/components/v3/vendor/workbench-shell";
import { vendorBellAdmitted } from "@/server/vendor-notification-access";
import { SESSION_COOKIE } from "@/server/auth";
import { vendorIssuerType } from "@/server/b065-vendor-activation";
import { requestPrefs } from "@/server/session";
import { vendorActivationCopy } from "@/i18n/lanes/brand-v3-vendor-activation";
import { AccountStamp, AccountStampControls } from "@/components/v3/vendor/account-stamp";
import { StampNotYet } from "@/components/v3/vendor/vendor-activation";
import { VendorWorkbenchError } from "@/components/v3/vendor/workbench";
import { vendorStampView } from "@/server/b065-stamp";
import { accountStampPresentation, type AccountStampPresentation } from "@/server/b065-account-stamp";
import { FlowError } from "@/server/errors";
import { VENDOR_ACCOUNT_PAGES, VENDOR_WORKBENCH } from "@/lib/vendor-workbench-paths";

export const dynamic = "force-dynamic";

/** B-065 ven-stamp (a): only for 免用統一發票之營業人 (type 2); 404 otherwise or when vendor_activation is off. */
export default async function VendorStampPage() {
  const { locale } = await requestPrefs();
  const route = await vendorWorkbenchRoute(locale);
  if ("page" in route) return route.page;
  const credential = (await cookies()).get(cookieName(SESSION_COOKIE))?.value;
  const current = credential ? await vendorIssuerType(credential, route.scope.orgId).catch(() => undefined) : undefined;
  if (current !== "exempt_business" || !credential) notFound();
  let view: AccountStampPresentation;
  try { view = accountStampPresentation(await vendorStampView(credential, route.scope.orgId)); }
  catch (error) {
    if (error instanceof FlowError && error.key === "errors.forbidden") notFound();
    view = { state: "error" };
  }
  const copy = vendorActivationCopy(locale);
  return <VendorShellV3 locale={locale} name={route.scope.name} company={route.scope.company} notifications={await vendorBellAdmitted(route.scope.orgId)}>
    {/* eslint-disable-next-line @next/next/no-css-tags -- workbench-only stylesheet */}
    <link rel="stylesheet" href="/brand/v3/vendor-activation.css" />
    <h1 className="v-act-h1">{copy.stampTitle}</h1>
    {view.state === "error" ? <VendorWorkbenchError locale={locale} retryHref={VENDOR_ACCOUNT_PAGES.stamp} />
      : view.state === "none" ? <StampNotYet locale={locale}>{locale === "zh-TW" ? <>
        <AccountStampControls locale={locale} regenerate={false} />
        <a className="v-act-text" href={VENDOR_WORKBENCH.account}>回到我的帳號</a>
      </> : null}</StampNotYet>
      : view.state === "hidden" || locale !== "zh-TW" ? null : <AccountStamp locale={locale} view={view} />}
  </VendorShellV3>;
}
