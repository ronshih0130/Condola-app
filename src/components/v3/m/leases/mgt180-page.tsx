import { mgt190 } from "../../../../i18n/lanes/brand-v3-mgt190";
import { actionCancelLease } from "../../../../server/mgt190-action";
import { CancelLease } from "./mgt180-cancel";
import { InviteLanding } from "./invite-landing";
import React, { Suspense } from "react";
import Link from "@/components/link";
import { notFound, redirect } from "next/navigation";
import { randomUUID } from "node:crypto";
import { brandV3EnabledForOrg } from "../../../../server/brand-v3";
import { readMgt180Bills, readMgt180Lease, type Mgt180Bills, type Mgt180Lease, type Mgt180LeaseRead, type Mgt180Tenant } from "../../../../server/mgt180-lease-page";
import { can } from "../../../../server/perms";
import { taipeiToday } from "../../../../server/money";
import { actionCollectSettledRent } from "../../../../server/expense-correction-action";
import { FlowError, logServerError } from "../../../../server/errors";
import type { Session } from "../../../../server/types";
import { displaySampleName } from "../../../../server/sandbox-data";
import { management } from "../../../../server/esign/access";
import { esignV3PresentationFor } from "../../../../server/esign/ui-v3";
import { esignFlowV3 } from "../../../../server/esign/v3";
import { paperContractAvailableFor } from "../../../../server/paper-contract-v3";
import { leaseInviteCardsV3, type TenantInviteCard } from "../../../../server/invite-card";
import { readCreateSigningBannerState } from "../../../../server/esign/create-signing-state";
import { realEmailLaneEnabled } from "../../../../server/real-email-lane";
import { receiptsEnabled, readReceipts } from "../../../../server/b011-receipts";
import { loadR3mo, r3moEnabled, type R3moRead } from "../../../../server/b011-r3mo";
import { depositTopupView } from "../../../../server/mf3-deposit-topup";
import { readHandover } from "../../../../server/handover";
import { tenantsWithoutRentReminder } from "../../../../server/rent-reminder-left-out";
import { mgt180RenewalFacts } from "../../../../server/mgt180-old-routes";
import { canReviewId, loadLeaseIdCheck } from "../../../../server/id-docs";
import { taipeiStamp } from "../../../../server/id-crypto";
import { moveInPreview } from "../../../../server/move-in-preview";
import { firstInvoicePlan } from "../../../../server/first-invoice-plan";
import { billingPreviewsEnabled } from "../../../../server/billing-preview-rules";
import { majorField } from "../../../../server/portfolio";
import { tx } from "../../../../server/db";
import { leaseRecordHistory, recordHistoryEnabledForOrg } from "../../../../server/b076-record-history";
import { presentAuditV3 } from "../../../../server/b073-audit";
import { errorText } from "../../../../i18n/errors";
import { makeT } from "../../../../i18n";
import { archiveCopy } from "../../../../i18n/record-archive";
import { inviteCardCopy } from "../../../../i18n/lanes/brand-v3-invite-card";
import { mgt169Copy } from "../../../../i18n/lanes/brand-v3-mgt169";
import { mgt172Copy } from "../../../../i18n/lanes/brand-v3-mgt172";
import { mgt180Copy } from "../../../../i18n/lanes/brand-v3-mgt180";
import { brandV3AuditCopy } from "../../../../i18n/lanes/brand-v3-r5-audit";
import { mgt202 } from "../../../../i18n/lanes/brand-v3-mgt202";
import { actionSaveMoveOutDate } from "../../../../server/move-out-date-action";
import { prepaidLink } from "../../../../server/prepaid-rent-access";
import { MoveOutForm } from "./move-out-form";
import { MoveOutBlockedV4, MoveOutDayV4 } from "../../../v4/move-out-day";
import { SettlementV4 } from "../../../v4/settlement";
import { coTenantBlockText, mgt204Copy } from "../../../../i18n/lanes/brand-v3-mgt204";
import { actionAddCoTenant, actionCoTenantOptions, actionRemoveCoTenant } from "../../../../server/cotenants-action";
import { AddCoTenantDialog, RemoveCoTenantDialog } from "./cotenants";
import { actionCorrectImportedLease } from "../../../../server/imported-lease-terms-action";
import { ImportedLeaseTermsBlocked, ImportedLeaseTermsForm } from "./mgt201-form";
import { InviteCardV3 } from "../invite-card";
import { EsignPanelV3 } from "./esign-panel";
import { signingLead } from "./esign-model";
import { CreateInviteBanner } from "./create-invite-banner";
import { createInviteBannerData } from "./create-invite-banner-rules";
import { PaperContractEntry } from "../../paper-contract/entry";
import { IdvCard } from "../../../idv-card";
import { LeaseTermsForm, LeaseTermsSaved } from "../../../lease-terms-form";
import { FirstPeriodSummary } from "../../../first-period-summary";
import { MoveInInvoicePreview } from "../../../move-in-invoice-preview";
import { HandoverPage } from "../../../handover-page";
import { RenewalPageV3 } from "../renewal/page";
import { DepositView } from "../../deposit/deposit";
import { SettlementEditor } from "../../settlement-r3mo/editor";
import { AuditError, entryText } from "../settings/audit";
import { pageBrandV4 } from "../../../../server/brand-v4";
import { leaseListClosed } from "../../../../server/lease-menu";
import { LeaseBillsV4, LeaseCancelledV4, LeaseErrorV4, LeaseFrameV4, LeaseHeaderV4, LeaseLoadingV4, LeaseSuccessorV4, LeaseTenantsV4, LeaseTermsV4 } from "../../../v4/lease";
import { mgt180CanMessage, mgt180Crumb, mgt180EmptyBills, mgt180IsNavigation, mgt180LineOne, mgt180LineTwo, mgt180Room, mgt180Route, mgt180SigningAtTop,
  mgt180SigningLeadApplies, mgt180Tabs,
  mgt180MoveOutHref, mgt180TermsEdit, mgt180Title, type Mgt180Tab } from "./mgt180-rules";
