import { notFound } from "next/navigation";
import Link from "@/components/link";
import { PageHeader } from "@/components/ui";
import { RemindersNotSentList } from "@/components/v3/m/reminders-not-sent";
import { makeT } from "@/i18n";
import { remindersNotSentCopy } from "@/i18n/lanes/reminders-not-sent";
import { brandV3EnabledForOrg } from "@/server/brand-v3";
import { requireCurrentConsent } from "@/server/consent-gate";
import { FlowError, logServerError } from "@/server/errors";
import { listRemindersNotSent } from "@/server/reminders-not-sent";
import { getSession } from "@/server/session";

export const dynamic = "force-dynamic";

/** MGT-229-AC3: who to contact, from the row on 今天. */
export default async function RemindersNotSentPage() {
  await requireCurrentConsent(undefined, "page");
  const session = await getSession();
  if (!await brandV3EnabledForOrg(session.orgId)) notFound();
  const rows = await listRemindersNotSent(session).catch(error => {
    if (error instanceof FlowError && error.key === "errors.forbidden") notFound();
    logServerError("reminders_not_sent", error);
    return null;
  });
  return <>
    <PageHeader title={remindersNotSentCopy(session.locale).title} />
    <p><Link className="btn" href="/m">{makeT(session.locale)("i_back_list")}</Link></p>
    <RemindersNotSentList rows={rows} locale={session.locale} calendar={session.calendar} />
  </>;
}
