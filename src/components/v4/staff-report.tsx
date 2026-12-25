import React, { type ReactNode } from "react";
import Link from "@/components/link";
import { PdfDownloadButton } from "@/components/pdf-download-button";
import { StatementDocument } from "@/components/statement-document";
import { makeT, type Locale } from "@/i18n";
import { brandV3OwnerStateCopy } from "@/i18n/lanes/brand-v3";
import { brandV4StaffReportsCopy } from "@/i18n/lanes/brand-v4-staff-reports";
import { reportRepliesCopy } from "@/i18n/owner-finance-replies";
import { ownerNetLedgerCopy } from "@/i18n/owner-net-ledger";
import { ownerTransferCopy } from "@/i18n/owner-transfer";
import type { LedgerPanelView } from "@/server/owner-net-ledger-presentation";
import { can } from "@/server/perms";
import type { LeftNote } from "@/server/report-left-over-rules";
import { displaySampleName } from "@/server/sandbox-data";
import type { StatementRow } from "@/server/statement-groups";
import { isS3Statement, statementSignedMoney } from "@/server/statement-format";
import type { Session } from "@/server/types";
import type { RepliesPanelView } from "../owner-report-replies";
import { OwnerRepliesV4 } from "./owner-replies";
import { Below, Sum, Transfers, Versions, whole, type Report } from "./owner-report";
import { StaffReportCorrectV4 } from "./staff-report-correct";

const LIST = "/m/statements";
export const ReportFrameV4 = ({ locale, back = LIST, children, ...rest }: { locale: Locale; back?: string; children: ReactNode } & React.HTMLAttributes<HTMLDivElement>) => <div className="b4"><div className="b4-region b4-owner b4-owner-report b4-staff-report" {...rest}>
  <Link className="b4-back" href={back}><svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m15 5-7 7 7 7" /></svg>{makeT(locale)("i_nav_stmt")}</Link>{children}</div></div>;

/** The report can't be read. Whoever may correct it still can: a new version is made from the current records. */
export function StaffReportUnreadV4({ id, locale, canRecord = false }: { id: string; locale: Locale; canRecord?: boolean }) {
  const copy = brandV3OwnerStateCopy(locale);
  return <ReportFrameV4 locale={locale} data-testid="staff-report-unread"><h1 className="b4-h1">{makeT(locale)("i_nav_stmt")}</h1>
    <div role="alert" className="b4-note danger"><p>{copy.error}</p><a className="b4-btn" href={`${LIST}/${id}`}>{copy.retry}</a></div>
    {canRecord ? <StaffReportCorrectV4 statementId={id} next={null} locale={locale} /> : null}</ReportFrameV4>;
}

/** MGT-228: what a report can't deduct, for staff. A cost and the fee open their own page for those who may open it. */
export function LeftNoteV4({ note, ownerId, session }: { note: LeftNote; ownerId: string; session: Session }) {
  return <div className="b4-note warn" role="status" data-testid="statement-left-over"><b>{note.sum}</b>
    {note.lines.map(line => <p key={line.expenseId ?? "fee"}>{line.before}{can(session, line.expenseId === null ? "props.view" : "exp.add")
      ? <Link className="b4-lk" href={line.expenseId === null ? `/m/owners/${ownerId}/billing#management-fee` : `/m/expenses/${line.expenseId}`}>{line.link}</Link> : line.link}{line.after}</p>)}
    <p>{note.why}</p>{note.unpaid ? <p>{note.unpaid}</p> : null}</div>;
}

/** One report for the staff (hub wave5 `o-staff-correct`, `o-desktop-report`): the owner's page with who it is for, what it couldn't deduct and 「產生新版本」.
 * The amounts and their rows are the owner's own (`Sum`, `Below`); an older calculation keeps its table. */
export function StaffReportV4({ session, id, row, lines, properties, left, ledger, replies }: {
  session: Session; id: string; row: Report["row"] & { owner_name: string; period_end: string }; lines: StatementRow[]; properties: string;
  left: { note: LeftNote; ownerId: string } | { /** Why there is no note. */ says: string } | null; ledger: LedgerPanelView | null; replies: RepliesPanelView | null;
}) {
  const locale = session.locale, t = makeT(locale), c = brandV4StaffReportsCopy(locale), month = Number(row.period_start.slice(5, 7)), s3 = isS3Statement(row.calculationPolicy), owner = displaySampleName(row.owner_name);
  // Without the list of versions nothing else would say that this isn't the first one; 3.0's mark says it then.
  const changed = !ledger && row.status === "issued" && (row.versionNo ?? 0) > 1;
  const next = ledger ? Math.max(...ledger.versions.map(version => version.versionNo)) + 1 : null;
  return <ReportFrameV4 locale={locale} data-testid="staff-report" data-statement-id={id}><article>
    <header><h1 className="b4-say">{s3 ? c.lead(owner, month) : c.plain(owner, month)}</h1>
      {s3 ? <p className="b4-amt" data-testid="report-amount">{statementSignedMoney(row.closing, row.currency, locale)}</p> : null}
      {changed ? <p><span className="b4-st mute" data-testid="statement-changed">{t("i_stmt_changed")}</span></p> : null}
      <p className="b4-m">{[properties && displaySampleName(properties), c.period(whole(row.period_start), whole(row.period_end)), row.currency === "TWD" ? "" : row.currency].filter(Boolean).join(locale === "zh-TW" ? "，" : ", ")}</p></header>
    {left ? "note" in left ? <LeftNoteV4 note={left.note} ownerId={left.ownerId} session={session} /> : <div className="b4-note warn" role="status" data-testid="statement-left-over"><p>{left.says}</p></div> : null}
    {ledger?.latest?.negative ? <p className="b4-note" data-testid="owner-net-negative-note">{ownerNetLedgerCopy(locale).negativeNote}</p> : null}
    <div className="b4-owner-cols"><div>
      {s3 ? <Sum row={row} lines={lines} opening={null} locale={locale} /> : <StatementDocument v2 headings t={t} locale={locale} row={row} lines={lines} />}
      <div className="b4-owner-links"><PdfDownloadButton href={`/api/pdf/statements/${id}?version=${row.versionId ?? "base"}`} label={t("s_874a842")} failed={t("pdf_failed")} fontFailed={t("pdf_font_missing")} testId="download-statement-pdf" /></div>
      {s3 ? <Below row={row} lines={lines} locale={locale} /> : null}
      <p className="b4-m">{t("i_actor")}</p>
    </div><div>
      {ledger ? <Versions ledger={ledger} locale={locale} action={ledger.canRecord ? <StaffReportCorrectV4 statementId={id} next={next} locale={locale} /> : undefined} /> : null}
      {replies?.transfers ? <Transfers transfers={replies.transfers} locale={locale}><p className="b4-m">{reportRepliesCopy(locale).transfersStaffNote}</p>
        {can(session, "month.close") ? <Link className="b4-lk" href={`${LIST}/transfers`}>{ownerTransferCopy(locale).title}</Link> : null}</Transfers> : null}
      {replies?.replies ? <OwnerRepliesV4 view={replies} locale={locale} staff /> : null}
    </div></div>
  </article></ReportFrameV4>;
}
