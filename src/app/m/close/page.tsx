import { guardEffectiveSession } from "@/server/b017-custom-role-governance";
import { requireCurrentConsent } from "@/server/consent-gate";
import { makeT } from "@/i18n";
import { ErrorBanner, PageHeader } from "@/components/ui";
import { CloseMonthSwitch, MonthCloseChecklist } from "@/components/v3/m/month-close";
import { MonthCloseV4 } from "@/components/v4/month-close";
import { monthCloseReadiness, monthToClose } from "@/server/b3-month-close";
import { pageBrandV4 } from "@/server/brand-v4";
import { tabsFor } from "@/server/nav-v3";
import { readMonthLeft } from "@/server/report-left-over";
import { can } from "@/server/perms";
import { actionCloseMonth } from "@/server/auth-actions";
import { taipeiToday } from "@/server/money";
import { getSession } from "@/server/session";
import { maybe, tx } from "@/server/db";
import { requireOrgScope } from "@/server/org-guard";
import { utilityReconciliation } from "@/server/utility-reconciliation";
import { billingPreviewCopy } from "@/i18n/billing-preview";
import { errorText } from "@/i18n/errors";
import { monthName } from "@/i18n/lanes/brand-v3-taipower";
import { statementSignedMoney } from "@/server/format";

export const dynamic = "force-dynamic";

export default async function ClosePage({ searchParams }: { searchParams: Promise<{ error?: string; saved?: string; month?: string }> }) {
  await requireCurrentConsent(undefined, "page");
  const session = await guardEffectiveSession(await getSession(), "month.close");
  const t = makeT(session.locale);
  const params = await searchParams;
  const month = params.month && /^\d{4}-(0[1-9]|1[0-2])$/.test(params.month) ? params.month : await monthToClose(session) ?? taipeiToday().slice(0, 7);
  const checks = await monthCloseReadiness(session, month);
  // MGT-228-AC10: only a line to read. Closing the month never asks for it.
  const left = checks && can(session, "stmt.view") ? await readMonthLeft(session, month) : [];
  const utility = !checks || can(session, "stmt.view") ? await utilityReconciliation(session, month) : null;
  const refused = params.error === "errors.monthClosedFirst" ? errorText(t, params.error, { month: monthName(month, session.locale) }) : null;
  if (checks && await pageBrandV4(session.orgId)) {
    return <MonthCloseV4 locale={session.locale} month={month} today={taipeiToday().slice(0, 7)} checks={checks} left={left} utility={utility} action={actionCloseMonth}
      notice={refused ? { text: refused, raced: true } : params.error ? { text: errorText(t, params.error), raced: false } : undefined}
      justClosed={params.saved === "1" || refused !== null} backToMore={!tabsFor(session).some(area => area.id === "money")} />;
  }
  const copy = billingPreviewCopy(session.locale);
  const closed = checks ? null : await tx(session.userId, async (client) =>
    maybe<{ period_month: string }>(
      client,
      `SELECT max(period_month)::text AS period_month FROM month_closes WHERE org_id = $1`,
      [session.orgId],
    ),
    requireOrgScope(session),
  );
  const monthSwitch = <CloseMonthSwitch month={month} today={taipeiToday().slice(0, 7)} title={t("i_nav_close")} locale={session.locale} />;
  const periodPicker = <form method="get"><label>{copy.period} <input type="month" name="month" defaultValue={month} /></label> <button className="btn" type="submit">{copy.select}</button></form>;
  return (
    <>
      {checks ? <>
        {/* eslint-disable-next-line @next/next/no-css-tags */}
        <link rel="stylesheet" href="/brand/v3/month-close.css" />
        {/* The 3.0 dialog's styles (.v3-esign-dialog), as on the lease page. */}
        {/* eslint-disable-next-line @next/next/no-css-tags */}
        <link rel="stylesheet" href="/brand/v3/esign.css" />
      </> : <PageHeader title={t("i_nav_close")} />}
      {refused
        ? <div className="alert bad" data-testid="error-banner" style={{ marginBottom: 12 }}>{refused}</div>
        : <ErrorBanner t={t} error={params.error} />}
      {!checks && params.saved === "1" ? <div className="alert ok">{t("i_month_closed")}</div> : null}
      {checks && monthSwitch}
      {utility ? <section className="card pad" data-testid="utility-reconciliation">
        <h2>{copy.utility}</h2>{!checks && periodPicker}
        <p className="small">{copy.billCaveat}</p>
        {utility.length === 0 ? <p>{copy.empty}</p> : <ul>{utility.map((row) => <li key={row.id}><strong>{row.property} · {row.unit}</strong> ({row.start} – {row.end}{checks ? "" : `, ${row.status}`}) {row.reconciliation ? <dl>{([[copy.storedBill,row.reconciliation.bill],[copy.tenant,row.reconciliation.tenant],[copy.owner,row.reconciliation.owner],[copy.publicPower,row.reconciliation.publicAmount],[copy.gap,row.reconciliation.gap],[copy.remainder,row.reconciliation.remainder],[copy.discrepancy,row.reconciliation.difference]] as const).map(([label,value]) => <div key={label}><dt>{label}</dt><dd>{statementSignedMoney(value,row.currency,session.locale)}</dd></div>)}</dl> : <p role="alert">{copy.unknown}</p>}</li>)}</ul>}
      </section> : null}
      {checks ? <MonthCloseChecklist checks={checks} left={left} month={month} today={taipeiToday().slice(0, 7)} locale={session.locale} action={actionCloseMonth} /> :
      <form className="card pad" action={actionCloseMonth} style={{ maxWidth: 560 }}>
        <p className="small">{t("i_close_hint")}</p>
        {closed?.period_month ? <p className="small muted">{t("i_last_close", { month: closed.period_month.slice(0, 7) })}</p> : null}
        <div className="fg">
          <label className="f">{t("i_month")}</label>
          {utility ? <><input className="inp" type="month" value={month} readOnly data-testid="close-month" /><input type="hidden" name="month" value={month} /></> : <input className="inp" type="month" name="month" defaultValue={month} data-testid="close-month" />}
        </div>
        <div className="fg">
          <label className="f">{t("i_note")}</label>
          <input className="inp" name="note" />
        </div>
        <button className="btn pri" type="submit" data-testid="close-month-submit">
          {t("i_close_month")}
        </button>
      </form>}
    </>
  );
}
