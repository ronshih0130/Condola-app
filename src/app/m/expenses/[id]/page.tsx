import { ExpenseV4 } from "@/components/v4/expenses";
import { pageBrandV4 } from "@/server/brand-v4";
import { requireCurrentConsent } from "@/server/consent-gate";
import Link from "@/components/link";
import { notFound } from "next/navigation";
import { archiveCopy } from "@/i18n/record-archive";
import { dictionary, makeT } from "@/i18n";
import { againCopy } from "@/i18n/lanes/brand-v3-electricity-again";
import { lateMoneyText } from "@/i18n/lanes/brand-v3-late-payment";
import { expenseCorrectStaffCopy } from "@/i18n/lanes/brand-v3-expense-correct-staff";
import { fill, taipowerCopy } from "@/i18n/lanes/brand-v3-taipower";
import { ExpenseForm } from "@/components/expense-form";
import { OwnerPartField } from "@/components/repair-cost-check";
import { SettleCorrection } from "@/components/v3/m/expenses/correct-form";
import { ErrorBanner, PageHeader, expenseCategoryKey, expenseStatusClass, expenseStatusKey } from "@/components/ui";
import { brandV3ReadForOrg } from "@/server/brand-v3";
import { actionSettleCorrection } from "@/server/expense-correction-action";
import { correctionText } from "@/server/expense-correction-view";
import { taipeiToday } from "@/server/money";
import { COST_BEARER_KEY } from "@/lib/repair-labels";
import { can } from "@/server/perms";
import { BOOKED_STATUSES } from "@/server/repair-cost-rules";
import { readExpenseCorrections } from "@/server/statement-corrections";
import { ExpenseIncluded } from "@/components/v3/m/expenses/included";
import { readExpensesLeft } from "@/server/report-left-over";
import { actionApproveExpense, actionUpdateExpense, actionVoidExpense } from "@/server/auth-actions";
import { EXPENSE_CATEGORIES, expenseCanBeApproved, expenseFormOptions, getExpense, majorInput } from "@/server/expenses";
import { formatDate, moneyLabel } from "@/server/format";
import { displaySampleName } from "@/server/sandbox-data";
import { getSession } from "@/server/session";
import { costChanges } from "@/server/utility-correction";

export const dynamic = "force-dynamic";

