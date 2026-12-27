import { requireCurrentConsent } from "@/server/consent-gate";
import Link from "@/components/link";
import { redirect } from "next/navigation";
import { makeT, translate, type Locale } from "@/i18n";
import { brandV3OwnerStateCopy } from "@/i18n/lanes/brand-v3";
import { PageHeader } from "@/components/ui";
import { PreviewGenerateForm } from "@/components/dialogs";
import { SettledNotes, StatementGroups } from "@/components/statement-document";
import { statementRoster } from "@/server/queries";
import { getSession } from "@/server/session";
import { brandV3EnabledForOrg } from "@/server/brand-v3";
import { can } from "@/server/perms";
import { isDeduction, s3StatementRows, statementServicePeriod, statementSignedMoney, statementUnitPrice } from "@/server/statement-format";
import { billingPreviewCopy, billingPreviewExceptions } from "@/i18n/billing-preview";
import { calculatedTerms, statementLines } from "@/server/statement-groups";
import { statementPreview } from "@/server/statement-preview";
import { reportChargeRows } from "@/server/report-charge-rows";
import { previewEarlierReport } from "@/server/owner-report-check";
import { monthCloseContactHref, monthCloseCopy } from "@/i18n/lanes/brand-v3-close";
import { monthLabel } from "@/components/v3/m/month-close";
import { taipeiToday } from "@/server/money";
import { leftNote } from "@/server/report-left-over-rules";
import { LeftOverNote } from "@/components/v3/m/left-over-note";
import { ownerFeeCopy } from "@/i18n/lanes/brand-v3-owner-fee";
import { openRentText } from "@/i18n/lanes/brand-v3-settled-staff";
import { displaySampleName } from "@/server/sandbox-data";
import { ReportPreviewFailedV4, ReportPreviewV4, reportRoles } from "@/components/v4/report-preview";
import { pageBrandV4 } from "@/server/brand-v4";

export const dynamic = "force-dynamic";

// R1-STMT-ONE uses the same two columns and negative typography as StatementDocument.
function PreviewTable({ rows, amountLabel }: {
  amountLabel?: string;
  rows: { key: string; label: React.ReactNode; amount: string; under?: string; affectsBalance?: boolean }[];
}) {
  return <table className="t"><tbody>{rows.map(line => (
    <tr key={line.key} className={line.affectsBalance === false ? "muted" : undefined}>
      <td>{line.label}</td>
      <td className="num">
        {amountLabel && <div className="small muted">{amountLabel}</div>}
        {line.amount.startsWith("−") && !isDeduction(line.key) ? <span className="amount-neg">{line.amount}</span> : line.amount}
        {line.under && <div className="small muted"><span className="v3-finance-value">{line.under}</span></div>}
      </td>
    </tr>
  ))}</tbody></table>;
}