import { MGT180_SIGNING_ANCHOR, Mgt180BillsCard, Mgt180Error, Mgt180Header, Mgt180Loading, Mgt180Styles, Mgt180Successor, Mgt180TenantsCard, Mgt180TermsCard,
  mgt180MessageLabel } from "./mgt180-view";

export type Mgt180Query = { saved?: string; added?: string; tab?: string; created?: string; idv?: string; edit?: string; history?: string; after?: string; error?: string; changed?: string };

/**
 * MGT-180 (Round 50): the Brand 3.0 lease page at /m/leases/[id]. Returns null (the host renders the shipped page,
 * unchanged) when brand_v3 is OFF or its lookup fails, and for an EN session (the copy card is zh-TW only).
 * Every tab reuses its built reader and component; only placement and the tab row are new (AC6: nothing new is
 * written, sent or migrated). Roles and privacy (AC5) come from readMgt180Lease's live admission.
 */
export async function mgt180LeasePage({ session, id, query }: { session: Session; id: string; query: Mgt180Query }): Promise<React.ReactElement | null> {
  if (session.locale !== "zh-TW") return null;
  if (!(await brandV3EnabledForOrg(session.orgId).catch(() => false))) return null;
  // Admission before any streaming, so B1-NOPERM and 404 are real responses. AC5: P-MNT, other companies and
  // non-staff get B1-NOPERM (the /m/noperm page is B1-NOPERM under brand_v3).
  const read = await readMgt180Lease(session, id, { moveOutForm: query.edit === "moveout" });
  if (read.state === "forbidden") redirect("/m/noperm?need=props.view");
  if (read.state === "not_found") notFound();
  const v4 = await pageBrandV4(session.orgId), noList = await leaseListClosed(session);
  if (read.state !== "ready") return <><Mgt180Styles />{v4 ? <LeaseErrorV4 id={id} noList={noList} /> : <Mgt180Error id={id} />}</>;
  // Old ?tab= values that leave the page resolve before streaming, so they are real redirects: msg → this lease's
  // conversation; sign → 概要 at whichever 簽約 slot renders (both slots carry the same anchor).
  const early = mgt180Route(query.tab, ["summary"]);
  if (early.thread && read.lease.threadId && can(read.viewer, "messages.send")) redirect(`/m/messages/${encodeURIComponent(read.lease.threadId)}`);
  if (early.hash) redirect(`/m/leases/${encodeURIComponent(id)}#${early.hash}`);
  return <><Mgt180Styles /><Suspense key={`${id}:${query.tab ?? ""}`} fallback={v4 ? <LeaseLoadingV4 noList={noList} /> : <Mgt180Loading />}><Mgt180Body id={id} query={query} read={read} v4={v4} noList={noList} /></Suspense></>;
}

