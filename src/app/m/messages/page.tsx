import { ManagementEmptyState } from "@/components/management-empty-state";
import { requireCurrentConsent } from "@/server/consent-gate";
import Link from "@/components/link";
import { makeT } from "@/i18n";
import { PageHeader } from "@/components/ui";
import { conversationCopy } from "@/i18n/lanes/brand-v3-messages";
import { listConversations } from "@/server/conversations";
import { displaySampleName } from "@/server/sandbox-data";
import { getSession } from "@/server/session";
import { pageBrandV4 } from "@/server/brand-v4";
import { readSetupStep } from "@/server/onboarding-progress";
import { MessagesEmptyV4, MessagesV4 } from "@/components/v4/messages";

export const dynamic = "force-dynamic";

export default async function MessagesPage() {
  await requireCurrentConsent(undefined, "page");
  const session = await getSession();
  const t = makeT(session.locale);
  const copy = conversationCopy(session.locale);
  const threads = await listConversations(session);
  if (await pageBrandV4(session.orgId)) return threads.length ? <MessagesV4 threads={threads} locale={session.locale} /> : <MessagesEmptyV4 setup={await readSetupStep(session)} locale={session.locale} />;
  return (
    <>
      <PageHeader title={t("i_nav_msg")} />
      <div className="card">
        {threads.length === 0 ? (
          <ManagementEmptyState session={session} page="MSG" />
        ) : (
          <table className="t rf">
            <tbody>
              {threads.map((thread) => (
                <tr key={thread.id}>
                  <td>
                    {/* One block: on a phone the cell lays its children out side by side. */}
                    <div>
                      <Link href={`/m/messages/${thread.id}`}>
                        <b>{displaySampleName(thread.tenants.join(copy.names) || thread.place)}</b>
                      </Link>
                      {thread.waiting ? <> <span className="chip warn" style={{ whiteSpace: "nowrap" }}>{copy.waiting}</span></> : null}
                      <div className="small muted">{displaySampleName(thread.place)}</div>
                      <div className="small">{thread.preview}</div>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </>
  );
}
