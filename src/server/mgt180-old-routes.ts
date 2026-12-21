import { redirect } from "next/navigation";
import { brandV3EnabledForOrg } from "./brand-v3";
import { renewalLane } from "./b071-renewal-lane";
import { readRenewal } from "./b071-renewal";
import { readHandover } from "./handover";
import { readMgt180Lease } from "./mgt180-lease-page";
import { renewalNeedsIntent } from "../components/v3/m/properties/overview-data";
import { can } from "./perms";
import { isUuid } from "./repair-rules";
import type { Session } from "./types";

/**
 * MGT-180-AC2 (stories.md MGT-180, "Pages that become tabs"): under brand_v3 the 押金, 退租結算 (MGT-168), 點交 and
 * 續約 pages "redirect to the tab". Each old route calls this AFTER its own flag and permission checks, so who may open
 * what is unchanged; only where an admitted viewer lands changes. Nothing redirects when brand_v3 is OFF or its lookup
 * fails, for EN (the 3.0 lease page is zh-TW only), for a viewer the 3.0 lease page would refuse (props.view), or when
 * the tab would not show. 續約 redirects only while the tab shows (MGT-130-AC1); otherwise the old route keeps its
 * read-only intents (OQ-8). Read only; nothing here writes or sends (AC6).
 */
export type Mgt180OldRoute = "deposit" | "settlement" | "handover" | "renewal";
type Deps = {
  brand?: (orgId: string) => Promise<boolean>; handover?: (session: Session, leaseId: string) => Promise<unknown>;
  lease?: typeof readMgt180Lease; renewal?: typeof mgt180RenewalFacts;
};

/** 續約's tab and line-2 facts from the built B-071 reader (eligibility is its own `mutable`, MGT-130-AC1; OQ-8). */
export async function mgt180RenewalFacts(viewer: Session, id: string, status: string, deps: { lane?: typeof renewalLane; read?: typeof readRenewal } = {}) {
  const none = { tab: false, urgent: false, successor: null as string | null };
  if (await (deps.lane ?? renewalLane)(viewer.orgId).catch(() => "off" as const) !== "v3") return none;
  const view = await (deps.read ?? readRenewal)(viewer, () => ({ leaseId: id })).catch(() => null);
  if (!view) return none;
  const successor = typeof view.successorLeaseId === "string" && isUuid(view.successorLeaseId) ? view.successorLeaseId : null;
  const tab = status === "active" && !successor && (view.mutable === true || view.intentRevision > 0);
  return { tab, urgent: status === "active" && renewalNeedsIntent(view), successor };
}

/** The tab to land on, or null to keep the old page. */
export async function mgt180OldRouteTarget(session: Session, leaseId: string, tab: Mgt180OldRoute, deps: Deps = {}): Promise<string | null> {
  if (session.kind !== "staff" || session.locale !== "zh-TW" || !isUuid(leaseId)) return null;
  if (!(await (deps.brand ?? brandV3EnabledForOrg)(session.orgId).catch(() => false))) return null;
  // Decide on the LIVE effective session, through the 3.0 lease page's own admission (B-017 guard, props.view, live
  // membership role). A changed or revoked role that could not open the 3.0 page keeps the old route's own page.
  const read = await (deps.lease ?? readMgt180Lease)(session, leaseId);
  if (read.state !== "ready" || !can(read.viewer, "props.view")) return null;
  if (tab === "handover") {
    // OQ-078: P-ACC (live role) has no 點交 tab; the reader admits nobody else the old page would refuse.
    if (read.role === "accountant") return null;
    try { await (deps.handover ?? readHandover)(read.viewer, leaseId); } catch { return null; }
  }
  if (tab === "renewal" && !(await (deps.renewal ?? mgt180RenewalFacts)(read.viewer, leaseId, read.lease.status)).tab) return null;
  return `/m/leases/${leaseId}?tab=${tab}`;
}

/** Called by each old route after its own checks; redirects (throws) or returns. */
export async function mgt180OldRoute(session: Session, leaseId: string, tab: Exclude<Mgt180OldRoute, "renewal">): Promise<void> {
  const to = await mgt180OldRouteTarget(session, leaseId, tab);
  if (to) redirect(to);
}

/** The 續約 route reads its params lazily (B-071 design §6); they are read here only once the gates above pass. */
export async function mgt180RenewalOldRoute(session: Session, params: Promise<{ id: string }>): Promise<void> {
  if (session.kind !== "staff" || session.locale !== "zh-TW") return;
  if (!(await brandV3EnabledForOrg(session.orgId).catch(() => false))) return;
  const { id } = await params;
  const to = await mgt180OldRouteTarget(session, id, "renewal", { brand: async () => true });
  if (to) redirect(to);
}