async function Mgt180Body({ id, query, read, v4, noList }: { id: string; query: Mgt180Query; read: Extract<Mgt180LeaseRead, { state: "ready" }>; v4: boolean; noList: boolean }) {
  const { viewer, role, lease, tenants } = read;
  const manager = role === "admin" || role === "manager";
  const leasesEdit = manager && can(viewer, "leases.edit");
  const stmtView = can(viewer, "stmt.view") && lease.rentMinor !== "";
  const payRecord = can(viewer, "pay.record");
  const cancelled = lease.status === "cancelled";
  const signingVisible = !cancelled && manager && management(viewer);

  // Independent reads in one round. 點交 is read once: on its own tab the built page is the read, elsewhere the
  // reader alone decides whether the tab shows. OQ-078: hidden for P-ACC until the reader admits them read only.
  const [bills, cards, renewal, signingV3, paperV3, fees, depositOn, handover, settlementOn] = await Promise.all([
    stmtView ? readMgt180Bills(viewer, id) : Promise.resolve<Mgt180Bills>({ state: "forbidden" }),
    !cancelled && leasesEdit ? leaseInviteCardsV3(viewer, id).catch(() => null) : Promise.resolve(null),
    stmtView ? mgt180RenewalFacts(viewer, id, lease.status) : { tab: false, urgent: false, successor: null },
    signingVisible ? esignV3PresentationFor(viewer).catch(() => false) : Promise.resolve(false),
    signingVisible ? paperContractAvailableFor(viewer).catch(() => false) : Promise.resolve(false),
    stmtView ? feesApply(viewer, id, lease, leasesEdit) : false,
    viewer.kind === "staff" && payRecord ? receiptsEnabled(viewer).catch(() => false) : Promise.resolve(false),
    role === "accountant" ? Promise.resolve({ shown: false as const })
      : query.tab === "handover" ? handoverTab(viewer, id) : readHandover(viewer, id).then(() => ({ shown: true as const }), () => ({ shown: false as const })),
    payRecord ? r3moEnabled(viewer).catch(() => false) : Promise.resolve(false),
  ]);
  const signingCard = signingVisible && (signingV3 || paperV3);
  const gates = {
    pay: stmtView && bills.state !== "forbidden",
    fees, deposit: depositOn, handover: handover.shown, settlement: settlementOn, renewal: renewal.tab,
  };
  const tabs = mgt180Tabs(gates);
  const route = mgt180Route(query.tab, tabs);

  const primary = tenants[0];
  const name = primary ? displaySampleName(primary.name) : undefined;
  const room = { label: displaySampleName(mgt180Room(lease)), href: lease.roomId ? `/m/units/room/${encodeURIComponent(lease.roomId)}` : `/m/units/whole/${encodeURIComponent(lease.unitId)}` };
  const joined = cards ? new Set(tenants.filter(t => !cards.some(card => card.contactId === t.contactId)).map(t => t.contactId)) : null;
  // Both lists follow this lease's co-tenant order (primary first), never the invite reader's own order.
  const notJoined = cards ? tenants.filter(t => cards.some(card => card.contactId === t.contactId)).map(t => ({ contactId: t.contactId, name: displaySampleName(t.name) })) : [];
  const failedInvites = tenants.filter(t => (cards ?? []).some(card => card.contactId === t.contactId && card.data.state === "pending" && card.data.delivery === "rejected")).map(t => t.contactId);
  const signing = signingCard && signingV3 && mgt180SigningLeadApplies(lease) ? await signingLeadOf(viewer, id) : null, lead = signing?.lead ?? null;
  const line = mgt180LineOne({ lease, tenants: tenants.map(t => ({ name: displaySampleName(t.name) })), signingLead: lead, notJoined });
  const urgent = mgt180LineTwo({ leaseId: id, role, room: room.label, lease, bills: bills.state === "ready" ? bills.months : [], failedInvites,
    renewal: renewal.urgent && lease.endDate ? { date: lease.endDate } : null });
  const historyOn = manager && stmtView && await recordHistoryEnabledForOrg(viewer.orgId).catch(() => false);
  const menu: React.ReactNode[] = [];
  // AC1: 「傳訊息」 opens THIS lease's conversation. It is created by the lease's own writes (activation, signing), never by
  // this read-only page (AC6), so without one the item is left out rather than opening the org-wide 訊息 list.
  if (lease.threadId && mgt180CanMessage({ status: lease.status, threadId: lease.threadId, anyJoined: !!joined && joined.size > 0, messagesSend: can(viewer, "messages.send") })) {
    menu.push(<Link key="msg" href={`/m/messages/${encodeURIComponent(lease.threadId)}`} data-testid="mgt180-message">{mgt180MessageLabel}</Link>);
  }
  if (historyOn) menu.push(<Link key="history" href={`/m/leases/${encodeURIComponent(id)}?${route.tab === "summary" ? "" : `tab=${route.tab}&`}history=1#lease-history`} data-testid="mgt180-history">{mgt169Copy("zh-TW").history}</Link>);

  if (leasesEdit && lease.cancel) {
    menu.push("blocked" in lease.cancel || (lease.cancel.open && role !== "admin")
      ? <p key="cancel" style={{ width: "min(18rem, 76vw)", padding: 12 }}>{"blocked" in lease.cancel ? mgt190.moneyRecorded : mgt190.askAdmin}</p>
      : <CancelLease key={lease.cancel.version} leaseId={id} room={room.label} offer={lease.cancel}
          action={actionCancelLease} idempotencyKey={randomUUID()} />);
  }
  const title = displaySampleName(mgt180Title(lease));
  const otherTab = () => route.tab === "fees" ? <Fees viewer={viewer} id={id} lease={lease} leasesEdit={leasesEdit} />
      : route.tab === "deposit" ? <Deposit viewer={viewer} id={id} apart={v4} />
      : route.tab === "handover" ? ("element" in handover ? handover.element : <Mgt180Error id={id} />)
      : route.tab === "settlement" ? <Settlement viewer={viewer} id={id} lease={lease} tenant={name ?? ""} v4={v4} />
      : route.tab === "pay" ? <Mgt180Error id={id} />
      : <RenewalPageV3 session={viewer} params={Promise.resolve({ id })} />;
  const noReminder = route.tab === "pay" && bills.state === "ready" ? await tenantsWithoutRentReminder(viewer, id) : undefined;
  const prepaid = route.tab === "pay" && lease.status === "active" ? await prepaidLink(viewer, { lease: id, from: `/m/leases/${id}?tab=pay` }) : null;
  const summary = route.tab === "summary" ? <Summary viewer={viewer} id={id} query={query} lease={lease} tenants={tenants} role={role} cards={cards} joined={joined}
        signingCard={signingCard} signingV3={signingV3} paperV3={paperV3} leasesEdit={leasesEdit} depositTab={gates.deposit} settlementTab={gates.settlement} room={room}
        successor={renewal.successor} v4={v4 ? { headline: line?.kind === "signing", inRow: signing?.inRow ?? [] } : undefined} /> : null;
  if (v4) return <LeaseFrameV4 tab={route.tab}>
    {lease.archiveState !== "active" && <p className="b4-note">{archiveCopy("zh-TW")[lease.archiveState === "inherited" ? "inherited" : "archived"]}</p>}
    <LeaseHeaderV4 id={id} title={title} line={line} urgent={urgent} names={tenants.map(t => displaySampleName(t.name))}
      lineLink={line?.kind === "activePast" && lease.moveOut?.act && !lease.movedOutOn ? { href: mgt180MoveOutHref(id), text: mgt202.record } : undefined}
      tenant={primary && name ? { name, href: `/m/tenants/${encodeURIComponent(primary.contactId)}` } : undefined} room={room} menu={menu} tabs={tabs} current={route.tab} noList={noList}>
      {cancelled && <LeaseCancelledV4 lease={lease} copy={mgt190} create={leasesEdit && lease.archiveState === "active" ? `/m/leases/new?roomId=${encodeURIComponent(lease.roomId ?? lease.unitId)}` : undefined} />}
    </LeaseHeaderV4>
    {/* eslint-disable-next-line @next/next/no-css-tags -- the dialogs of 3.0, also without a signing card */}
    {(lease.cancel || lease.coTenants) && <link rel="stylesheet" href="/brand/v3/esign.css" />}
    {historyOn && query.history === "1" && <LeaseHistory viewer={viewer} id={id} title={title} after={query.after} tab={route.tab} />}
    {summary ?? (route.tab === "pay" && bills.state === "ready"
      ? <LeaseBillsV4 id={id} bills={bills.months} payRecord={payRecord} signingComplete={mgt180EmptyBills(lease) === "none"} signingLink={signingCard} noReminder={noReminder} prepaid={prepaid} />
      : route.tab === "settlement" ? otherTab() : <div className="b4-keep v3-lease-panel" data-tab={route.tab}>{otherTab()}</div>)}
  </LeaseFrameV4>;
  return <section className="v3-lease" data-testid="mgt180-lease" data-tab={route.tab}>
    {lease.archiveState !== "active" && <p className="v3-lease-note">{archiveCopy("zh-TW")[lease.archiveState === "inherited" ? "inherited" : "archived"]}</p>}
    <Mgt180Header id={id} crumb={mgt180Crumb({ propertyName: displaySampleName(lease.propertyName) }, name)} title={title} line={line} urgent={urgent}
      lineLink={line?.kind === "activePast" && lease.moveOut?.act && !lease.movedOutOn ? { href: mgt180MoveOutHref(id), text: mgt202.record } : undefined}
      tenant={primary && name ? { name, href: `/m/tenants/${encodeURIComponent(primary.contactId)}` } : undefined} room={room} menu={menu} tabs={tabs} current={route.tab} noList={noList} />
    {(lease.cancel || lease.coTenants) && <>
      {/* eslint-disable-next-line @next/next/no-css-tags -- same dialog as signing, including leases without a signing card */}
      <link rel="stylesheet" href="/brand/v3/esign.css" />
    </>}
    {cancelled && <section className="v3-lease-card" data-testid="mgt190-cancelled">
      {lease.cancellation && <>
        <p>{displaySampleName(lease.cancellation.actor)} · {lease.cancellation.at}</p>
        {lease.cancellation.reason && <p style={{ overflowWrap: "anywhere", whiteSpace: "pre-wrap" }}>{mgt190.reason}　{lease.cancellation.reason}</p>}
      </>}
      <p><strong>{mgt190.manual}</strong></p>
      {leasesEdit && lease.archiveState === "active" && <Link className="btn" href={`/m/leases/new?roomId=${encodeURIComponent(lease.roomId ?? lease.unitId)}`}>{mgt190.create}</Link>}
    </section>}
    {historyOn && query.history === "1" && <LeaseHistory viewer={viewer} id={id} title={title} after={query.after} tab={route.tab} />}
    <div className="v3-lease-panel" data-tab={route.tab}>
      {summary ? summary
      : route.tab === "pay" ? bills.state === "ready"
        ? <Mgt180BillsCard id={id} bills={bills.months} payRecord={payRecord} signingComplete={mgt180EmptyBills(lease) === "none"} signingLink={signingCard} noReminder={noReminder} prepaid={prepaid} />
        : <Mgt180Error id={id} />
      : otherTab()}
    </div>
  </section>;
}

