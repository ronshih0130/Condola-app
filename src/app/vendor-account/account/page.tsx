import { cookieName } from "@/lib/cookie-names";
import VendorAccountPanel from "../panel";
import { vendorWorkbenchRoute } from "@/components/v3/vendor/workbench-page";
import { VendorShellV3 } from "@/components/v3/vendor/workbench-shell";
import { vendorBellAdmitted } from "@/server/vendor-notification-access";
import { requestPrefs } from "@/server/session";
import { cookies } from "next/headers";
import { VendorAddressCard } from "@/components/v3/vendor/vendor-address";
import { SESSION_COOKIE } from "@/server/auth";
import { vendorAddressView } from "@/server/b112-vendor-address";
import { vendorIssuerType } from "@/server/b065-vendor-activation";
import { IssuerTypeRow } from "@/components/v3/vendor/vendor-activation";
import { vendorActivationCopy } from "@/i18n/lanes/brand-v3-vendor-activation";

export const dynamic = "force-dynamic";

/**
 * B-063 OV-SH-MORE / OV-SH-ME 我的帳號: the existing B-026 account page (linked companies, invitation claim,
 * work history) inside the vendor shell, under the sand heading 「我的帳號」 (LPQ-23; its own title is an h2 here). Exists only while the workbench is open; OFF is a 404
 * and /vendor-account itself is this page.
 */
export default async function VendorWorkbenchAccountPage() {
  const { locale } = await requestPrefs();
  const route = await vendorWorkbenchRoute(locale);
  if ("page" in route) return route.page;
  // B-112 ven-addr-confirm: the vendor's own address, only when they already have a vendor profile in this org.
  const credential = (await cookies()).get(cookieName(SESSION_COOKIE))?.value;
  const address = credential ? await vendorAddressView(credential, route.scope.orgId).catch(() => null) : null;
  // B-065: the 開立類型 row, only while vendor_activation admits this account (undefined = off or not admitted).
  const issuer = credential ? await vendorIssuerType(credential, route.scope.orgId).catch(() => undefined) : undefined;
  const issuerRow = issuer !== undefined ? <IssuerTypeRow locale={locale} issuerType={issuer} /> : null;
  return <VendorShellV3 locale={locale} name={route.scope.name} company={route.scope.company} notifications={await vendorBellAdmitted(route.scope.orgId)}>
    {address ? <VendorAddressCard locale={locale} version={address.version} address={address.address}>{issuerRow}</VendorAddressCard>
      : issuerRow ? <section className="v-act-card" data-testid="issuer-fixed-card"><h2>{vendorActivationCopy(locale).fixed}</h2>{issuerRow}</section> : null}
    <VendorAccountPanel inShell />
  </VendorShellV3>;
}
