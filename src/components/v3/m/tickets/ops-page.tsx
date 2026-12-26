import React from "react";
import { headers } from "next/headers";
import { actionOpsDispatch, actionOpsDispatchNote, actionOpsProgress } from "../../../../server/b057-actions";
import { brandRepairList, brandRepairPanel, canManageRepairs, type RepairPanel } from "../../../../server/b057-repairs";
import { FlowError, logServerError } from "../../../../server/errors";
import { isUuid } from "../../../../server/repair-rules";
import type { Session } from "../../../../server/types";
import { loadVendorDispatch } from "../../../../server/vendor-repair";
import { todayRepairRows } from "../../../../server/b3-today-repairs";
import { pageBrandV4 } from "../../../../server/brand-v4";
import { DispatchPanelV4, DispatchedPanelV4, ProgressPanelV4, StaffRepairsForbiddenV4, StaffRepairsV4 } from "../../../v4/staff-repairs";
import { DispatchDrawer, DispatchedDrawer, ProgressDrawer, RepairsForbidden, RepairsView, repairsHref, type RepairsParams } from "./ops";

/** A 403 from the reader becomes the drawer's no-permission state; anything else the drawer's read error. */
function settle(read: Promise<RepairPanel>): Promise<RepairPanel> {
  return read.catch(error => error instanceof FlowError && error.key === "errors.forbidden" ? { state: "forbidden" as const } : { state: "unavailable" as const });
}

async function origin() {
  const h = await headers();
  const host = h.get("x-forwarded-host") || h.get("host") || "";
  const proto = h.get("x-forwarded-proto") || (host.startsWith("localhost") || host.startsWith("127.") ? "http" : "https");
  return host ? `${proto}://${host}` : "";
}

/** B-057 S2: the /m/tickets body while brand_v3 and daily_ops_panel are ON. */
export async function RepairsV3Page({ session, params }: { session: Session; params: RepairsParams }) {
  const locale = session.locale, v4 = await pageBrandV4(session.orgId);
  const Forbidden = v4 ? StaffRepairsForbiddenV4 : RepairsForbidden, Dispatch = v4 ? DispatchPanelV4 : DispatchDrawer;
  const Dispatched = v4 ? DispatchedPanelV4 : DispatchedDrawer, Progress = v4 ? ProgressPanelV4 : ProgressDrawer;
  // 4.0 groups the list by whose turn it is, as 今天 does. Without an answer the rows keep their own stage.
  const turns = v4 && canManageRepairs(session) ? todayRepairRows(session).catch((error: unknown) => { logServerError("b057_repair_turns", error); return null; }) : null;
  let data;
  try {
    data = await brandRepairList(session, { filter: params.filter });
  } catch (error) {
    if (error instanceof FlowError && error.key === "errors.forbidden") return <Forbidden locale={locale} />;
    logServerError("b057_repairs_page", error);
    data = { state: "unavailable" as const };
  }
  const closeHref = repairsHref({ filter: params.filter });
  const ticket = params.ticket && isUuid(params.ticket) ? params.ticket : "";
  let panel: React.ReactNode = null;
  const staleLink = params.panel === "dispatched" && data.state === "ready" &&
    data.rows.some(row => row.id === ticket && row.jobDeclined);
  if (data.state === "ready" && ticket && (params.panel === "dispatch" || params.panel === "progress" || staleLink)) {
    const requested = params.panel === "progress" ? "progress" : "dispatch";
    const p = await settle(brandRepairPanel(session, ticket, requested));
    if ((p.state === "ready" ? p.kind : requested) === "dispatch") {
      const dispatch = p.state === "ready" && p.dispatchable && canManageRepairs(session)
        ? await loadVendorDispatch(session, ticket, await origin()).catch(() => null) : null;
      panel = <Dispatch panel={p} locale={locale} params={params} closeHref={closeHref} action={actionOpsDispatch}
        vendors={dispatch ? dispatch.vendors.map(v => ({ id: v.id, name: v.name })) : null} />;
    } else {
      panel = <Progress panel={p} locale={locale} params={params} closeHref={closeHref} action={actionOpsProgress} />;
    }
  } else if (data.state === "ready" && params.panel === "dispatched" && ticket && canManageRepairs(session)) {
    const dispatch = await loadVendorDispatch(session, ticket, await origin()).catch(() => null);
    const job = dispatch?.job;
    // With vendor_link on, the vendor's page stays empty until staff press 「確認並分享」 on the repair's own page.
    const review = job?.link && job.linkOpen && !job.unreachable && job.sharing && !job.sharing.approved
      ? v4 ? `/m/tickets/${ticket}?sheet=sharing` : `/m/tickets/${ticket}#vendor-shared-description` : null;
    panel = <Dispatched locale={locale} closeHref={closeHref}
      dispatched={job && review ? { vendor: job.vendorName, review } : job?.unreachable ? { vendor: job.vendorName, link: null } : job && job.linkOpen && job.link ? { vendor: job.vendorName, link: job.link, ...(job.lineMessage ? { lineMessage: job.lineMessage } : {}) } : null}
      noteRetry={params.note === "failed" ? { ticketId: ticket, filter: params.filter && ["cancelled", "dispatch", "progress"].includes(params.filter) ? params.filter : "", action: actionOpsDispatchNote } : null} />;
  }
  if (v4) return <StaffRepairsV4 data={data} turns={await turns} locale={locale} params={params} panel={panel} />;
  return <RepairsView viewerRole={session.role ?? "manager"} data={data} locale={locale} params={params} panel={panel} />;
}