/** 點交 on its own tab: the built page is the one read. A redirect or 404 from it passes through; a refusal hides
 * the tab (the route falls back to 概要); any other failure keeps the tab and shows G-ERR. */
async function handoverTab(viewer: Session, id: string): Promise<{ shown: false } | { shown: true; element: React.ReactNode } | { shown: true }> {
  try { return { shown: true, element: await HandoverPage({ session: viewer, leaseId: id }) }; }
  catch (error) {
    if (mgt180IsNavigation(error)) throw error;
    if (error instanceof FlowError && (error.key === "errors.forbidden" || error.key === "errors.notFound")) return { shown: false };
    logServerError("mgt180_handover_tab", error);
    return { shown: true };
  }
}

/** Line 1 item 4: the MGT-158 card's own lead while a signing exists and is not complete. Any failure: no lead. */
async function signingLeadOf(viewer: Session, id: string): Promise<{ lead: string | null; inRow: string[] } | null> {
  try {
    const view = await esignFlowV3.view(viewer, id);
    if (view.mode !== "online" || view.state === "completed" || view.state === "voided") return null;
    const data = await esignFlowV3.sendForm(viewer, id);
    return { lead: signingLead(view, data.organization.timezone, data.organization.firm_kind === "self", viewer.calendar, "zh-TW") || null,
      // Tenants whose invitation already stands in their row of the signing card.
      inRow: view.state === "open" ? (view.signers ?? []).flatMap(s => s.role === "tenant" && s.status === "pending_join" && s.contactId ? [s.contactId] : []) : [] };
  } catch { return null; }
}

