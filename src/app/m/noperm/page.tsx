import { landingV3 } from "@/server/nav-v3";
import { Illustration } from "@/components/v3/illustrations";
import { brandV3EnabledForOrg } from "@/server/brand-v3";
import { requireCurrentConsent } from "@/server/consent-gate";
import Link from "next/link";
import { cookies } from "next/headers";
import { NotificationDeniedV3, NotificationStyles } from "@/components/v3/notifications/notifications";
import { NOTICE_COOKIE } from "@/server/b064-notification-landing";
import { makeT } from "@/i18n";
import { PageHeader } from "@/components/ui";
import { roleHome, rolesFor, type PermKey } from "@/server/perms";
import { getSession } from "@/server/session";

export const dynamic = "force-dynamic";

export default async function NoPermPage({ searchParams }: { searchParams: Promise<{ need?: string }> }) {
  await requireCurrentConsent(undefined, "page");
  const session = await getSession();
  const v3 = await brandV3EnabledForOrg(session.orgId);
  // B-064 (CEO 2026-11-21 16:55 PST): a permission loss reached from a notification (the open route's short-lived
  // notice cookie) is the 3.0 B1-NOPERM under brand_v3, not this page's legacy copy. Everything else is unchanged.
  if (v3 && (await cookies()).get(NOTICE_COOKIE)?.value === "1") {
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
      {v3 ? <Illustration name="26" /> : null}
      <div className="alert bad" data-testid="forbidden">
        <div>
          <p>{t("i_noperm_body", { roles: roles || t("i_role_admin") })}</p>
          <p>{t("i_ask_admin")}</p>
          <Link className="btn pri" href={v3 ? landingV3(session) : roleHome(session.kind, session.role)}>
            {t("i_go_home")}
          </Link>
        </div>
      </div>
    </>
  );
}
