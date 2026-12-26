import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { AppRouterContext } from 'next/dist/shared/lib/app-router-context.shared-runtime';
import { VendorDocumentsPanel, type VendorDocumentsView } from './vendor-documents-panel';
import { VendorDocumentInvites } from './vendor-document-invites';
import { FixedDataForm, PaperScanForm, TradeItemsForm, documentAttachment } from './vendor-document-forms';
import { appReact } from '../server/mounted-browser';
import { vendorDocumentsCopy } from '@/i18n/vendor-documents';

const profile = { kind: 'business' as const, display_name: 'Current name', business_name: 'Current business', representative_name: 'Representative', phone_e164: '+12025550125', address: 'Current address' };
const view: VendorDocumentsView = {
  profile, profileVersion: 3, ticketNumber: '123', totalMinor: '1200', receivedMinor: '0', marks: [],
  items: [{ name: 'Work', quantity: '2.5', unit: 'hour', unit_price_minor: '480', amount_minor: '1200' }],
  buyer: { kind: 'owner', titlePresent: true }, eligibleKind: 'receipt',
  documents: [{ id: 'document', kind: 'receipt', doc_no: 'TEST-1', status: 'issued', issued_at: '2026-11-06', reissued_from: null }],
  history: [{ id: 'document', version: 1, issuerName: 'Original business', fixedData: { ...profile, address: 'Original address' }, sealPresent: true,
    items: [], scans: [{ id: 'scan', mime_type: 'application/pdf' }] }],
};
function render(element: React.ReactElement) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'React');
  Object.defineProperty(globalThis, 'React', { value: React, configurable: true });
  try { return renderToStaticMarkup(element); }
  finally { if (previous) Object.defineProperty(globalThis, 'React', previous); else Reflect.deleteProperty(globalThis, 'React'); }
}

