import Link from "@/components/link";
import type { Locale } from "@/i18n";
import { brandV3TenantHomeCopy } from "@/i18n/lanes/brand-v3-tenant-home";
import { brandV3TenantVisitCopy, fill } from "@/i18n/lanes/brand-v3-tenant-visit";
import { brandV4TenantCopy } from "@/i18n/lanes/brand-v4-tenant";
import type { TenantHomeView } from "@/server/b090-tenant-home";
import { BillFacts, BillLead, BillMonths } from "./tenant-bill";

type Ready = Extract<TenantHomeView, { state: "ready" }>;

/** Every bill state is drawn. A signing, handover, renewal or signed-and-waiting card stays in 3.0. */
export function tenantHomeFitsV4(view: TenantHomeView, extras: readonly unknown[]): view is Ready {
  return view.state === "ready" && extras.every(extra => !extra);
}

/** Brand 4.0 租客首頁 (kit.html, first-wave.md): the amount, 「去繳款」, the breakdown, then open repairs. Nothing to pay: the records link instead. */
export function TenantHomeV4({ view, locale, company }: { view: Ready; locale: Locale; company: string }) {
  const copy = brandV3TenantHomeCopy(locale), copy4 = brandV4TenantCopy(locale), visit = brandV3TenantVisitCopy(locale), { headline, detail } = view;
  const settled = headline.kind === "paid" || headline.kind === "none", unsigned = headline.kind === "none" && headline.state === "unsigned";
  // Only the lease total is known and a report waits: it may already cover everything, so paying is not the page's main step.
  const sent = headline.kind === "total_due" && view.waiting;
  return <div className="b4"><div className="b4-region"><section className="b4-tenant" data-testid="tenant-home-v4" data-headline={headline.kind}>
    <BillLead headline={headline} detail={detail} currency={view.currency} locale={locale} preparing={company} />
    {view.redo ? <p className="b4-note warn" data-testid="tenant-home-redo"><Link className="b4-lk" href="/t/pay">{copy4.redo}</Link></p> : null}
    {view.waiting ? <p className="b4-m" data-testid="tenant-home-wait">{copy.waiting}</p> : null}
    {settled && !unsigned ? <p className="b4-row"><Link className="b4-lk" href="/t/pay" data-testid="tenant-home-records">{copy4.records}</Link></p> : null}
    {headline.kind === "reported" || settled ? null : <Link className={sent ? "b4-btn wide" : "b4-btn pri wide"} href="/t/pay" data-testid="tenant-home-pay">{copy4.goPay}</Link>}
    {detail && !detail.month && detail.totalMinor === detail.balanceMinor && !detail.pendingMinor ? <BillMonths detail={detail} currency={view.currency} locale={locale} />
      : detail ? <BillFacts detail={detail} currency={view.currency} locale={locale} /> : null}
    {view.lateDay ? <p className="b4-m b4-t" data-testid="tenant-bill-late">{copy.lateBill(view.lateDay)}</p> : null}
    {view.repairs.map(repair => {
      const time = repair.time;
      const line = !time ? copy.steps[repair.step] : time.state === "question" ? fill(visit.question, time) : time.state === "agreed" ? fill(visit.homeAgreed, time) : fill(visit.informed, time);
      return <section key={repair.id} data-testid="tenant-home-repair">
        <h2 className="b4-h2">{copy.repairTitle.replace("{title}", repair.title)}</h2>
        <p data-testid="tenant-home-repair-time">{line}</p>
        <Link className="b4-lk" href={`/t/repair?id=${encodeURIComponent(repair.id)}`}>{time?.state === "question" ? visit.confirm : copy.viewProgress}</Link>
      </section>;
    })}
  </section></div></div>;
}