/** 費用 holds the 首月租金 card (only when the first month is prorated; amends R3-FEES) and the built move-in preview. */
async function feesApply(viewer: Session, id: string, lease: Mgt180Lease, leasesEdit: boolean) {
  return prorated(lease) || (leasesEdit && await moveInPreview(viewer, id).then(preview => preview !== null, () => false));
}
function prorated(lease: Mgt180Lease) {
  if (lease.firstPeriodBasis === null || lease.firstPeriodBasis === undefined) return false;
  try { return firstInvoicePlan({ rentMinor: 0, depositMinor: 0, utility: null, basis: lease.firstPeriodBasis }).calculation?.prorated === true; }
  catch { return false; }
}
async function Fees({ viewer, id, lease, leasesEdit }: { viewer: Session; id: string; lease: Mgt180Lease; leasesEdit: boolean }) {
  const preview = leasesEdit ? await moveInPreview(viewer, id).catch(() => null) : null;
  return <div className="v3-lease-cards" data-testid="mgt180-fees">
    {prorated(lease) && <FirstPeriodSummary basis={lease.firstPeriodBasis} locale="zh-TW" />}
    {preview && <MoveInInvoicePreview preview={preview} locale="zh-TW" calendar={viewer.calendar} />}
  </div>;
}

/** 押金 tab: the 押金 page's own reader and view (MGT-110), its title row dropped by the panel. */
async function Deposit({ viewer, id, apart }: { viewer: Session; id: string; apart: boolean }) {
  const result = await readReceipts(viewer, async () => id);
  if (result.status === "forbidden") redirect("/m/noperm?need=pay.record");
  if (["disabled", "not_found", "invalid"].includes(result.status)) notFound();
  // eslint-disable-next-line @next/next/no-css-tags
  return <><link rel="stylesheet" href="/brand/v3/topup.css" /><link rel="stylesheet" href="/brand/v3/deposit.css" /><DepositView initial={result} leaseId={id} apart={apart} /></>;
}

/** undefined: nothing to read. null: it can't be read now, and the page links to the one that can say so. */
async function settlementTopups(viewer: Session, id: string, initial: R3moRead) {
  const sent = initial.state === "ready" ? initial.view.publishedPosition : null;
  if (!sent || (sent.remainingTopupMinor === "0" && sent.toppedUpMinor === "0")) return undefined;
  const read = await depositTopupView(viewer, id);
  return read.state === "ready" ? read.view : null;
}