test('OFF baseline: staff ticket page is byte-for-byte unchanged and layout returns the children', () => {
  let page = readFileSync(new URL('../app/m/tickets/[id]/page.tsx', import.meta.url), 'utf8');
  // Re-pinned for MGT-150 (TK-RELAY): a brand_v3-only branch; with brand_v3 OFF the page renders exactly as before.
  // Re-pinned for GS-32 DOC-VOID: one documents card inside that same brand_v3 branch (relay present), gated again by vendor_docs_v3.
  // Re-pinned for B-066 m-est: one read-only estimates card inside that same brand_v3 branch (relay present), gated again by the
  // existing estimate/approval permissions; ApprovalPanel gets estimatesV3 only when that card renders (false with brand_v3 OFF).
  // Spec-Change R13/R8: allow exactly the approved gated B095 additions, not an arbitrary new page hash.
  // Spec-Change B-119 B3 (MGT-152-AC4, CoS 12/05): the 「師傅已接（代記錄）」 entry inside the same brand_v3 relay branch, gated
  // again by vendor_proxy_acceptance and admin/manager with tickets.update; null with brand_v3 OFF (relay is null).
  // Spec-Change 12/12 CoS vendor display ruling: remove the exact v3 display and normalize its shared gate.
  const vendorDisplay = [
    '          {brandV3 ? (',
    '            <div className="fg">',
    '              <label className="f" htmlFor="repair-current-handler">{repairsOpsCopy(session.locale).current}</label>',
    '              <output id="repair-current-handler">{assignedVendorName || "—"}</output>',
    '            </div>',
    '          ) : (',
    '            <div className="fg">',
    '              <label className="f">{t("i_repair_vendor")}</label>',
    '              <input className="inp" name="vendorName" defaultValue={ticket.vendor_name ?? ""} disabled={!canWrite} data-testid="repair-vendor" />',
    '            </div>',
    '          )}',
  ];
  for (const [before, after] of [
    // Spec-Change: 2026-12-24, two-month walk (section 5): the repair form also sends what the page showed, so that a page left
    // open doesn't undo newer changes. Hidden fields, for all repairs, so in every design.
    ["import { RepairSeen } from \"@/components/repair-seen\";\n", ""],
    [' autoComplete="off" data-testid="repair-record"', ' data-testid="repair-record"'],
    ["          <RepairSeen ticket={ticket} booked={Boolean(booked)} vendor={!brandV3} />\n", ""],
    // Spec-Change: MGT-218-AC1, AC3 and AC5 (stories.md, 2026-12-22): a booked cost is text with who pays, a draft links to its page,
    // a voided one says so, and a refused owner's part names the amount. For all repairs, so in both designs.
    ["import { RepairCostBooked, type BookedRepairCost } from \"@/components/repair-cost-booked\";\n",
      ""],
    ["import { bookedCostLine } from \"@/lib/repair-cost-words\";\n",
      ""],
    ["import { BOOKED_STATUSES, bookedAs } from \"@/server/repair-cost-rules\";\n",
      ""],
    ["  searchParams: Promise<{ error?: string; vendor?: string; saved?: string; expense?: string; voided?: string }>;\n",
      "  searchParams: Promise<{ error?: string; vendor?: string; saved?: string; expense?: string }>;\n"],
    ["  // One repair, one expense: with it neither 「記入支出草稿」 nor the vendor card's 「核對費用」 can do anything.\n  const hasExpense = Boolean(ticket.expense_id && ticket.expense_status !== \"void\");\n  // MGT-218-AC5: once it is booked, payer and cost are text here. A draft still takes them from this form.\n  const booked: BookedRepairCost | null = hasExpense && BOOKED_STATUSES.includes(ticket.expense_status ?? \"\") ? {\n    payer: ticket.cost_bearer, cost: ticket.final_cost,\n    expense: { id: ticket.expense_id!, status: ticket.expense_status!, billTo: ticket.expense_payer!, amount: ticket.expense_amount!,\n      day: ticket.expense_day!, month: ticket.expense_month ?? null, start: ticket.expense_start ?? null },\n  } : null;\n  const bookedFor = booked && bookedAs(booked, booked.expense);\n  const waitingCost = ticket.final_cost ?? dispatch?.job?.reportedCost ?? null;\n",
      "  // One repair, one expense: with it neither 「記入支出草稿」 nor the vendor card's 「確認並記入屋主支出」 can do anything.\n  const hasExpense = Boolean(ticket.expense_id && ticket.expense_status !== \"void\");\n"],
    ["      {query.error === \"errors.ownerPart\" && waitingCost\n        ? <div className=\"alert bad\" data-testid=\"error-banner\">{t(\"i_cost_part_wrong\", { cost: moneyLabel(waitingCost, currency, session.locale) })}</div>\n        : <ErrorBanner t={t} error={query.error} />}\n      {query.voided === \"1\" ? <div className=\"alert ok\" data-testid=\"expense-voided\">{t(\"i_expense_voided\")}</div> : null}\n",
      "      <ErrorBanner t={t} error={query.error} />\n"],
    ["          {booked ? <RepairCostBooked booked={booked} canOpen={canPost} currency={currency} t={t} locale={session.locale} /> : <>\n",
      ""],
    ["          </>}\n",
      ""],
    ["          {booked ? null : hasExpense ? (\n            <p data-testid=\"repair-expense-linked\">{t(\"i_repair_expense_linked\")}{\" \"}\n              {canPost ? <Link href={`/m/expenses/${ticket.expense_id}`} data-testid=\"repair-expense-view\">{t(\"i_repair_saved_view\")}</Link> : null}</p>\n",
      "          {hasExpense ? (\n            <p data-testid=\"repair-expense-linked\">{t(\"i_repair_expense_linked\")}</p>\n"],
    ["              waitingCost={dispatch?.job?.cost === \"check\" && !dispatch.job.revoked ? Number(dispatch.job.reportedCost) : 0} />\n",
      "              waitingCost={ticket.status !== \"cancelled\" && dispatch?.job && !dispatch.job.confirmed && !dispatch.job.revoked ? Number(dispatch.job.reportedCost) : 0} />\n"],
    ["          bookedLine={bookedFor && bookedCostLine(t, bookedFor, moneyLabel(booked!.expense.amount, currency, session.locale))}\n          draftId={hasExpense && !booked && canPost ? ticket.expense_id : null}\n",
      ""],
    ['  const brandV3 = await brandV3EnabledForOrg(session.orgId);\n  const detail = await ticketDetail(session, id, brandV3);', '  const detail = await ticketDetail(session, id);'],
    ['const relay = brandV3 ?', 'const relay = await brandV3EnabledForOrg(session.orgId) ?'],
    // Spec-Change: PLT-77-AC11 (stories.md). The visit card also shows when a cancelled join ended the visit; v3 only.
    ['{visit||visitNotice?<>', '{visit?<>'],
    // Spec-Change: PLT-55-AC16, AC16c. The visit card, the estimate and the vendor's job also say what wasn't sent by LINE; v3 only.
    ['import { agreedTimeLineNote, approvalLineNotes, reopenedLineNotes, visitLineNote } from "@/server/line/staff-note";\n', ''],
    // Spec-Change: both are asked in one transaction, agreedTimeLineNote.
    // Spec-Change: PLT-55-AC16a (VEN-33). A vendor who wasn't told that the time is confirmed gets the same place.
    ['  // PLT-55-AC16a: the tenant who doesn\'t know the agreed time, else the vendor.\n  const lineNote = visit?.state === "agreed" ? await agreedTimeLineNote(session, ticket.id)\n    : visit?.state === "question" ? await visitLineNote(session, ticket.id, "question") : undefined;\n', ''],
    ['  const reopenedNotes = relay && canWrite && dispatch?.job ? await reopenedLineNotes(session, ticket.id) : [];\n', ''],
    ['  const approvalNotes = estimates?.state === "ready" && estimates.rows.some(row => row.isCurrent && row.state === "pending_approval")\n    ? await approvalLineNotes(session, ticket.id) : [];\n', ''],
    [' estimates={estimates} lineNotes={approvalNotes} />', ' estimates={estimates} />'],
    ['          lineNotes={reopenedNotes}\n', ''],
    // Spec-Change: MGT-146-AC1, AC11 (Design 2026-12-24): the visit card says why no time can be agreed in place of the form; v3 only.
    ['import { agreementStop } from "@/components/v3/m/tickets/agreement-words";\n', ''],
    [' notice={visitNotice} lineNote={lineNote} stop={agreementStop(dispatch,relay,new Date().toISOString())}\n', ' notice={visitNotice}\n'],
    [' locale={session.locale} notice={visitNotice}\n', ' locale={session.locale}\n'], // Spec-Change: MGT-205-AC3: after the card gained `locale` and `answer`
    // Spec-Change: PLT-77 (review 2026-12-22): the sentence about a removed approver comes from the same v3 file.
    ['import { EstimateApproverRemoved, TicketEstimatesV3 } from', 'import { TicketEstimatesV3 } from'],
    ['async function TicketDetailBody({\n', 'export default async function TicketDetailPage({\n'],
    ['vendor={dispatch?.job?.vendorName??assignedVendorName}', 'vendor={dispatch?.job?.vendorName??ticket.vendor_name??null}'],
    // Spec-Change: MGT-205-AC13 (CoS and Design 2026-12-23): the visit block also gets what the form for a time agreed by phone needs.
    [' visit={visit}\n            phone={{subject:ticket.title,vendor:dispatch?.job?.vendorName??assignedVendorName,nowIso:new Date().toISOString()}}/>:null}/></>:null}\n', ' visit={visit}/>:null}/></>:null}\n'],
    // Spec-Change: CoS 2026-12-22 repair costs need a payer: the same checkbox, now stopped in the browser when none is chosen.
    // Spec-Change: MGT-215 (stories.md, 2026-12-22): the missing payer is named under 「費用負擔」 and a save says so by its button.
    ['import { RepairPayerNote, RepairPostExpense } from "@/components/repair-post-expense";\nimport { RepairSaved } from "@/components/repair-saved";\n', ''],
    ['import { moneyLabel } from "@/server/format";\n', ''],
    [' vendor?: string; saved?: string; expense?: string }>;', ' vendor?: string }>;'],
    [' aria-describedby="repair-payer-note" data-testid="repair-bearer">', ' data-testid="repair-bearer">'],
    ['            <RepairPayerNote message={t("i_expense_payer")} />\n', ''],
    ['  // MGT-215-AC1: only the expense this repair is linked to, with the cost it was made from.\n  const savedExpense = canPost && query.expense && query.expense === ticket.expense_id && ticket.final_cost ? ticket.expense_id : null;\n', ''],
    ['            <RepairSaved stamp={canWrite && query.saved ? query.saved : null}>\n              {savedExpense ? <>\n                {t("i_repair_saved_expense", { amount: moneyLabel(ticket.final_cost!, currency, session.locale) })}{" "}\n                <Link href={`/m/expenses/${savedExpense}`} data-testid="repair-saved-expense">{t("i_repair_saved_view")}</Link>\n              </> : t("i_saved")}\n            </RepairSaved>\n', ''],
    // Spec-Change: MGT-215-AC4 (stories.md, 2026-12-23): the box ticks itself, so its line shows the typed amount, not the stored one.
    ['  const readonly = t("i_repair_readonly_role");\n  // One repair, one expense: with it neither 「記入支出草稿」 nor the vendor card\'s 「確認並記入屋主支出」 can do anything.\n  const hasExpense = Boolean(ticket.expense_id && ticket.expense_status !== "void");\n', '  const readonly = t("i_repair_readonly_role");\n  const draftAmount = minorToInput(ticket.final_cost) || minorToInput(ticket.estimated_cost) || "0";\n'],
    ['          {hasExpense ? (\n', '          {ticket.expense_id && ticket.expense_status !== "void" ? (\n'],
    ['canConfirm={canWrite && canPost && !hasExpense}', 'canConfirm={canWrite && canPost}'],
    ['            <RepairPostExpense label={t("i_repair_post_expense")} hint={t("i_repair_expense_hint")} currency={currency} locale={session.locale}\n              waitingCost={ticket.status !== "cancelled" && dispatch?.job && !dispatch.job.confirmed && !dispatch.job.revoked ? Number(dispatch.job.reportedCost) : 0} />\n',
      '            <label className="small">\n              <input type="checkbox" name="postExpense" data-testid="repair-post-expense" /> {t("i_repair_post_expense")}\n              <div className="tiny muted">{t("i_repair_expense_hint", { amount: draftAmount })}</div>\n            </label>\n'],
    // Spec-Change: the home is a link for who may open its page, else only its name.
    ['        {can(session, "props.view") ? <Link href={`/m/properties/${ticket.property_id}`} data-testid="repair-property">\n          {displaySampleName(ticket.property_name)}\n        </Link> : displaySampleName(ticket.property_name)}\n', '        <Link href={`/m/properties/${ticket.property_id}`} data-testid="repair-property">\n          {displaySampleName(ticket.property_name)}\n        </Link>\n'],
    [vendorDisplay.join('\n'), vendorDisplay.slice(6, 10).map(line => line.slice(2)).join('\n')],
  ]) {
    assert.equal(page.split(before).length, 2, 'exact v3 change occurs once');
    page = page.replace(before, after);
  }
  // Spec-Change: screens.md row 989 (RM-REOPEN, MGT-146-AC5, CoS 2026-12-10): exact v3-only reopen entry.
  // Every other byte must still match the original baseline; the exact added reader short-circuits on OFF.
  for (const addition of [
    // Spec-Change: PLT-77-AC11 (stories.md). One v3-only read of the ended permission; null with brand_v3 OFF.
    // Spec-Change: PLT-77 (review 2026-12-22): one more v3-only read, who approved the estimate before the join was cancelled.
    'import { joinEstimateAnswer, joinVisitNotice } from "@/server/join-card";\n',
    '  // PLT-77: the person who approved the current estimate may have had the join cancelled since.\n  const estimateAnswer = relay ? await joinEstimateAnswer(session, ticket.id) : null;\n',
    '        {estimateAnswer?.confirm ? <EstimateApproverRemoved locale={session.locale} /> : null}\n',
    '  // PLT-77-AC11. Read on its own: a repair without the visit feature still has to say it.\n  const visitNotice = brandV3 && canWrite && session.kind==="staff" ? await joinVisitNotice(session,ticket.id).catch(()=>null) : null;\n',
    'import { loadStaffReopenOffer } from "@/server/b097-vendor-close";\nimport { TicketReopenV3 } from "@/components/v3/m/tickets/ticket-reopen";\n',
    '  const reopenOffer = relay ? await loadStaffReopenOffer({ brandV3: true, canWrite, session, ticketId: ticket.id, status: ticket.status }) : null;\n',
    '        {reopenOffer ? <TicketReopenV3 key={ticket.id} ticketId={ticket.id} locale={session.locale} offer={reopenOffer} /> : null}\n',
    'import { repairsOpsCopy } from "@/i18n/lanes/brand-v3-repairs-ops";\n',
    '  const assignedVendorName = ticket.assigned_vendor_name ? displaySampleName(ticket.assigned_vendor_name) : null;\n',
    "import { TicketVisitCard } from \"@/components/v3/m/tickets/ticket-visit\";\nimport { vendorVisitCopy } from \"@/i18n/lanes/brand-v3-vendor-visit\";\nimport { loadStaffVisit } from \"@/server/b095-vendor-visit\";\n",
    "  const visitRead = relay && canWrite && session.kind===\"staff\" && [\"admin\",\"manager\"].includes(session.role??\"\")\n    ? await loadStaffVisit(session,ticket.id).then(value=>({value,failed:false})).catch(()=>({value:null,failed:true}))\n    : {value:null,failed:false};\n  const visit=visitRead.value;\n",
    "      {visitRead.failed?<section className=\"card pad\" role=\"alert\"><p>{vendorVisitCopy.unavailable}</p>\n        <Link className=\"btn\" href={`/m/tickets/${ticket.id}`}>{vendorVisitCopy.retry}</Link></section>:null}\n      {visit?<>{/* eslint-disable-next-line @next/next/no-css-tags */}\n        <link rel=\"stylesheet\" href=\"/brand/v3/ticket-visit.css\"/>\n        <TicketVisitCard visit={visit} ticketId={ticket.id} subject={ticket.title}\n          vendor={dispatch?.job?.vendorName??ticket.vendor_name??null} nowIso={new Date().toISOString()} locale={session.locale}\n          answer={visit?<VisitAnswer session={session} ticketId={ticket.id} visit={visit}/>:null}/></>:null}\n",
    "import { loadProxyAcceptanceContext } from \"@/server/b119-vendor-acceptance\";\nimport { VendorAcceptanceHost } from \"@/components/v3/m/tickets/vendor-acceptance-host\";\n",
    "  // B-119 B3 (MGT-152-AC4): vendor_proxy_acceptance + brand_v3; the SQL context read owns admission and eligibility.\n  const proxyAcceptance = relay && canWrite && session.kind===\"staff\" && [\"admin\",\"manager\"].includes(session.role??\"\")\n    ? await loadProxyAcceptanceContext(session, ticket.id).catch((error: unknown) => {\n      console.error(\"b119: proxy acceptance context unavailable\", error instanceof Error ? error.message : \"unknown\");\n      return null;\n    }) : null;\n",
    "        {proxyAcceptance?.eligible ? <VendorAcceptanceHost key={`${ticket.id}:${proxyAcceptance.jobId}`} ticketId={ticket.id} jobId={proxyAcceptance.jobId}\n          vendorName={proxyAcceptance.vendorName} place={displaySampleName(ticket.place)} /> : null}\n",
    // Brand 4.0: one line behind the company's switch, after every read; the page below it is untouched.
    // Spec-Change: MGT-218-AC5, that page gets the booked cost too.
    'import { StaffRepairRouteV4 } from "@/components/v4/staff-repair-route";\nimport { pageBrandV4 } from "@/server/brand-v4";\n',
    '  // Brand 4.0: the same reads, drawn by its own page.\n  if (relay && await pageBrandV4(session.orgId)) return <StaffRepairRouteV4 session={session} query={query} canWrite={canWrite} canPost={canPost}\n    read={{ detail, relay, dispatch, uploadRecovery, savedExpense, booked, reopenOffer, visitRead, lineNote, reopenedNotes, visitNotice, documents, estimates, approvalNotes, estimateAnswer, proxyAcceptance }} />;\n',
    // Spec-Change: MGT-205-AC8 (CoS 2026-12-22): a reopened repair says who has to choose the visit times again; brand_v3 staff only.
    // An answer whose author has left is no choice any more, so the page needs no rule of its own for it.
    'import { VisitAgainCard } from "@/components/v3/m/tickets/visit-again";\n',
    '      {relay&&canWrite&&session.kind==="staff"&&["admin","manager"].includes(session.role??"")&&!visitRead.failed&&!visit?.choice\n        ?<VisitAgainCard session={session} ticketId={ticket.id}/>:null}\n',
    // Spec-Change: MGT-205-AC2, AC3, AC6, AC7 (CoS 2026-12-22): the visit block says who wrote the tenant's times down, or that nobody knows them
    // yet (the addition above gained `locale` and `answer`); brand_v3 staff only.
    'import { VisitAnswer, VisitAnswerCard } from "@/components/v3/m/tickets/visit-answer";\n',
    '      {visit&&!visit.choice?<VisitAnswerCard session={session} ticketId={ticket.id} visit={visit}/>:null}\n',
    // Spec-Change: brand-3.0 stories MGT-116-AC7 G-LOAD (CoS 2026-12-21): v3-only in-page Suspense skeleton; the body is the original page function, renamed.
    'import { Suspense } from "react";\nimport { PageSkeleton, Skeleton } from "@/components/v3/kit/skeleton";\n',
    '\n\n/** MGT-116-AC7 / G-LOAD (CoS 12/21): Brand 3.0 staff stream the ticket body behind the kit skeleton; v2 renders it directly. */\nexport default async function TicketDetailPage(props: Parameters<typeof TicketDetailBody>[0]) {\n  await requireCurrentConsent(undefined, "page");\n  const session = await getSession();\n  if (session.kind !== "staff" || !(await brandV3EnabledForOrg(session.orgId))) return TicketDetailBody(props);\n  return <Suspense fallback={<TicketSkeleton />}><TicketDetailBody {...props} /></Suspense>;\n}\n\nfunction TicketSkeleton() {\n  return <PageSkeleton>\n    <Skeleton delay={false} kind="line" width={60} />\n    <Skeleton delay={false} kind="block" height={80} />\n    <Skeleton delay={false} kind="rows" rows={3} columns={2} />\n  </PageSkeleton>;\n}',
  ]) {
    assert.equal(page.split(addition).length, 2, 'exact reviewed addition occurs once');
    page = page.replace(addition, '');
  }
  assert.equal(createHash('sha256').update(page).digest('hex'), '038f9630becf3f3bc500afd6d9434c79cb22bd7676da964e9fd5bb73af338081');
  const layout = readFileSync(new URL('../app/m/tickets/[id]/layout.tsx', import.meta.url), 'utf8');
  assert.match(layout, /if \(!view\) return children;/);
  const pageSource = readFileSync(new URL('../app/v/documents/[token]/page.tsx', import.meta.url), 'utf8');
  assert.match(pageSource, /if \(!context\) notFound\(\)/);
});

