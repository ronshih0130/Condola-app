import { requireCurrentConsent } from "@/server/consent-gate";
import Link from "@/components/link";
import { headers } from "next/headers";
import { notFound } from "next/navigation";
import { makeT } from "@/i18n";
import { RepairPayerNote, RepairPostExpense } from "@/components/repair-post-expense";
import { RepairCostBooked, type BookedRepairCost } from "@/components/repair-cost-booked";
import { RepairSaved } from "@/components/repair-saved";
import { RepairSeen } from "@/components/repair-seen";
import { RepairThread } from "@/components/repair-thread";
import { VendorDispatch } from "@/components/vendor-dispatch";
import { ErrorBanner, PageHeader, statusKey } from "@/components/ui";
import { bookedCostLine } from "@/lib/repair-cost-words";
import { COST_BEARER_KEY, REPAIR_CAT_KEY, REPAIR_STATUSES } from "@/lib/repair-labels";
import { actionSaveRepair } from "@/server/actions";
import { canTicketPhotos, can } from "@/server/perms";
import { isUuid, minorToInput } from "@/server/repair-rules";
import { ticketDetail } from "@/server/queries";
import { BOOKED_STATUSES, bookedAs } from "@/server/repair-cost-rules";
import { moneyLabel } from "@/server/format";
import { displaySampleName } from "@/server/sandbox-data";
import { getSession } from "@/server/session";
import { loadVendorDispatch } from "@/server/vendor-repair";
import { ticketPhotoRecovery } from "@/server/upload-recovery";
import { ApprovalPanel } from "./approval-panel";
import { brandV3EnabledForOrg } from "@/server/brand-v3";
import { loadTicketRelay } from "@/server/b3-ticket-relay";
import { TicketRelayV3 } from "@/components/v3/m/tickets/ticket-relay";
import { TicketDocumentsV3 } from "@/components/v3/m/tickets/ticket-documents";
import { loadTicketDocuments } from "@/server/gs32-vendor-docs";
import { EstimateApproverRemoved, TicketEstimatesV3 } from "@/components/v3/m/tickets/ticket-estimates";
import { VisitAgainCard } from "@/components/v3/m/tickets/visit-again";
import { VisitAnswer, VisitAnswerCard } from "@/components/v3/m/tickets/visit-answer";
import { agreementStop } from "@/components/v3/m/tickets/agreement-words";
import { TicketVisitCard } from "@/components/v3/m/tickets/ticket-visit";
import { vendorVisitCopy } from "@/i18n/lanes/brand-v3-vendor-visit";
import { loadStaffVisit } from "@/server/b095-vendor-visit";
import { agreedTimeLineNote, approvalLineNotes, reopenedLineNotes, visitLineNote } from "@/server/line/staff-note";
import { joinEstimateAnswer, joinVisitNotice } from "@/server/join-card";
import { loadTicketEstimatesV3 } from "@/server/b066-estimate-versions";
import { loadProxyAcceptanceContext } from "@/server/b119-vendor-acceptance";
import { VendorAcceptanceHost } from "@/components/v3/m/tickets/vendor-acceptance-host";
import { loadStaffReopenOffer } from "@/server/b097-vendor-close";
import { TicketReopenV3 } from "@/components/v3/m/tickets/ticket-reopen";
import { repairsOpsCopy } from "@/i18n/lanes/brand-v3-repairs-ops";
import { Suspense } from "react";
import { PageSkeleton, Skeleton } from "@/components/v3/kit/skeleton";
import { StaffRepairRouteV4 } from "@/components/v4/staff-repair-route";
import { pageBrandV4 } from "@/server/brand-v4";

export const dynamic = "force-dynamic";

