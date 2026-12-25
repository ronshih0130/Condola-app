import { brandV3OwnerStateCopy } from "@/i18n/lanes/brand-v3";
import { requireCurrentConsent } from "@/server/consent-gate";
import Link from "@/components/link";
import { notFound } from "next/navigation";
import { makeT } from "@/i18n";
import { PdfDownloadButton } from "@/components/pdf-download-button";
import { StatementChangedChip } from "@/components/statement-changed-chip";
import { StatementDocument } from "@/components/statement-document";
import { PageHeader } from "@/components/ui";
import { brandV2EnabledForOrg } from "@/server/brand-v2";
import { brandV3EnabledForOrg } from "@/server/brand-v3";
import { statementDetail } from "@/server/queries";
import { getSession } from "@/server/session";
import { OwnerNetLedgerPanel } from "@/components/owner-net-ledger-panel";
import { canRecoverStatement, ownerNetLedgerView } from "@/server/owner-net-ledger";
import { ledgerPanelView } from "@/server/owner-net-ledger-presentation";
import { OwnerReportReplies } from "@/components/owner-report-replies";
import { ownerTransferHistory, reportRepliesView } from "@/server/owner-finance-replies";
import { repliesPanelView } from "@/server/owner-finance-replies-presentation";
import { LeftOverNote } from "@/components/v3/m/left-over-note";
import { leftOverCopy } from "@/i18n/lanes/brand-v3-left-over";
import { can } from "@/server/perms";
import { readReportLeft } from "@/server/report-left-over";
import { leftNote, reportLines } from "@/server/report-left-over-rules";
import { StaffReportUnreadV4, StaffReportV4 } from "@/components/v4/staff-report";
import { pageBrandV4 } from "@/server/brand-v4";

export const dynamic = "force-dynamic";

export default async function StatementPage({ params }: { params: Promise<{ id: string }> }) {
  await requireCurrentConsent(undefined, "page");
  const { id } = await params;
  const session = await getSession();
  const v2 = await brandV2EnabledForOrg(session.orgId);
  const v3 = await brandV3EnabledForOrg(session.orgId);
  const t = makeT(session.locale);
  const detail = await statementDetail(session, id).catch(() => undefined);
  const v4 = v3 && await pageBrandV4(session.orgId);
  const failure = v4 ? <StaffReportUnreadV4 id={id} locale={session.locale} /> : <p role="alert">{brandV3OwnerStateCopy(session.locale).error}</p>;
  if (detail === undefined) {
    const canRecord = session.kind === "staff" && await canRecoverStatement(session, id).catch(() => false);
    if (!canRecord) return failure;
    if (v4) return <StaffReportUnreadV4 id={id} locale={session.locale} canRecord />;
    return <>
      {failure}
      <OwnerNetLedgerPanel view={{ statementId: id, canRecord, recoveryOnly: true }}
        locale={session.locale} negativeLabel={t("owner_owes")} />
    </>;
  }
  if (!detail) notFound();
  const row = detail.statement;
  const ledger = await ownerNetLedgerView(session, id);
  const [transfers, replies] = await Promise.all([ownerTransferHistory(session, id), reportRepliesView(session, id)]);
  if (ledger && ((ledger.latest?.id ?? null) !== row.versionId || (ledger.latest?.version_no ?? 1) !== row.versionNo)) return failure;
  if (replies && replies.latestVersionId !== row.versionId) return failure;
  // MGT-228-AC5/AC11: the note of the preview, for staff only. What can't be read says so.
  const left = v3 && row.status === "issued" ? await readReportLeft(session, id) : null, lines = left && left !== "unreadable" && !left.older ? reportLines(left) : null;
  const note = lines && left && left !== "unreadable" ? leftNote(lines, left.currency, left.month, session.locale) : null;
  const versionNumbers = new Map((ledger?.versions ?? []).map((v) => [v.id, v.version_no]));
  if (v4) return <StaffReportV4 session={session} id={id} row={row} lines={detail.lines} properties={detail.properties} ledger={ledger && ledgerPanelView(ledger, { statementId: id, locale: session.locale, headings: true })}
    left={note && left && left !== "unreadable" ? { note, ownerId: left.ownerId } : left && !lines ? { says: leftOverCopy(session.locale)[left !== "unreadable" && left.older ? "older" : "unreadable"] } : null}
    replies={transfers || replies ? repliesPanelView({ statementId: id, locale: session.locale, transfers, replies, versionNumbers, displayedVersionId: row.versionId }) : null} />;
  return (
    <>
      <PageHeader
        title={<>{row.owner_name}<StatementChangedChip row={row} t={t} /></>}
        crumb={<Link href="/m/statements">{t("i_nav_stmt")}</Link>}
        actions={
          <PdfDownloadButton
            href={`/api/pdf/statements/${id}?version=${row.versionId ?? "base"}`}
            label={t("s_874a842")}
            failed={t("pdf_failed")}
            fontFailed={t("pdf_font_missing")}
            testId="download-statement-pdf"
          />
        }
      />
      <p className="muted">
        {row.period_start} – {row.period_end}
      </p>
      <StatementDocument
        {...(v2 ? { v2: true } : {})}
        headings={v3}
        t={t}
        locale={session.locale}
        row={row}
        lines={detail.lines}
        note={
          <>
            {note && left && left !== "unreadable" ? <LeftOverNote note={note} ownerId={left.ownerId} may={key => can(session, key)} />
              : left && !lines ? <div className="alert warn" role="status" data-testid="statement-left-over"><p>{leftOverCopy(session.locale)[left !== "unreadable" && left.older ? "older" : "unreadable"]}</p></div> : null}
            <p className="small">{t("i_actor")}</p>
            <p className="small muted">{t("i_einvoice")}</p>
          </>
        }
      />
      {ledger && <OwnerNetLedgerPanel view={ledgerPanelView(ledger, { statementId: id, locale: session.locale, headings: v3 })} locale={session.locale} negativeLabel={t("owner_owes")} />}
      {(transfers || replies) && <OwnerReportReplies view={repliesPanelView({ statementId: id, locale: session.locale, transfers, replies, versionNumbers, displayedVersionId: row.versionId })} locale={session.locale} staff />}
    </>
  );
}
