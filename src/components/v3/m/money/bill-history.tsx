import React from "react";
import Link from "@/components/link";
import { dictionary, makeT } from "../../../../i18n";
import { leaseEndCopy } from "../../../../i18n/lanes/b124-lease-end";
import { brandV3AuditCopy, fillAudit } from "../../../../i18n/lanes/brand-v3-r5-audit";
import { moneyPageCopy } from "../../../../i18n/lanes/brand-v3-money";
import { formatDate, moneyLabel } from "../../../../server/format";
import { presentAuditV3 } from "../../../../server/b073-audit";
import { invoiceRecordHistory, type RecordHistory } from "../../../../server/b076-record-history";
import { AuditError, AuditLoading, entryText } from "../settings/audit";
import type { Session } from "../../../../server/types";

type PanelProps = { session: Session; invoiceId: string; place: string; bill: string; closeHref: string; historyHref: string; after?: string };

export function BillHistoryLink({ locale, invoiceId, href }: { locale: Session["locale"]; invoiceId: string; href: string }) {
  return <Link className="btn txt" href={href} scroll={false} data-focus-key={`${invoiceId}:bill-history`} data-testid="money-bill-history-link">{leaseEndCopy(locale).history}</Link>;
}

/** R11-STOPPED-ROW / R5-HIST, MGT-136-AC1 (hub #336). No panel for a gateway OFF response. */
export function BillHistoryPanel({ session, invoiceId, place, bill, closeHref, historyHref, after, data }: PanelProps & { data: RecordHistory | { state: "loading" } }) {
  if (data.state === "off" || data.state === "forbidden") return null;
  const c = brandV3AuditCopy(session.locale);
  const title = `${leaseEndCopy(session.locale).history}${c.sep}${place} ${bill}`;
  return <section className="v3-audit" data-testid="money-bill-history-panel" aria-label={title}>
    {/* eslint-disable-next-line @next/next/no-css-tags */}
    <link rel="stylesheet" href="/brand/v3/settings-audit.css" />
    <div className="v3-audit-card">
      <h2>{title}</h2>
      <Link className="btn txt" href={closeHref} scroll={false}>{makeT(session.locale)("i_close")}</Link>
      {data.state === "loading" ? <AuditLoading locale={session.locale} /> : data.state === "unavailable" ? <AuditError locale={session.locale} retryHref={historyHref + (after ? `&billAfter=${after}` : "")} />
        : data.state === "ready" ? <>
          <ol className="v3-audit-list">{data.rows.map(row => {
            // Adapt only the gateway's parsed projection, never raw snapshots. C's event is already in actionKey.
            const entry = presentAuditV3({ id: row.id, occurred_key: row.occurredAt, occurred_at: row.occurredAt,
              actor_name: row.actorName ?? "", has_actor: row.actorKind !== "system", table_name: row.table, row_id: invoiceId,
              action: row.action, event_type: row.event, changed_cols: [...row.changes.map(change => change.field.split(".")[1]), ...(row.other ? ["other"] : [])],
              reason: row.reason ?? null }, { text: bill }, session, Date.now());
            const t = makeT(session.locale), money = moneyPageCopy(session.locale), stop = leaseEndCopy(session.locale);
            const status: Record<string, string> = { draft: t("i_st_draft"), open: money.due_today, partially_paid: money.partial, paid: money.paid, /** MGT-157-AC9: the gateway's word for a bill that the deposit settled. */ settled: money.settled, void: stop.voided, written_off: stop.writtenOff };
            const labels: Record<string, string> = { "invoices.status": money.status, "invoices.total_minor": money.due, "invoices.paid_minor": money.paid, "invoices.due_date": t("i_audit_f_due") };
            const formatted = (field: string, value: string | null) => value === null ? null : field === "invoices.status" ? status[value] ?? null
              : field === "invoices.due_date" ? formatDate(value, session.locale, session.calendar, dictionary(session.locale))
              : moneyLabel(value, data.currency, session.locale);
            const sentences = row.event ? [] : row.changes.flatMap(change => {
              const from = formatted(change.field, change.from), to = formatted(change.field, change.to);
              return from && to && from !== to ? [fillAudit(session.locale, change.field === "invoices.status" ? c.changedQuoted : c.changed,
                { who: entry.who, record: bill, field: labels[change.field], from, to })] : [];
            });
            const text = sentences.length ? sentences.join(c.sep) + (row.other ? c.sep + t("i_audit_f_other") : "") + (entry.reason ? fillAudit(session.locale, c.reason, { reason: entry.reason }) : "") : entryText(session.locale, entry);
            return <li className="v3-audit-entry" key={row.id}>{text}<span className="v3-audit-meta">{row.at}</span></li>;
          })}</ol>
          {data.next && <Link className="btn txt" href={`${historyHref}&billAfter=${data.next}`} scroll={false}>{c.next}</Link>}
        </> : null}
    </div>
  </section>;
}

export async function LoadedBillHistory(props: PanelProps) {
  const data = await invoiceRecordHistory(props.session, props.invoiceId, { after: props.after });
  return <BillHistoryPanel {...props} data={data} />;
}
