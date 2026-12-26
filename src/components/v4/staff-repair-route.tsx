import { redirect } from "next/navigation";
import { ApprovalPanel } from "@/app/m/tickets/[id]/approval-panel";
import { actionOpsProgress } from "@/server/b057-actions";
import { dailyOpsPanelEnabledForOrg } from "@/server/b057-daily-ops-flags";
import { brandRepairPanel } from "@/server/b057-repairs";
import type { TicketEstimatesV3 as Estimates } from "@/server/b066-estimate-versions";
import type { StaffVisit } from "@/server/b095-vendor-visit";
import type { StaffReopenOffer } from "@/server/b097-vendor-close";
import type { loadProxyAcceptanceContext } from "@/server/b119-vendor-acceptance";
import { logServerError } from "@/server/errors";
import type { loadTicketDocuments } from "@/server/gs32-vendor-docs";
import type { joinEstimateAnswer } from "@/server/join-card";
import { can, canTicketPhotos } from "@/server/perms";
import { displaySampleName } from "@/server/sandbox-data";
import type { Session } from "@/server/types";
import { TicketDocumentsV3 } from "../v3/m/tickets/ticket-documents";
import { EstimateApproverRemoved, TicketEstimatesV3 } from "../v3/m/tickets/ticket-estimates";
import { TicketReopenV3 } from "../v3/m/tickets/ticket-reopen";
import { VendorAcceptanceHost } from "../v3/m/tickets/vendor-acceptance-host";
import { VisitAgainCard } from "../v3/m/tickets/visit-again";
import { VisitAnswer, VisitAnswerCard } from "../v3/m/tickets/visit-answer";
import { StaffRepairV4, type StaffRepairPropsV4 as Page } from "./staff-repair";
import { ProgressPanelV4 } from "./staff-repairs";

type Read = Pick<Page, "detail" | "relay" | "dispatch" | "uploadRecovery" | "savedExpense" | "booked" | "lineNote" | "reopenedNotes" | "visitNotice"> & {
  reopenOffer: StaffReopenOffer | null; visitRead: { value: StaffVisit | null; failed: boolean }; approvalNotes: readonly string[]; estimates: Estimates | null;
  documents: Awaited<ReturnType<typeof loadTicketDocuments>> | null; estimateAnswer: Awaited<ReturnType<typeof joinEstimateAnswer>>; proxyAcceptance: Awaited<ReturnType<typeof loadProxyAcceptanceContext>> | null;
};

/** `/m/tickets/[id]` in Brand 4.0. The route has already checked the person and read everything, exactly as for 3.0; the parts of 3.0 shown here keep their own conditions. */
export async function StaffRepairRouteV4({ session, query, canWrite, canPost, read }: { session: Session; query: Page["query"]; canWrite: boolean; canPost: boolean; read: Read }) {
  const { detail, dispatch, visitRead, estimates, documents, proxyAcceptance } = read, { ticket } = detail, { locale } = session, visit = visitRead.value, nowIso = new Date().toISOString();
  const assigned = ticket.assigned_vendor_name ? displaySampleName(ticket.assigned_vendor_name) : null, vendor = dispatch?.job?.vendorName ?? assigned;
  const manages = canWrite && session.kind === "staff" && ["admin", "manager"].includes(session.role ?? ""), progress = canWrite && await dailyOpsPanelEnabledForOrg(session.orgId, { v3: async () => true });
  const panel = progress && query.sheet === "progress" ? await brandRepairPanel(session, ticket.id, "progress").catch((error: unknown) => { logServerError("b057_repair_panel", error); return { state: "unavailable" as const }; }) : null;
  // The vendor declined: 更新進度 is 派工 then, and its panel stands on the list, as in 3.0.
  if (panel?.state === "ready" && panel.kind === "dispatch") redirect(`/m/tickets?panel=progress&ticket=${ticket.id}`);
  return <StaffRepairV4 detail={detail} relay={read.relay} dispatch={dispatch} visit={visit} visitFailed={visitRead.failed} visitNotice={read.visitNotice} lineNote={read.lineNote} reopenedNotes={read.reopenedNotes}
    can={{ write: canWrite, post: canPost, photos: canTicketPhotos(session), progress, home: can(session, "props.view") }} uploadRecovery={read.uploadRecovery} savedExpense={read.savedExpense} booked={read.booked} query={query} nowIso={nowIso} locale={locale} calendar={session.calendar}
    answer={visit ? <VisitAnswer session={session} ticketId={ticket.id} visit={visit} phone={{ subject: ticket.title, vendor, nowIso }} /> : null}
    asks={<>{manages && !visitRead.failed && !visit?.choice ? <VisitAgainCard session={session} ticketId={ticket.id} /> : null}{visit && !visit.choice ? <VisitAnswerCard session={session} ticketId={ticket.id} visit={visit} /> : null}</>}
    reopen={read.reopenOffer ? <TicketReopenV3 key={ticket.id} ticketId={ticket.id} locale={locale} offer={read.reopenOffer} /> : null}
    more={<>
      {proxyAcceptance?.eligible ? <VendorAcceptanceHost key={`${ticket.id}:${proxyAcceptance.jobId}`} ticketId={ticket.id} jobId={proxyAcceptance.jobId} vendorName={proxyAcceptance.vendorName} place={displaySampleName(ticket.place)} /> : null}
      {estimates ? <TicketEstimatesV3 locale={locale} estimates={estimates} lineNotes={read.approvalNotes} /> : null}{read.estimateAnswer?.confirm ? <EstimateApproverRemoved locale={locale} /> : null}
      {documents?.state === "ready" ? <TicketDocumentsV3 locale={locale} currency={documents.currency} documents={documents.documents} /> : null}
      <ApprovalPanel session={session} ticketId={ticket.id} estimatesV3={estimates !== null && estimates.state !== "off"} />
    </>}
    progress={panel ? <ProgressPanelV4 panel={panel} locale={locale} params={{}} closeHref={`/m/tickets/${ticket.id}`} retryHref={`/m/tickets/${ticket.id}?sheet=progress`} action={actionOpsProgress} /> : null} />;
}