export default async function StatementPreviewPage({
  searchParams,
}: {
  searchParams: Promise<{ owner?: string; month?: string; changed?: string }>;
}) {
  await requireCurrentConsent(undefined, "page");
  const session = await getSession();
  const t = makeT(session.locale);
  const params = await searchParams;
  const month = params.month && /^\d{4}-\d{2}$/.test(params.month) ? params.month : "";
  const owner = params.owner ?? "";
  if (!month || !/^[0-9a-f-]{36}$/i.test(owner)) redirect("/m/statements");
  let useV4: boolean | undefined;
  const v4 = async () => useV4 ??= await brandV3EnabledForOrg(session.orgId) && await pageBrandV4(session.orgId);
  const failure = async () => await v4() ? <ReportPreviewFailedV4 session={session} href={`/m/statements/preview?owner=${encodeURIComponent(owner)}&month=${month}`} /> : <p role="alert">{brandV3OwnerStateCopy(session.locale).error}</p>;
  const roster = await statementRoster(session, month).catch(() => null);
  if (!roster) return failure();
  const matches = roster.filter(item => item.owner_id === owner && item.period_start.slice(0, 7) === month);
  // An issued row for a different currency must not steal the pending preview.
  // The calculator still enforces a single eligible property currency.
  const row = matches.find(item => !item.id) ?? matches[0];
  if (!row) redirect("/m/statements");
  if (row.id) redirect(`/m/statements/${row.id}`);
  if (row.unavailable) return failure();
  // MGT-182-AC6: what has to be done before this report, in the place of 「產生報表」. The server refuses too.
  // In 4.0 whoever may see the preview is told: its sum lacks that month.
  const earlier = can(session, "stmt.generate") || await v4() ? await previewEarlierReport(session, owner, month) : null;
  const required = earlier && "unreadable" in earlier ? earlier : null;
  const preview = await statementPreview(session, owner, month).catch(() => undefined);
  if (preview === undefined && !required?.unreadable) return failure();
  const v3 = await brandV3EnabledForOrg(session.orgId);
  const modern = v3 && await v4();
  // MGT-182-AC11: in 3.0 a viewer sees the warning only, never instructions to make a missing report. The amounts are read already:
  // when this last look fails, the page stands without the warning.
  const note = v3 && !modern && !can(session, "stmt.generate") ? await previewEarlierReport(session, owner, month).catch(() => null) : earlier;
  const close = monthCloseCopy(session.locale), today = taipeiToday();
  const button = modern ? "b4-btn pri" : "btn pri";
  const warning = v3 && note && "correctionId" in note && note.currency === (preview?.currency ?? row.currency)
    ? <div className={modern ? "b4-note warn" : "alert warn"} role="status" data-testid="changed-report-warning">
      <p>{translate(close, note.why ? "changedReportBlocked" : "changedReport", { month: monthLabel(note.month, today, session.locale) })}</p>
      {note.why ? <a className={button} href={monthCloseContactHref}>{close.contact}</a>
        : note.correctionId ? <Link className={button} href={`/m/statements/${note.correctionId}#correct`}>{close.correct}</Link>
        : <p>{reportRoles(t)}</p>}
    </div> : null;
  const copy = billingPreviewCopy(session.locale);
  // MGT-197-AC5: without a fee setting the refusal stands where 「產生報表」 would be. The server refuses too.
  const fee = ownerFeeCopy(session.locale), unset = v3 && (preview ? !preview.rule : !row.fee_rule);
  const left = v3 && preview?.left ? leftNote(preview.left.lines, preview.currency, month, session.locale, preview.left.rent) : null;
  if (modern) return <ReportPreviewV4 session={session} row={row} month={month} today={today} preview={preview ?? null} left={left} earlier={required} warning={warning} rolesSaid={Boolean(warning && note && "correctionId" in note && !note.why && !note.correctionId)} unset={unset} changed={params.changed === "1"}
    generate={<PreviewGenerateForm ownerId={row.owner_id} month={month} label={t("s_705a524")} fingerprint={preview?.fingerprint} />} />;
  const earlierMonth = required && { owner: row.owner_name, month: monthLabel(required.month, today, session.locale) };
  return (
    <>
      {warning}
      <PageHeader title={row.owner_name} crumb={<Link href="/m/statements">{t("i_nav_stmt")}</Link>} />
      <p className="muted">{month}</p>
      <div className="card" style={{ maxWidth: 640 }}>
        <div className="bd">
          <p>
            {t("i_col_property")}：{row.properties || "—"}
          </p>
          <p>
            {v3 ? fee.title : t("i_fee_rule")}：{row.fee_rule || (v3 ? fee.listUnset : "—")}
          </p>
          {params.changed === "1" ? <p className="alert" role="alert">{copy.changed}</p> : null}
          {preview ? <StatementAmounts preview={preview} locale={session.locale} v3={v3} />
            : required?.unreadable ? null : <p className="small">{t("i_preview_pending")}</p>}
          {/* MGT-236-AC15: what the owner will read about the amounts below 0. */}
          {v3 && preview ? <SettledNotes notes={{ settledTaken: preview.settledTaken, settledOpen: preview.settledOpen?.filter(open => open.taken) }} currency={preview.currency} locale={session.locale} /> : null}
          {/* MGT-236-AC12: rent that this report can't take back either. The settlement's page has the way to collect it. */}
          {v3 && preview?.settledOpen?.map(open => <p key={open.property} role="status" data-testid="settled-open-staff">{openRentText({ property: displaySampleName(open.property), owner: displaySampleName(row.owner_name), fee: open.fee,
            rent: statementSignedMoney(BigInt(open.rent), preview.currency, session.locale), net: statementSignedMoney(BigInt(open.net), preview.currency, session.locale) }, session.locale)}</p>)}
          {/* MGT-228-AC1: what this report can't deduct. For staff only, and it doesn't stop them. */}
          {left ? <LeftOverNote note={left} ownerId={row.owner_id} may={key => can(session, key)} /> : null}
          {earlierMonth && required?.unreadable ? <div className="alert warn" role="status" data-testid="earlier-report-unreadable"><p>{required.unreadable.fixable ? translate(close, "unreadCorrect", earlierMonth)
              : translate(close, "blocked", { before: earlierMonth.month, month: monthLabel(month, today, session.locale) })}</p>
            {required.unreadable.fixable && <Link className="btn pri" href={`/m/statements/${required.unreadable.statementId}#correct`}>{close.correct}</Link>}</div>
            : earlierMonth ? <div className="alert warn" role="status" data-testid="earlier-report-missing"><p>{translate(close, "earlierReport", earlierMonth)}</p>
            <Link className="btn pri" href={`/m/statements/preview?owner=${encodeURIComponent(owner)}&month=${required!.month}`}>{translate(close, "goReport", earlierMonth)}</Link></div>
            : unset ? <div className="alert warn" role="status" data-testid="owner-fee-missing"><p>{fee.refused.replace("{owner}", row.owner_name)}</p>
            {session.role === "admin" && session.customRole?.assigned !== true
              ? <Link className="btn pri" href={`/m/owners/${encodeURIComponent(owner)}/billing?report=${month}#management-fee`}>{fee.link}</Link>
              : <p>{fee.askAdmin}</p>}</div>
            : can(session,"stmt.generate") ? <PreviewGenerateForm ownerId={row.owner_id} month={month} label={t("s_705a524")} fingerprint={preview?.fingerprint} /> : null}
        </div>
      </div>
    </>
  );
}

