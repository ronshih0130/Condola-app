import { dictionary, type Locale } from "../i18n";
import { reportHref } from "../lib/report-href";
import { displaySampleName } from "../sample-name";
import { guardEffectiveSession, withEffectiveReadAuthority } from "./b017-custom-role-governance";
import { tx } from "./db";
import { formatDate, moneyLabel } from "./format";
import { waitingReportsOn, type WaitingReport } from "./one-transfer";
import { requireOrgScope } from "./org-guard";
import { reportPanelOn } from "./payment-panel-links";
import { can } from "./perms";
import { isUuid } from "./repair-rules";
import type { Session } from "./types";

/** MGT-226-AC1: a waiting report as the forms for recording money show it. */
export type WaitingReportRow = { id: string; tenant: string; amount: string; date: string; href: string };

export const waitingReportRow = (report: WaitingReport, panel: boolean, locale: Locale, calendar: Session["calendar"]): WaitingReportRow => ({
  id: report.id, tenant: displaySampleName(report.tenant ?? ""), amount: moneyLabel(report.amountMinor, report.currency, locale),
  date: formatDate(report.paidOn, locale, calendar, dictionary(locale)), href: reportHref(panel, report.id),
});

/** The reports of one lease that wait, for staff who can record money. */
export async function waitingReportRows(input: Session, leaseId: string): Promise<WaitingReportRow[]> {
  const session = await guardEffectiveSession(input, "pay.record");
  if (session.kind !== "staff" || !can(session, "pay.record")) return [];
  const reports = await tx(session.userId, client => withEffectiveReadAuthority(client, session, "pay.record", () => waitingReportsOn(client, session.orgId, [leaseId])),
    requireOrgScope(session), { readOnly: true });
  if (!reports.length) return [];
  const panel = await reportPanelOn(session);
  return reports.map(report => waitingReportRow(report, panel, session.locale, session.calendar));
}

/** Which of these reports of the older list were closed as the same payment (MGT-226-AC5): 「已記錄」, not 「未通過」. */
export async function recordedReportIds(input: Session, rejected: string[]): Promise<Set<string>> {
  if (!rejected.length) return new Set();
  const session = await guardEffectiveSession(input, "pay.record");
  if (session.kind !== "staff" || !can(session, "pay.record")) return new Set();
  const { rows } = await tx(session.userId, client => withEffectiveReadAuthority(client, session, "pay.record", () => client.query<{ id: string }>(
    "SELECT x.id::text FROM unnest($2::uuid[]) AS x(id) WHERE app.staff_report_same($1::uuid, x.id)", [session.orgId, rejected])), requireOrgScope(session), { readOnly: true });
  return new Set(rows.map(row => row.id));
}

/** Where 「查看回報」 leads from a suggested match whose approval asked about that report (AC7). */
export async function matchReportHref(input: Session, matchId: string): Promise<string> {
  const session = await guardEffectiveSession(input, "bank.reconcile");
  if (session.kind !== "staff" || !can(session, "bank.reconcile") || !isUuid(matchId)) return "/m/payments";
  const { rows } = await tx(session.userId, client => withEffectiveReadAuthority(client, session, "bank.reconcile", () => client.query<{ id: string | null }>(
    "SELECT payment_id::text AS id FROM public.bank_match_suggestions WHERE org_id=$1::uuid AND id=$2::uuid", [session.orgId, matchId])), requireOrgScope(session), { readOnly: true });
  return rows[0]?.id ? reportHref(await reportPanelOn(session), rows[0].id) : "/m/payments";
}
