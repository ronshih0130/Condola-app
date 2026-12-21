import { logServerError } from "./errors";
import { tenantVisitEnabledForOrg, tenantVisits } from "./b088-visit";
import { timeLeadApplies, visitWhen } from "./b088-visit-rules";
import { tenantPayee } from "./payee";
import { tenantPayeeDisplay } from "./payee-rules";
import { tenantRepairs } from "./queries";
import { tenantHomeRead } from "./b090-tenant-home-reader";
import { homeRepairs, tenantHomeHeadline, tenantHomeWaiting, type HomeRepairStep, type TenantHomeHeadline } from "./b090-tenant-home-rules";
import type { Session } from "./types";

/**
 * Brand 3.0 B-090 slice 1, RT-HOME (TEN-54). Called only under brand_v3. Composes:
 *  - tenantHomeRead (v3-only: the selected lease's bill, billing months and the lease's waiting reports);
 *  - tenantRepairs (existing: the selected lease's repairs, under the tenant's own RLS).
 *  - tenantPayee (only for a waiting report, using the same gateway as the pay page).
 * "off" (tenant_payment_history not live for the org) hands the page back to the existing home body.
 * B-088 (with its tenant_visit item flag ON as well, PR-008; OFF reads nothing new) adds the visit read for the (at most three) open repairs: a time question becomes the card line with 「去確認」;
 * an agreed time 「師傅約 {date} {time} 到。」 with the 約好時間 badge; 授權進入 the informed line. Nothing else changes.
 */
export type HomeRepairTime = { state: "question" | "agreed" | "informed"; date: string; time: string };
export type TenantHomeRepair = { id: string; title: string; step: HomeRepairStep; time?: HomeRepairTime };
export type TenantHomeView =
  | { state: "off" }
  | { state: "error" }
  | { state: "ready"; headline: TenantHomeHeadline; waiting: boolean; ownerPendingMinor?: number; redo: boolean; currency: string; repairs: TenantHomeRepair[] };

type Deps = { read?: typeof tenantHomeRead; payee?: typeof tenantPayee; repairs?: typeof tenantRepairs; visits?: typeof tenantVisits; visitFlag?: typeof tenantVisitEnabledForOrg };

export async function tenantHomeView(session: Session, leaseId: string, deps: Deps = {}): Promise<TenantHomeView> {
  const read = deps.read ?? tenantHomeRead, readRepairs = deps.repairs ?? tenantRepairs, readVisits = deps.visits ?? tenantVisits;
  try {
    const home = await read(session, leaseId);
    if (home.state === "off") return { state: "off" };
    if (home.state !== "ready") return { state: "error" };
    const headline = tenantHomeHeadline(home.bill, home.facts);
    const open = homeRepairs(await readRepairs(session, leaseId));
    const visits = open.length && await (deps.visitFlag ?? tenantVisitEnabledForOrg)(session.orgId) ? await readVisits(session, leaseId, open.map(r => r.id)) : [];
    const repairs = open.map(r => {
      const v = visits.find(x => x.ticketId === r.id);
      const time = v?.start && timeLeadApplies(r.status) && (v.state === "question" || v.state === "agreed" || v.state === "informed")
        ? { state: v.state, ...visitWhen(v.start, v.timezone, session.locale) } : undefined;
      return time ? { id: r.id, title: r.title, step: r.step, time } : { id: r.id, title: r.title, step: r.step };
    });
    const waiting = tenantHomeWaiting(headline, home.facts);
    const view = { state: "ready" as const, headline, waiting, redo: home.redo, currency: home.bill.currency, repairs };
    if (!waiting) return view;
    // TEN-51-AC5: keep account details out of the home view, including the holder's name.
    try {
      const display = tenantPayeeDisplay(await (deps.payee ?? tenantPayee)(session, leaseId, true));
      if (display.kind === "account" && display.account.owner_contact_id) {
        return { ...view, ownerPendingMinor: home.facts.pendingMinor };
      }
    } catch (error) {
      logServerError("b090_tenant_home_payee", error);
    }
    return view;
  } catch (error) {
    logServerError("b090_tenant_home", error);
    return { state: "error" };
  }
}
