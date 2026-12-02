// Spec-Change: copy audit Ruling 3, Z2, Z9, Z13, Z15.
// Preserve the historical byte-parity guards: reverse only the approved shared
// UI changes, each exactly once, before comparing with the original baselines.
const edits: Record<string, readonly (readonly [string, string])[]> = {
  "src/app/m/leases/[id]/page.tsx": [
    ['import { unpaidBalanceMinor } from "@/i18n/copy-limits";\n', ""],
    [' unpaidMinor={unpaidBalanceMinor(detail.invoices)}', ""],
    ['t("i_await_manager", { signer: t("i_firm_label") })', 't("i_await_manager")'],
  ],
  "src/components/dialogs.tsx": [
    ['import { useLocale, useT } from "./locale";\nimport { partialPaymentCopy } from "@/i18n/copy-limits";', 'import { useT } from "./locale";'],
    ['  unpaidMinor,\n', ""],
    ['  unpaidMinor?: number;\n', ""],
    ['  const locale = useLocale();\n', ""],
    ['  const partial = locale === "zh-TW" && returnTo === "staff" && unpaidMinor !== undefined\n    ? partialPaymentCopy(t, amount, unpaidMinor, currency) : "";\n', ""],
    ['            {partial ? <div className="hint" data-testid="partial-payment-hint">{partial}</div> : null}\n', ""],
  ],
  "src/components/repair-thread.tsx": [
    ['import { repairPhotoLimitCopy } from "@/i18n/copy-limits";\n', ""],
    ['repairPhotoLimitCopy(t, true)', 't("i_photo_limit")'],
    ['repairPhotoLimitCopy(t, false)', 't("i_photo_limit")'],
  ],
  "src/components/tenant-payment-history.tsx": [
    ["      {showLines && <ul>{p.components.map((c) => <li key={`${c.source.invoiceNumber}-${c.source.lineNo}`}>{c.description || t.dueKeys[c.key]}{locale === \"zh-TW\" ? \"：\" : \": \"}{amount(c.amountMinor, p.currency, locale)} <span className=\"small muted\">({t.dueSource(c.source.invoiceNumber, c.source.lineNo)})</span></li>)}\n", "      {showLines && <ul>{p.components.map((c) => <li key={`${c.source.invoiceNumber}-${c.source.lineNo}`}>{c.description || t.dueKeys[c.key]}: {amount(c.amountMinor, p.currency, locale)} <span className=\"small muted\">({t.dueSource(c.source.invoiceNumber, c.source.lineNo)})</span></li>)}\n"],
    ["    {(bill.state === 'due' || bill.state === 'partial' || bill.state === 'paid' || bill.state === 'zero_charge') && <p data-testid=\"tenant-payment-balance\">{t.currentBill}{locale === \"zh-TW\" ? \"：\" : \": \"}{amount(bill.balanceMinor, bill.currency, locale)}</p>}\n", "    {(bill.state === 'due' || bill.state === 'partial' || bill.state === 'paid' || bill.state === 'zero_charge') && <p data-testid=\"tenant-payment-balance\">{t.currentBill}: {amount(bill.balanceMinor, bill.currency, locale)}</p>}\n"],
    ["    {bill.state === 'credit' && <p data-testid=\"tenant-payment-credit\">{t.creditBalance}{locale === \"zh-TW\" ? \"：\" : \": \"}{amount(Math.abs(bill.balanceMinor), bill.currency, locale)}</p>}\n", "    {bill.state === 'credit' && <p data-testid=\"tenant-payment-credit\">{t.creditBalance}: {amount(Math.abs(bill.balanceMinor), bill.currency, locale)}</p>}\n"],
    ["    {showLines && bill.lines.length > 0 && <><h3>{t.billLines}</h3><ul>{bill.lines.map((line, index) => <li key={`${line.chargeType}-${index}`}>{line.chargeType === 'utility' ? electricityMonthLabel(line.periodStart, line.description && line.description !== 'utility' ? line.description : makeT(locale)('i_charge_utility')) : line.description || makeT(locale)(chargeKey(line.chargeType))}{locale === \"zh-TW\" ? \"：\" : \": \"}{amount(line.amountMinor, bill.currency, locale)}</li>)}</ul></>}\n", "    {showLines && bill.lines.length > 0 && <><h3>{t.billLines}</h3><ul>{bill.lines.map((line, index) => <li key={`${line.chargeType}-${index}`}>{line.chargeType === 'utility' ? electricityMonthLabel(line.periodStart, line.description && line.description !== 'utility' ? line.description : makeT(locale)('i_charge_utility')) : line.description || makeT(locale)(chargeKey(line.chargeType))}: {amount(line.amountMinor, bill.currency, locale)}</li>)}</ul></>}\n"],
    ["    {bill.state === 'partial' && <p>{t.paidAmount}{locale === \"zh-TW\" ? \"：\" : \": \"}{amount(bill.paidMinor, bill.currency, locale)}</p>}\n", "    {bill.state === 'partial' && <p>{t.paidAmount}: {amount(bill.paidMinor, bill.currency, locale)}</p>}\n"],
    ["      <p><strong>{p.periodYm} {t.dueTotal}{locale === \"zh-TW\" ? \"：\" : \": \"}{amount(p.dueMinor, p.currency, locale)}</strong></p>\n", "      <p><strong>{p.periodYm} {t.dueTotal}: {amount(p.dueMinor, p.currency, locale)}</strong></p>\n"],
    ["        <li>{t.dueGross}{locale === \"zh-TW\" ? \"：\" : \": \"}{amount(p.grossMinor, p.currency, locale)}</li>{p.offsetMinor !== '0' && <li>{t.dueOffset}{locale === \"zh-TW\" ? \"：\" : \": \"}{amount(`-${p.offsetMinor}`, p.currency, locale)}</li>}{p.payments.map((x) => <li key={`paid-${x.invoiceNumber}`}>{t.duePaidSource(x.invoiceNumber)}{locale === \"zh-TW\" ? \"：\" : \": \"}{amount(`-${x.paidMinor}`, p.currency, locale)}</li>)}{p.payments.length > 1 && <li>{t.duePaid}{locale === \"zh-TW\" ? \"：\" : \": \"}{amount(`-${p.paidMinor}`, p.currency, locale)}</li>}</ul>}\n", "        <li>{t.dueGross}: {amount(p.grossMinor, p.currency, locale)}</li>{p.offsetMinor !== '0' && <li>{t.dueOffset}: {amount(`-${p.offsetMinor}`, p.currency, locale)}</li>}{p.payments.map((x) => <li key={`paid-${x.invoiceNumber}`}>{t.duePaidSource(x.invoiceNumber)}: {amount(`-${x.paidMinor}`, p.currency, locale)}</li>)}{p.payments.length > 1 && <li>{t.duePaid}: {amount(`-${p.paidMinor}`, p.currency, locale)}</li>}</ul>}\n"],
    ["      {p.carryMinor !== '0' && <p className=\"small\">{t.dueCarry}{locale === \"zh-TW\" ? \"：\" : \": \"}{amount(p.carryMinor, p.currency, locale)}</p>}\n", "      {p.carryMinor !== '0' && <p className=\"small\">{t.dueCarry}: {amount(p.carryMinor, p.currency, locale)}</p>}\n"],
    ["      <p>{t.recordedAmount}{locale === \"zh-TW\" ? \"：\" : \": \"}{amount(report.current.amountMinor, report.current.currency, locale)}</p>\n", "      <p>{t.recordedAmount}: {amount(report.current.amountMinor, report.current.currency, locale)}</p>\n"],
    ["      <p>{t.recordedPaidOn}{locale === \"zh-TW\" ? \"：\" : \": \"}<time dateTime={report.current.paidOn}>{report.current.paidOn}</time></p>\n", "      <p>{t.recordedPaidOn}: <time dateTime={report.current.paidOn}>{report.current.paidOn}</time></p>\n"],
    ["      <p>{t.submittedAt}{locale === \"zh-TW\" ? \"：\" : \": \"}<time dateTime={report.submittedAt}>{report.submittedAt}</time></p>\n", "      <p>{t.submittedAt}: <time dateTime={report.submittedAt}>{report.submittedAt}</time></p>\n"],
    ["      {report.confirmedAt && <p>{t.confirmedAt}{locale === \"zh-TW\" ? \"：\" : \": \"}<time dateTime={report.confirmedAt}>{report.confirmedAt}</time></p>}\n", "      {report.confirmedAt && <p>{t.confirmedAt}: <time dateTime={report.confirmedAt}>{report.confirmedAt}</time></p>}\n"],
    ["      {report.original.state === 'unavailable' ? <p className=\"small\">{t.originalUnavailable}</p> : <p>{t.original}{locale === \"zh-TW\" ? \"：\" : \": \"}{amount(report.original.amountMinor, report.original.currency, locale)} · {t.paidOn}{locale === \"zh-TW\" ? \"：\" : \": \"}<time dateTime={report.original.paidOn}>{report.original.paidOn}</time></p>}\n", "      {report.original.state === 'unavailable' ? <p className=\"small\">{t.originalUnavailable}</p> : <p>{t.original}: {amount(report.original.amountMinor, report.original.currency, locale)} · {t.paidOn}: <time dateTime={report.original.paidOn}>{report.original.paidOn}</time></p>}\n"],
    ["      {report.status === 'rejected' && <p>{report.rejectionReason ? `${t.rejectionReason}${locale === \"zh-TW\" ? \"：\" : \": \"}${report.rejectionReason}` : t.rejectionReasonUnavailable}</p>}\n", "      {report.status === 'rejected' && <p>{report.rejectionReason ? `${t.rejectionReason}: ${report.rejectionReason}` : t.rejectionReasonUnavailable}</p>}\n"],
  ],
  "src/components/tenant-payee.tsx": [
    ["      {account.holder_name ? <p>{s.holder}{session.locale === \"zh-TW\" ? \"：\" : \": \"}{account.holder_name}</p> : null}\n", "      {account.holder_name ? <p>{s.holder}: {account.holder_name}</p> : null}\n"],
    ["      {account.bank_name ? <p>{s.bank}{session.locale === \"zh-TW\" ? \"：\" : \": \"}{account.bank_name}</p> : null}\n", "      {account.bank_name ? <p>{s.bank}: {account.bank_name}</p> : null}\n"],
    ["      {account.bank_code ? <p>{s.bankCode}{session.locale === \"zh-TW\" ? \"：\" : \": \"}{account.bank_code}</p> : null}\n", "      {account.bank_code ? <p>{s.bankCode}: {account.bank_code}</p> : null}\n"],
    ["      {account.branch_code ? <p>{s.branch}{session.locale === \"zh-TW\" ? \"：\" : \": \"}{account.branch_code}</p> : null}\n", "      {account.branch_code ? <p>{s.branch}: {account.branch_code}</p> : null}\n"],
    ["      <p>{s.number}{session.locale === \"zh-TW\" ? \"：\" : \": \"}{number}</p>\n", "      <p>{s.number}: {number}</p>\n"],
    ["      {typeof account.details.swift === \"string\" ? <p>{s.swift}{session.locale === \"zh-TW\" ? \"：\" : \": \"}{account.details.swift}</p> : null}\n", "      {typeof account.details.swift === \"string\" ? <p>{s.swift}: {account.details.swift}</p> : null}\n"],
    ["      {typeof account.details.routing === \"string\" ? <p>{s.routing}{session.locale === \"zh-TW\" ? \"：\" : \": \"}{account.details.routing}</p> : null}\n", "      {typeof account.details.routing === \"string\" ? <p>{s.routing}: {account.details.routing}</p> : null}\n"],
  ],
  "src/components/first-period-summary.tsx": [
    ["    <p>{calculation.prorated ? `${copy.formula} (${calculation.days} ${copy.days})` : copy.full}{locale === \"zh-TW\" ? \"：\" : \": \"}{moneyLabel(calculation.rentMinor, calculation.currency, locale)}</p>\n", "    <p>{calculation.prorated ? `${copy.formula} (${calculation.days} ${copy.days})` : copy.full}: {moneyLabel(calculation.rentMinor, calculation.currency, locale)}</p>\n"],
    ["    <p>{copy.period}{locale === \"zh-TW\" ? \"：\" : \": \"}{calculation.periodStart} – {calculation.periodEnd}</p>\n", "    <p>{copy.period}: {calculation.periodStart} – {calculation.periodEnd}</p>\n"],
  ],
  "src/components/handover-page.tsx": [
    ["        <h3>{copy.versions}</h3>{versions.map(v => <article key={v.version_id} className=\"card pad\" style={{marginBottom:12,overflowWrap:\"anywhere\"}} data-current={v.version_id === current?.version_id ? \"true\" : \"false\"}><h4>{copy.version} {v.revision}</h4><p className=\"small muted\">{copy.authored}{session.locale === \"zh-TW\" ? \"：\" : \": \"}{v.author_name || copy.unknownActor} {copy.at} <time dateTime={new Date(v.created_at).toISOString()}>{stamp(v.created_at)}</time></p><p style={{whiteSpace:\"pre-wrap\"}}>{v.note}</p>\n", "        <h3>{copy.versions}</h3>{versions.map(v => <article key={v.version_id} className=\"card pad\" style={{marginBottom:12,overflowWrap:\"anywhere\"}} data-current={v.version_id === current?.version_id ? \"true\" : \"false\"}><h4>{copy.version} {v.revision}</h4><p className=\"small muted\">{copy.authored}: {v.author_name || copy.unknownActor} {copy.at} <time dateTime={new Date(v.created_at).toISOString()}>{stamp(v.created_at)}</time></p><p style={{whiteSpace:\"pre-wrap\"}}>{v.note}</p>\n"],
    ["          <ul>{data.attachments.filter(a => a.version_id === v.version_id).map(a => <li key={a.id}><a href={`/api/handover/${leaseId}/${a.id}`}>{a.file_name}</a> — {copy.uploadedBy}{session.locale === \"zh-TW\" ? \"：\" : \": \"}{a.uploader_name || copy.unknownActor} {copy.at} <time dateTime={new Date(a.created_at).toISOString()}>{stamp(a.created_at)}</time>{a.mime.startsWith(\"image/\") && <img src={`/api/handover/${leaseId}/${a.id}`} alt={a.file_name} style={{display:\"block\",maxWidth:\"100%\",maxHeight:240}} />}</li>)}</ul>\n", "          <ul>{data.attachments.filter(a => a.version_id === v.version_id).map(a => <li key={a.id}><a href={`/api/handover/${leaseId}/${a.id}`}>{a.file_name}</a> — {copy.uploadedBy}: {a.uploader_name || copy.unknownActor} {copy.at} <time dateTime={new Date(a.created_at).toISOString()}>{stamp(a.created_at)}</time>{a.mime.startsWith(\"image/\") && <img src={`/api/handover/${leaseId}/${a.id}`} alt={a.file_name} style={{display:\"block\",maxWidth:\"100%\",maxHeight:240}} />}</li>)}</ul>\n"],
    ["          <h5>{copy.replies}</h5><ul>{data.replies.filter(r => r.version_id === v.version_id).map((r, index) => <li data-testid=\"handover-reply\" key={index}>{r.actor_name || (r.actor_kind === \"staff\" ? copy.staff : copy.tenant)}{session.locale === \"zh-TW\" ? \"：\" : \": \"}{r.response === \"confirm\" ? copy.confirm : copy.disagree}{r.note ? ` — ${r.note}` : \"\"} {copy.at} <time dateTime={new Date(r.created_at).toISOString()}>{stamp(r.created_at)}</time></li>)}</ul>\n", "          <h5>{copy.replies}</h5><ul>{data.replies.filter(r => r.version_id === v.version_id).map((r, index) => <li data-testid=\"handover-reply\" key={index}>{r.actor_name || (r.actor_kind === \"staff\" ? copy.staff : copy.tenant)}: {r.response === \"confirm\" ? copy.confirm : copy.disagree}{r.note ? ` — ${r.note}` : \"\"} {copy.at} <time dateTime={new Date(r.created_at).toISOString()}>{stamp(r.created_at)}</time></li>)}</ul>\n"],
  ],
  "src/components/vendor-documents-panel.tsx": [
    ["      <p>{t.ticket}{locale === \"zh-TW\" ? \"：\" : \": \"}{view.ticketNumber}</p>\n", "      <p>{t.ticket}: {view.ticketNumber}</p>\n"],
    ["      <p><strong>{t.total}{locale === \"zh-TW\" ? \"：\" : \": \"}{group(view.totalMinor)}</strong></p>\n", "      <p><strong>{t.total}: {group(view.totalMinor)}</strong></p>\n"],
    ["      <p>{t.buyer}{locale === \"zh-TW\" ? \"：\" : \": \"}{view.buyer.kind === 'owner' ? t.buyerOwner : t.buyerCompany}</p>\n", "      <p>{t.buyer}: {view.buyer.kind === 'owner' ? t.buyerOwner : t.buyerCompany}</p>\n"],
    ["      <p>{t.paid}{locale === \"zh-TW\" ? \"：\" : \": \"}{group(view.receivedMinor)} · {t.remaining}{locale === \"zh-TW\" ? \"：\" : \": \"}{group(remaining.toString())}</p>\n", "      <p>{t.paid}: {group(view.receivedMinor)} · {t.remaining}: {group(remaining.toString())}</p>\n"],
  ],
  "src/app/v/[token]/estimate/page.tsx": [
    ['import { repairPhotoLimitCopy } from "@/i18n/copy-limits";\n', ""],
    ['repairPhotoLimitCopy(t, false)', 't("i_photo_limit")'],
  ],
};
export function withoutCopyC2Edits(file: string, source: string) {
  return (edits[file] ?? []).reduce((out, [after, before]) => {
    if (out.split(after).length !== 2) throw new Error(`C2 shared edit must apply exactly once: ${file}: ${after}`);
    return out.replace(after, before);
  }, source);
}