test('ON: staff renders invite state and authorized create/revoke controls without capability hrefs', () => {
  const router = { back() {}, forward() {}, refresh() {}, push() {}, replace() {}, prefetch() {} };
  const html = render(<AppRouterContext.Provider value={router}><VendorDocumentInvites ticketId="ticket" locale="en" view={{
    profileId: 'profile', vendorName: 'Vendor', ready: true, owners: [{ id: 'owner', name: 'Owner' }],
    invites: [{ id: 'one', state: 'active', expiresAt: '2026-11-10' }, { id: 'two', state: 'revoked', expiresAt: '2026-11-10' }, { id: 'three', state: 'expired', expiresAt: '2026-11-01' }],
  }} /></AppRouterContext.Provider>);
  for (const label of ['Create document invitation', 'Revoke invitation', 'Active', 'Expired', 'Revoked']) assert.ok(html.includes(label));
  assert.equal((html.match(/Revoke invitation/g) ?? []).length, 1);
  assert.doesNotMatch(html, /href=|token_hash|\?token/);
});

test('ON: individual fixed data asks no company or seal fields; business uses versioned seal update', () => {
  const business = render(<FixedDataForm profile={profile} version={3} locale="en" pending={false} save={() => {}} />);
  const individual = render(<FixedDataForm profile={{ ...profile, kind: 'individual' }} version={3} locale="en" pending={false} save={() => {}} />);
  assert.match(business, /New seal image/); assert.match(business, /image\/png,image\/jpeg/);
  assert.match(business, /Issuer snapshot version<!-- --> 3|Issuer snapshot version 3/);
  assert.doesNotMatch(individual, /New seal image|Business name|Representative|tax|identity document/i);
  assert.match(individual, /Phone with country code/);
});