export default async function ExpenseDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ error?: string; saved?: string; again?: string; voided?: string; approved?: string; corrected?: string; edit?: string; void?: string; vendor?: string }>;
}) {
  await requireCurrentConsent(undefined, "page");
  const session = await getSession();
  const t = makeT(session.locale);
  const { id } = await params;
  const query = await searchParams;
  const row = await getExpense(session, id);
  if (!row) notFound();
  const choices = await expenseFormOptions(session, id);
  // MGT-220-AC5 (3.0): what the cost was before the electricity was registered again.
  const changes = await costChanges(session, id);
  const known = (EXPENSE_CATEGORIES as readonly string[]).includes(row.category);
  const categories = [
    ...(known ? [] : [{ value: row.category, label: row.category }]),
    ...EXPENSE_CATEGORIES.map((value) => ({ value, label: t(expenseCategoryKey(value)) })),
  ];
  const categoryLabel = expenseCategoryKey(row.category) ? t(expenseCategoryKey(row.category)) : row.category;
  // MGT-198-AC8, 3.0 only. A failed read shows the page's error, never an expense that seems uncorrected.
  const v3 = await brandV3ReadForOrg(session.orgId), overview = v3 ? (await readExpenseCorrections(session, [row.id])).get(row.id) : undefined;
  // MGT-228-AC9.
  const left = v3 ? await readExpensesLeft(session, [row.id]) : null;
  const c = expenseCorrectStaffCopy(session.locale), tc = taipowerCopy(session.locale), bill = Boolean(row.period_end);
  const said = correctionText({ amount: row.amount_minor, owner: row.bill_to === "owner", bill, currency: row.currency }, overview, session.locale);
  const last = overview?.steps[overview.steps.length - 1], ownerBears = last ? last.nowOwner : row.bill_to === "owner";
  const reported = said.reported !== null && ["approved", "posted"].includes(row.status) && Number(row.amount_minor) > 0;
  const editable = row.status !== "void" && !row.month_closed;
  const canApprove = expenseCanBeApproved(row.status) && !row.month_closed;
  // MGT-218: until it is booked, the repair decides who pays. Of a split cost the expense is the owner's part.
  const booked = BOOKED_STATUSES.includes(row.status), payer = booked ? row.bill_to : row.repair_payer ?? row.bill_to;
  const money = (minor: string) => moneyLabel(minor, row.currency, session.locale);
  const differs = !booked && row.repair_cost != null && Number(row.repair_cost) !== Number(row.amount_minor) ? row.repair_cost : null;
  const errorSays = query.error === "errors.ownerPart" ? t("i_cost_part_wrong", { cost: money(booked && row.repair_cost ? row.repair_cost : row.amount_minor) })
    : query.error === "errors.repairCostDiffers" && differs ? <>{t("i_cost_differs", { draft: money(row.amount_minor), saved: money(differs) })}{" "}
      {row.ticket_id && row.ticket_number && can(session, "tickets.update") ? <Link href={`/m/tickets/${row.ticket_id}`} data-testid="expense-differs-ticket">{t("i_expense_ticket", { number: row.ticket_number })}</Link> : null}</> : undefined;
  // Voided since, or, when a new expense was sent again (`again`), already corrected: the page says that, and not that it was saved.
  const saved = query.saved === "1" && row.status !== "void" && !(query.again === "1" && last);
  // MGT-200: where it really counts, once it is saved or approved.
  const counted = row.report_month && (row.report_start || !row.period_start) ? <p data-testid="expense-month-saved">{lateMoneyText(session.locale, "saved", { day: row.incurred_on, month: row.report_month.slice(0, 7), start: row.report_start, item: "expense" })}</p> : null;
  const form = (longNote = false) => (
    <ExpenseForm
      action={actionUpdateExpense}
      longNote={longNote}
      properties={choices.properties.map(property=>({...property,name:property.archiveState==="archived"?`${property.name} (${archiveCopy(session.locale).archived})`:property.name}))}
      units={choices.units.map((unit) => ({ id: unit.id, propertyId: unit.property_id, label: unit.archiveState!=="active"?`${unit.label} (${archiveCopy(session.locale).archived})`:unit.label }))}
      vendors={choices.vendors}
      categories={categories}
      lockFinancial={row.on_issued}
      locale={session.locale}
      monthNote={row.bill_to !== "owner" || row.period_start ? "off" : expenseCanBeApproved(row.status) ? "always" : "changed"}
      submitLabel={t("i_save")}
      defaults={{
        id: row.id,
        propertyId: row.property_id,
        unitId: row.unit_id ?? "",
        category: row.category,
        amount: majorInput(row.amount_minor),
        incurredOn: row.incurred_on,
        vendorId: row.vendor_id ?? "",
        vendorName: row.vendor_name ?? "",
        vendorTyped: choices.vendors.find((vendor) => vendor.id === query.vendor)?.name,
        note: row.description,
      }}
    />
  );
  if (v3 && await pageBrandV4(session.orgId)) return <ExpenseV4 session={session} row={row} view={query.edit === "1" ? "edit" : query.void === "1" ? "void" : null} left={left} said={said} reportedHeld={Boolean(overview?.reported.length)}
    ownerBears={ownerBears} changes={changes} reported={reported} canApprove={canApprove} payer={payer} differs={differs} form={form(true)}
    errorSays={errorSays} error={query.error === "errors.repairCostDiffers" ? undefined : query.error}
    notices={[saved ? <><p>{t("i_expense_saved")}</p>{counted}</> : null, query.voided === "1" ? <p>{t("i_expense_voided")}</p> : null, query.approved === "1" ? <><p>{t("i_expense_approved")}</p>{counted}</> : null,
      query.corrected === "1" && last ? <p>{c.done}</p> : null].filter(Boolean)} />;
  return (
    <>
      <PageHeader title={categoryLabel} crumb={<Link href="/m/expenses">{t("i_nav_expenses")}</Link>} />
      {errorSays ? <div className="alert bad" data-testid="error-banner">{errorSays}</div>
        : <ErrorBanner t={t} error={query.error === "errors.repairCostDiffers" ? undefined : query.error} />}
      {saved ? (
        <div className="alert ok" data-testid="expense-saved">
          {t("i_expense_saved")}
          {counted}
        </div>
      ) : null}
      {query.voided === "1" ? (
        <div className="alert ok" data-testid="expense-voided">
          {t("i_expense_voided")}
        </div>
      ) : null}
      {query.approved === "1" ? (
        <div className="alert ok" data-testid="expense-approved">
          {t("i_expense_approved")}
          {counted}
        </div>
      ) : null}
      {query.corrected === "1" && last ? <div className="alert ok" data-testid="expense-corrected">{c.done}</div> : null}
      <div className="card pad" style={{ maxWidth: 640, margin: "16px 0" }} data-testid="expense-summary">
        <div className="row" style={{ gap: 8, alignItems: "center" }}>
          <span className={`chip ${expenseStatusClass(row.status)}`} data-testid="expense-status">
            {t(expenseStatusKey(row.status))}
          </span>
          <span data-testid="expense-included"><ExpenseIncluded id={row.id} date={row.incurred_on} left={left} reported={Boolean(overview?.reported.length)} locale={session.locale} open>
            {row.included ? t("i_expense_included") : t("i_expense_excluded")}
          </ExpenseIncluded></span>
        </div>
        <p>
          {displaySampleName(row.property_name)}
          {row.unit_label ? ` · ${displaySampleName(row.unit_label)}` : ""} · {row.incurred_on} · {moneyLabel(row.amount_minor, row.currency, session.locale)}
        </p>
        {said.line ? <p data-testid="expense-correction">{said.line}</p> : null}
        {v3 && bill && row.period_start ? <p className="small">{fill(tc.period, { from: row.period_start, to: row.period_end! })} · {tc.question} {ownerBears ? tc.company : tc.owner}</p> : null}
        {row.vendor_name ? <p className="small">{row.vendor_name}</p> : null}
        {row.description ? <p>{row.description}</p> : null}
        {changes.map((change, i) => <p className="small" key={i} data-testid="expense-electricity-again">{fill(againCopy(session.locale).changed, { amount: moneyLabel(change.amountMinor, row.currency, session.locale), name: change.name,
          day: formatDate(change.day, session.locale, session.calendar, dictionary(session.locale)) })}</p>)}
        {row.repair_payer ? <p className="small" data-testid="expense-payer">{t("i_repair_bearer")} {t(COST_BEARER_KEY[payer])}</p> : null}
        {row.ticket_id && row.ticket_number ? (
          <p>
            <Link href={`/m/tickets/${row.ticket_id}`} data-testid="expense-ticket">
              {t("i_expense_ticket", { number: row.ticket_number })}
            </Link>
          </p>
        ) : null}
      </div>
      {reported ? <div className="card pad" style={{ maxWidth: 640, marginBottom: 16 }} data-testid="expense-reported">
        {said.older ? <p data-testid="expense-older">{said.older}</p> : <><p>{said.reported}</p>
          <Link className="btn" href={`/m/expenses/${row.id}/correct`} data-testid="expense-correct">{c.correct}</Link></>}
      </div> : null}
      {said.settle.length || said.tell.length || said.settled.length ? <div className="card pad" style={{ maxWidth: 640, marginBottom: 16 }} data-testid="expense-settle">
        <link rel="stylesheet" href="/brand/v3/taipower.css" /><link rel="stylesheet" href="/brand/v3/esign.css" />
        {said.settle.map((item) => <div key={item.ids[0]}><p>{item.text}</p>
          {can(session, "stmt.generate") ? <SettleCorrection copy={c} cancel={t("i_cancel")} button={item.button} ask={item.ask} amount={item.amount} ids={item.ids} expenseId={row.id} today={taipeiToday()} action={actionSettleCorrection} /> : null}</div>)}
        {said.tell.map((text) => <p key={text}>{text}</p>)}
        {said.settled.map((text) => <p key={text} data-testid="expense-settled">{text}</p>)}
      </div> : null}
      {said.history.length ? <div className="card pad" style={{ maxWidth: 640, marginBottom: 16 }} data-testid="expense-history">
        <h3>{c.history}</h3>
        <ul>{said.history.map((text, index) => <li key={index}>{text}</li>)}</ul>
      </div> : null}
      {row.status === "void" || row.month_closed && reported ? null : row.month_closed ? (
        <p className="small" data-testid="expense-closed">
          {t("i_expense_closed_hint")}
        </p>
      ) : (
        <>
          {row.on_issued && !reported ? <p className="small">{t("i_expense_issued_hint")}</p> : null}
          {canApprove ? (
            <form className="card pad" action={actionApproveExpense} data-testid="expense-approve-form" style={{ maxWidth: 640, marginBottom: 16 }}>
              <input type="hidden" name="expenseId" value={row.id} />
              <input type="hidden" name="seenPayer" value={payer} />
              {payer === "split" ? <OwnerPartField cost={Number(row.amount_minor)} currency={row.currency} locale={session.locale} /> : null}
              <button className="btn pri" type="submit" data-testid="expense-approve">
                {t("i_expense_approve")}
              </button>
              <p className="small muted">{t("i_expense_approve_hint")}</p>
            </form>
          ) : null}
          {form()}
          {editable && !row.on_issued ? (
            <form className="card pad" action={actionVoidExpense} data-testid="expense-void-form" style={{ maxWidth: 640, marginTop: 16 }}>
              <h3>{t("i_expense_void")}</h3>
              <input type="hidden" name="expenseId" value={row.id} />
              <div className="fg">
                <label className="f">{t("i_expense_void_reason")}</label>
                <input className="inp" name="reason" data-testid="expense-void-reason" required />
              </div>
              <button className="btn danger" type="submit" data-testid="expense-void">
                {t("i_expense_void")}
              </button>
            </form>
          ) : null}
        </>
      )}
    </>
  );
}
