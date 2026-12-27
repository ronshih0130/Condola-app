import React, { type ReactNode } from "react";
import Link from "@/components/link";
import { makeT, translate, type T } from "@/i18n";
import { billingPreviewCopy, billingPreviewExceptions } from "@/i18n/billing-preview";
import { brandV3OwnerStateCopy } from "@/i18n/lanes/brand-v3";
import { monthCloseCopy } from "@/i18n/lanes/brand-v3-close";
import { ownerFeeCopy } from "@/i18n/lanes/brand-v3-owner-fee";
import { openRentText } from "@/i18n/lanes/brand-v3-settled-staff";
import { brandV4StaffReportsCopy } from "@/i18n/lanes/brand-v4-staff-reports";
import type { EarlierReport } from "@/server/owner-report-check";
import { can, rolesFor } from "@/server/perms";
import type { RosterRow } from "@/server/queries";
import { reportChargeRows } from "@/server/report-charge-rows";
import type { LeftNote } from "@/server/report-left-over-rules";
import { displaySampleName } from "@/server/sandbox-data";
import { statementServicePeriod, statementSignedMoney, statementUnitPrice } from "@/server/statement-format";
import { calculatedTerms, statementLines } from "@/server/statement-groups";
import type { statementPreview } from "@/server/statement-preview";
import type { Session } from "@/server/types";
import { monthLabel } from "../v3/m/month-close";
import { Below, Sum, whole, type ReportFigures } from "./owner-report";
import { LeftNoteV4, ReportFrameV4 } from "./staff-report";
import { FoldMark } from "./today-setup";

type Preview = NonNullable<Awaited<ReturnType<typeof statementPreview>>>;
const ZERO = BigInt(0);

export const reportRoles = (t: T) => t("pm_need", { roles: rolesFor("stmt.generate").map(role => t(`i_role_${role}`)).join(t("i_list_sep")) });

/** The preview can't be read: no amount, no button. */
export function ReportPreviewFailedV4({ session, href }: { session: Session; href: string }) {
  const c = brandV3OwnerStateCopy(session.locale);
  return <ReportFrameV4 locale={session.locale} data-testid="report-preview-failed"><h1 className="b4-h1">{makeT(session.locale)("i_nav_stmt")}</h1><div role="alert" className="b4-note danger"><p>{c.error}</p><a className="b4-btn" href={href}>{c.retry}</a></div></ReportFrameV4>;
}

/** One report before it is made (hub wave5 `o-staff-preview`): the rows the owner will see, then what only the staff check, then the button. What has to be done first stands at the top instead.
 * Amounts, refusals and their order are those of the 3.0 page; `generate` is its form. */
