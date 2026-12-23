import Link from "@/components/link";
import type { Locale } from "@/i18n";
import { brandV3TenantHomeCopy } from "@/i18n/lanes/brand-v3-tenant-home";
import { brandV3TenantVisitCopy, fill } from "@/i18n/lanes/brand-v3-tenant-visit";
import { brandV4TenantCopy } from "@/i18n/lanes/brand-v4-tenant";
import type { TenantHomeView } from "@/server/b090-tenant-home";
import { BillFacts, BillLead, oneBill } from "./tenant-bill";

type Ready = Extract<TenantHomeView, { state: "ready" }>;

/** Drawn in 4.0: one bill, with or without a waiting report and open repairs. A task card or a redo stays in 3.0. */
export function tenantHomeFitsV4(view: TenantHomeView, extras: readonly unknown[]): view is Ready {
  return view.state === "ready" && oneBill(view.headline, view.detail) && !view.redo && extras.every(extra => !extra);
}

/** Brand 4.0 租客首頁 (kit.html, first-wave.md): the amount, 「去繳款」, the breakdown, then open repairs. */
export function TenantHomeV4({ view, locale }: { view: Ready; locale: Locale }) {
  const copy = brandV3TenantHomeCopy(locale), visit = brandV3TenantVisitCopy(locale), { headline, detail } = view;
  if (!oneBill(headline, detail)) return null;
  return <div className="b4"><div className="b4-region"><section className="b4-tenant" data-testid="tenant-home-v4" data-headline={headline.kind}>
    <BillLead headline={headline} detail={detail} currency={view.currency} locale={locale} />
    {view.waiting ? <p className="b4-m" data-testid="tenant-home-wait">{copy.waiting}</p> : null}
    {headline.kind === "reported" ? null : <Link className="b4-btn pri wide" href="/t/pay" data-testid="tenant-home-pay">{brandV4TenantCopy(locale).goPay}</Link>}
    {detail ? <BillFacts detail={detail} currency={view.currency} locale={locale} /> : null}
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
