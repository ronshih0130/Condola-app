import { actionChangeAnswer, actionChooseVisitAgain, actionRespondTime, actionTenantRepairV3, actionWithdrawEntry } from "@/server/b088-visit-actions";
import { tenantVisits } from "@/server/b088-visit";
import type { TenantRepairProgress, TenantRepairView } from "@/server/b090-tenant-lease-repair";
import { logServerError } from "@/server/errors";
import type { HelperForm } from "@/server/helper-report";
import type { Session } from "@/server/types";
import type { NewRepairLabels } from "../v3/tenant/repair-new-visit";
import type { RepairParams } from "../v3/tenant/repair-route";
import { TenantRepairListV4, TenantRepairNewV4, TenantRepairProgressV4, repairProblem } from "./tenant-repair";

export { TenantRepairErrorV4 } from "./tenant-repair";
type FormAction = (formData: FormData) => void | Promise<void>;

/** When somebody comes to the tenant's own open repairs, for the list's second line. A failed read leaves the stage's own sentence. */
async function openVisits(session: Session, leaseId: string, view: Extract<TenantRepairView, { state: "list" }>) {
  const ids = view.visitsOn ? view.repairs.filter(r => r.stage === "reported" || r.stage === "dispatched").slice(0, 20).map(r => r.id) : [];
  return ids.length ? tenantVisits(session, leaseId, ids).catch(error => { logServerError("b4_repair_list_visits", error); return []; }) : [];
}

/** `/t/repair` without a repair of the tenant's own: the list, or the form behind 「新增報修」 (`?new=1`, and `?new=helper` from the LINE group). */
export async function TenantRepairStartV4({ view, session, leaseId, company, params, helper, closed, labels, ticket }: {
  view: Extract<TenantRepairView, { state: "list" }>; session: Session; leaseId: string; company: string; params: RepairParams;
  helper: HelperForm | null; /** The chat group's lease is not (or no longer) the reader's: no form. */ closed: boolean; labels: NewRepairLabels; ticket: FormAction;
}) {
  const message = repairProblem(session.locale, closed ? "errors.notFound" : params.error, labels.refused), group = helper !== null;
  // Without the visit times the form posts to today's action, which comes back to `/t/repair?error=`.
  const refusedForm = !view.visitsOn && Boolean(params.error) && params.error !== "errors.notFound";
  if (!closed && !params.id && !params.done && (params.new || refusedForm)) return <TenantRepairNewV4 locale={session.locale} leaseId={leaseId} group={group} message={message} words={labels} visitsOn={Boolean(view.visitsOn)}
    prefill={helper?.draft ?? undefined} helperDraft={helper?.draftId} requestId={globalThis.crypto.randomUUID()} create={actionTenantRepairV3} ticket={ticket} />;
  return <TenantRepairListV4 view={view} visits={await openVisits(session, leaseId, view)} locale={session.locale} company={company} message={message} canReport={!closed} group={group} sent={Boolean(params.done)} />;
}

/** `/t/repair?id=`: one repair of the tenant's own. */
export function TenantRepairOpenV4({ view, session, company, params, group, refused, kept, cancel }: {
  view: Extract<TenantRepairView, { state: "progress" }>; session: Session; company: string; params: RepairParams; group: boolean;
  refused: Record<string, string>; kept: { repair: TenantRepairProgress; keep: string }; cancel: FormAction;
}) {
  const { repair } = view, cancelling = params.cancel === "1" && repair.status === "open";
  return <TenantRepairProgressV4 view={view} kept={kept.repair} locale={session.locale} calendar={session.calendar} company={company} group={group} cancelling={cancelling}
    failed={params.failed === "1" && Boolean(repair.visit)} message={repairProblem(session.locale, params.error, refused)} cancel={cancel}
    controls={repair.visit ? { sheet: cancelling ? null : params.change === "1" ? "change" : params.withdraw === "1" ? "withdraw" : null, keep: kept.keep, requestId: globalThis.crypto.randomUUID(),
      respond: actionRespondTime, withdraw: actionWithdrawEntry, chooseAgain: actionChooseVisitAgain, changeAnswer: actionChangeAnswer } : undefined} />;
}
