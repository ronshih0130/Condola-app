import { loadTenantReopenPending } from "./b097-vendor-close";
import { logServerError } from "./errors";
import { timeLeadApplies, visitWhen, type SlotKind, type TimeState, type TenantVisit, type VisitChoice } from "./b088-visit-rules";
import { tenantRecordedAnswer, tenantVisitAsk, tenantVisitEnabledForOrg, tenantVisits, type RecordedAnswer, type VisitAsk } from "./b088-visit";
import { homeRepairStep } from "./b090-tenant-home-rules";
import { tenantLeaseMoney, tenantRepairs, tenantSignedLeasePdfs, ticketDetail } from "./queries";
import { isUuid } from "./repair-rules";
import { tenantSharedRepairs, type SharedRepair } from "./mgt204-shared-repairs";
import { ticketPhotoRecovery } from "./upload-recovery";
import type { Session } from "./types";

/**
 * Brand 3.0 B-090 slice 3 (re-land, PENDING-RON PR-043): the read parts of RT-REPAIR (TEN-56-AC4/AC5) and RT-LEASE
 * (TEN-57-AC1). v3-only: called only from the brand_v3 ON branch of /t/repair and /t/lease. It composes the readers
 * those pages already call (tenantRepairs, ticketDetail, ticketPhotoRecovery, tenantLeaseMoney,
 * tenantSignedLeasePdfs) under the tenant's own RLS, unchanged and with the same
 * arguments. B-088 (only with its tenant_visit item flag ON as well, PR-008) adds one read: the visit choice and the time
 * state (app.b088_tenant_visits, service-only gateway that repeats the admission and both flags). With tenant_visit OFF
 * the visit view is exactly the B-090 read part. RM-REOPEN reads a scoped pending signal for an own working ticket.
 * The renewal question (B-089) has no data yet and is not modelled here.
 */

// ---------- RT-REPAIR ----------

/** Where a repair stands, from the ticket status only. The three open stages are RT-HOME's card steps. */
export type RepairStage = "reported" | "dispatched" | "working" | "done" | "cancelled";
export function repairStage(status: string): RepairStage | null {
  const open = homeRepairStep(status); // open/triaged → reported, assigned → dispatched, in_progress/on_hold → working
  if (open) return open;
  if (status === "resolved" || status === "closed") return "done";
  if (status === "cancelled") return "cancelled";
  return null; // an unknown status is never guessed
}

/** TEN-56-AC4 steps. 約好時間 is left out unless B-088's tenant_visit flag is on (a tenant-provable agreed time). */
export const REPAIR_STEPS = ["reported", "dispatched", "working", "done"] as const;
/** B-088 (tenant_visit ON): 已回報 → 已派工 → 約好時間 → 處理中 → 已完成. */
export const VISIT_REPAIR_STEPS = ["reported", "dispatched", "scheduled", "working", "done"] as const;
export type RepairStepId = (typeof VISIT_REPAIR_STEPS)[number];
export type RepairStep = { id: RepairStepId; state: "done" | "now" | "todo"; current: boolean; date: string | null };

/**
 * Steps before the current stage are done, the current one is "now" (已完成 is done and current). TEN-56-AC5: 已完成
 * carries the completion date when the ticket has a well-formed one. A cancelled repair has no steps.
 * B-088 (a time state is passed only with tenant_visit ON): the five steps with 約好時間; before work starts (已回報 /
 * 已派工) a time state moves the current step to 約好時間: unfinished ("now") while the tenant is asked or waits for a
 * new time (TEN-56-AC9 Q28), done once agreed or, under 授權進入, informed. Without a time state: today's four steps.
 */
export function repairSteps(stage: RepairStage, completedOn: string | null, time?: TimeState): RepairStep[] {
  if (stage === "cancelled") return [];
  const ids: readonly RepairStepId[] = time === undefined ? REPAIR_STEPS : VISIT_REPAIR_STEPS;
  const scheduled = (stage === "reported" || stage === "dispatched") && time !== undefined && time !== "none";
  const at = ids.indexOf(scheduled ? "scheduled" : stage);
  const currentDone = (id: RepairStepId) => id === "done" || (id === "scheduled" && (time === "agreed" || time === "informed"));
  const date = stage === "done" && completedOn && /^\d{4}-\d{2}-\d{2}$/.test(completedOn) ? completedOn : null;
  return ids.map((id, i) => ({
    id,
    state: i < at || (i === at && currentDone(id)) ? "done" : i === at ? "now" : "todo",
    current: i === at,
    date: id === "done" ? date : null,
  }));
}