/** 退租結算 tab: the R3-MO page's own reader and editor (MGT-168), its title row dropped by the panel. */
async function Settlement({ viewer, id, lease, tenant, v4 }: { viewer: Session; id: string; lease: Mgt180Lease; tenant: string; v4: boolean }) {
  const initial = await loadR3mo(viewer, async () => id);
  if (initial.state === "off" || initial.state === "invalid") notFound();
  if (initial.state === "forbidden") redirect("/m/noperm?need=pay.record");
  const page = { leaseId: id, address: displaySampleName(`${lease.propertyName} ${lease.unitLabel}${lease.roomLabel ? ` ${lease.roomLabel}` : ""}`),
    tenant, owner: lease.owners[0] ? displaySampleName(lease.owners[0]) : null, initial,
    collect: can(viewer, "stmt.generate") ? { today: taipeiToday(), action: actionCollectSettledRent } : undefined };
  // 4.0 records and voids top-ups on this page, so it reads what 3.0 links to (/m/leases/[id]/settlement), and only when 3.0 has that link.
  // eslint-disable-next-line @next/next/no-css-tags
  if (v4) return <><link rel="stylesheet" href="/brand/v3/taipower.css" /><link rel="stylesheet" href="/brand/v3/esign.css" /><SettlementV4 {...page} topup={await settlementTopups(viewer, id, initial)} /></>;
  // eslint-disable-next-line @next/next/no-css-tags
  return <><link rel="stylesheet" href="/brand/v3/settlement-r3mo.css" /><link rel="stylesheet" href="/brand/v3/taipower.css" /><link rel="stylesheet" href="/brand/v3/esign.css" /><SettlementEditor {...page} /></>;
}

/** 「更多 › 看紀錄」 (MGT-136-AC1/AC3): this lease's history from the B-076 reader, P-ADM and P-MGR only. */
async function LeaseHistory({ viewer, id, title, after, tab }: { viewer: Session; id: string; title: string; after?: string; tab: Mgt180Tab }) {
  const data = await leaseRecordHistory(viewer, id, { after });
  if (data.state === "off" || data.state === "forbidden") return null;
  const c = brandV3AuditCopy("zh-TW");
  const base = `/m/leases/${encodeURIComponent(id)}?${tab === "summary" ? "" : `tab=${tab}&`}history=1`;
  return <section className="v3-audit v3-lease-history" id="lease-history" data-testid="mgt180-history-panel" aria-label={`${mgt169Copy("zh-TW").history}${c.sep}${title}`}>
    <div className="v3-audit-card">
      <h2>{mgt169Copy("zh-TW").history}</h2>
      <Link className="btn txt" href={`/m/leases/${encodeURIComponent(id)}${tab === "summary" ? "" : `?tab=${tab}`}`} scroll={false}>{makeT("zh-TW")("i_close")}</Link>
      {data.state !== "ready" ? <AuditError locale="zh-TW" retryHref={base} /> : <>
        <ol className="v3-audit-list">{data.rows.map(row => {
          const entry = presentAuditV3({ id: row.id, occurred_key: row.occurredAt, occurred_at: row.occurredAt, actor_name: row.actorName ?? "",
            has_actor: row.actorKind !== "system", table_name: row.table, row_id: id, action: row.action, event_type: row.event,
            changed_cols: [...row.changes.flatMap(change => { const column = change.field.split(".")[1]; return column ? [column] : []; }), ...(row.other ? ["other"] : [])], reason: row.reason ?? null },
            { text: title }, viewer, Date.now());
          return <li className="v3-audit-entry" key={row.id}>{entryText("zh-TW", entry)}<span className="v3-audit-meta">{row.at}</span></li>;
        })}</ol>
        {data.next && <Link className="btn txt" href={`${base}&after=${encodeURIComponent(data.next)}#lease-history`} scroll={false}>{c.next}</Link>}
      </>}
    </div>
  </section>;
}

/** MGT-204: what an administrator or manager can do on the 租客 card. The invitation cards below it follow from the row alone. */
function coTenantChange(id: string, lease: Mgt180Lease, tenants: Mgt180Tenant[], role: string, cards: TenantInviteCard[] | null, addedId?: string) {
  const state = lease.coTenants, copy = mgt204Copy("zh-TW");
  if (!state) return;
  const person = tenants.find(tenant => tenant.role === "co_tenant" && tenant.contactId === addedId);
  const card = person && cards?.find(row => row.contactId === person.contactId)?.data;
  const own = card?.state === "pending" || (card?.state === "none" && !card.closed);
  return {
    saved: person && (own ? copy.addedInvite : copy.added)(displaySampleName(person.name)),
    add: !state.add ? undefined : state.add.blocked
      ? <p className="v3-lease-note" data-testid="cotenant-blocked">{coTenantBlockText(state.add.blocked, role === "admin")}</p>
      : <AddCoTenantDialog leaseId={id} paper={state.add.paper} admin={role === "admin"} idempotencyKey={randomUUID()} options={actionCoTenantOptions} action={actionAddCoTenant} />,
    row: (tenant: Mgt180Tenant) => {
      const can = tenant.role === "co_tenant" ? state.remove[tenant.contactId] : undefined, name = displaySampleName(tenant.name);
      return can === "allowed" ? { below: <RemoveCoTenantDialog leaseId={id} contactId={tenant.contactId} name={name} invited={state.invited.includes(tenant.contactId)}
          idempotencyKey={randomUUID()} action={actionRemoveCoTenant} /> }
        : can === "joined" ? { below: <p className="v3-lease-note" data-testid="cotenant-joined">{copy.joined(name)}</p>, saysJoined: true } : null;
    },
  };
}