test('ON: token panel shows immutable history, sibling controls and receipt disclaimer without rendering the token', () => {
  const token = 'SENSITIVE_CAPABILITY_SENTINEL';
  const html = render(<VendorDocumentsPanel token={token} initial={view} locale="en" />);
  for (const label of ['Original address', 'Original business', 'Seal saved with this version', 'Attach paper scan', 'Paper scan', 'A receipt is not a tax invoice.', 'Edit quantities and units']) assert.ok(html.includes(label), label);
  assert.ok(!html.includes(token)); assert.doesNotMatch(html, /href=|\?token|owner.prepay|internal.settlement/i);
  const statement = render(<VendorDocumentsPanel token={token} initial={{ ...view, documents: [{ ...view.documents[0], kind: 'completion_statement' }] }} locale="en" />);
  assert.doesNotMatch(statement, /Attach paper scan/);
});

test('trade editor renders exact decimal strings and prices beyond float precision', () => {
  const rows = [{ name: 'Exact', quantity: '0.000001', unit: 'hour', unit_price_minor: '9007199254740993', category: 'labor' as const }];
  const html = render(<TradeItemsForm rows={rows} setRows={() => {}} pending={false} locale="en" totalMinor="9007199255" />);
  assert.match(html, /value="0.000001"/); assert.match(html, /value="9007199254740993"/);
  assert.match(html, /Work order total: 9007199255/); assert.doesNotMatch(html, /type="number"/);
  const invalid = render(<TradeItemsForm rows={[{ ...rows[0], quantity: '1e-6' }]} setRows={() => {}} pending={false} locale="en" totalMinor="9007199255" />);
  assert.match(invalid, /Enter valid quantities/);
});