async function TicketDetailBody({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ error?: string; vendor?: string; saved?: string; expense?: string; voided?: string }>;
}) {
  await requireCurrentConsent(undefined, "page");
  const { id } = await params;
  if (!isUuid(id)) notFound();
  const session = await getSession();
  const t = makeT(session.locale);
  const query = await searchParams;
  const brandV3 = await brandV3EnabledForOrg(session.orgId);
  const detail = await ticketDetail(session, id, brandV3);
  if (!detail) notFound();
  const canWrite = can(session, "tickets.update");
  const canPost = can(session, "exp.add");
  const headerList = await headers();
  const host = headerList.get("x-forwarded-host") || headerList.get("host") || "";
  const proto = headerList.get("x-forwarded-proto") || (host.startsWith("localhost") || host.startsWith("127.") ? "http" : "https");
  const dispatch = await loadVendorDispatch(session, id, host ? `${proto}://${host}` : "");
  const uploadRecovery = canWrite ? await ticketPhotoRecovery(session, id) : null;
  const ticket = detail.ticket;
  const assignedVendorName = ticket.assigned_vendor_name ? displaySampleName(ticket.assigned_vendor_name) : null;
  const currency = ticket.currency || ticket.property_currency;
  const readonly = t("i_repair_readonly_role");
  // One repair, one expense: with it neither 「記入支出草稿」 nor the vendor card's 「核對費用」 can do anything.
  const hasExpense = Boolean(ticket.expense_id && ticket.expense_status !== "void");
  // MGT-218-AC5: once it is booked, payer and cost are text here. A draft still takes them from this form.
  const booked: BookedRepairCost | null = hasExpense && BOOKED_STATUSES.includes(ticket.expense_status ?? "") ? {
    payer: ticket.cost_bearer, cost: ticket.final_cost,
    expense: { id: ticket.expense_id!, status: ticket.expense_status!, billTo: ticket.expense_payer!, amount: ticket.expense_amount!,
      day: ticket.expense_day!, month: ticket.expense_month ?? null, start: ticket.expense_start ?? null },
  } : null;
  const bookedFor = booked && bookedAs(booked, booked.expense);
  const waitingCost = ticket.final_cost ?? dispatch?.job?.reportedCost ?? null;
  // MGT-215-AC1: only the expense this repair is linked to, with the cost it was made from.
  const savedExpense = canPost && query.expense && query.expense === ticket.expense_id && ticket.final_cost ? ticket.expense_id : null;
  // MGT-150 (TK-RELAY / TK-RELAY-MNT): brand_v3 only; the relay reader owns its own admission.
  const relay = brandV3 ? await loadTicketRelay(session, ticket.id) : null;
  const reopenOffer = relay ? await loadStaffReopenOffer({ brandV3: true, canWrite, session, ticketId: ticket.id, status: ticket.status }) : null;
  const visitRead = relay && canWrite && session.kind==="staff" && ["admin","manager"].includes(session.role??"")
    ? await loadStaffVisit(session,ticket.id).then(value=>({value,failed:false})).catch(()=>({value:null,failed:true}))
    : {value:null,failed:false};
  const visit=visitRead.value;
  // PLT-55-AC16a: the tenant who doesn't know the agreed time, else the vendor.
  const lineNote = visit?.state === "agreed" ? await agreedTimeLineNote(session, ticket.id)
    : visit?.state === "question" ? await visitLineNote(session, ticket.id, "question") : undefined;
  const reopenedNotes = relay && canWrite && dispatch?.job ? await reopenedLineNotes(session, ticket.id) : [];
  // PLT-77-AC11. Read on its own: a repair without the visit feature still has to say it.
  const visitNotice = brandV3 && canWrite && session.kind==="staff" ? await joinVisitNotice(session,ticket.id).catch(()=>null) : null;
  // GS-32 DOC-VOID (m-docs): vendor_docs_v3 + brand_v3 + vendor_documents; OFF renders nothing.
  const documents = relay ? await loadTicketDocuments(session, ticket.id).catch(() => null) : null;
  // B-066 m-est (CEO 2026-11-21 16:55 PST): brand_v3 plus the existing estimate/approval permissions; read only.
  const estimates = relay ? await loadTicketEstimatesV3(session, ticket.id) : null;
  const approvalNotes = estimates?.state === "ready" && estimates.rows.some(row => row.isCurrent && row.state === "pending_approval")
    ? await approvalLineNotes(session, ticket.id) : [];
  // PLT-77: the person who approved the current estimate may have had the join cancelled since.
  const estimateAnswer = relay ? await joinEstimateAnswer(session, ticket.id) : null;
  // B-119 B3 (MGT-152-AC4): vendor_proxy_acceptance + brand_v3; the SQL context read owns admission and eligibility.
  const proxyAcceptance = relay && canWrite && session.kind==="staff" && ["admin","manager"].includes(session.role??"")
    ? await loadProxyAcceptanceContext(session, ticket.id).catch((error: unknown) => {
      console.error("b119: proxy acceptance context unavailable", error instanceof Error ? error.message : "unknown");
      return null;
    }) : null;
  // Brand 4.0: the same reads, drawn by its own page.
  if (relay && await pageBrandV4(session.orgId)) return <StaffRepairRouteV4 session={session} query={query} canWrite={canWrite} canPost={canPost}
    read={{ detail, relay, dispatch, uploadRecovery, savedExpense, booked, reopenOffer, visitRead, lineNote, reopenedNotes, visitNotice, documents, estimates, approvalNotes, estimateAnswer, proxyAcceptance }} />;
  return (
    <>
      {relay ? <>
        {/* eslint-disable-next-line @next/next/no-css-tags */}
        <link rel="stylesheet" href="/brand/v3/ticket-relay.css" />
        <TicketRelayV3 relay={relay} place={displaySampleName(ticket.place)} item={ticket.title} locale={session.locale} />
        {reopenOffer ? <TicketReopenV3 key={ticket.id} ticketId={ticket.id} locale={session.locale} offer={reopenOffer} /> : null}
        {proxyAcceptance?.eligible ? <VendorAcceptanceHost key={`${ticket.id}:${proxyAcceptance.jobId}`} ticketId={ticket.id} jobId={proxyAcceptance.jobId}
          vendorName={proxyAcceptance.vendorName} place={displaySampleName(ticket.place)} /> : null}
        {documents?.state === "ready" ? <TicketDocumentsV3 locale={session.locale} currency={documents.currency} documents={documents.documents} /> : null}
        {estimates ? <TicketEstimatesV3 locale={session.locale} estimates={estimates} lineNotes={approvalNotes} /> : null}
        {estimateAnswer?.confirm ? <EstimateApproverRemoved locale={session.locale} /> : null}
      </> : <PageHeader
        title={`${t("i_repair_page")} #${ticket.number}`}
        crumb={<Link href="/m/tickets">{t("i_repair_back")}</Link>}
      />}
      {visitRead.failed?<section className="card pad" role="alert"><p>{vendorVisitCopy.unavailable}</p>
        <Link className="btn" href={`/m/tickets/${ticket.id}`}>{vendorVisitCopy.retry}</Link></section>:null}
      {visit||visitNotice?<>{/* eslint-disable-next-line @next/next/no-css-tags */}
        <link rel="stylesheet" href="/brand/v3/ticket-visit.css"/>
        <TicketVisitCard visit={visit} ticketId={ticket.id} subject={ticket.title}
          vendor={dispatch?.job?.vendorName??assignedVendorName} nowIso={new Date().toISOString()} locale={session.locale} notice={visitNotice} lineNote={lineNote} stop={agreementStop(dispatch,relay,new Date().toISOString())}
          answer={visit?<VisitAnswer session={session} ticketId={ticket.id} visit={visit}
            phone={{subject:ticket.title,vendor:dispatch?.job?.vendorName??assignedVendorName,nowIso:new Date().toISOString()}}/>:null}/></>:null}
      {relay&&canWrite&&session.kind==="staff"&&["admin","manager"].includes(session.role??"")&&!visitRead.failed&&!visit?.choice
        ?<VisitAgainCard session={session} ticketId={ticket.id}/>:null}
      {visit&&!visit.choice?<VisitAnswerCard session={session} ticketId={ticket.id} visit={visit}/>:null}
      {query.error === "errors.ownerPart" && waitingCost
        ? <div className="alert bad" data-testid="error-banner">{t("i_cost_part_wrong", { cost: moneyLabel(waitingCost, currency, session.locale) })}</div>
        : <ErrorBanner t={t} error={query.error} />}
      {query.voided === "1" ? <div className="alert ok" data-testid="expense-voided">{t("i_expense_voided")}</div> : null}
      {relay ? null : <h2>
        #{ticket.number} {ticket.title}
      </h2>}
      <p className="muted">
        {can(session, "props.view") ? <Link href={`/m/properties/${ticket.property_id}`} data-testid="repair-property">
          {displaySampleName(ticket.property_name)}
        </Link> : displaySampleName(ticket.property_name)}
        {displaySampleName(ticket.place.replace(ticket.property_name, ""))} · {t(REPAIR_CAT_KEY[ticket.category] ?? "i_cat_other")}
      </p>
      {ticket.description ? <p>{ticket.description}</p> : null}
      <div className="grid2">
        <form className="card pad" action={canWrite ? actionSaveRepair : undefined} autoComplete="off" data-testid="repair-record">
          <input type="hidden" name="ticketId" value={ticket.id} />
          <RepairSeen ticket={ticket} booked={Boolean(booked)} vendor={!brandV3} />
          <div className="fg">
            <label className="f">{t("i_status")}</label>
            <select className="inp" name="status" defaultValue={ticket.status} disabled={!canWrite} data-testid="repair-status">
              {REPAIR_STATUSES.map((status) => (
                <option key={status} value={status}>
                  {t(statusKey(status))}
                </option>
              ))}
            </select>
          </div>
          {brandV3 ? (
            <div className="fg">
              <label className="f" htmlFor="repair-current-handler">{repairsOpsCopy(session.locale).current}</label>
              <output id="repair-current-handler">{assignedVendorName || "—"}</output>
            </div>
          ) : (
            <div className="fg">
              <label className="f">{t("i_repair_vendor")}</label>
              <input className="inp" name="vendorName" defaultValue={ticket.vendor_name ?? ""} disabled={!canWrite} data-testid="repair-vendor" />
            </div>
          )}
          <div className="fg">
            <label className="f">
              {t("i_repair_estimate")} ({currency})
            </label>
            <input
              className="inp"
              name="estimated"
              inputMode="decimal"
              defaultValue={minorToInput(ticket.estimated_cost)}
              disabled={!canWrite}
              data-testid="repair-estimate"
            />
          </div>
          {booked ? <RepairCostBooked booked={booked} canOpen={canPost} currency={currency} t={t} locale={session.locale} /> : <>
          <div className="fg">
            <label className="f">
              {t("i_repair_final")} ({currency})
            </label>
            <input
              className="inp"
              name="finalCost"
              inputMode="decimal"
              defaultValue={minorToInput(ticket.final_cost)}
              disabled={!canWrite}
              data-testid="repair-final"
            />
          </div>
          <div className="fg">
            <label className="f">{t("i_repair_bearer")}</label>
            <select className="inp" name="costBearer" defaultValue={ticket.cost_bearer} disabled={!canWrite} aria-describedby="repair-payer-note" data-testid="repair-bearer">
              {Object.entries(COST_BEARER_KEY).map(([value, key]) => (
                <option key={value} value={value}>
                  {t(key)}
                </option>
              ))}
            </select>
            <RepairPayerNote message={t("i_expense_payer")} />
          </div>
          </>}
          <div className="fg">
            <label className="f">{t("i_repair_scheduled")}</label>
            <input className="inp" type="date" name="scheduledOn" defaultValue={ticket.scheduled_on ?? ""} disabled={!canWrite} data-testid="repair-scheduled" />
          </div>
          <div className="fg">
            <label className="f">{t("i_repair_completed")}</label>
            <input className="inp" type="date" name="completedOn" defaultValue={ticket.completed_on ?? ""} disabled={!canWrite} data-testid="repair-completed" />
          </div>
          <div className="fg">
            <label className="f">{t("i_note")}</label>
            <textarea className="inp" name="note" defaultValue="" disabled={!canWrite} data-testid="repair-note" />
          </div>
          {canWrite ? (
            <label className="small">
              <input type="checkbox" name="internal" /> {t("i_repair_internal")}
              <div className="tiny muted">{t("i_repair_internal_hint")}</div>
            </label>
          ) : null}
          {booked ? null : hasExpense ? (
            <p data-testid="repair-expense-linked">{t("i_repair_expense_linked")}{" "}
              {canPost ? <Link href={`/m/expenses/${ticket.expense_id}`} data-testid="repair-expense-view">{t("i_repair_saved_view")}</Link> : null}</p>
          ) : canPost && canWrite ? (
            <RepairPostExpense label={t("i_repair_post_expense")} hint={t("i_repair_expense_hint")} currency={currency} locale={session.locale}
              waitingCost={dispatch?.job?.cost === "check" && !dispatch.job.revoked ? Number(dispatch.job.reportedCost) : 0} />
          ) : null}
          <div style={{ marginTop: 12 }}>
            <button
              className="btn pri"
              type="submit"
              disabled={!canWrite}
              aria-disabled={!canWrite}
              title={canWrite ? undefined : readonly}
              data-testid={canWrite ? "repair-save" : "repair-save-disabled"}
            >
              {t("i_repair_save")}
            </button>
            <RepairSaved stamp={canWrite && query.saved ? query.saved : null}>
              {savedExpense ? <>
                {t("i_repair_saved_expense", { amount: moneyLabel(ticket.final_cost!, currency, session.locale) })}{" "}
                <Link href={`/m/expenses/${savedExpense}`} data-testid="repair-saved-expense">{t("i_repair_saved_view")}</Link>
              </> : t("i_saved")}
            </RepairSaved>
          </div>
          {canWrite ? null : <p className="tiny muted">{readonly}</p>}
        </form>
        <div className="card pad">
          <RepairThread
            ticketId={ticket.id}
            comments={detail.comments}
            photos={detail.photos}
            t={t}
            locale={session.locale}
            calendar={session.calendar}
            canComment={canWrite}
            canUpload={canTicketPhotos(session)}
            canViewPhotos={canTicketPhotos(session)}
            hiddenPhotoCount={detail.hiddenPhotoCount}
            allowInternal={canWrite}
            returnTo="staff"
            uploadRecovery={uploadRecovery}
          />
        </div>
      </div>
      <ApprovalPanel session={session} ticketId={ticket.id} estimatesV3={estimates !== null && estimates.state !== "off"} />
      {dispatch ? (
        <VendorDispatch
          lineNotes={reopenedNotes}
          bookedLine={bookedFor && bookedCostLine(t, bookedFor, moneyLabel(booked!.expense.amount, currency, session.locale))}
          draftId={hasExpense && !booked && canPost ? ticket.expense_id : null}
          ticketId={ticket.id}
          canDispatch={canWrite}
          canConfirm={canWrite && canPost && !hasExpense}
          job={dispatch.job}
          vendors={dispatch.vendors}
          selectedVendorId={query.vendor && isUuid(query.vendor) ? query.vendor : ""}
          currency={currency}
          t={t}
          locale={session.locale}
          calendar={session.calendar}
        />
      ) : null}
    </>
  );
}

/** MGT-116-AC7 / G-LOAD (CoS 12/21): Brand 3.0 staff stream the ticket body behind the kit skeleton; v2 renders it directly. */
export default async function TicketDetailPage(props: Parameters<typeof TicketDetailBody>[0]) {
  await requireCurrentConsent(undefined, "page");
  const session = await getSession();
  if (session.kind !== "staff" || !(await brandV3EnabledForOrg(session.orgId))) return TicketDetailBody(props);
  return <Suspense fallback={<TicketSkeleton />}><TicketDetailBody {...props} /></Suspense>;
}

function TicketSkeleton() {
  return <PageSkeleton>
    <Skeleton delay={false} kind="line" width={60} />
    <Skeleton delay={false} kind="block" height={80} />
    <Skeleton delay={false} kind="rows" rows={3} columns={2} />
  </PageSkeleton>;
}