export type TenantRepairRow = { id: string; number: string; title: string; category: string; stage: RepairStage | null };
type Detail = NonNullable<Awaited<ReturnType<typeof ticketDetail>>>;
/** B-088: the tenant's visit choice and the time state, already reduced for the page (no ids beyond the proposal). */
export type TenantRepairVisit = {
  choice: VisitChoice | null; currentSlots: SlotKind[]; state: TimeState; appointmentId: string | null;
  when: { date: string; time: string } | null;
  proposalReason?: string | null;
  phoneAgreed?: boolean;
  autoSlot?: SlotKind | null;
  /** TEN-56-AC12, MGT-205-AC10: no answer counts, so the tenant is asked: the reopen it is for, "" when never reopened. */
  chooseAgain?: string;
  /** The company entered this repair. */
  byStaff?: true;
  /** 授權進入 can be taken back; "without_times" by somebody who no longer lives there. */
  withdraw?: "with_times" | "without_times";
  /** MGT-205-AC3: the answer is the company's note, never shown as the tenant's own. */
  recorded?: RecordedAnswer;
};
export type TenantRepairProgress = {
  id: string; number: string; title: string; description: string | null; category: string; status: string;
  stage: RepairStage; steps: RepairStep[]; visit?: TenantRepairVisit;
  /** RM-REOPEN: a tenant-safe signal of a reopen, never the staff reason. */
  reopened?: true;
};
/** PLT-60-AC14f-4: a repair of somebody else on the lease. Category, progress and the agreed visit time, nothing else. */
export type TenantSharedRepairRow = {
  repairCategory: string | null; category: string; stage: RepairStage | null; steps: RepairStep[]; when: { date: string; time: string } | null;
};
export type TenantRepairView =
  | { state: "error" }
  /** visitsOn: B-088's tenant_visit flag (with brand_v3) — the 新增報修 form gains the visit section. */
  | { state: "list"; repairs: TenantRepairRow[]; shared?: TenantSharedRepairRow[]; visitsOn?: true }
  | { state: "progress"; repair: TenantRepairProgress; comments: Detail["comments"]; photos: Detail["photos"];
      uploadRecovery: Awaited<ReturnType<typeof ticketPhotoRecovery>> };

export type RepairDeps = { repairs?: typeof tenantRepairs; detail?: typeof ticketDetail; recovery?: typeof ticketPhotoRecovery;
  visits?: typeof tenantVisits; visitFlag?: typeof tenantVisitEnabledForOrg; recorded?: typeof tenantRecordedAnswer; reopenPending?: typeof loadTenantReopenPending;
  visitAsk?: typeof tenantVisitAsk; shared?: typeof tenantSharedRepairs };

/** Time leads before work starts or during a reopened turn; proposal id only where the tenant may answer. */
export function repairVisit(visit: TenantVisit | undefined, status: string, locale: "zh-TW" | "en", reopened = false, ask: VisitAsk | null = null): TenantRepairVisit {
  const state: TimeState = visit && (timeLeadApplies(status) || reopened) ? visit.state : "none";
  return {
    choice: visit?.choice ?? null, currentSlots: visit?.currentSlots ?? [], state,
    // Somebody who has left reads the agreed visit, without the buttons.
    appointmentId: (state === "question" || state === "agreed") && ask?.livesThere !== false ? visit?.appointmentId ?? null : null,
    when: visit?.start && (state === "question" || state === "agreed" || state === "informed") ? visitWhen(visit.start, visit.timezone, locale) : null,
    ...(ask && ask.chooseAgain !== null && visit ? { chooseAgain: ask.chooseAgain, ...(ask.byStaff ? { byStaff: true as const } : {}) } : {}),
    ...(ask?.mayWithdraw ? { withdraw: ask.livesThere ? "with_times" as const : "without_times" as const } : {}),
    ...(visit?.proposalReason!==undefined ? {proposalReason:state==="question"?visit.proposalReason:null,
      phoneAgreed:state==="agreed"&&visit.phoneAgreed===true,autoSlot:state==="agreed"?visit.autoSlot??null:null}:{}),
  };
}

function sharedRow(repair: SharedRepair, visitsOn: boolean, locale: Session["locale"]): TenantSharedRepairRow {
  const stage = repairStage(repair.status);
  const agreed = visitsOn && repair.visitAt !== null;
  return {
    repairCategory: repair.repairCategory, category: repair.category, stage,
    steps: stage ? repairSteps(stage, repair.completedOn, visitsOn ? (agreed ? "agreed" : "none") : undefined) : [],
    when: agreed ? visitWhen(repair.visitAt!, repair.timezone, locale) : null,
  };
}

/**
 * `/t/repair` (list) and `/t/repair?id=` (progress). A repair opens only when it is in the tenant's own selected
 * lease's list (the existing page's ownership check, run before the detail is read); anything else shows the list.
 * Costs, the vendor and internal lines are never copied into the view (TEN-56-AC4).
 */
