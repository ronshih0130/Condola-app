import React, { type ReactNode } from "react";
import type { Locale, T } from "@/i18n";
import { BrandImage } from "@/components/brand";
import { listDate } from "@/components/v3/m/wide-list-format";
import { settledNotes, type SettledNotes as Settled } from "@/i18n/lanes/brand-v3-settled-report";
import { statementGroups, sumName, withCorrectionRow, type StatementRow, type StatementTerms } from "@/server/statement-groups";
import { isDeduction, isS3Statement, s3StatementRows, moneyLabel, ownerSettlementBig, shownMinor, statementPeriodNetBig, statementSignedMoney } from "@/server/statement-format";

/** A negative amount has its own style once the brand is on; `plain` is for a deduction that is shown with a minus sign. */
function amountFor(v2?: boolean) {
  const amount = (value: string, plain = false) => !plain && v2 && value.startsWith("\u2212") ? <span className="amount-neg">{value}</span> : value;
  return amount;
}

/** MGT-198-AC8h: a sentence for each correction in the row. */
const Notes = ({ notes }: { notes?: string[] }) => <>{notes?.map((note, index) => <p className="small muted" data-testid="statement-correction" key={index}>{note}</p>)}</>;

/** MGT-236-AC12 and AC15: what this report takes back after a corrected move-out settlement and what later ones still do, below the rows. */
export const SettledNotes = ({ notes, currency, locale }: { notes: Settled; currency: string; locale: Locale }) => <>{settledNotes(notes, minor => statementSignedMoney(minor, currency, locale), locale).map((text, index) =>
  <p className="small" data-testid="statement-settled-note" key={index}>{text}</p>)}</>;

/** MGT-213-AC1/AC2: the rows after the total, on the preview and on the finished report. */
export function StatementGroups({ lines, terms, currency, year, locale, v2 }: {
  lines: readonly StatementRow[]; terms: StatementTerms; currency: string; locale: Locale; v2?: boolean;
  /** Any day of the report's year: a date in that year is shown without it. */
  year: string;
}) {
  const amount = amountFor(v2), signed = (minor: bigint) => statementSignedMoney(minor, currency, locale);
  return statementGroups(lines, { ...terms, currency }, locale).map(group => <table className="t" key={group.key} data-testid="statement-group" data-group={group.key}>
    <caption style={{ textAlign: "left", fontWeight: 600, padding: "16px 10px 4px" }}>{group.heading}</caption>
    <tbody>{group.rows.map((line, index) => <tr key={index}>
      <td data-testid="statement-line">{line.label}{line.date && <div className="small muted">{listDate(line.date, year)}</div>}
        {line.under ? <p className="small muted" data-testid="statement-line-under">{line.under}</p> : null}<Notes notes={line.notes} /></td>
      <td className="num" data-testid="statement-line-amount">{amount(signed(shownMinor(group.key, line.amount)), isDeduction(group.key))}</td>
    </tr>)}</tbody>
  </table>);
}

