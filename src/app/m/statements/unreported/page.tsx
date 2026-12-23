import { redirect } from "next/navigation";
import { PageHeader } from "@/components/ui";
import { UnreportedList } from "@/components/v3/m/unreported-list";
import Link from "@/components/link";
import { makeT } from "@/i18n";
import { brandV3OwnerStateCopy } from "@/i18n/lanes/brand-v3";
import { unreportedCopy } from "@/i18n/lanes/brand-v3-unreported";
import { brandV3EnabledForOrg } from "@/server/brand-v3";
import { requireCurrentConsent } from "@/server/consent-gate";
import { can } from "@/server/perms";
import { getSession } from "@/server/session";
import { listUnreportedItems } from "@/server/unreported-items";
import { actionCountUnreported } from "@/server/unreported-items-action";

export const dynamic = "force-dynamic";

/** MGT-200-AC8: money already saved that no owner's report holds. Nothing moves until staff choose. */
export default async function UnreportedPage() {
  await requireCurrentConsent(undefined, "page");
  const session = await getSession();
  if (!await brandV3EnabledForOrg(session.orgId)) redirect("/m/statements");
  const items = await listUnreportedItems(session).catch(() => null);
  if (!items) return <p role="alert">{brandV3OwnerStateCopy(session.locale).error}</p>;
  if (!items.length) redirect("/m/statements");
  const t = makeT(session.locale);
  return (
    <>
      {/* The dialog's styles. */}
      <link rel="stylesheet" href="/brand/v3/esign.css" />
      <PageHeader title={unreportedCopy(session.locale).title} />
      <p><Link className="btn" href="/m/statements">{t("i_back_list")}</Link></p>
      <UnreportedList items={items} locale={session.locale} canChoose={can(session, "stmt.generate")} action={actionCountUnreported} />
    </>
  );
}