export async function tenantRepairView(session: Session, leaseId: string, selectedId: string | undefined, deps: RepairDeps = {}): Promise<TenantRepairView> {
  const readRepairs = deps.repairs ?? tenantRepairs, readDetail = deps.detail ?? ticketDetail, readRecovery = deps.recovery ?? ticketPhotoRecovery;
  const readVisits = deps.visits ?? tenantVisits;
  try {
    // B-088 PR-008: the item flag, read fail-closed (a failed lookup is OFF, never a v3 visit read).
    const visitsOn = await (deps.visitFlag ?? tenantVisitEnabledForOrg)(session.orgId);
    const rows = await readRepairs(session, leaseId);
    const id = typeof selectedId === "string" && isUuid(selectedId) && rows.some(r => r.id === selectedId) ? selectedId : "";
    const detail = id ? await readDetail(session, id) : null;
    const own = detail && detail.ticket.id === id ? detail : null;
    if (own) {
      const t = own.ticket;
      const stage = repairStage(t.status);
      if (!stage) return { state: "error" };
      // Staff can reopen a repair into any open status, so every open repair asks (VEN-29-AC6).
      const reopenPending = stage !== "done" && stage !== "cancelled" ? await (deps.reopenPending ?? loadTenantReopenPending)(session, leaseId, t.id) : null;
      // Read before the visit: if staff reopen it in between, the form carries the older reopen and is refused.
      const ask = visitsOn && stage !== "done" && stage !== "cancelled" ? await (deps.visitAsk ?? tenantVisitAsk)(session, leaseId, t.id) : null;
      const currentVisit = visitsOn ? (await readVisits(session, leaseId, [t.id])).find(v => v.ticketId === t.id) : undefined;
      const reopenedTurn = reopenPending !== null;
      const recorded = currentVisit?.choice === "home" ? await (deps.recorded ?? tenantRecordedAnswer)(session, leaseId, t.id) : null;
      const visit = visitsOn ? { ...repairVisit(currentVisit, t.status, session.locale, reopenedTurn, ask), ...(recorded ? { recorded } : {}) } : undefined;
      // If the time changed between reads, use the same filtered visit for both the lead and the time.
      const reopened = reopenedTurn && (currentVisit
        ? currentVisit.state !== "agreed" && currentVisit.state !== "informed"
        : reopenPending === true);
      return {
        state: "progress",
        repair: { id: t.id, number: t.number, title: t.title, description: t.description, category: t.category, status: t.status, stage,
          steps: repairSteps(stage, t.completed_on, reopened ? undefined : visit?.state), ...(visit ? { visit } : {}), ...(reopened ? { reopened: true as const } : {}) },
        comments: own.comments.filter(c => !c.internal),
        photos: own.photos.filter(p => !p.internal),
        uploadRecovery: await readRecovery(session, t.id),
      };
    }
    const repairs = rows.map(r => ({ id: r.id, number: r.number, title: r.title, category: r.category, stage: repairStage(r.status) }));
    // The roommates' cards are extra. A failed read must not take the tenant's own repairs and the form down.
    const shared = await (deps.shared ?? tenantSharedRepairs)(session, leaseId, visitsOn)
      .then(found => found.map(r => sharedRow(r, visitsOn, session.locale)))
      .catch(error => { logServerError("mgt204_shared_repairs", error); return []; });
    return { state: "list", repairs, ...(shared.length ? { shared } : {}), ...(visitsOn ? { visitsOn: true as const } : {}) };
  } catch (error) {
    logServerError("b090_tenant_repair", error);
    return { state: "error" };
  }
}

// ---------- RT-LEASE ----------

type LeaseMoney = NonNullable<Awaited<ReturnType<typeof tenantLeaseMoney>>>;
type TermsInput = { currency: string; lease: Pick<LeaseMoney["lease"], "place" | "start_date" | "end_date" | "rent" | "deposit"> & { due_day: number | null } };
export type TenantLeaseTerms = {
  place: string; start: string; end: string; rentMinor: number; depositMinor: number; currency: string; dueDay: number | null;
};

/**
 * TEN-57-AC1 terms, read-only, from the existing tenant lease reader (tenantLeaseMoney): 物件／租期／租金／繳租日／押金.
 * A due day outside 1–31 is left out rather than shown wrong.
 */
export function tenantLeaseTerms(money: TermsInput): TenantLeaseTerms {
  const day = money.lease.due_day;
  const dueDay = typeof day === "number" && Number.isInteger(day) && day >= 1 && day <= 31 ? day : null;
  return {
    place: money.lease.place, start: money.lease.start_date, end: money.lease.end_date,
    rentMinor: Number(money.lease.rent), depositMinor: Number(money.lease.deposit), currency: money.currency, dueDay,
  };
}

export type TenantLeaseView =
  | { state: "error" }
  | { state: "empty" }
  | { state: "ready"; terms: TenantLeaseTerms; money: LeaseMoney; signedPdfs: Awaited<ReturnType<typeof tenantSignedLeasePdfs>> };

export type LeaseDeps = { money?: typeof tenantLeaseMoney; signed?: typeof tenantSignedLeasePdfs };

/** TEN-62: ordinary lease details need no ID document read. */
export async function tenantLeaseView(session: Session, leaseId: string, deps: LeaseDeps = {}): Promise<TenantLeaseView> {
  const readMoney = deps.money ?? tenantLeaseMoney, readSigned = deps.signed ?? tenantSignedLeasePdfs;
  try {
    const [money, signedPdfs] = await Promise.all([readMoney(session, leaseId), readSigned(session, leaseId)]);
    if (!money) return { state: "empty" };
    return { state: "ready", terms: tenantLeaseTerms(money), money, signedPdfs };
  } catch (error) {
    logServerError("b090_tenant_lease", error);
    return { state: "error" };
  }
}
