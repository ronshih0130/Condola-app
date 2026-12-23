import Link from "@/components/link";
import { ManagementEmptyState } from "@/components/management-empty-state";
import { makeT } from "@/i18n";
import { ErrorBanner, PageHeader, statusClass, statusKey } from "@/components/ui";
import { ProxyOwnerConfirmField } from "@/components/proxy-owner-confirm";
import { recordedRow, SameSaved, type RecordedStep } from "@/components/recorded-row";
import { actionReversePayment } from "@/server/auth-actions";
import { actionConfirmPayment, actionRejectPayment } from "@/server/actions";
import { moneyLabel } from "@/server/format";
import { ownerCollectedPaymentIds } from "@/server/payment-request-status";
import { can, rolesFor } from "@/server/perms";
import { listPayments } from "@/server/queries";
import { recordedReportIds } from "@/server/waiting-report-rows";
import { displaySampleName } from "@/server/sandbox-data";

import type { Session } from "@/server/types";

export async function LegacyPaymentsList({ session, error, returnTo, v3, panelLinks, recorded, sameSaved }: { session: Session; v3?: boolean; error?: string; returnTo?: "/m/payments/list";
  /** MGT-226: the report whose question is open, where there is no panel. */
  recorded?: RecordedStep; sameSaved?: boolean;
  /** daily_ops_pay_confirm ON: confirming goes through the panel that shows the bills (payment id → its address). */
  panelLinks?: (session: Session, paymentIds: string[]) => Promise<Map<string, string>> }) {
  const t = makeT(session.locale);
  const rows = await listPayments(session);
  const recordedIds = await recordedReportIds(session, rows.filter((r) => r.status === "rejected").map((r) => r.id));
  const waiting = rows.filter((r) => r.status === "submitted").map((r) => r.id);
  const links = await panelLinks?.(session, waiting);
  const ownerCollected = links ? new Set<string>() : await ownerCollectedPaymentIds(session, waiting);
  const canAct = can(session, "pay.record");
  const canReverse = can(session, "pay.reverse");
  const question = recorded && canAct && !links && waiting.includes(recorded.id) ? await recordedRow(session, recorded) : null;
  const roleLabel: Record<string, string> = {
    admin: "i_role_admin",
    manager: "i_role_manager",
    accountant: "i_role_accountant",
    maintenance: "i_role_maintenance",
  };
  const reverseNote = t("pm_need", {
    roles: rolesFor("pay.reverse")
      .map((role) => t(roleLabel[role]))
      .join(t("i_list_sep")),
  });
  return (
    <>
      <PageHeader title={t(v3 ? "s_81c4aab" : "i_nav_inbox")} />
      <ErrorBanner t={t} error={error} />
      {sameSaved ? <SameSaved locale={session.locale} /> : null}
      <div className="card">
        {rows.length === 0 ? (
          <ManagementEmptyState session={session} page="PAY" />
        ) : (
          <table className="t rf">
            <thead>
              <tr>
                <th>{t("s_74f19b0")}</th>
                <th>{t("i_paid_on")}</th>
                <th>{t("i_last5")}</th>
                <th className="num">{t("i_amount_label")}</th>
                <th>{t("i_status")}</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.id} id={recorded?.id === row.id ? `payment-${row.id}` : undefined}>
                  <td>
                    {displaySampleName(row.tenant)}
                    <div className="small muted">{displaySampleName(row.place)}</div>
                  </td>
                  <td data-label={t("i_paid_on")}>{row.paid_on}</td>
                  <td data-label={t("i_last5")}>{row.last5}</td>
                  <td className="num" data-label={t("i_amount_label")}>
                    {moneyLabel(Number(row.amount), row.currency, session.locale)}
                  </td>
                  <td data-label={t("i_status")}>
                    {recordedIds.has(row.id) ? <span className="chip">{t("i_pay_recorded")}</span> : <span className={`chip ${statusClass(row.status)}`}>{t(statusKey(row.status))}</span>}
                  </td>
                  <td className="r">
                    {row.status === "confirmed" ? (
                      canReverse ? (
                        <form action={actionReversePayment} data-testid="reverse-form">
                          <input type="hidden" name="paymentId" value={row.id} />
                          {returnTo && <input type="hidden" name="returnTo" value={returnTo} />}
                          <input className="inp" name="reason" placeholder={t("i_reverse_reason")} data-testid="reverse-reason" />
                          <button className="btn sm" type="submit">
                            {t("i_reverse")}
                          </button>
                        </form>
                      ) : (
                        <button className="btn sm" type="button" disabled title={reverseNote} aria-disabled="true" data-testid="reverse-disabled">
                          {t("i_reverse")}
                        </button>
                      )
                    ) : null}
                    {canAct && row.status === "submitted" ? (
                      <div className="row">
                        {question?.asks && row.id === recorded?.id ? question.asks : links ? <Link className="btn sm pri" href={links.get(row.id)!} data-testid="confirm-payment">{t("i_confirm_received")}</Link> : <form action={actionConfirmPayment}>
                          <input type="hidden" name="paymentId" value={row.id} />
                          {returnTo && <input type="hidden" name="returnTo" value={returnTo} />}
                          {question && row.id === recorded?.id ? <input type="hidden" name="recordedShown" value={question.shown} /> : null}
                          {ownerCollected.has(row.id) ? <ProxyOwnerConfirmField required /> : null}
                          <button className="btn sm pri" type="submit" data-testid="confirm-payment">
                            {t("i_confirm_received")}
                          </button>
                        </form>}
                        <form action={actionRejectPayment}>
                          <input type="hidden" name="paymentId" value={row.id} />
                          {returnTo && <input type="hidden" name="returnTo" value={returnTo} />}
                          <input className="inp" name="reason" placeholder={t("i_reject_reason")} />
                          <button className="btn sm danger" type="submit">
                            {t("i_reject")}
                          </button>
                        </form>
                      </div>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </>
  );
}
