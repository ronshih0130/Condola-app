import { requireCurrentConsent } from "@/server/consent-gate";
import { notFound } from "next/navigation";
import Link from "@/components/link";
import { makeT } from "@/i18n";
import { ErrorBanner, PageHeader } from "@/components/ui";
import { actionMessage } from "@/server/actions";
import { ConversationMessages } from "@/components/conversation";
import { conversationCopy } from "@/i18n/lanes/brand-v3-messages";
import { conversationHead, conversationMessages } from "@/server/conversations";
import { displaySampleName } from "@/server/sandbox-data";
import { getSession } from "@/server/session";
import { pageBrandV4 } from "@/server/brand-v4";
import { ConversationV4 } from "@/components/v4/messages";

export const dynamic = "force-dynamic";

export default async function ThreadPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ error?: string }>;
}) {
  await requireCurrentConsent(undefined, "page");
  const { id } = await params;
  const query = await searchParams;
  const session = await getSession();
  const t = makeT(session.locale);
  const head = await conversationHead(session, id);
  if (!head) notFound();
  const messages = await conversationMessages(session, id);
  if (await pageBrandV4(session.orgId)) return <ConversationV4 id={id} head={head} messages={messages} locale={session.locale} error={query.error} action={actionMessage} />;
  const place = displaySampleName(head.place);
  return (
    <>
      <PageHeader title={displaySampleName(head.tenants.join(conversationCopy(session.locale).names)) || t("i_message")}
        crumb={<Link href="/m/messages">{t("i_nav_msg")}</Link>} />
      <p><Link href={`/m/leases/${head.leaseId}`} data-testid="conversation-lease">{place}</Link></p>
      <ErrorBanner t={t} error={query.error} />
      <div className="card pad" style={{ maxWidth: 720 }}>
        <ConversationMessages messages={messages} locale={session.locale} />
        <form action={actionMessage}>
          <input type="hidden" name="threadId" value={id} />
          <textarea className="inp" name="body" rows={3} placeholder={t("i_message")} />
          <button className="btn pri" type="submit" style={{ marginTop: 8 }}>
            {t("i_reply")}
          </button>
        </form>
      </div>
    </>
  );
}