function StatementAmounts({ preview, locale, v3 }: {
  preview: NonNullable<Awaited<ReturnType<typeof statementPreview>>>;
  locale: Locale;
  v3: boolean;
}) {
  const sep = locale === "zh-TW" ? "：" : ": ";
  const copy = billingPreviewCopy(locale);
  const exceptions = billingPreviewExceptions(locale);
  const summary = s3StatementRows({
    ...preview, expenses: preview.expenseTotal, prepayDraws: preview.netInput.prepayDraws,
  }, locale);
  const properties = preview.propertyAmounts.map(p => ({
    key: p.propertyId, label: p.name,
    amount: statementSignedMoney(p.rent+p.utility+p.other, preview.currency, locale),
  }));
  const excluded = [
    { key: "deposit", label: exceptions.deposit, amount: statementSignedMoney(preview.payments.reduce((sum,p) => sum+p.allocations.reduce((subtotal,a) => subtotal+a.attributed.deposit,BigInt(0)),BigInt(0)),preview.currency,locale) },
    { key: "residual", label: exceptions.residual, amount: statementSignedMoney(preview.payments.reduce((sum,p) => sum+p.unallocated+p.allocations.reduce((subtotal,a) => subtotal+a.residual,BigInt(0)),BigInt(0)),preview.currency,locale) },
  ];
  const charges = preview.payments.flatMap(p => p.allocations.flatMap(a => a.lines.map(line => ({
    key: `${a.id}:${line.id}`, description: line.description, quantity: line.quantity,
    period: line.service_period ?? copy.pending, unit: line.unit_amount_minor,
    amount: statementSignedMoney(line.amount_minor, preview.currency, locale),
  }))));
  return <div data-testid="statement-amount-preview" className={v3 ? "v3-statement-preview" : undefined}>
    <p>{copy.period}{sep}{preview.start} – {preview.end} · {preview.currency}</p>
    {v3 ? <PreviewTable rows={summary} /> : <dl>{summary.map(line => (
      <div key={line.key} className={line.affectsBalance ? undefined : "muted"}>
        <dt>{line.label}</dt><dd>{line.amount}</dd>
      </div>
    ))}</dl>}
    {v3 ? <>
      {/* MGT-213-AC2: what the owner will see. The two rows below it are for staff only and count in no group. */}
      <StatementGroups v2 lines={statementLines(preview)} currency={preview.currency} year={preview.start} locale={locale}
        terms={calculatedTerms(preview)} />
      <PreviewTable rows={excluded.map(line => ({ ...line, affectsBalance: false }))} />
    </> : <>
      <h3>{copy.property}</h3>
      <ul>{properties.map(p => <li key={p.key}>{p.label}{sep}{p.amount}</li>)}</ul>
      {excluded.map(p => <p key={p.key}>{p.label}{sep}{p.amount}</p>)}
    </>}
    <h3>{copy.partial}</h3>
    {v3 ? <PreviewTable amountLabel={copy.amount} rows={reportChargeRows(preview.payments, preview.homes, locale).map(({ key, name, line, received, bill }) => ({
      key,
      label: <>{name}
        <div className="small muted">{copy.service}{sep}{statementServicePeriod(line.service_period) ?? copy.pending} · {copy.quantity}{sep}{line.quantity} · <span className="v3-finance-value">{copy.unit}{sep}{statementUnitPrice(line.unit_amount_minor, preview.currency, locale)}</span></div>
      </>,
      amount: statementSignedMoney(received, preview.currency, locale),
      under: bill === null ? undefined : copy.bill.replace("{amount}", statementSignedMoney(bill, preview.currency, locale)),
    }))} /> : <ul>{charges.map(line => <li key={line.key}>
      {line.description} · {copy.service}{sep}{line.period} · {copy.quantity}{sep}{line.quantity} · {copy.unit}{sep}{line.unit} · {copy.amount}{sep}{line.amount}
    </li>)}</ul>}
  </div>;
}
