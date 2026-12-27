import { requireCurrentConsent } from "@/server/consent-gate";
import { makeT } from "@/i18n";
import { ErrorBanner } from "@/components/ui";
import { actionMessage, actionStartTenantThread } from "@/server/actions";
import { randomUUID } from "node:crypto";
import { tenantThreadCreateEnabled } from "@/server/tenant-thread";
import { tenantCancelledThreads, tenantEndedThreads } from "@/server/tenant-lease-history";
import { logServerError } from "@/server/errors";
import { mgt190, mgt190English } from "@/i18n/lanes/brand-v3-mgt190";
import { ConversationMessages } from "@/components/conversation";
import { conversationCopy } from "@/i18n/lanes/brand-v3-messages";
import { conversationMessages, sharesLease } from "@/server/conversations";
import { displaySampleName } from "@/server/sandbox-data";
import { selectedLease } from "@/lib/tenant-lease";
import { openLeaseCompany } from "@/lib/lease-open";
import { brandV3EnabledForOrg } from "@/server/brand-v3";
import { getSession } from "@/server/session";
import { pageBrandV4 } from "@/server/brand-v4";
import { TenantMessagesV4, type EndedTalks } from "@/components/v4/messages";
import type { Session } from "@/server/types";

export const dynamic = "force-dynamic";

/** Brand 4.0: the conversations of ended leases, to read only. One after the other, so the page never holds more than one connection for them. */
async function endedTalks(session: Session): Promise<EndedTalks> {
  try {
    const ended = await tenantEndedThreads(session);
    if (ended.state !== "ready") return { threads: null };
    const threads = [];
    for (const thread of ended.threads) {
      const messages = await conversationMessages(session, thread.id);
      if (messages.length) threads.push({ ...thread, messages });
    }
    return { company: ended.company, phone: ended.phone, email: ended.email, threads };
  } catch (error) { logServerError("tenant_ended_talks", error); return { threads: null }; }
}

export default async function TenantMessagesPage({ searchParams }: { searchParams: Promise<{ error?: string }> }) {
  await requireCurrentConsent(undefined, "page");
  // The flag is read right after consent and session, before any data read (REVIEW-CHECKLIST 13).
  const current = await getSession();
  const v3 = await brandV3EnabledForOrg(current.orgId);
  const { session, lease } = await selectedLease(current, v3 ? "/t/messages" : undefined);
  if (v3 && lease) openLeaseCompany(session, lease, "/t/messages");
  const t = makeT(session.locale);
  const params = await searchParams;
  // Earlier threads are extra. A failed read must not take the current conversation down.
  const history = await tenantCancelledThreads(session)
    .then(threads => Promise.all(threads.map(async thread => ({ ...thread, messages: await conversationMessages(session, thread.id) }))))
    .catch(error => { logServerError("tenant_cancelled_threads", error); return []; });
  const v4 = await pageBrandV4(session.orgId), old = { earlier: history, locale: session.locale, calendar: session.calendar, error: params.error, ended: v4 ? await endedTalks(session) : undefined };
  if (v4 && !lease) return <TenantMessagesV4 {...old} lease={null} messages={[]} shared={false} box={null} />;
  const earlier = history.map(thread => <details key={thread.id} className="card pad">
    <summary>{thread.company} · {thread.start} · {(session.locale === "en" ? mgt190English : mgt190).cancelled}</summary>
    <ConversationMessages messages={thread.messages} locale={session.locale} />
  </details>);
  if (!lease) return history.length ? <div><h2>{t("i_rich_msg")}</h2>{earlier}</div> : <p>{t("i_empty")}</p>;
  const messages = lease.thread_id ? await conversationMessages(session, lease.thread_id) : [];
  const canStart = !lease.thread_id && await tenantThreadCreateEnabled(session);
  // MGT-207-AC2: above the box, whenever there is a box and a roommate who can read along.
  const roommates = Boolean((lease.thread_id || canStart) && await sharesLease(session, lease.lease_id));
  if (v4) return <TenantMessagesV4 {...old} lease={{ company: lease.firm_name, place: `${lease.property_name} ${lease.room_label ?? ""}`.trim() }} messages={messages} shared={roommates}
    box={lease.thread_id ? { action: actionMessage, fields: { threadId: lease.thread_id, returnTo: "tenant" } } : canStart ? { action: actionStartTenantThread, fields: { leaseId: lease.lease_id, requestId: randomUUID() }, maxLength: 4000, testId: "tenant-thread-start" } : null} />;
  const shared = roommates
    ? <p className="small muted" data-testid="conversation-shared">{conversationCopy(session.locale).shared}</p> : null;
  return (
    <div>
      <h2>{t("i_rich_msg")}</h2>
      <ErrorBanner t={t} error={params.error} />
      <p className="small">{t("i_context", { firm: lease.firm_name, place: displaySampleName(`${lease.property_name} ${lease.room_label ?? ""}`.trim()) })}</p>
      <ConversationMessages messages={messages} locale={session.locale} />
      {shared}
      {lease.thread_id ? (
        <form action={actionMessage}>
          <input type="hidden" name="threadId" value={lease.thread_id} />
          <input type="hidden" name="returnTo" value="tenant" />
          <textarea className="inp" name="body" rows={3} placeholder={t("i_message")} />
          <button className="btn pri" type="submit" style={{ marginTop: 8 }}>
            {t("i_send")}
          </button>
        </form>
      ) : canStart ? (
        <form action={actionStartTenantThread} data-testid="tenant-thread-start">
          <input type="hidden" name="leaseId" value={lease.lease_id} />
          <input type="hidden" name="requestId" value={randomUUID()} />
          <textarea className="inp" name="body" rows={3} placeholder={t("i_message")} maxLength={4000} required />
          <button className="btn pri" type="submit" style={{ marginTop: 8 }}>
            {t("i_send")}
          </button>
        </form>
      ) : (
        <p className="muted">{t("i_empty")}</p>
      )}
      {earlier}
    </div>
  );
}