export function ReportPreviewV4({ session, row, month, today, preview, left, earlier, warning, rolesSaid, unset, changed, generate }: {
  session: Session; row: Exclude<RosterRow, { unavailable: true }>; month: string; today: string; preview: Preview | null; left: LeftNote | null; earlier: EarlierReport | null; warning?: ReactNode; /** The warning already names who may make a report. */ rolesSaid?: boolean;
  /** No fee is set, so the server refuses. */ unset: boolean; /** The records changed since this preview was read. */ changed: boolean; generate: ReactNode;
}) {
  const locale = session.locale, t = makeT(locale), c = brandV4StaffReportsCopy(locale), copy = billingPreviewCopy(locale), close = monthCloseCopy(locale), fee = ownerFeeCopy(locale), colon = locale === "zh-TW" ? "：" : ": ";
  const owner = displaySampleName(row.owner_name), at = Number(month.slice(5)), money = (minor: bigint | string) => statementSignedMoney(minor, preview?.currency ?? row.currency, locale);
  const figures: ReportFigures | null = preview && { ...preview, ...calculatedTerms(preview), currency: preview.currency, expenses: preview.expenseTotal, prepayDraws: preview.netInput.prepayDraws, settledTaken: preview.settledTaken, settledOpen: preview.settledOpen?.filter(open => open.taken) };
  // 「2026/11/1 至 2026/11/30」, as in 期間 above.
  const served = (period: string | null) => { const days = statementServicePeriod(period)?.split(" – "); return days ? c.period(whole(days[0]), whole(days[1])) : null; };
  const lines = preview ? statementLines(preview) : [], charges = preview ? reportChargeRows(preview.payments, preview.homes, locale) : [], exceptions = billingPreviewExceptions(locale);
  const apart = preview ? [
    { key: "deposit", label: exceptions.deposit, amount: preview.payments.reduce((sum, p) => sum + p.allocations.reduce((subtotal, a) => subtotal + a.attributed.deposit, ZERO), ZERO) },
    { key: "residual", label: exceptions.residual, amount: preview.payments.reduce((sum, p) => sum + p.unallocated + p.allocations.reduce((subtotal, a) => subtotal + a.residual, ZERO), ZERO) }] : [];
  const before = earlier && { owner, month: monthLabel(earlier.month, today, locale) };
  // No sum is said while a fee or an earlier report still changes it, nor what couldn't be deducted.
  const open = unset || earlier ? { fee: unset, earlier: Boolean(earlier) } : null;
  // The way to the earlier report is for who may make one; everyone else reads whose turn it is.
  const may = can(session, "stmt.generate"), needs = reportRoles(t);
  const first = before && earlier?.unreadable ? <div className="b4-note warn" role="status" data-testid="earlier-report-unreadable"><p>{earlier.unreadable.fixable ? translate(close, "unreadCorrect", before) : translate(close, "blocked", { before: before.month, month: monthLabel(month, today, locale) })}</p>
      {!earlier.unreadable.fixable ? null : may ? <Link className="b4-btn pri" href={`/m/statements/${earlier.unreadable.statementId}#correct`}>{close.correct}</Link> : <p>{needs}</p>}</div>
    : before ? <div className="b4-note warn" role="status" data-testid="earlier-report-missing"><p>{translate(close, "earlierReport", before)}</p>{may ? <Link className="b4-btn pri" href={`/m/statements/preview?owner=${encodeURIComponent(row.owner_id)}&month=${earlier!.month}`}>{translate(close, "goReport", before)}</Link> : <p>{needs}</p>}</div>
    : unset ? <div className="b4-note warn" role="status" data-testid="owner-fee-missing"><p>{fee.refused.replace("{owner}", () => owner)}</p>
      {session.role === "admin" && session.customRole?.assigned !== true ? <Link className="b4-btn pri" href={`/m/owners/${encodeURIComponent(row.owner_id)}/billing?report=${month}#management-fee`}>{fee.link}</Link> : <p>{fee.askAdmin}</p>}</div>
    : null;
  return <ReportFrameV4 locale={locale} data-testid="report-preview" data-month={month}>
    {!earlier && warning}
    <header><h1 className="b4-say">{preview && !open ? c.lead(owner, at) : c.plain(owner, at)}</h1>{preview && !open ? <p className="b4-amt" data-testid="report-amount">{money(preview.closing)}</p> : null}<p className="b4-m">{c.notYet}</p></header>
    {first}
    {changed ? <p className="b4-note danger" role="alert">{copy.changed}</p> : null}
    <dl className="b4-facts"><div><dt>{t("i_col_property")}</dt><dd>{displaySampleName(row.properties || "") || "—"}</dd></div>
      {preview ? <div><dt>{c.term}</dt><dd className="num">{c.period(whole(preview.start), whole(preview.end))}{preview.currency === "TWD" ? "" : ` ${preview.currency}`}</dd></div> : null}
      <div><dt>{fee.title}</dt><dd>{row.fee_rule || fee.listUnset}</dd></div></dl>
    {preview && figures ? <div data-testid="statement-amount-preview" className="b4-report-parts"><Sum row={figures} lines={lines} opening={null} locale={locale} open={open} /><Below row={figures} lines={lines} locale={locale} />
      {/* Money that belongs to nobody yet is not to be missed. */}
      <details className="b4-fold" data-testid="report-staff-only" open={apart.some(line => line.key === "residual" && line.amount !== ZERO)}><summary>{c.staffOnly}<FoldMark /></summary><div className="b4-keep"><dl className="b4-facts">{apart.map(line => <div key={line.key}><dt>{line.label}</dt><dd className="num">{money(line.amount)}</dd></div>)}</dl>
        {charges.length ? <><h2 className="b4-h2">{copy.partial}</h2><ul className="b4-list">{charges.map(({ key, name, line, received, bill }) => <li key={key}><div><b>{name}</b><span className="b4-m b4-line">{copy.service}{colon}<span className="num">{served(line.service_period) ?? copy.pending}</span></span>
          <span className="b4-m b4-line">{copy.quantity}{colon}{line.quantity}・{copy.unit}{colon}{statementUnitPrice(line.unit_amount_minor, preview.currency, locale)}</span></div>
          <div className="b4-due"><b className="num">{money(received)}</b>{bill === null ? null : <span className="b4-m b4-line num">{copy.bill.replace("{amount}", money(bill))}</span>}</div></li>)}</ul></> : null}</div></details></div>
      : earlier?.unreadable ? null : <p>{t("i_preview_pending")}</p>}
    {preview?.settledOpen?.map(open => <p key={open.property} className="b4-note warn" role="status" data-testid="settled-open-staff">{openRentText({ property: displaySampleName(open.property), owner, fee: open.fee, rent: money(BigInt(open.rent)), net: money(BigInt(open.net)) }, locale)}</p>)}
    {left && !open ? <LeftNoteV4 note={left} ownerId={row.owner_id} session={session} /> : null}
    {first ? null : may ? <div className="b4-report-make">{generate}<p className="b4-m">{c.after}</p></div>
      : rolesSaid ? null : <p className="b4-m" data-testid="report-make-needs">{needs}</p>}
  </ReportFrameV4>;
}
