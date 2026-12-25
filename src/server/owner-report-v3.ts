import { ownerPrivacy, tenantDisplayNames } from "./auth";
import { maskTenantNames } from "./privacy";
import { listStatements, statementDetail, ownerStatementRentSource, ownerStatementPropertyNames } from "./queries";
import { ownerStatementRentPayments } from "./owner-rent-payments";
import { firstReportLines, ownerFirstReportItems } from "./owner-first-report-items";
import { ownerNetLedgerView } from "./owner-net-ledger";
import { ledgerPanelView } from "./owner-net-ledger-presentation";
import { ownerTransferHistory, reportRepliesView } from "./owner-finance-replies";
import { repliesPanelView } from "./owner-finance-replies-presentation";
import { screenshotListed, screenshotsEnabledForOrg } from "./b086-screenshots";
import { makeT } from "@/i18n";
import type { Session } from "./types";

export function selectReportMonth<T extends { id: string; period_start: string; status: string; currency: string; properties?: string }>(rows: T[], requested: unknown) {
  const issued = rows.filter(row => row.status === "issued");
  const months = [...new Set(issued.map(row => row.period_start.slice(0, 7)))].sort().reverse();
  const month = typeof requested === "string" && /^\d{4}-(0[1-9]|1[0-2])$/.test(requested) && months.includes(requested) ? requested : months[0];
  const index = months.indexOf(month);
  const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
  return { month, previous: months[index + 1], next: index > 0 ? months[index - 1] : undefined,
    rows: issued.filter(row => row.period_start.slice(0, 7) === month)
      .sort((a, b) => compare(a.properties ?? "", b.properties ?? "") || compare(a.currency, b.currency) || compare(a.id, b.id)) };
}

/** The month whose 應匯 this report opens with: the issued report of the month before, of the same owner and currency (there is one at most),
 * while its closing amount still is this opening amount. Otherwise none is named. */
export function openingMonth(rows: Awaited<ReturnType<typeof listStatements>>, report: { owner_id: string; currency: string; period_start: string }, opening: string): string | null {
  const month = new Date(Date.UTC(Number(report.period_start.slice(0, 4)), Number(report.period_start.slice(5, 7)) - 2, 1)).toISOString().slice(0, 7);
  return rows.some(row => row.status === "issued" && !row.unavailable && row.owner_id === report.owner_id && row.currency === report.currency
    && row.period_start.slice(0, 7) === month && row.closing === opening) ? month : null;
}

type UnavailableReport = {
  id: string; currency: string; unavailable: true;
  row?: never; lines?: never; source?: never; rentPayments: [];
};

/** Same detail readers, privacy masking and presentation as /o/statements/[id]. */
export async function loadOwnerReport(session: Session, requested: unknown) {
  const listing = await listStatements(session), selected = selectReportMonth(listing, requested);
  const { month, previous, next } = selected;
  if (!month) return { month, previous, next, reports: [] };
  const readableIds = selected.rows.filter(row => !row.unavailable).map(row => row.id);
  const properties = new Map((await ownerStatementPropertyNames(session, readableIds))
    .map(row => [row.id, row]));
  const named = selectReportMonth(selected.rows.map(row => ({ ...row, properties: properties.get(row.id)?.properties ?? "" })), selected.month);
  const t = makeT(session.locale);
  const privacy = await ownerPrivacy(session.orgId);
  const names = privacy.showName ? [] : await tenantDisplayNames(session.orgId);
  const screenshots = await screenshotsEnabledForOrg(session.orgId).catch(() => false);
  const results = await Promise.allSettled(named.rows.map(async listed => {
    if (listed.unavailable || !properties.has(listed.id)) return null;
    const detail = await statementDetail(session, listed.id);
    // Authorization may have changed since listing: disclose no partial report.
    if (!detail || detail.statement.status !== "issued") throw new Error("Report unavailable");
    const { versionId, versionNo } = detail.statement;
    if (listed.versionId !== versionId || properties.get(listed.id)?.versionId !== versionId) throw new Error("Report unavailable");
    // MGT-200-AC7: a line of explanation; without it the report still stands.
    const early = await ownerFirstReportItems(session, listed.id).catch(() => []);
    const marks = firstReportLines(detail.lines, early);
    const lines = detail.lines.map((line, index) => ({ ...line, ...(marks[index] ? { beforeFirst: true } : {}),
      description: line.description && !privacy.showName ? maskTenantNames(line.description, names, t("i_tenant_hidden")) : line.description,
    }));
    const ledger = await ownerNetLedgerView(session, listed.id);
    const [transfers, replies] = await Promise.all([ownerTransferHistory(session, listed.id), reportRepliesView(session, listed.id)]);
    if (ledger && ((ledger.latest?.id ?? null) !== versionId || (ledger.latest?.version_no ?? 1) !== versionNo)) throw new Error("Report unavailable");
    if (replies && replies.latestVersionId !== versionId) throw new Error("Report unavailable");
    const versionNumbers = new Map((ledger?.versions ?? []).map(v => [v.id, v.version_no]));
    // Optional provenance must never make an otherwise readable report unavailable.
    const source = await ownerStatementRentSource(session, listed.id, versionId).catch(() => null);
    const payments = source ? await ownerStatementRentPayments(session, listed.id, versionId).catch(() => null) : null;
    let lookups = 0;
    let capped = false;
    const rentPayments = [];
    for (const payment of payments ?? []) {
      let hasScreenshot = false;
      if (screenshots && payment.fromTenantReport) {
        if (lookups < 50) {
          lookups++;
          hasScreenshot = await screenshotListed(session, payment.paymentId, {}, listed.id).catch(() => false);
        } else if (!capped) {
          capped = true;
          console.warn("MGT-156-AC5: owner statement screenshot lookup cap reached");
        }
      }
      rentPayments.push({ ...payment, hasScreenshot, beforeFirst: early.some(item => item.payment === payment.paymentId) });
    }
    return { id: listed.id, rentPayments, properties: listed.properties ?? "", openingMonth: openingMonth(listing, listed, detail.statement.opening), row: detail.statement, lines, source,
      ledger: ledger ? ledgerPanelView(ledger, { statementId: listed.id, locale: session.locale, headings: true }) : null,
      replies: transfers || replies ? repliesPanelView({ statementId: listed.id, locale: session.locale, transfers, replies, versionNumbers, displayedVersionId: versionId }) : null };
  }));
  // Late refusals (including a version change since listing) must discard
  // the whole affected report. Never expose its earlier list figures.
  if (results.every(result => result.status === "rejected")) throw new Error("Report unavailable");
  const reports = results.map((result, index) => {
    if (result.status === "fulfilled" && result.value) return result.value;
    const { id, currency } = named.rows[index];
    const refused: UnavailableReport = { id, currency, unavailable: true, rentPayments: [] };
    return refused;
  });
  return { month, previous, next, reports };
}
export type OwnerReportData = Awaited<ReturnType<typeof loadOwnerReport>>;
