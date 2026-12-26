import { brandV3OwnerStateCopy } from "@/i18n/lanes/brand-v3";
import { ManagementEmptyState } from "@/components/management-empty-state";
import { ownerTransferView } from "@/server/owner-transfers";
import { ownerTransferCopy } from "@/i18n/owner-transfer";
import { requireCurrentConsent } from "@/server/consent-gate";
import Link from "@/components/link";
import { makeT, translate } from "@/i18n";
import { StatementForm } from "@/components/dialogs";
import { StatementChangedChip } from "@/components/statement-changed-chip";
import { Cell, RfTable } from "@/components/rf";
import { ErrorBanner, PageHeader } from "@/components/ui";
import { OnceSubmit } from "@/components/once-submit";
import { actionAddExpense } from "@/server/auth-actions";
import { actionStatement } from "@/server/actions";
import { brandV2EnabledForOrg } from "@/server/brand-v2";
import { brandV3EnabledForOrg } from "@/server/brand-v3";
import { moneyLabel, ownerSettlementBig, signedMoney } from "@/server/statement-format";
import { taipeiToday } from "@/server/money";
import { can, rolesFor } from "@/server/perms";
import { listOwners, listProperties, listStatements, statementRoster } from "@/server/queries";
import { logServerError } from "@/server/errors";
import { getSession } from "@/server/session";
import { ownerFeeCopy } from "@/i18n/lanes/brand-v3-owner-fee";
import { unreportedCopy } from "@/i18n/lanes/brand-v3-unreported";
import { listUnreportedItems } from "@/server/unreported-items";
import { monthLabel } from "@/components/v3/m/month-close";
import { monthCloseCopy } from "@/i18n/lanes/brand-v3-close";
import { blockedReports } from "@/server/owner-report-check";
import { fill } from "@/i18n/lanes/brand-v3-taipower";
import { leftOverCopy } from "@/i18n/lanes/brand-v3-left-over";
import { expenseCorrectStaffCopy } from "@/i18n/lanes/brand-v3-expense-correct-staff";
import { ownerReportMarks } from "@/server/statement-corrections";
import { displaySampleName } from "@/server/sandbox-data";
import { settlementHref } from "@/components/v3/m/money/open-topups";
import { readMonthLeft } from "@/server/report-left-over";
import { monthMark } from "@/server/report-left-over-rules";
import { REPORT_FILTERS_V4, StaffReportsFailedV4, StaffReportsV4 } from "@/components/v4/staff-reports";
import { pageBrandV4 } from "@/server/brand-v4";
import { emptyReportsCta } from "@/components/v4/staff-reports-empty";

export const dynamic = "force-dynamic";

