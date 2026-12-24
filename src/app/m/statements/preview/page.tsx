import { requireCurrentConsent } from "@/server/consent-gate";
import Link from "@/components/link";
import { redirect } from "next/navigation";
import { makeT, translate, type Locale } from "@/i18n";
import { brandV3OwnerStateCopy } from "@/i18n/lanes/brand-v3";
import { PageHeader } from "@/components/ui";
import { PreviewGenerateForm } from "@/components/dialogs";
import { StatementGroups } from "@/components/statement-document";
import { statementRoster } from "@/server/queries";
import { getSession } from "@/server/session";
import { brandV3EnabledForOrg } from "@/server/brand-v3";
import { can } from "@/server/perms";
import { s3StatementRows, statementServicePeriod, statementSignedMoney, statementUnitPrice } from "@/server/statement-format";
import { billingPreviewCopy, billingPreviewExceptions } from "@/i18n/billing-preview";
import { calculatedTerms, chargeName, statementLines } from "@/server/statement-groups";
import { statementPreview } from "@/server/statement-preview";
import { previewEarlierReport } from "@/server/owner-report-check";
import { monthCloseCopy } from "@/i18n/lanes/brand-v3-close";
import { monthLabel } from "@/components/v3/m/month-close";
import { taipeiToday } from "@/server/money";
import { leftOverText } from "@/server/expense-correction-view";
import { moneyLabel } from "@/server/format";
import { ownerFeeCopy } from "@/i18n/lanes/brand-v3-owner-fee";

export const dynamic = "force-dynamic";

// R1-STMT-ONE uses the same two columns and negative typography as StatementDocument.
function PreviewTable({ rows, amountLabel }: {
  amountLabel?: string;
  rows: { key: string; label: React.ReactNode; amount: string; affectsBalance?: boolean }[];
}) {
  return <table className="t"><tbody>{rows.map(line => (
    <tr key={line.key} className={line.affectsBalance === false ? "muted" : undefined}>
      <td>{line.label}</td>
      <td className="num">
        {amountLabel && <div className="small muted">{amountLabel}</div>}
        {line.amount.startsWith("−") ? <span className="amount-neg">{line.amount}</span> : line.amount}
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
  const failure = <p role="alert">{brandV3OwnerStateCopy(session.locale).error}</p>;
  const roster = await statementRoster(session, month).catch(() => null);
  if (!roster) return failure;
  const matches = roster.filter(item => item.owner_id === owner && item.period_start.slice(0, 7) === month);
  // An issued row for a different currency must not steal the pending preview.
  // The calculator still enforces a single eligible property currency.
  const row = matches.find(item => !item.id) ?? matches[0];
  if (!row) redirect("/m/statements");
  if (row.id) redirect(`/m/statements/${row.id}`);
  if (row.unavailable) return failure;
  // MGT-182-AC6: what has to be done before this report, in the place of 「產生報表」. The server refuses too.
  const earlier = can(session, "stmt.generate") ? await previewEarlierReport(session, owner, month) : null;
  const preview = await statementPreview(session, owner, month).catch(() => undefined);
  if (preview === undefined && !earlier?.unreadable) return failure;
  const v3 = await brandV3EnabledForOrg(session.orgId);
  const copy = billingPreviewCopy(session.locale);
  // MGT-197-AC5: without a fee setting the refusal stands where 「產生報表」 would be. The server refuses too.
  const fee = ownerFeeCopy(session.locale), unset = v3 && (preview ? !preview.rule : !row.fee_rule);
  const close = monthCloseCopy(session.locale), earlierMonth = earlier && { owner: row.owner_name, month: monthLabel(earlier.month, taipeiToday(), session.locale) };
  return (
    <>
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
            : earlier?.unreadable ? null : <p className="small">{t("i_preview_pending")}</p>}
          {earlierMonth && earlier?.unreadable ? <div className="alert warn" role="status" data-testid="earlier-report-unreadable"><p>{earlier.unreadable.fixable ? translate(close, "unreadCorrect", earlierMonth)
              : translate(close, "blocked", { before: earlierMonth.month, month: monthLabel(month, taipeiToday(), session.locale) })}</p>
            {earlier.unreadable.fixable && <Link className="btn pri" href={`/m/statements/${earlier.unreadable.statementId}#correct`}>{close.correct}</Link>}</div>
            : earlierMonth ? <div className="alert warn" role="status" data-testid="earlier-report-missing"><p>{translate(close, "earlierReport", earlierMonth)}</p>
            <Link className="btn pri" href={`/m/statements/preview?owner=${encodeURIComponent(owner)}&month=${earlier!.month}`}>{translate(close, "goReport", earlierMonth)}</Link></div>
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
    key: `${a.id}:${line.id}`, description: v3 ? chargeName(line, locale) : line.description, quantity: line.quantity,
    period: (v3 ? statementServicePeriod(line.service_period) : line.service_period) ?? copy.pending,
    unit: v3 ? statementUnitPrice(line.unit_amount_minor, preview.currency, locale) : line.unit_amount_minor,
    amount: statementSignedMoney(line.amount_minor, preview.currency, locale),
  }))));
  // MGT-198-AC5, MGT-197-AC8: what this report can't deduct, for staff only.
  const fee = ownerFeeCopy(locale), money = (minor: bigint) => moneyLabel(String(minor), preview.currency, locale), { assessed, applied, open } = preview.feeOffset;
  const left = !v3 ? [] : [...open > BigInt(0) ? [fee.left.replace("{total}", money(assessed)).replace("{deducted}", money(applied)).replace("{left}", money(open)) + (locale === "en" ? " " : "") + fee.leftWhy] : [],
    ...leftOverText(preview.leftOver, preview.currency, locale)];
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
      {left.length ? <div className="alert warn" role="status" data-testid="statement-left-over">{left.map((text, index) => <p key={index}>{text}</p>)}</div> : null}
      <PreviewTable rows={excluded.map(line => ({ ...line, affectsBalance: false }))} />
    </> : <>
      <h3>{copy.property}</h3>
      <ul>{properties.map(p => <li key={p.key}>{p.label}{sep}{p.amount}</li>)}</ul>
      {excluded.map(p => <p key={p.key}>{p.label}{sep}{p.amount}</p>)}
    </>}
    <h3>{copy.partial}</h3>
    {v3 ? <PreviewTable amountLabel={copy.amount} rows={charges.map(line => ({
      key: line.key,
      label: <>{line.description}
        <div className="small muted">{copy.service}{sep}{line.period} · {copy.quantity}{sep}{line.quantity} · <span className="v3-finance-value">{copy.unit}{sep}{line.unit}</span></div>
      </>,
      amount: line.amount,
    }))} /> : <ul>{charges.map(line => <li key={line.key}>
      {line.description} · {copy.service}{sep}{line.period} · {copy.quantity}{sep}{line.quantity} · {copy.unit}{sep}{line.unit} · {copy.amount}{sep}{line.amount}
    </li>)}</ul>}
  </div>;
}
