import { landingV3 } from "@/server/nav-v3";
import { pageBrandV4 } from "@/server/brand-v4";
import { brandV3EnabledForOrg } from "@/server/brand-v3";
import { requireCurrentConsent } from "@/server/consent-gate";
import Link from "@/components/link";
import { NotificationDeniedV4 } from "@/components/v4/notifications";
import { NotificationDeniedV3, NotificationStyles } from "@/components/v3/notifications/notifications";
import { makeT } from "@/i18n";
import { PageHeader } from "@/components/ui";
import { roleHome, rolesFor, type PermKey } from "@/server/perms";
import { getSession } from "@/server/session";

export const dynamic = "force-dynamic";

export default async function NoPermPage({ searchParams }: { searchParams: Promise<{ need?: string }> }) {
  await requireCurrentConsent(undefined, "page");
  const session = await getSession();
  const v3 = await brandV3EnabledForOrg(session.orgId);
  // Design Session ruling (hub #232, 2026-11-29, B-071 S2 item 1): with brand_v3 on, every /m permission refusal is the
  // 3.0 B1-NOPERM (illustration 26, the staff sentence, one primary 「回到首頁」). It was first shown only for a refusal
  // reached from a notification (B-064). With brand_v3 off, this page's legacy copy below is unchanged.
  if (v3) {
    if (await pageBrandV4(session.orgId)) return <NotificationDeniedV4 locale={session.locale} party="m" company="" homeHref={landingV3(session)} />;
    return <><NotificationStyles /><NotificationDeniedV3 locale={session.locale} party="m" company="" homeHref={landingV3(session)} /></>;
  }
  const t = makeT(session.locale);
  const params = await searchParams;
  const need = (params.need ?? "") as PermKey;
  const roleLabel: Record<string, string> = {
    admin: "i_role_admin",
    manager: "i_role_manager",
    accountant: "i_role_accountant",
    maintenance: "i_role_maintenance",
  };
  let roles = "";
  if (params.need === "admin") {
    roles = t("i_role_admin");
  } else {
    try {
      roles = rolesFor(need)
        .map((role) => t(roleLabel[role]))
        .join(t("i_list_sep"));
    } catch {
      roles = "";
    }
  }
  return (
    <>
      <PageHeader title={t("i_noperm_title")} />
      <div className="alert bad" data-testid="forbidden">
        <div>
          <p>{t("i_noperm_body", { roles: roles || t("i_role_admin") })}</p>
          <p>{t("i_ask_admin")}</p>
          <Link className="btn pri" href={roleHome(session.kind, session.role)}>
            {t("i_go_home")}
          </Link>
        </div>
      </div>
    </>
  );
}
