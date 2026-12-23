// Spec-Change: MGT-226 — a report that was closed as a payment the company had already recorded reads 「已記錄」 on the tenant's
// pages, the lease page's 「登錄繳款」 asks about reports that wait and about money that already counts, and 銀行對帳 says why a match
// wasn't approved. The older byte pins compare everything else. Each edit must apply exactly once.
type Edit = readonly [before: string, after: string];
const EDITS: Record<string, readonly Edit[]> = {
  "src/server/tenant-payment-history.ts": [
    ["import { monthlyDuePeriods, type MonthlyDuePeriod } from './tenant-monthly-due-rules';\n",
      "import { monthlyDuePeriods, type MonthlyDuePeriod } from './tenant-monthly-due-rules';\nimport { sameReportsOf } from './same-payment-reader';\n"],
    ["export type TenantPaymentReport = { id:string; status:'submitted'|'confirmed'|'rejected'|'reversed'; current:{amountMinor:number;currency:string;paidOn:string}; submittedAt:string; confirmedAt:string|null; rejectionReason:string|null; reversalReason:'unavailable'; original:{state:'unavailable'}|{state:'available';amountMinor:number;currency:string;paidOn:string} };\n",
      "export type TenantPaymentReport = { id:string; status:'submitted'|'confirmed'|'rejected'|'recorded'|'reversed';\n  /** MGT-226, with status 'recorded': string 8, or 8b when it has the amount that the company recorded. */ recorded?:{company:string;amountMinor:number|null}; current:{amountMinor:number;currency:string;paidOn:string}; submittedAt:string; confirmedAt:string|null; rejectionReason:string|null; reversalReason:'unavailable'; original:{state:'unavailable'}|{state:'available';amountMinor:number;currency:string;paidOn:string} };\n"],
    ["  if(finalContext.rowCount!==1)return unavailable;\n",
      "  if(finalContext.rowCount!==1)return unavailable;\n  // MGT-226-AC6: closed as a payment that was already recorded ('recorded'), or that payment was taken back later ('reversed').\n  const same=new Map((selected.some(p=>p.status==='rejected')?await sameReportsOf(c,s.orgId,leaseId,s.userId):[]).map(r=>[r.id,r]));\n"],
    ["  const result:TenantPaymentReport[]=selected.map(p=>{\n",
      "  const result:TenantPaymentReport[]=selected.map(p=>{\n   const closed=p.status==='rejected'?same.get(p.id):undefined;\n"],
    ["   return {id:p.id,status:p.status,current:{amountMinor:safeMinor(p.amount),currency:p.currency,paidOn:p.paid_on},submittedAt:p.submitted_at,confirmedAt:p.confirmed_at,rejectionReason:p.status==='rejected'?p.rejected_reason:null,reversalReason:'unavailable',original:evidence};\n",
      "   return {id:p.id,status:closed?(closed.undone?'reversed':'recorded'):p.status,...(closed&&!closed.undone?{recorded:{company:closed.company,amountMinor:closed.amountMinor===null?null:safeMinor(closed.amountMinor)}}:{}),current:{amountMinor:safeMinor(p.amount),currency:p.currency,paidOn:p.paid_on},submittedAt:p.submitted_at,confirmedAt:p.confirmed_at,rejectionReason:p.status==='rejected'&&!closed?p.rejected_reason:null,reversalReason:'unavailable',original:evidence};\n"],
  ],
  "src/app/m/leases/[id]/page.tsx": [
    ["import { leaseDetail, threadMessages } from \"@/server/queries\";\n",
      "import { leaseDetail, threadMessages } from \"@/server/queries\";\nimport { waitingReportRows } from \"@/server/waiting-report-rows\";\n"],
    ["  const paymentRequestScoped = tab === \"ledger\" && detail.dueMinor > 0 && await paymentRequestEnabled(session);\n",
      "  const paymentRequestScoped = tab === \"ledger\" && detail.dueMinor > 0 && await paymentRequestEnabled(session);\n  // MGT-226-AC1: 「登錄繳款」 asks about reports that still wait.\n  const waitingReports = tab === \"ledger\" && detail.dueMinor > 0 && can(session, \"pay.record\") ? await waitingReportRows(session, id) : [];\n"],
    ["              <PayDialog key={`${session.userId}:${session.orgId}:${id}:${paymentRequestScoped}`} leaseId={id} dueMinor={detail.dueMinor} unpaidMinor={unpaidBalanceMinor(detail.invoices)} currency={lease.currency} label={t(\"s_a924c4c\")} returnTo=\"staff\" requestScope={paymentRequestScoped ? { actorId:session.userId, orgId:session.orgId, copy:paymentRequestCopy[session.locale] } : undefined} />\n",
      "              <PayDialog key={`${session.userId}:${session.orgId}:${id}:${paymentRequestScoped}`} leaseId={id} reports={waitingReports} dueMinor={detail.dueMinor} unpaidMinor={unpaidBalanceMinor(detail.invoices)} currency={lease.currency} label={t(\"s_a924c4c\")} returnTo=\"staff\" requestScope={paymentRequestScoped ? { actorId:session.userId, orgId:session.orgId, copy:paymentRequestCopy[session.locale] } : undefined} />\n"],
  ],
  "src/app/m/bank/page.tsx": [
    ["import { ApproveForm, BankImport } from \"@/components/dialogs\";\n",
      "import { ApproveForm, BankImport } from \"@/components/dialogs\";\nimport { RecordedAlert } from \"@/components/recorded-row\";\nimport { reportPanelOn } from \"@/server/payment-panel-links\";\nimport { matchReportHref } from \"@/server/waiting-report-rows\";\n"],
    ["    return <><PageHeader title={t(\"i_nav_bank\")} crumb={t(\"s_01cca89\")} /><ErrorBanner t={t} error={params.error} /><BankMatching data={board} locale={session.locale} empty={<ManagementEmptyState session={session} page=\"BANK\" />} /></>;\n",
      "    return <><PageHeader title={t(\"i_nav_bank\")} crumb={t(\"s_01cca89\")} /><ErrorBanner t={t} error={params.error} /><BankMatching data={board} locale={session.locale} recorded={params.recorded ? { payment: board.suggestions.find(s => s.id === params.recorded)?.payment ?? params.recorded, line: params.line, panel: await reportPanelOn(session) } : undefined} empty={<ManagementEmptyState session={session} page=\"BANK\" />} /></>;\n"],
    ["  const [payment, matches] = await Promise.all([latestUnmatchedPayment(session), listMatches(session)]);\n",
      "  const [payment, matches] = await Promise.all([latestUnmatchedPayment(session), listMatches(session)]);\n  // MGT-226-AC7: the match that wasn't approved, because that payment may already be recorded.\n  const recordedHref = params.recorded ? await matchReportHref(session, params.recorded) : null;\n"],
    ["                    <td className=\"r\">\n",
      "                    <td className=\"r\">\n                      {params.recorded === match.id && recordedHref ? <RecordedAlert locale={session.locale} href={recordedHref} /> : null}\n"],
  ],
  "src/components/tenant-payment-history.tsx": [
    ["import Link from '@/components/link';\n",
      "import Link from '@/components/link';\nimport { mgt226Copy } from '@/i18n/lanes/brand-v3-mgt226';\n"],
    ["      <p>{v3 && report.status === 'confirmed' ? <CompletionCheck /> : null}{v3 && report.status === 'submitted' ? <WaitMark /> : null}<strong>{({ submitted: t.submitted, confirmed: t.confirmed, rejected: t.rejected, reversed: t.reversed, withdrawn: t.withdrawn, replaced: t.replaced } as Record<string, string>)[report.status]}</strong></p>\n",
      "      <p>{v3 && report.status === 'confirmed' ? <CompletionCheck /> : null}{v3 && report.status === 'submitted' ? <WaitMark /> : null}<strong>{({ submitted: t.submitted, confirmed: t.confirmed, rejected: t.rejected, recorded: t.recorded, reversed: t.reversed, withdrawn: t.withdrawn, replaced: t.replaced } as Record<string, string>)[report.status]}</strong></p>\n"],
    ["      {report.status === 'rejected' && <p>{report.rejectionReason ? `${t.rejectionReason}${locale === \"zh-TW\" ? \"：\" : \": \"}${report.rejectionReason}` : t.rejectionReasonUnavailable}</p>}\n",
      "      {report.status === 'rejected' && <p>{report.rejectionReason ? `${t.rejectionReason}${locale === \"zh-TW\" ? \"：\" : \": \"}${report.rejectionReason}` : t.rejectionReasonUnavailable}</p>}\n      {report.recorded ? <p data-testid=\"tenant-report-recorded\">{report.recorded.amountMinor === null ? mgt226Copy(locale).tenant(report.recorded.company) : mgt226Copy(locale).tenantAmount(report.recorded.company, amount(report.recorded.amountMinor, report.current.currency, locale))}</p> : null}\n"],
  ],
  "src/components/dialogs.tsx": [
    ["import { useEffect, useId, useRef, useState } from \"react\";\nimport { actionApproveMatch, actionImportCsv, actionRecordPayment, actionStatement } from \"@/server/actions\";\n",
      "import { useEffect, useId, useRef, useState, useTransition } from \"react\";\nimport { actionApproveMatch, actionImportCsv, actionRecordByHand, actionRecordPayment, actionStatement } from \"@/server/actions\";\nimport type { RecordingQuestion } from \"@/server/recording-question\";\nimport type { WaitingReportRow } from \"@/server/waiting-report-rows\";\n"],
    ["import { partialPaymentCopy } from \"@/i18n/copy-limits\";\n",
      "import { partialPaymentCopy } from \"@/i18n/copy-limits\";\nimport { mgt226Copy } from \"@/i18n/lanes/brand-v3-mgt226\";\nimport { MaybeRecorded, StillWaiting, WaitingReports } from \"./waiting-reports\";\n"],
    ["  ended = false,\n}: {\n",
      "  ended = false,\n  reports: initialReports = [],\n}: {\n  /** MGT-226-AC1: staff only, the reports of this lease that still wait. */\n  reports?: readonly WaitingReportRow[];\n"],
    ["  const scrollMarks = useRef<ScrollMark[]>([]);\n",
      "  const scrollMarks = useRef<ScrollMark[]>([]);\n  // MGT-226: null while the question stands before the fields; then the reports the person said are another payment.\n  const [arrived, setArrived] = useState<readonly WaitingReportRow[] | null>(null);\n  const reports = arrived ?? initialReports;\n  const [seen, setSeen] = useState<string[] | null>(null);\n  const asks = returnTo === \"staff\" && open;\n  const before = asks && seen === null && reports.length > 0 && arrived === null;\n  const unseen = asks ? reports.filter(report => !seen?.includes(report.id)) : [];\n  const [saving, startSaving] = useTransition();\n  /** AC10: money that already counts and may be what was typed. Any change of the fields asks again. */\n  const [maybe, setMaybe] = useState<{ question: RecordingQuestion; answer: \"other\" | \"same\" | null } | null>(null);\n  const maybeRecorded = asks && !unseen.length && maybe?.answer === null, notAgain = asks && maybe?.answer === \"same\";\n  const restart = () => { setSeen(null); setArrived(null); setMaybe(null); };\n  /** Not a form action: that one empties the fields, and after a refusal they have to keep what was typed. */\n  function record(event: React.FormEvent<HTMLFormElement>) {\n    event.preventDefault();\n    if (saving || maybeRecorded || notAgain) return;\n    const data = new FormData(event.currentTarget);\n    data.set(\"reportsShown\", (seen ?? []).join(\",\"));\n    if (maybe?.answer === \"other\") data.set(\"recordedShown\", maybe.question.shown);\n    startSaving(async () => {\n      const refused = await actionRecordByHand(data);\n      if (Array.isArray(refused)) setArrived(refused); else if (refused) setMaybe({ question: refused, answer: null });\n    });\n  }\n  const other = () => setSeen(reports.map(report => report.id));\n"],
    ["    if (scrollMarks.current.length === 0) rememberScroll();\n",
      "    if (scrollMarks.current.length === 0) rememberScroll();\n    restart();\n"],
    ["      <form className=\"modal\" action={actionRecordPayment} onClick={(event) => event.stopPropagation()}>\n",
      "      <form className=\"modal\" {...(returnTo === \"staff\" ? { onSubmit: record, onChange: () => setMaybe(null) } : { action: actionRecordPayment })} onClick={(event) => event.stopPropagation()}>\n"],
    ["          ) : null}\n",
      "          ) : null}\n          {notAgain ? <div className=\"waiting-reports\" role=\"status\"><p data-testid=\"not-recorded-again\">{mgt226Copy(locale).notAgain}</p>\n            <button className=\"btn pri\" type=\"button\" onClick={() => { restart(); setAmount(\"\"); }}>{mgt226Copy(locale).again}</button>\n            <button className=\"btn txt\" type=\"button\" onClick={() => setOpen(false)}>{mgt226Copy(locale).back}</button></div>\n          : before ? <WaitingReports locale={locale} reports={reports} onOther={other} /> : <>\n"],
    ["          <p className=\"small muted\">{t(\"i_pay_direct\", { brand: t(\"i_brand\") })}</p>\n",
      "          <p className=\"small muted\">{t(\"i_pay_direct\", { brand: t(\"i_brand\") })}</p>\n          {asks && reports.length > 0 ? unseen.length ? <WaitingReports locale={locale} reports={unseen} onOther={other} /> : <StillWaiting locale={locale} /> : null}\n          {maybeRecorded ? <MaybeRecorded key={maybe.question.shown} locale={locale} question={maybe.question} onSame={() => setMaybe({ ...maybe, answer: \"same\" })} onOther={() => setMaybe({ ...maybe, answer: \"other\" })} /> : null}\n          </>}\n"],
    ["        <div className=\"ft\">\n          <button className=\"btn pri\" type=\"submit\" data-testid=\"submit-payment\" disabled={Boolean(requestScope && requestStatus !== \"unknown\")}>\n",
      "        {unseen.length || maybeRecorded || notAgain ? null : <div className=\"ft\">\n          <button className=\"btn pri\" type=\"submit\" data-testid=\"submit-payment\" disabled={saving || Boolean(requestScope && requestStatus !== \"unknown\")}>\n"],
    ["            {label}\n          </button>\n        </div>\n",
      "            {label}\n          </button>\n        </div>}\n"],
  ],
  "src/server/actions.ts": [
    ["export async function actionRecordPayment(formData: FormData) {\n  await requireCurrentConsent();\n",
      "/** MGT-226-AC2: staff's 「登錄繳款」 dialog. When a report arrived that it didn't show, nothing is saved, and the answer is the\n * reports that wait now, so that the dialog can ask and keep what was typed. AC10: the same with money that already counts. */\nexport async function actionRecordByHand(formData: FormData): Promise<WaitingReportRow[] | RecordingQuestion | undefined> {\n  await requireCurrentConsent();\n  formData.set(\"returnTo\", \"staff\");\n  const refused = await recordFromForm(formData);\n  if (!refused) return;\n  const session = await getSession(), leaseId = text(formData.get(\"leaseId\"));\n  if (refused === \"errors.paymentReportWaiting\") return waitingReportRows(session, leaseId);\n  const question = await recordingQuestion(session, { leaseId, amountMajor: num(formData.get(\"amount\")), paidOn: text(formData.get(\"paidOn\")) || taipeiToday() }, session.locale);\n  return question ?? bounce(`/m/leases/${leaseId}?tab=ledger`, new FlowError(refused));\n}\n\nexport async function actionRecordPayment(formData: FormData): Promise<void> {\n  await requireCurrentConsent();\n  const refused = await recordFromForm(formData);\n  if (refused) bounce(`/m/leases/${text(formData.get(\"leaseId\"))}?tab=ledger`, new FlowError(refused));\n}\n\n/** Refused with a question: a report waits that the form didn't show, or money that already counts may be this payment. Both\n * actions above check the consent first. */\nasync function recordFromForm(formData: FormData): Promise<\"errors.paymentReportWaiting\" | \"errors.paymentMaybeRecorded\" | undefined> {\n"],
    ["      requestId: text(formData.get(\"requestId\")) || undefined,\n",
      "      requestId: text(formData.get(\"requestId\")) || undefined,\n      ...(staff ? { reportsShown: text(formData.get(\"reportsShown\")), recordedShown: text(formData.get(\"recordedShown\")) } : {}),\n"],
    ["    redirect(staff ? back : `${back}?done=1`);\n  } catch (error) {\n",
      "    redirect(staff ? back : `${back}?done=1`);\n  } catch (error) {\n    if (staff && error instanceof FlowError && (error.key === \"errors.paymentReportWaiting\" || error.key === \"errors.paymentMaybeRecorded\")) return error.key;\n"],
    ["import { confirmedHref } from \"./mgt195-after-confirm\";\n",
      "import { confirmedHref } from \"./mgt195-after-confirm\";\nimport { reportPanelOn } from \"./payment-panel-links\";\nimport { recordingQuestion, type RecordingQuestion } from \"./recording-question\";\nimport { recordSamePayment } from \"./same-payment\";\nimport { waitingReportRows, type WaitingReportRow } from \"./waiting-report-rows\";\nimport { reportHref } from \"../lib/report-href\";\nimport type { Session } from \"./types\";\n"],
    ["  const proxyOwnerContactId = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(shownOwner) ? shownOwner.toLowerCase() : undefined;\n  try {\n    const session = await guardEffectiveSession(await getSession(), \"pay.record\");\n",
      "  const proxyOwnerContactId = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(shownOwner) ? shownOwner.toLowerCase() : undefined;\n  let session: Session | undefined;\n  try {\n    session = await guardEffectiveSession(await getSession(), \"pay.record\");\n"],
    ["      ...(confirmPlan === undefined ? {} : { confirmPlan }),\n",
      "      ...(confirmPlan === undefined ? {} : { confirmPlan }),\n      ...(formData.has(\"recordedShown\") ? { recordedShown: text(formData.get(\"recordedShown\")) } : {}),\n"],
    ["    const key = error instanceof FlowError ? error.key : \"errors.generic\";\n",
      "    const key = error instanceof FlowError ? error.key : \"errors.generic\";\n    // MGT-226-AC4, AC9: the question, in the panel or, where there is none, on the report's row of the older list.\n    if (session && key === \"errors.paymentMaybeRecorded\") redirect(panel ? reopen : reportHref(await reportPanelOn(session), id));\n"],
    ["    }\n    bounce(returnTo, error);\n  }\n}\n\n",
      "    }\n    bounce(returnTo, error);\n  }\n}\n\n/** MGT-226-AC5 on the older list: 「確認是同一筆」. The panel uses samePaymentAction. */\nexport async function actionSamePayment(formData: FormData) {\n  await requireCurrentConsent();\n  const paymentId = text(formData.get(\"paymentId\"));\n  const session = await guardEffectiveSession(await getSession(), \"pay.record\");\n  const result = await recordSamePayment(session, { paymentId, recordedShown: text(formData.get(\"recordedShown\")) });\n  redirect(result.ok ? \"/m/payments/list?done=same\" : `/m/payments/list?error=${result.reason === \"changed\" ? \"errors.joinChanged\" : \"errors.generic\"}`);\n}\n\n"],
    ["    await approveMatch(session, text(formData.get(\"suggestionId\")));\n    redirect(\"/m/bank\");\n  } catch (error) {\n",
      "    await approveMatch(session, text(formData.get(\"suggestionId\")));\n    redirect(\"/m/bank\");\n  } catch (error) {\n    // MGT-226-AC7: the sentence and 「查看回報」 stand on that row.\n    if (error instanceof FlowError && error.key === \"errors.paymentMaybeRecorded\") redirect(`/m/bank?recorded=${encodeURIComponent(text(formData.get(\"suggestionId\")))}`);\n"],
  ],
  "src/server/bank-matching-actions.ts": [
    ["    const key = error instanceof FlowError && [\"errors.firstBillCustodianMissing\", \"errors.firstBillDepositReversalRefused\"].includes(error.key)\n",
      "    const key = error instanceof FlowError && [\"errors.firstBillCustodianMissing\", \"errors.firstBillDepositReversalRefused\", \"errors.paymentMaybeRecorded\"].includes(error.key)\n"],
    ["      ? error.key : \"errors.generic\";\n",
      "      ? error.key : \"errors.generic\";\n    // MGT-226-AC7: the sentence and 「查看回報」 stand on that row.\n    if (key === \"errors.paymentMaybeRecorded\") redirect(`/m/bank?recorded=${encodeURIComponent(String(form.get(\"suggestionId\") || form.get(\"paymentId\")))}&line=${encodeURIComponent(String(form.get(\"bankId\")))}`);\n"],
  ],
  "src/server/bank-matching.ts": [
    ["import { lockOwnerMonths } from \"./owner-open-month\";\n",
      "import { lockOwnerMonths } from \"./owner-open-month\";\nimport { assertOtherPayment } from \"./one-transfer\";\nimport { FlowError } from \"./errors\";\n"],
    ["  if (code === \"J3201\" || code === \"J3203\") return mapDbError(error);\n",
      "  if (code === \"J3201\" || code === \"J3203\") return mapDbError(error);\n  if (error instanceof FlowError && error.key === \"errors.paymentMaybeRecorded\") return error; // MGT-226-AC7: the row says so.\n"],
    ["export async function decideBankMatch(session: Session, input: {bankId:string;paymentId?:string;suggestionId?:string;decision:\"match\"|\"reject\";reason:unknown;requestId?:string}) {\n",
      "export async function decideBankMatch(session: Session, input: {bankId:string;paymentId?:string;suggestionId?:string;decision:\"match\"|\"reject\";reason:unknown;requestId?:string;recordedShown?:string}) {\n"],
    ["      const invoices = await lockAllocationInvoices(client,session.orgId,payment.lease_id);\n      if (Number(payment.amount_minor) > invoices.reduce((sum, invoice) => sum + Number(invoice.balance_minor),0)) throw fail();\n",
      "      const invoices = await lockAllocationInvoices(client,session.orgId,payment.lease_id);\n"],
    ["      if (resultEnabled && !await lockPaymentResultContext(client,session,payment.lease_id)) throw fail();\n",
      "      if (resultEnabled && !await lockPaymentResultContext(client,session,payment.lease_id)) throw fail();\n      await assertOtherPayment(client,session.orgId,payment,invoices,input.recordedShown); // MGT-226-AC7\n      if (Number(payment.amount_minor) > invoices.reduce((sum, invoice) => sum + Number(invoice.balance_minor),0)) throw fail();\n"],
  ],
  "src/app/api/bank/matching/route.ts": [
    ["  } catch (error) { return Response.json({ok:false,...(error instanceof FlowError && [\"errors.firstBillCustodianMissing\", \"errors.firstBillDepositReversalRefused\"].includes(error.key) ? {error:error.key} : {})},{status:400,headers:{\"Cache-Control\":\"private, no-store\"}}); }\n",
      "  } catch (error) { return Response.json({ok:false,...(error instanceof FlowError && [\"errors.firstBillCustodianMissing\", \"errors.firstBillDepositReversalRefused\", \"errors.paymentMaybeRecorded\"].includes(error.key) ? {error:error.key} : {})},{status:400,headers:{\"Cache-Control\":\"private, no-store\"}}); }\n"],
  ],
};
const once = (text: string, from: string, to: string) => {
  if (text.split(from).length !== 2) throw new Error(`MGT-226 edit must apply exactly once: ${from.trim().slice(0, 60)}`);
  return text.replace(from, () => to);
};
/** The reader of a tenant's own payments as it was, with exactly these lines. */
export const withMgt226TenantHistory = (text: string) => EDITS["src/server/tenant-payment-history.ts"].reduce((out, [before, after]) => once(out, before, after), text);
/** A page or component without them. */
export const withoutMgt226HostEdits = (file: string, text: string) => (EDITS[file] ?? []).reduceRight((out, [before, after]) => once(out, after, before), text);
