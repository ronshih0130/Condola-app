import { requireCurrentConsent } from "@/server/consent-gate";
import Link from "next/link";
import { redirect } from "next/navigation";
import { makeT } from "@/i18n";
import { brandV3OwnerStateCopy } from "@/i18n/lanes/brand-v3";
import { PageHeader } from "@/components/ui";
import { PreviewGenerateForm } from "@/components/dialogs";
import { statementRoster } from "@/server/queries";
import { getSession } from "@/server/session";
import { brandV3EnabledForOrg } from "@/server/brand-v3";
import { can } from "@/server/perms";
import { s3StatementRows, statementServicePeriod, statementSignedMoney, statementUnitPrice } from "@/server/statement-format";
import { billingPreviewCopy, billingPreviewExceptions } from "@/i18n/billing-preview";
import { statementPreview } from "@/server/statement-preview";

export const dynamic = "force-dynamic";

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
  const preview = await statementPreview(session, owner, month).catch(() => undefined);
  if (preview === undefined) return failure;
  const v3 = await brandV3EnabledForOrg(session.orgId);
  const sep = session.locale === "zh-TW" ? "：" : ": ";
  const copy = billingPreviewCopy(session.locale);
  const exceptions = billingPreviewExceptions(session.locale);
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
            {t("i_fee_rule")}：{row.fee_rule || "—"}
          </p>
          {params.changed === "1" ? <p className="alert" role="alert">{copy.changed}</p> : null}
          {preview ? <div data-testid="statement-amount-preview">
            <p>{copy.period}{session.locale === "zh-TW" ? "：" : ": "}{preview.start} – {preview.end} · {preview.currency}</p>
            <dl>{s3StatementRows({
              ...preview, expenses: preview.expenseTotal, prepayDraws: preview.netInput.prepayDraws,
            }, session.locale).map(line => (
              <div key={line.key} className={line.affectsBalance ? undefined : "muted"}>
                <dt>{line.label}</dt><dd>{line.amount}</dd>
              </div>
            ))}</dl>
            <h3>{copy.property}</h3><ul>{preview.propertyAmounts.map((p) => <li key={p.propertyId}>{p.name}{session.locale === "zh-TW" ? "：" : ": "}{statementSignedMoney(p.rent+p.utility+p.other,preview.currency,session.locale)}</li>)}</ul>
            <p>{exceptions.deposit}{session.locale === "zh-TW" ? "：" : ": "}{statementSignedMoney(preview.payments.reduce((sum,p) => sum+p.allocations.reduce((subtotal,a) => subtotal+a.attributed.deposit,BigInt(0)),BigInt(0)),preview.currency,session.locale)}</p>
            <p>{exceptions.residual}{session.locale === "zh-TW" ? "：" : ": "}{statementSignedMoney(preview.payments.reduce((sum,p) => sum+p.unallocated+p.allocations.reduce((subtotal,a) => subtotal+a.residual,BigInt(0)),BigInt(0)),preview.currency,session.locale)}</p>
            <h3>{copy.partial}</h3>
            <ul>{preview.payments.flatMap(p => p.allocations.flatMap(a => a.lines.map(line => {
              const period = v3 ? statementServicePeriod(line.service_period) : line.service_period;
              const unit = v3 ? statementUnitPrice(line.unit_amount_minor, preview.currency, session.locale) : line.unit_amount_minor;
              return <li key={`${a.id}:${line.id}`}>
                {line.description} · {copy.service}{sep}{period ?? copy.pending} · {copy.quantity}{sep}{line.quantity} · {copy.unit}{sep}{unit} · {copy.amount}{sep}{statementSignedMoney(line.amount_minor, preview.currency, session.locale)}
              </li>;
            })))}</ul>
          </div> : <p className="small">{t("i_preview_pending")}</p>}
          {can(session,"stmt.generate") ? <PreviewGenerateForm ownerId={row.owner_id} month={month} label={t("s_705a524")} fingerprint={preview?.fingerprint} /> : null}
        </div>
      </div>
    </>
  );
}
