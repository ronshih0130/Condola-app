import { redirect } from "next/navigation";
import { AuthBrand } from "@/components/brand";
import { makeT } from "@/i18n";
import { brandV3NotificationsCopy } from "@/i18n/lanes/brand-v3-notifications";
import { plt77 } from "@/i18n/lanes/brand-v3-plt77";
import { brandV2Enabled } from "@/server/brand-v2";
import { removedCompany } from "@/server/join-removed";
import { requestPrefs } from "@/server/session";

export const dynamic = "force-dynamic";

/** PLT-77-AC5: no name, room or amount. Anyone else is sent to sign in. */
export default async function NoAccessPage() {
  const company = await removedCompany().catch(() => null);
  if (!company) redirect("/login");
  const { locale } = await requestPrefs();
  return <div className="auth-wrap" data-testid="join-removed">
    <AuthBrand name={makeT(locale)("i_brand")} v2={brandV2Enabled()} />
    <div className="card pad">
      {/* The browser keeps the removed account signed in, so the next person on this phone needs a way to their own. */}
      {locale === "en" ? <p>{brandV3NotificationsCopy(locale).deniedBody.replace("{company}", company)}</p>
        : <><p>{plt77.removed(company)}</p><p>{plt77.removedHelp(company)}</p></>}
      <p className="small"><a href="/login?other=1">{makeT(locale)("i_other_account")}</a></p>
    </div>
  </div>;
}
