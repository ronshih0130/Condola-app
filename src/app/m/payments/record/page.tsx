import { RecordMoneyForm } from "@/components/v3/m/record-money/form";
import { brandV3NavigationCopy } from "@/i18n/lanes/brand-v3";
import { recordMoneyCopy as copy } from "@/i18n/lanes/brand-v3-record-money";
import { recordMoneyBackHref, recordMoneyChoices } from "@/server/b074-record-money";
import { recordMoneyEnabledForOrg } from "@/server/b074-quick-action-access";
import { brandV3EnabledForOrg } from "@/server/brand-v3";
import { companyToday } from "@/server/paid-date";
import { withPageFlagGate } from "@/server/page-flag-gate";
import { isUuid } from "@/server/repair-rules";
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
  const [view, open] = await Promise.all([recordMoneyChoices(session), openTopups(session)]);
  const topups = open.state === "ready" ? open.rows : [];
  const title = <div className="v3-money-title"><span>{brandV3NavigationCopy(session.locale).money} › {copy.title}</span></div>;
  if (view.state !== "ready") {
    return <div className="v3-money" data-testid="record-money-v3" data-state={view.state}>{title}
      <p role="alert">{view.state === "forbidden" ? copy.errors["errors.forbidden"] : copy.unavailable}</p></div>;
  }
  const lease = typeof query.lease === "string" && isUuid(query.lease) && [...view.choices, ...topups].some(c => c.leaseId === query.lease) ? query.lease : undefined;
  // The form stays mounted even with no choices left: after a save that pays off the last owing lease, router.refresh()
  // empties the list, and the form keeps its 「已記下此筆款項。」 view and 「返回」 (it renders the empty line itself).
  return <div className="v3-money" data-testid="record-money-v3" data-state={view.choices.length + topups.length ? "ready" : "empty"}>{title}
    <RecordMoneyForm choices={view.choices} topups={topups} today={await companyToday(session)} initialLeaseId={lease} cancelHref={back} endpoint="/api/flows/recordPayment" />
  </div>;
});
