import { brandV3OwnerStateCopy } from "@/i18n/lanes/brand-v3";
import { brandV3EnabledForOrg } from "@/server/brand-v3";
import { requireCurrentConsent } from "@/server/consent-gate";
import Link from "@/components/link";
import { notFound, redirect } from "next/navigation";
import { makeT } from "@/i18n";
import { PdfDownloadButton } from "@/components/pdf-download-button";
import { StatementDocument } from "@/components/statement-document";
import { ownerPrivacy, tenantDisplayNames } from "@/server/auth";
import { guardEffectiveSession } from "@/server/b017-custom-role-governance";
import { brandV2EnabledForOrg } from "@/server/brand-v2";
import { maskTenantNames } from "@/server/privacy";
import { statementDetail } from "@/server/queries";
import { getSession } from "@/server/session";
import { OwnerNetLedgerPanel } from "@/components/owner-net-ledger-panel";
import { ownerNetLedgerView } from "@/server/owner-net-ledger";
import { ledgerPanelView } from "@/server/owner-net-ledger-presentation";
import { OwnerReportReplies } from "@/components/owner-report-replies";
import { ownerTransferHistory, reportRepliesView } from "@/server/owner-finance-replies";
import { repliesPanelView } from "@/server/owner-finance-replies-presentation";

export const dynamic = "force-dynamic";

export default async function OwnerStatementPage({ params }: { params: Promise<{ id: string }> }) {
  await requireCurrentConsent(undefined, "page");
  const { id } = await params;
  const session = await guardEffectiveSession(await getSession(), "stmt.view");
  if (session.kind !== "owner") notFound();
  const v2 = await brandV2EnabledForOrg(session.orgId);
  const t = makeT(session.locale);
  const failure = <p role="alert">{brandV3OwnerStateCopy(session.locale).error}</p>;
  const detail = await statementDetail(session, id).catch(() => undefined);
  if (detail === undefined) return failure;
  if (!detail) notFound();
  if (detail.statement.status === "issued" && await brandV3EnabledForOrg(session.orgId)) {
    redirect(`/o/statements?month=${detail.statement.period_start.slice(0, 7)}`);
  }
  const privacy = await ownerPrivacy(session.orgId);
  const hidden = t("i_tenant_hidden");
  const names = privacy.showName ? [] : await tenantDisplayNames(session.orgId);
  const lines = detail.lines.map((line) => ({
    ...line,
    description: line.description && !privacy.showName ? maskTenantNames(line.description, names, hidden) : line.description,
  }));
  const row = detail.statement;
  const ledger = await ownerNetLedgerView(session, id);
  const [transfers, replies] = await Promise.all([ownerTransferHistory(session, id), reportRepliesView(session, id)]);
  if (ledger && ((ledger.latest?.id ?? null) !== row.versionId || (ledger.latest?.version_no ?? 1) !== row.versionNo)) return failure;
  if (replies && replies.latestVersionId !== row.versionId) return failure;
  const versionNumbers = new Map((ledger?.versions ?? []).map((v) => [v.id, v.version_no]));
  return (
    <div>
      <p>
        <Link href="/o/statements">{t("i_back_list")}</Link>
      </p>
      <h2>{row.period_start.slice(0, 7)}</h2>
      <p>
        <PdfDownloadButton
          href={`/api/pdf/statements/${id}?version=${row.versionId ?? "base"}`}
          label={t("s_874a842")}
          failed={t("pdf_failed")}
          fontFailed={t("pdf_font_missing")}
          testId="download-statement-pdf"
        />
      </p>
      <StatementDocument
        {...(v2 ? { v2: true } : {})}
        t={t}
        locale={session.locale}
        row={row}
        lines={lines}
        note={<p className="small">{t("i_actor")}</p>}
      />
      {ledger && <OwnerNetLedgerPanel view={ledgerPanelView(ledger, { statementId: id, locale: session.locale })} locale={session.locale} negativeLabel={t("owner_owes")} />}
      {(transfers || replies) && <OwnerReportReplies view={repliesPanelView({ statementId: id, locale: session.locale, transfers, replies, versionNumbers, displayedVersionId: row.versionId })} locale={session.locale} />}
    </div>
  );
}
