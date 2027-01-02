import { redirect } from "next/navigation";
import { PrepaidRent } from "@/components/prepaid-rent";
import { RecordMoneyFrameV4 } from "@/components/v4/record-money";
import { brandV3NavigationCopy, brandV3OwnerStateCopy } from "@/i18n/lanes/brand-v3";
import { prepaidCopy } from "@/i18n/lanes/brand-v3-prepaid-rent";
import { pageBrandV4 } from "@/server/brand-v4";
import { withPageFlagGate } from "@/server/page-flag-gate";
import { reportPanelOn } from "@/server/payment-panel-links";
import { prepaidLeases, readPrepaid } from "@/server/prepaid-rent";
import { prepaidBackHref, prepaidHref, prepaidSwitchesOn } from "@/server/prepaid-rent-access";
import { isUuid } from "@/server/repair-rules";

export const dynamic = "force-dynamic";

/**
 * MGT-245 「記錄預繳租金」: a tenant pays several months at once. Exists only where 「記錄收到的錢」 and the complete 「帳單預覽」 both do;
 * otherwise a 404 before params or any read. The readers and the writers admit administrators and accountants only.
 */
export default withPageFlagGate({
  flagKey: "payment_results_v2",
  flag: async session => prepaidSwitchesOn(session.orgId),
}, async ({ searchParams }: { searchParams: Promise<{ lease?: string | string[]; from?: string | string[] }> }, session) => {
  const query = await searchParams, locale = session.locale, c = prepaidCopy(locale);
  const back = prepaidBackHref(query.from), lease = typeof query.lease === "string" && isUuid(query.lease) ? query.lease.toLowerCase() : "";
  const [list, read, v4, panel] = await Promise.all([prepaidLeases(session), lease ? readPrepaid(session, lease) : null, pageBrandV4(session.orgId), reportPanelOn(session)]);
  if (list.state === "forbidden" || read?.state === "forbidden") redirect("/m/noperm?need=stmt.generate");
  const failed = list.state !== "ready" || read?.state === "unavailable", from = prepaidHref({ from: back });
  const body = failed ? <div className={v4 ? "b4-empty" : "v3-record-money"} role="alert"><p className={v4 ? "b4-say" : undefined}>{brandV3OwnerStateCopy(locale).error}</p>
    <a className={v4 ? "b4-btn" : "v3-record-link"} href={prepaidHref({ lease: lease || undefined, from: back })}>{c.retry}</a></div>
    : <PrepaidRent locale={locale} v4={v4} leases={list.leases} read={read} leaseId={lease} cancelHref={back} from={from} panel={panel} />;
  const state = failed ? "unavailable" : read?.state === "no" ? read.why : read ? "ready" : "choose";
  if (v4) return <RecordMoneyFrameV4 backHref={back} state={state} title={c.title} testId="prepaid-v4"><p>{c.lead}</p>{body}</RecordMoneyFrameV4>;
  return <div className="v3-money" data-testid="prepaid-v3" data-state={state}>
    {/* eslint-disable-next-line @next/next/no-css-tags -- the same form as 「記錄收到的錢」 */}
    <link rel="stylesheet" href="/brand/v3/record-money.css" />
    <div className="v3-money-title"><span>{brandV3NavigationCopy(locale).money} › {c.title}</span></div><p>{c.lead}</p>{body}</div>;
});