export function StatementDocument({
  t,
  locale,
  row,
  lines,
  note,
  v2,
  rentSource,
  headings,
}: {
  t: T;
  locale: Locale;
  lines?: StatementRow[];
  row: {
    currency: string;
    period_start?: string;
    versionId?: string | null;
    versionNo?: number;
    deposit?: string | null;
    opening: string;
    rent: string;
    directRent?: string | null;
    calculationPolicy?: string | null;
    prepayDraws?: string;
    other: string;
    fee: string;
    expenses: string;
    payouts: string;
    closing: string;
    feeKind?: string | null;
    feePercentBp?: string | null;
    feeHybridMode?: string | null;
    feeFixedMinor?: string | null;
    feeLimited?: boolean | null;
    feeReturned?: string | null;
    settledOpen?: Settled["settledOpen"];
    settledTaken?: Settled["settledTaken"];
  };
  note?: ReactNode;
  v2?: boolean;
  rentSource?: ReactNode;
  /** MGT-213-AC1: Brand 3.0 puts the rows under headings, and the sum uses the headings' names. */
  headings?: boolean;
}) {
  const signed = (minor: bigint) => statementSignedMoney(minor, row.currency, locale);
  const amount = amountFor(v2);
  // MGT-213-AC6. An older calculation outside Brand 3.0 stays as it was.
  const minus = (key: string) => (headings || isS3Statement(row.calculationPolicy)) && isDeduction(key);
  const shown = (key: string, minor: bigint) => amount(signed(minus(key) ? shownMinor(key, minor) : minor), minus(key));
  function legacySummary() {
    const figures = ownerSettlementBig(row);
    const money = (minor: bigint) => moneyLabel(minor, row.currency, locale);
    const periodNet = statementPeriodNetBig(figures);
    const negative = periodNet < 0;
    const directRent = BigInt(row.directRent ?? 0);
    const summary = [
      ["i_stmt_opening", signed(figures.opening), "statement-opening"],
      ["i_rent_received", money(figures.rent), "statement-rent"],
      ...(directRent !== BigInt(0) ? [["i_stmt_direct_rent", signed(directRent), "statement-direct-rent"]] as const : []),
      ["i_other_income", money(figures.other), ""],
      ["i_fee", headings ? signed(shownMinor("management_fee", figures.fee)) : money(figures.fee), "statement-fee"],
      ["i_expenses", signed(headings ? shownMinor("expenses", figures.expenses) : figures.expenses), ""],
    ] as const;
    return (
      <>
        <table className="t">
          <tbody>
            {summary.map(([key, value, testid]) => (
              <tr key={key}>
                <td>{t(headings ? sumName(key) : key)}{key === "i_rent_received" && rentSource}</td>
                <td className="num" data-testid={testid || undefined}>
                  {amount(value, headings && (key === "i_fee" || key === "i_expenses"))}
                </td>
              </tr>
            ))}
            {figures.payouts !== BigInt(0) ? (
              <tr>
                <td>{t("i_payouts")}</td>
                <td className="num" data-testid="statement-payouts">
                  {shown("payouts", figures.payouts)}
                </td>
              </tr>
            ) : null}
            <tr data-testid={negative ? "owner-owes" : undefined}>
              <td>{negative ? t("owner_owes") : t("i_net_owner")}</td>
              <td className="num" data-testid="statement-net">
                {negative ? <span className="chip warn">{amount(signed(periodNet))}</span> : money(periodNet)}
              </td>
            </tr>
            <tr>
              <td>{t("i_stmt_closing")}</td>
              <td className="num" data-testid="statement-closing">
                {amount(signed(figures.closing))}
              </td>
            </tr>
          </tbody>
        </table>
        <p className="small" data-testid="statement-formula">
          {t("i_stmt_formula", {
            opening: signed(figures.opening),
            net: signed(periodNet),
            closing: signed(figures.closing),
          })}
        </p>
        {negative ? (
          <div className="bd">
            <div className="alert warn small" data-testid="owner-owes-reason">
              ⚠ {t("i_stmt_negative", { amount: signed(periodNet) })}
            </div>
          </div>
        ) : null}
      </>
    );
  }

  const testIds = {
    opening: "statement-opening", company_rent: "statement-rent", other_income: "statement-collected-charges",
    direct_rent: "statement-direct-rent", management_fee: "statement-fee", expenses: "statement-expenses",
    prepay_draws: "statement-prepay-draws", payouts: "statement-payouts", closing: "statement-closing",
  };
  return (
    <div className="card" style={{ maxWidth: 640 }} data-testid="statement-document"
      data-version-id={row.versionId ?? (row.versionNo === 1 ? "base" : undefined)} data-version-no={row.versionNo}>
      <BrandImage variant="horizontal" alt={t("i_brand")} className="statement-logo" {...(v2 ? { v2: true, locale } : {})} />
      {isS3Statement(row.calculationPolicy) ? (
        <table className="t">
          <tbody>
            {s3StatementRows(row, locale).map(line => (
              <tr key={line.key} className={line.affectsBalance ? undefined : "muted"}>
                <td>{line.label}{line.key === "company_rent" && rentSource}</td>
                <td className="num" data-testid={testIds[line.key]}>{amount(line.amount, isDeduction(line.key))}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : legacySummary()}
      {row.deposit && BigInt(row.deposit) !== BigInt(0) ? <p className="small">
        {t("i_deposit_separate", { amount: signed(BigInt(row.deposit)) })}
      </p> : null}
      {lines && headings ? <StatementGroups lines={lines} terms={row} currency={row.currency} year={row.period_start ?? ""} locale={locale} v2={v2} />
        : lines && lines.length > 0 ? (
        <table className="t">
          <tbody>
            {withCorrectionRow(lines, row.currency, locale).map((line, index) => (
              <tr key={`${line.line_type}-${index}`}>
                <td data-testid="statement-line">{line.description || t("i_expenses")}{line.under ? <p className="small muted" data-testid="statement-line-under">{line.under}</p> : null}<Notes notes={line.notes} /></td>
                <td className="num" data-testid="statement-line-amount">{shown(line.line_type, BigInt(line.amount))}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}
      <SettledNotes notes={row} currency={row.currency} locale={locale} />
      {note ? <div className="bd">{note}</div> : null}
    </div>
  );
}
