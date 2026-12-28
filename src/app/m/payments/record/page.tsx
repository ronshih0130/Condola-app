import Link from "@/components/link";
import { RecordMoneyForm } from "@/components/v3/m/record-money/form";
import { RecordMoneyFormV4, RecordMoneyFrameV4 } from "@/components/v4/record-money";
import { brandV3NavigationCopy } from "@/i18n/lanes/brand-v3";
import { recordMoneyCopy as copy } from "@/i18n/lanes/brand-v3-record-money";
import { recordMoneyBackHref, recordMoneyChoices } from "@/server/b074-record-money";
import { recordMoneyEnabledForOrg } from "@/server/b074-quick-action-access";
import { pageBrandV4 } from "@/server/brand-v4";
import { brandV3EnabledForOrg } from "@/server/brand-v3";
import { companyToday } from "@/server/paid-date";
import { withPageFlagGate } from "@/server/page-flag-gate";
import { isUuid } from "@/server/repair-rules";
import { prepaidCopy } from "@/i18n/lanes/brand-v3-prepaid-rent";
import { prepaidLink } from "@/server/prepaid-rent-access";
import { OpenTopupLine } from "@/components/v3/m/money/open-topups";
import { openTopups } from "@/server/open-topups";

export const dynamic = "force-dynamic";

/**
 * B-074 / MGT-143-AC2, AC4, AC5 (R6-FAB 「記錄收到的錢」): the phone quick action's cash-first form. Exists only under
 * brand_v3 AND payment_results_v2 (the writer replays a request id only there; CoS 12/05 option a); either OFF, or a
 * failed lookup, is a 404 before params or any read (AGENTS §7). The layout's route permission
 * (/m/payments → pay.record) and the reader admit the viewer; saving goes through the unchanged
 * POST /api/flows/recordPayment → recordPayment (pay.record, balance, allocation and retry rules).
 */
export default withPageFlagGate({
  flagKey: "payment_results_v2",
  flag: async session => (await brandV3EnabledForOrg(session.orgId)) && (await recordMoneyEnabledForOrg(session.orgId)),
}, async ({ searchParams }: { searchParams: Promise<{ lease?: string | string[]; from?: string | string[] }> }, session) => {
  const query = await searchParams;
  const back = recordMoneyBackHref(query.from);
  const [view, open] = await Promise.all([recordMoneyChoices(session), openTopups(session)]), v4 = await pageBrandV4(session.orgId);
  const topups = open.state === "ready" ? open.rows : [];
  const asked = new URLSearchParams(Object.entries({ lease: query.lease, from: query.from }).filter((pair): pair is [string, string] => typeof pair[1] === "string"));
  const retry = `/m/payments/record${asked.size ? `?${asked}` : ""}`;
  // MGT-245-AC1: also beside a form without anything to record, because a lease with nothing open can be paid in advance.
  const prepaid = view.state === "forbidden" ? null : await prepaidLink(session, { from: retry }), link = prepaid ? { href: prepaid, label: prepaidCopy(session.locale).title } : null;
  const title = <><div className="v3-money-title"><span>{brandV3NavigationCopy(session.locale).money} › {copy.title}</span></div>
    {link ? <p><Link href={link.href} data-testid="to-prepaid">{link.label}</Link></p> : null}</>;
  if (view.state !== "ready") {
    if (v4) return <RecordMoneyFrameV4 backHref={back} state={view.state}><div className="b4-empty" role="alert"><p className="b4-say">{view.state === "forbidden" ? copy.errors["errors.forbidden"] : copy.unavailable}</p>
      {/* A failed read can be tried again; without the right there is only the way back. */}
      {view.state === "forbidden" ? null : <a className="b4-btn" href={retry}>{copy.retry}</a>}</div></RecordMoneyFrameV4>;
    return <div className="v3-money" data-testid="record-money-v3" data-state={view.state}>{title}
      <p role="alert">{view.state === "forbidden" ? copy.errors["errors.forbidden"] : copy.unavailable}</p></div>;
  }
  const choices = [...view.choices];
  for (const owner of view.ownerChoices ?? []) choices.splice(owner.position, 0, owner);
  const lease = typeof query.lease === "string" && isUuid(query.lease) && [...choices, ...topups].some(c => c.leaseId === query.lease) ? query.lease : undefined;
  // MGT-151-AC7: when the settlements can't be read, nobody knows whether something is still owed. The form says so itself, so that a save stays confirmed.
  const unread = open.state === "unavailable" ? { retryHref: retry, line: <OpenTopupLine open={open} locale="zh-TW" retryHref={retry} linkClass={v4 ? "b4-lk" : "v3-record-link"} /> } : undefined;
  const state = choices.length + topups.length ? "ready" : unread ? "unavailable" : "empty";
  if (v4) return <RecordMoneyFrameV4 backHref={back} state={state} link={link}>
    <RecordMoneyFormV4 choices={choices} topups={topups} unread={unread} today={await companyToday(session)} initialLeaseId={lease} cancelHref={back} endpoint="/api/flows/recordPayment" /></RecordMoneyFrameV4>;
  // The form stays mounted even with no choices left: after a save that pays off the last owing lease, router.refresh()
  // empties the list, and the form keeps its 「已記下此筆款項。」 view and 「返回」 (it renders the empty line itself).
  return <div className="v3-money" data-testid="record-money-v3" data-state={state}>{title}
    <RecordMoneyForm choices={choices} topups={topups} unread={unread} today={await companyToday(session)} initialLeaseId={lease} cancelHref={back} endpoint="/api/flows/recordPayment" />
  </div>;
});