export default async function StatementsPage({ searchParams }: { searchParams: Promise<{ error?: string; month?: string; show?: string }> }) {
  await requireCurrentConsent(undefined, "page");
  const session = await getSession();
  const v2 = await brandV2EnabledForOrg(session.orgId);
  const v3 = await brandV3EnabledForOrg(session.orgId);
  const t = makeT(session.locale);
  const params = await searchParams;
  const month = params.month && /^\d{4}-\d{2}$/.test(params.month) ? params.month : taipeiToday().slice(0, 7);
  const data = await Promise.all([
    !session.customRole || can(session, "props.view") ? listOwners(session) : Promise.resolve([]),
    listStatements(session),
    statementRoster(session, month),
    // Only the v2 expense form below needs the properties (MGT-193-AC5).
    !v3 && (!session.customRole || can(session, "props.view")) ? listProperties(session) : Promise.resolve([]),
    // MGT-200-AC8: money already saved that no owner report holds.
    // Without an answer the line is left out; the reports themselves are still shown.
    v3 ? listUnreportedItems(session).catch(error => { logServerError("mgt200_unreported_line", error); return []; }) : Promise.resolve([]),
    // MGT-182-AC10: reports nobody can make now, because the one before can't be corrected.
    v3 ? blockedReports(session, month) : Promise.resolve([]),
    // MGT-198-AC8i: money that staff settle themselves. A failed read says so in its place: a missing line would look like nothing is left to do.
    v3 ? ownerReportMarks(session, month).catch(error => { logServerError("mgt198_report_marks", error); return "unreadable" as const; }) : Promise.resolve(null),
    // MGT-228-AC5/AC11: what each report couldn't deduct.
    v3 ? readMonthLeft(session, month) : Promise.resolve([]),
  ]).catch(() => null);
  const v4 = v3 && await pageBrandV4(session.orgId);
  if (!data) return v4 ? <StaffReportsFailedV4 session={session} month={month} /> : <p role="alert">{brandV3OwnerStateCopy(session.locale).error}</p>;
  const [owners, statements, roster, properties, unreported, blocked, marks, left] = data;
  const marked = expenseCorrectStaffCopy(session.locale);
  const transferView = can(session, "month.close") ? await ownerTransferView(session) : null;
  if (v4) return <StaffReportsV4 session={session} month={month} today={taipeiToday()} show={REPORT_FILTERS_V4.find(item => item === params.show) ?? "all"} rows={roster} blocked={blocked} left={left} marks={marks}
    unreported={unreported.length} transfers={Boolean(transferView)} empty={roster.length ? undefined : await emptyReportsCta(session)} error={params.error} />;
  const canGenerate = can(session, "stmt.generate");
  const canExpense = can(session, "exp.add");
  const roleLabel: Record<string, string> = {
    admin: "i_role_admin",
    manager: "i_role_manager",
    accountant: "i_role_accountant",
    maintenance: "i_role_maintenance",
  };
  const denied = t("pm_need", {
    roles: rolesFor("stmt.generate")
      .map((role) => t(roleLabel[role]))
      .join(t("i_list_sep")),
  });
  const dash = "—";
  const feeTitle = v3 ? ownerFeeCopy(session.locale).title : t("i_fee_rule"), feeUnset = v3 ? ownerFeeCopy(session.locale).listUnset : dash;
  return (
    <>
      <PageHeader title={t("s_423eca6")} />
      {transferView && <p><Link className="btn" href="/m/statements/transfers">{ownerTransferCopy(session.locale).entry}</Link></p>}
      <ErrorBanner t={t} error={params.error} />
      {v3 && canGenerate ? (
        <form action="/m/statements/preview" method="get" className="card pad" style={{ maxWidth: 640 }}>
          <div className="fg">
            <label className="f" htmlFor="statement-owner">{t("i_owner")}</label>
            <select className="inp" id="statement-owner" data-testid="statement-owner" name="owner" required defaultValue="">
              <option value="">{t("i_choose")}</option>
              {owners.map(owner => <option key={owner.id} value={owner.id}>{owner.name}</option>)}
            </select>
          </div>
          <div className="fg">
            <label className="f" htmlFor="statement-month">{t("i_month")}</label>
            <input className="inp" id="statement-month" data-testid="statement-month" type="month" name="month" defaultValue={month} required />
          </div>
          <button className={roster.length ? "btn pri" : "btn"} type="submit" data-testid="submit-statement">{t("i_preview")}</button>
        </form>
      ) : <StatementForm
        owners={owners}
        existing={statements.map((row) => ({ ownerId: row.owner_id, month: row.period_start }))}
        month={month}
        canGenerate={canGenerate}
        primary={roster.length > 0}
        deniedReason={denied}
      />}
      {canExpense ? (
        <>
        <p style={{ marginTop: 16 }}>
          <Link className="btn" href="/m/expenses" data-testid="open-expenses">
            {t("i_nav_expenses")}
          </Link>
        </p>
        {/* MGT-193-AC5: under 3.0 expenses are recorded in one place, 支出紀錄; no form and no 「收據（範例檔名）」 here. */}
        {!v3 && <form className="card pad" action={actionAddExpense} style={{ marginTop: 16, maxWidth: 640 }} data-testid="expense-form">
          <h3>{t("i_add_expense")}</h3>
          <div className="fg">
            <label className="f">{t("i_col_property")}</label>
            <select className="inp" name="propertyId" data-testid="expense-property" defaultValue="">
              <option value="">{t("i_choose")}</option>
              {properties.map((property) => (
                <option key={property.id} value={property.id}>
                  {property.name}
                </option>
              ))}
            </select>
          </div>
          <div className="fg">
            <label className="f">{t("i_description")}</label>
            <input className="inp" name="description" data-testid="expense-description" required />
          </div>
          <div className="fg">
            <label className="f">{t("i_amount_label")}</label>
            <input className="inp" name="amount" data-testid="expense-amount" inputMode="decimal" required />
          </div>
          <div className="fg">
            <label className="f">{t("i_receipt")}</label>
            <input className="inp" name="receipt" data-testid="expense-receipt" required />
          </div>
          <OnceSubmit className={roster.length ? "btn pri" : "btn"} label={t("i_add_expense")} />
        </form>}
        </>
      ) : null}
      {unreported.length > 0 && <p style={{ marginTop: 16 }} data-testid="unreported-line">
        {unreportedCopy(session.locale).line.replace("{n}", String(unreported.length))}{" "}
        <Link href="/m/statements/unreported" data-testid="unreported-open">{unreportedCopy(session.locale).view}</Link>
      </p>}
      <div className="card" style={{ marginTop: 16 }}>
        <div className="hd">
          <h3>{t("i_statement_list")}</h3>
        </div>
        {marks === "unreadable" ? <p className="bd" role="alert">{brandV3OwnerStateCopy(session.locale).error}</p> : marks && marks.settle.length + (marks.rent?.length ?? 0) ? <ul className="bd" data-testid="statement-settle">
          {marks.settle.map((mark) => {
            const back = mark.amount.startsWith("-"), amount = moneyLabel(BigInt(back ? mark.amount.slice(1) : mark.amount), mark.currency, session.locale);
            const text = <>{mark.owner} · {displaySampleName(mark.property)} <span className="chip warn">{fill(back ? marked.toReturn : marked.toCollect, { amount })}</span></>;
            return <li key={`${mark.expenseId}-${mark.owner}`}>{canExpense ? <Link href={`/m/expenses/${mark.expenseId}`}>{text}</Link> : text}</li>;
          })}
          {/* MGT-236-AC12: rent of a corrected move-out settlement. */}
          {marks.rent?.map((mark) => {
            const text = <>{displaySampleName(mark.owner)} · {displaySampleName(mark.property)} <span className="chip warn">{fill(marked.toCollect, { amount: moneyLabel(BigInt(mark.netMinor), mark.currency, session.locale) })}</span></>;
            return <li key={`${mark.settlementId}-${mark.ownerId}`} data-testid="statement-settle-rent">{can(session, "pay.record") ? <Link href={settlementHref(mark.leaseId, session.locale)}>{text}</Link> : text}</li>;
          })}
        </ul> : null}
        {roster.length === 0 ? (
          <ManagementEmptyState session={session} page="STMT" />
        ) : (
          <RfTable testId="statement-list">
            <thead>
              <tr>
                <th>{t("i_owner")}</th>
                <th>{t("i_col_property")}</th>
                <th>{feeTitle}</th>
                <th>{t("i_rent_this_month")}</th>
                <th>{t("i_stmt_payable_closing")}</th>
                <th>{t("i_status")}</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {roster.map((row) => {
                const period = row.period_start.slice(0, 7);
                if (row.unavailable) return (
                  <tr key={row.id}>
                    <Cell>
                      <b>{row.owner_name}</b>
                      <div className="small muted">{period} · {row.currency}</div>
                    </Cell>
                    <td colSpan={5}><span role="alert">{brandV3OwnerStateCopy(session.locale).error}</span></td>
                    <Cell action>
                      <Link className="btn" href={`/m/statements/${row.id}`}>{t("i_preview")}</Link>
                    </Cell>
                  </tr>
                );
                const figures = row.generated
                  ? ownerSettlementBig({
                      opening: row.opening ?? "0",
                      rent: row.rent ?? "0",
                      other: row.other ?? "0",
                      fee: row.fee ?? "0",
                      expenses: row.expenses ?? "0",
                      payouts: row.payouts ?? "0",
                      closing: row.closing ?? "0",
                    })
                  : null;
                const label = (minor: bigint) => moneyLabel(minor, row.currency, session.locale);
                const signed = (minor: bigint) => signedMoney(minor, row.currency, session.locale, v2);
                const closing = figures?.closing ?? BigInt(0);
                const stopped = row.id ? undefined : blocked.find(item => item.ownerId === row.owner_id && item.currency === row.currency);
                const mark = !v3 || !row.id ? null : left === "unreadable" ? leftOverCopy(session.locale).unreadable : monthMark(left.find(item => item.statementId === row.id), session.locale);
                const monthOf = (value: string) => monthLabel(value, taipeiToday(), session.locale);
                // The preview binds the fingerprint. Issued rows open their own version history.
                return (
                  <tr key={`${row.owner_id}-${row.currency}-${period}`} data-version-no={row.versionNo} data-version-id={row.id ? row.versionId ?? "base" : undefined}>
                    <Cell>
                      <b>{row.owner_name}</b>
                      <div className="small muted">{period}</div>
                    </Cell>
                    <Cell label={t("i_col_property")}>{row.properties || dash}</Cell>
                    <Cell label={feeTitle}>{row.fee_rule || (row.id ? dash : feeUnset)}</Cell>
                    <Cell label={t("i_rent_this_month")}>{figures ? label(figures.rent) : dash}</Cell>
                    <Cell label={t("i_stmt_payable_closing")}>
                      {figures && closing < 0 ? (
                        <span className="chip warn" data-testid="owner-owes">
                          {t("owner_owes")} {v2 ? <span className="amount-neg">{signed(closing)}</span> : signed(closing)}
                        </span>
                      ) : figures ? (
                        label(closing)
                      ) : (
                        dash
                      )}
                    </Cell>
                    <Cell label={t("i_status")}>
                      <span className={`chip ${row.generated ? "ok" : ""}`}>{row.generated ? t("i_generated") : t("i_not_generated")}</span>
                      <StatementChangedChip row={row} t={t} />
                      {stopped && <div className="small" data-testid="report-blocked">{translate(monthCloseCopy(session.locale), "blocked", { before: monthOf(stopped.before), month: monthOf(period) })}</div>}
                      {mark ? <div className="small" style={{ color: "var(--warn)" }} data-testid="statement-open">{mark}</div> : null}
                    </Cell>
                    {stopped ? <Cell action /> : <Cell action>
                      {/* R1-STMT (screens.md:151): list rows are outline 「預覽」; generation happens on the preview page. */}
                      <Link className="btn" href={row.id ? `/m/statements/${row.id}` : `/m/statements/preview?owner=${row.owner_id}&month=${period}`}>
                        {t("i_preview")}
                      </Link>
                      {!v3 && (canGenerate ? (
                        <form action={actionStatement}>
                          <input type="hidden" name="ownerContactId" value={row.owner_id} />
                          <input type="hidden" name="month" value={period} />
                          <button className={row.generated ? "btn" : "btn pri"} type="submit">
                            {row.generated ? t("s_1bd133f") : t("s_705a524")}
                          </button>
                        </form>
                      ) : (
                        <button className="btn" type="button" disabled title={denied} aria-disabled="true">
                          {row.generated ? t("s_1bd133f") : t("s_705a524")}
                        </button>
                      ))}
                    </Cell>}
                  </tr>
                );
              })}
            </tbody>
          </RfTable>
        )}
      </div>
    </>
  );
}
