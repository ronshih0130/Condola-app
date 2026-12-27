import { tenantPaymentHistory } from "./tenant-payment-history";
import { tenantBillDetail, type TenantBillDetail } from "./b090-tenant-bill-detail";
import { logServerError } from "./errors";
import { withDepositRest, type tenantDepositRest } from "./mgt224-tenant-deposit";
import { withElectricityDays, type tenantBilledElectricity } from "./tenant-electricity-days";
import { tenantVisitEnabledForOrg, tenantVisits } from "./b088-visit";
import { timeLeadApplies, visitWhen } from "./b088-visit-rules";
import { finishedRepairs, type FinishedRepair } from "./b090-finished-repairs";
import { tenantSharedRepairs } from "./mgt204-shared-repairs";
import { taipeiToday } from "./money";
import { tenantRepairs } from "./queries";
import { tenantHomeRead } from "./b090-tenant-home-reader";
import { homeRepairs, lateBillNote, tenantHomeHeadline, tenantHomeWaiting, withPaidAhead, type HomeRepairStep, type TenantHomeHeadline } from "./b090-tenant-home-rules";
import type { Session } from "./types";

/**
 * Brand 3.0 B-090 slice 1, RT-HOME (TEN-54). Called only under brand_v3. Composes two readers:
 *  - tenantHomeRead (v3-only: the selected lease's bill, billing months and the lease's waiting reports);
 *  - tenantRepairs (existing: the selected lease's repairs, under the tenant's own RLS).
 * "off" (tenant_payment_history not live for the org) hands the page back to the existing home body.
 * B-088 (with its tenant_visit item flag ON as well, PR-008; OFF reads nothing new) adds the visit read for the (at most three) open repairs: a time question becomes the card line with 「去確認」;
 * an agreed time 「師傅約 {date} {time} 到。」 with the 約好時間 badge; 授權進入 the informed line. Nothing else changes.
 */
export type HomeRepairTime = { state: "question" | "agreed" | "informed"; date: string; time: string };
export type TenantHomeRepair = { id: string; title: string; step: HomeRepairStep; time?: HomeRepairTime };
export type TenantHomeView =
  | { state: "off" }
  | { state: "error" }
  | { state: "ready"; headline: TenantHomeHeadline; detail?: TenantBillDetail; /** MGT-203-AC1 */ lateDay?: number; waiting: boolean; redo: boolean; currency: string; repairs: TenantHomeRepair[]; /** Finished in the last 7 days. */ finished?: FinishedRepair[] };

type Deps = { shared?: typeof tenantSharedRepairs; today?: () => string; depositRest?: typeof tenantDepositRest; electricity?: typeof tenantBilledElectricity; history?: typeof tenantPaymentHistory; read?: typeof tenantHomeRead; repairs?: typeof tenantRepairs; visits?: typeof tenantVisits; visitFlag?: typeof tenantVisitEnabledForOrg };

export async function tenantHomeView(session: Session, leaseId: string, deps: Deps = {}): Promise<TenantHomeView> {
  // Share this request's gated history read between the redo check and the bill presentation.
  let current: Awaited<ReturnType<typeof tenantPaymentHistory>> | undefined;
  const history: typeof tenantPaymentHistory = async (...args) => {
    current = await (deps.history ?? tenantPaymentHistory)(...args);
    return current;
  };
  const read = deps.read ?? ((s: Session, id: string) => tenantHomeRead(s, id, history));
  const readRepairs = deps.repairs ?? tenantRepairs, readVisits = deps.visits ?? tenantVisits;
  try {
    const home = await read(session, leaseId);
    if (home.state === "off") return { state: "off" };
    if (home.state !== "ready") return { state: "error" };
    const headline = withPaidAhead(tenantHomeHeadline(home.bill, home.facts), (deps.today ?? taipeiToday)());
    const snapshot = current ?? await deps.history?.(session, leaseId, { view: "current", turn: true });
    const plain = snapshot && await withDepositRest(tenantBillDetail(home.bill, home.facts, snapshot, leaseId), session, leaseId, deps.depositRest);
    const detail = await withElectricityDays(plain, session, leaseId, deps.electricity);
    // The roommates' finished repairs are extra: a failed read never takes the page down.
    const [own, shared] = await Promise.all([readRepairs(session, leaseId), (deps.shared ?? tenantSharedRepairs)(session, leaseId, false)
      .catch(error => { logServerError("b090_tenant_home_shared", error); return []; })]), open = homeRepairs(own);
    const finished = finishedRepairs(own, shared, (deps.today ?? taipeiToday)(), session.locale);
    const visits = open.length && await (deps.visitFlag ?? tenantVisitEnabledForOrg)(session.orgId) ? await readVisits(session, leaseId, open.map(r => r.id)) : [];
    const repairs = open.map(r => {
      const v = visits.find(x => x.ticketId === r.id);
      const time = v?.start && timeLeadApplies(r.status) && (v.state === "question" || v.state === "agreed" || v.state === "informed")
        ? { state: v.state, ...visitWhen(v.start, v.timezone, session.locale) } : undefined;
      return time ? { id: r.id, title: r.title, step: r.step, time } : { id: r.id, title: r.title, step: r.step };
    });
    const lateDay = lateBillNote(headline, home.facts);
    return { state: "ready", headline, ...(detail && { detail }), ...(lateDay && { lateDay }), waiting: tenantHomeWaiting(headline, home.facts), redo: home.redo, currency: home.bill.currency, repairs, ...(finished.length && { finished }) };
  } catch (error) {
    logServerError("b090_tenant_home", error);
    return { state: "error" };
  }
}