/** AC3 概要: cards side by side in the page (never nested), in the story's order, each only when it applies. */
async function Summary({ viewer, id, query, lease, tenants, role, cards, joined, signingCard, signingV3, paperV3, leasesEdit, depositTab, settlementTab, room, successor, v4 }: {
  viewer: Session; id: string; query: Mgt180Query; lease: Mgt180Lease; tenants: Mgt180Tenant[]; role: string; cards: TenantInviteCard[] | null;
  joined: Set<string> | null; signingCard: boolean; signingV3: boolean; paperV3: boolean; leasesEdit: boolean; depositTab: boolean; settlementTab: boolean;
  room: { label: string; href: string }; successor: string | null;
  /** Brand 4.0: the heading already says the signing sentence; these tenants have their invitation in the signing card. */
  v4?: { headline: boolean; inRow: string[] };
}) {
  const manager = role === "admin" || role === "manager";
  const paper = { place: displaySampleName(`${lease.propertyName} ${lease.unitLabel}${lease.roomLabel ? ` ${lease.roomLabel}` : ""}`),
    tenant: tenants[0] ? displaySampleName(tenants[0].name) : "", esign: lease.esign, status: lease.status, archived: lease.archiveState !== "active" };
  const signing = !signingCard ? null : signingV3 ? <EsignPanelV3 session={viewer} leaseId={id} paper={paper} preparedTerms={lease.editor?.preparedTerms} v4={v4} />
    : paperV3 ? <PaperContractEntry {...paper} session={viewer} leaseId={id} /> : null;
  const signingTop = mgt180SigningAtTop(lease);

  // 1. The post-create banner (R40-CREATED, MGT-172-AC7/AC9), as built.
  let banner: React.ReactNode = null;
  if (query.created === "1" && cards) {
    const outcome = signingV3 ? await readCreateSigningBannerState(viewer, id).catch(() => null) : null;
    const data = createInviteBannerData({ signing: signingV3, outcome, cards, emailLive: realEmailLaneEnabled(viewer.orgId, process.env) });
    banner = data ? <CreateInviteBanner data={data} leaseId={id} locale="zh-TW" /> : null;
  }
  if (!banner && query.created === "1") banner = <div className="alert ok" data-testid="lease-created">{mgt172Copy("zh-TW").leaseCreated}</div>;

  // 5. 身分證件: not sent, not cancelled, not imported, while the ID is missing (MGT-158-AC9 check unchanged). Fixes LP-4.
  const reviewer = manager && canReviewId(viewer);
  const idCheck = reviewer && lease.status === "draft" && lease.esign !== "imported" ? await loadLeaseIdCheck(viewer, id).catch(() => null) : null;
  if (idCheck?.uploadedAt) idCheck.uploadedAt = taipeiStamp(new Date(idCheck.uploadedAt));
  const t = makeT("zh-TW");
  const idvToast = query.idv === "ok" ? t("idv_ok_toast") : query.idv === "returned" ? t("idv_return_toast") : undefined;

  // MGT-188-AC2. Only a native admin with live signing access can confirm a correction.
  const terms = mgt180TermsEdit(lease);
  const editor = terms.edit && leasesEdit && can(viewer, "stmt.view") ? lease.editor : undefined;
  const askAdmin = editor?.open && (role !== "admin" || !editor.offer);
  const editable = editor && (!editor.open || (!askAdmin && signingV3));
  const editing = query.edit === "terms" && editable && editor;
  const billing = editing && lease.rentFrequency === "monthly"
    ? await tx(viewer.userId, client => billingPreviewsEnabled(client, viewer.orgId), { orgId: viewer.orgId, environment: viewer.environment }, { readOnly: true }).catch(() => false)
    : false;
  const lessor = lease.firmKind === "self" ? lease.companyName
    : lease.owners.length ? mgt180Copy.owner.replace("{name}", lease.owners.map(owner => displaySampleName(owner)).join("、")) : "—";
  const failed = (cards ?? []).filter(card => card.data.state === "pending" && card.data.delivery === "rejected").map(card => card.contactId);

  const shownCards = v4 ? (cards ?? []).filter(card => !v4.inRow.includes(card.contactId)) : cards;
  const change = leasesEdit ? coTenantChange(id, lease, tenants, role, cards, query.added) : undefined, phones = manager && tenants.some(t => "phone" in t);
  const editingForm = askAdmin ? <p className="v3-lease-note">{errorText(t, "errors.leaseSigningOpenAskAdmin")}</p>
        : editing ? <LeaseTermsForm key={id} v3 leaseId={id} rent={majorField(lease.rentMinor, lease.currency)}
            voidOffer={editing.offer && { ...editing.offer, idempotencyKey: randomUUID(), savedProrate: lease.savedProrate,
              rentFrequency: lease.rentFrequency, depositMinor: lease.depositMinor }}
            depositMonths={lease.depositMonths ?? ""} depositReason={lease.depositReason ?? ""} billingEnabled={billing}
            startDate={lease.startDate ?? ""} endDate={lease.endDate ?? ""} currency={lease.currency} updatedAt={editing.version} />
        : lease.moveOut?.form ? v4 ? undefined : <MoveOutForm key={lease.moveOut.form.version} leaseId={id} facts={lease.moveOut.form} settlementOn={settlementTab} idempotencyKey={randomUUID()} action={actionSaveMoveOutDate} />
        : query.saved === "moveout" && lease.moveOut?.act && lease.movedOutOn ? <LeaseTermsSaved text={mgt202.saved} />
        : query.saved === "moveout-removed" && lease.moveOut?.act && !lease.movedOutOn ? <LeaseTermsSaved text={mgt202.removed} />
        : query.edit === "terms" && lease.correction ? lease.correction.facts.blocked ? <ImportedLeaseTermsBlocked blocked={lease.correction.facts.blocked} />
          : <ImportedLeaseTermsForm key={lease.correction.facts.version} leaseId={id} form={lease.correction} moveOutOn={lease.moveOut?.act === true}
              changedMeanwhile={query.changed !== undefined} idempotencyKey={randomUUID()} action={actionCorrectImportedLease} />
        : query.saved === "terms" && lease.correction ? <LeaseTermsSaved text={t("i_saved")} />
        : query.saved === "rent" && leasesEdit ? <LeaseTermsSaved /> : undefined;
  // 4.0: the day has a panel of its own instead of a form below the terms.
  const dayForm = v4 && !askAdmin && !editing ? lease.moveOut?.form : undefined;
  const slot = signing && <div id={MGT180_SIGNING_ANCHOR} className="v3-lease-slot" data-slot="signing">{signing}</div>;
  const invites = manager && shownCards && shownCards.length > 0 && <section id="tenant-invite" data-lease-page={id} className="v3-invite-page v3-lease-slot" data-slot="invites">
      <InviteLanding />
      {/* eslint-disable-next-line @next/next/no-css-tags */}
      <link rel="stylesheet" href="/brand/v3/invite-card.css" />
      {shownCards.map(card => <div key={`tenant:${card.contactId}:${id}`} id={`tenant-invite-${card.contactId}`} data-failed={failed.includes(card.contactId) || undefined}>
        <InviteCardV3 kind="tenant" contactId={card.contactId} leaseId={id}
          title={inviteCardCopy("zh-TW").tenantTitle.replace("{name}", displaySampleName(card.name))} name={displaySampleName(card.name)}
          partyRole={card.role} data={card.data} requestId={randomUUID()} locale="zh-TW" /></div>)}
    </section>;
  const idv = idCheck && !idCheck.ready && <IdvCard check={idCheck} toast={idvToast} />;
  // 4.0: what has to be done first, then the terms, the people and the record of signing. An invitation comes before the terms
  // while the lease waits for somebody to join; the links that lead to it end at the signing card when it stands there.
  if (v4) return <div className="b4-lease-body" data-testid="mgt180-summary" data-headline={v4.headline || undefined}>
    {banner && <div className="b4-keep">{banner}</div>}
    {signingTop && (!invites && v4.inRow.length > 0 ? <div id="tenant-invite"><InviteLanding />{slot}</div> : slot)}
    {invites}
    {idv && <div className="b4-keep">{idv}</div>}
    <LeaseTermsV4 id={id} lease={lease} lessor={lessor} room={room} edit={!!editable || !!lease.correction} locked={terms.locked} depositTab={depositTab} editing={editingForm} note={dayForm?.blocked ? <MoveOutBlockedV4 blocked={dayForm.blocked} /> : undefined} />
    {dayForm && !dayForm.blocked && <MoveOutDayV4 key={dayForm.version} leaseId={id} facts={dayForm} settlementOn={settlementTab} idempotencyKey={randomUUID()} action={actionSaveMoveOutDate} />}
    <LeaseTenantsV4 tenants={tenants} joined={manager ? joined : null} phones={phones} change={change} />
    {successor && <LeaseSuccessorV4 leaseId={successor} />}
    {!signingTop && slot}
  </div>;
  return <div className="v3-lease-cards" data-testid="mgt180-summary">
    {banner}
    {signingTop && slot}
    <Mgt180TenantsCard tenants={tenants} joined={manager ? joined : null} phones={phones}
      change={change} />
    {invites}
    {idv}
    <Mgt180TermsCard id={id} lease={lease} lessor={lessor} room={room} edit={!!editable || !!lease.correction} locked={terms.locked} depositTab={depositTab}
      editing={editingForm} />
    {successor && <Mgt180Successor leaseId={successor} />}
    {!signingTop && slot}
  </div>;
}