test('scan upload accepts only bounded PNG/JPEG/PDF, retains exact bytes and starts disabled', async () => {
  const html = render(<PaperScanForm pending={false} locale="en" upload={async () => true} />);
  assert.match(html, /accept="image\/png,image\/jpeg,application\/pdf"/);
  assert.match(html, /disabled=""/);
  const result = await documentAttachment(new File(['%PDF-test'], 'scan.pdf', { type: 'application/pdf' }));
  assert.equal(atob(result.base64), '%PDF-test');
  await assert.rejects(documentAttachment(new File(['x'], 'x.html', { type: 'text/html' })));
  await assert.rejects(documentAttachment(new File(['%PDF-test'], 'scan.pdf', { type: 'application/pdf' }), true));
  await assert.rejects(documentAttachment(new File([new Uint8Array(5242881)], 'large.png', { type: 'image/png' })));
});

test('both copy lanes expose the same keys and approved language', () => {
  const en = vendorDocumentsCopy('en'), zh = vendorDocumentsCopy('zh-TW');
  assert.deepEqual(Object.keys(en).sort(), Object.keys(zh).sort());
  assert.doesNotMatch(Object.values(zh).join(' '), /收款|收租|入帳|已收|統一編號/);
});

// Real React event handling in an installed local browser. Every request is
// intercepted; neither a running app, external network nor a DB is required.
test('issuance and fixed-data interaction regressions', { timeout: 120000 }, async (t) => {
  const { build } = await import('esbuild');
  const { chromium, expect } = await import('@playwright/test');
  const bundle = await build({
    stdin: { contents: `
      import React from 'react';
      import { createRoot } from 'react-dom/client';
      import { VendorDocumentsPanel } from './src/components/vendor-documents-panel';
      import { FixedDataForm } from './src/components/vendor-document-forms';
      window.mount = (view, form) => createRoot(document.getElementById('root')).render(form
        ? <FixedDataForm profile={view.profile} version={view.profileVersion} pending={false} locale="en"
            save={(update) => window.saved.push(update)} />
        : <VendorDocumentsPanel initial={view} token="local-test-capability" locale="en" />);
      window.saved = [];
    `, resolveDir: process.cwd(), loader: 'tsx' },
    bundle: true, write: false, platform: 'browser', plugins: [appReact], jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"test"' },
  });
  // Clean CI runners install Chromium only after test:unit; skip (explicitly) rather than fail there.
  const { existsSync } = await import('node:fs');
  if (!existsSync(chromium.executablePath())) { t.skip('Chromium is not installed on this runner (installed later for e2e)'); return; }
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  type RequestBody = { action: string; kind: 'receipt' | 'completion_statement'; idempotencyKey?: string; documentId?: string;
    tradeItems?: Array<{ quantity: string; unit_price_minor: string }>; received?: { requestId: string; amountMinor: string } };
  async function mount(initial: VendorDocumentsView, options: { form?: boolean; fail?: number; refreshFails?: boolean } = {}) {
    const page = await browser.newPage();
    const context = structuredClone(initial), requests: RequestBody[] = [];
    let failures = options.fail ?? 0;
    await page.route('**/*', async (route) => {
      if (route.request().method() !== 'POST') {
        if (route.request().url() === 'http://127.0.0.1/') await route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' });
        else await route.abort();
        return;
      }
      assert.equal(new URL(route.request().url()).hostname, '127.0.0.1');
      const body = route.request().postDataJSON() as RequestBody;
      if (body.action === 'context') {
        await route.fulfill({ status: options.refreshFails ? 503 : 200, json: context }); return;
      }
      requests.push(body);
      if (failures-- > 0) { await route.abort(); return; }
      if (body.action === 'void') context.documents.find((d) => d.id === body.documentId)!.status = 'voided';
      else if (body.action === 'issue' || body.action === 'reissue') {
        context.documents.push({ id: `issued-${requests.length}`, kind: body.kind, status: 'issued', doc_no: `TEST-${requests.length}`,
          issued_at: '2026-11-06', reissued_from: body.documentId ?? null });
        if (body.received) context.receivedMinor = context.totalMinor;
      }
      await route.fulfill({ json: { document: context.documents.at(-1) } });
    });
    await page.goto('http://127.0.0.1/');
    await page.addScriptTag({ content: bundle.outputFiles[0].text });
    await page.evaluate(({ initial, form }) => {
      (window as unknown as { mount: (v: VendorDocumentsView, f: boolean) => void }).mount(initial, form);
    }, { initial, form: !!options.form });
    await page.getByTestId(options.form ? 'vendor-fixed-data' : 'vendor-documents').waitFor();
    return { page, requests };
  }
  const fresh = { ...view, documents: [], history: [], receivedMinor: '1200' };
  async function edit(page: import('@playwright/test').Page, quantity: string, price: string) {
    await page.getByLabel('Edit quantities and units').check();
    await page.getByLabel('Quantity', { exact: true }).fill(quantity);
    await page.getByLabel('Unit price (integer minor units)', { exact: true }).fill(price);
  }
  for (const kind of ['receipt', 'completion_statement'] as const) {
    await t.test(`${kind}: issue, edit same total, block fresh issue, void and reissue changed rows`, async () => {
      const { page, requests } = await mount(fresh);
      try {
        const issueButton = page.getByRole('button', { name: kind === 'receipt' ? 'Issue receipt' : 'Issue completion statement', exact: true });
        await issueButton.click(); await page.getByText('Done.', { exact: true }).waitFor();
        await edit(page, '5', '240');
        await expect(issueButton).toBeDisabled(); assert.equal(requests.length, 1);
        await page.getByLabel('Reason for voiding', { exact: true }).fill('Correct quantities');
        await page.getByRole('button', { name: 'Void', exact: true }).click();
        await page.getByRole('button', { name: 'Reissue', exact: true }).waitFor();
        await expect(issueButton).toBeDisabled();
        await page.getByRole('button', { name: 'Reissue', exact: true }).click();
        await expect(page.getByRole('button', { name: 'Reissue', exact: true })).toBeDisabled();
        assert.equal(requests[2].action, 'reissue'); assert.equal(requests[2].tradeItems?.[0].quantity, '5');
        assert.equal(requests[2].tradeItems?.[0].unit_price_minor, '240');
        assert.notEqual(requests[2].idempotencyKey, requests[0].idempotencyKey);
      } finally { await page.close(); }
    });
  }
  for (const mode of ['receipt', 'one-step', 'reissue'] as const) {
    await t.test(`${mode}: uncertain response retries exact payload; changed same-total draft cannot replay`, async () => {
      const initial: VendorDocumentsView = mode === 'reissue'
        ? { ...fresh, documents: [{ ...view.documents[0], status: 'voided' }] }
        : { ...fresh, receivedMinor: mode === 'one-step' ? '0' : '1200' };
      const { page, requests } = await mount(initial, { fail: 2 });
      try {
        await edit(page, '2.5', '480');
        const button = page.getByRole('button', { name: mode === 'receipt' ? 'Issue receipt' : mode === 'one-step' ? 'Confirm paid in full on site and issue receipt' : 'Reissue', exact: true });
        await button.click(); await expect(page.getByRole('alert')).toHaveText(vendorDocumentsCopy('en').unavailable);
        await button.click(); await expect(page.getByRole('alert')).toHaveText(vendorDocumentsCopy('en').unavailable);
        assert.equal(requests.length, 2); assert.deepEqual(requests[1], requests[0]);
        await edit(page, '5', '240'); await button.click();
        await expect(page.getByRole('alert')).toHaveText(vendorDocumentsCopy('en').retryUnchanged);
        assert.equal(requests.length, 2);
        await edit(page, '2.5', '480'); await button.click();
        await page.getByText('Done.', { exact: true }).waitFor();
        assert.deepEqual(requests[2], requests[0]);
        if (mode === 'one-step') assert.equal(requests[0].received?.amountMinor, '1200');
      } finally { await page.close(); }
    });
  }
  await t.test('successful issuance stays disabled when context refresh fails, including one-step', async () => {
    const { page, requests } = await mount({ ...fresh, receivedMinor: '0' }, { refreshFails: true });
    try {
      const button = page.getByRole('button', { name: 'Confirm paid in full on site and issue receipt', exact: true });
      await button.click(); await page.getByText('Done.', { exact: true }).waitFor();
      await edit(page, '5', '240'); await expect(button).toBeDisabled();
      await expect(page.getByRole('button', { name: 'Issue receipt', exact: true })).toBeDisabled();
      assert.equal(requests.length, 1);
    } finally { await page.close(); }
  });
  await t.test('individual clears optional address to null alongside other edits; phone validation is field-specific', async () => {
    const { page } = await mount({ ...fresh, profile: { ...profile, kind: 'individual' } }, { form: true });
    try {
      await page.getByLabel('Address', { exact: true }).fill('   ');
      await page.getByLabel('Name', { exact: true }).fill('Changed name');
      const phone = page.getByLabel('Phone with country code', { exact: true });
      await phone.fill('bad'); await page.getByRole('button', { name: 'Save new version' }).click();
      await expect(phone).toHaveAttribute('aria-invalid', 'true');
      await expect(page.getByRole('alert')).toHaveText(vendorDocumentsCopy('en').phoneInvalid);
      assert.deepEqual(await page.evaluate(() => (window as unknown as { saved: unknown[] }).saved), []);
      await phone.fill('+12025550126'); await page.getByRole('button', { name: 'Save new version' }).click();
      assert.deepEqual(await page.evaluate(() => (window as unknown as { saved: unknown[] }).saved),
        [{ expectedVersion: 3, display_name: 'Changed name', phone_e164: '+12025550126', address: null }]);
    } finally { await page.close(); }
  });
  await t.test('business blank address shows its own validation and submits nothing', async () => {
    const { page } = await mount(fresh, { form: true });
    try {
      const address = page.getByLabel('Address', { exact: true });
      await address.fill(''); await page.getByRole('button', { name: 'Save new version' }).click();
      await expect(address).toHaveAttribute('aria-invalid', 'true');
      await expect(page.getByRole('alert')).toHaveText(vendorDocumentsCopy('en').fieldRequired);
      assert.deepEqual(await page.evaluate(() => (window as unknown as { saved: unknown[] }).saved), []);
    } finally { await page.close(); }
  });
});
