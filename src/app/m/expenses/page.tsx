import { ManagementEmptyState } from "@/components/management-empty-state";
import { ExpensesV4 } from "@/components/v4/expenses";
import { pageBrandV4 } from "@/server/brand-v4";
import { taipeiToday } from "@/server/money";
import { requireCurrentConsent } from "@/server/consent-gate";
import Link from "@/components/link";
import { redirect } from "next/navigation";
import { noPermHref } from "@/server/perms";
import { makeT } from "@/i18n";
import { Cell, RfTable } from "@/components/rf";
import { ErrorBanner, PageHeader, expenseCategoryKey, expenseStatusClass, expenseStatusKey } from "@/components/ui";
import { expenseFormOptions, listExpenses } from "@/server/expenses";
import { moneyLabel } from "@/server/format";
import { displaySampleName } from "@/server/sandbox-data";
import { getSession } from "@/server/session";
import { brandV3ReadForOrg } from "@/server/brand-v3";
import { correctionText } from "@/server/expense-correction-view";
import { expenseCorrectStaffCopy } from "@/i18n/lanes/brand-v3-expense-correct-staff";
import { readExpenseCorrections } from "@/server/statement-corrections";
import { ExpenseIncluded } from "@/components/v3/m/expenses/included";
import { readExpensesLeft } from "@/server/report-left-over";
import { EMPTY_ACTIONS, resolveEmptyCta } from "@/lib/empty-cta";
import { readSetupStep } from "@/server/onboarding-progress";

export const dynamic = "force-dynamic";

export default async function ExpensesPage({
  searchParams,
}: {
  searchParams: Promise<{ error?: string; property?: string; unit?: string; status?: string; filter?: string }>;
}) {
  await requireCurrentConsent(undefined, "page");
  const session = await getSession();
  const denied = noPermHref("/m/expenses", session.role);
  if (denied) redirect(denied);
  const t = makeT(session.locale);
  const params = await searchParams;
  const [rows, choices] = await Promise.all([
    listExpenses(session, { propertyId: params.property, unitId: params.unit, status: params.status }),
    expenseFormOptions(session),
  ]);
  // MGT-198-AC8m, 3.0 only: the row keeps the amount of the report, with the latest correction below it.
  const corrections = await brandV3ReadForOrg(session.orgId) ? await readExpenseCorrections(session, rows.map((row) => row.id)) : null;
  // MGT-228-AC9: what an issued report couldn't deduct of it, for staff who may read owner reports.
  const left = corrections ? await readExpensesLeft(session, rows.map((row) => row.id)) : null;
  const said = (row: typeof rows[number]) => corrections && correctionText({ amount: row.amount_minor, owner: row.bill_to === "owner", bill: Boolean(row.period_end), currency: row.currency }, corrections.get(row.id), session.locale);
  const corrected = (row: typeof rows[number]) => said(row)?.short;
  // In an issued report the amount is corrected, not edited: the same condition as on the expense's own page. An older report's expense can only be opened.
  const action = (row: typeof rows[number]) => {
    const text = said(row);
    if (row.status === "void") return t("i_expense_open");
    if (!text || text.reported === null || !["approved", "posted"].includes(row.status) || Number(row.amount_minor) <= 0) return t("i_edit");
    return text.older ? t("i_expense_open") : expenseCorrectStaffCopy(session.locale).correct;
  };
  const dash = "—";
  const newHref = params.property ? `/m/expenses/new?property=${encodeURIComponent(params.property)}` : "/m/expenses/new";
  // The same offer as 3.0's empty list (ManagementEmptyState), read only when there is nothing to list.
  const offer = async () => { const setup = await readSetupStep(session); return resolveEmptyCta({ page: "EXP", setup, can: key => setup.permissions.includes(key), pageAction: { ...EMPTY_ACTIONS.expense, href: newHref } }); };
  if (corrections && await pageBrandV4(session.orgId)) return <ExpensesV4 empty={rows.length || params.property || params.unit || params.status ? null : await offer()} session={session} rows={rows} choices={choices} filter={{ property: params.property, unit: params.unit, status: params.status }} panel={params.filter === "1"} newHref={newHref}
    left={left} said={corrected} reported={(row) => Boolean(corrections.get(row.id)?.reported.length)} action={action} today={taipeiToday()} error={params.error} />;
  const categoryLabel = (category: string) => {
    const key = expenseCategoryKey(category);
    return key ? t(key) : category;
  };
  return (
    <>
      <PageHeader
        title={t("i_nav_expenses")}
        actions={rows.length > 0 ?
          <Link className="btn pri" href={newHref} data-testid="new-expense">
            {t("i_expense_new")}
          </Link> : null
        }
      />
      <p className="small muted">{t("i_expense_hint")}</p>
      <ErrorBanner t={t} error={params.error} />
      <form className="card pad" method="get" data-testid="expense-filters" style={{ margin: "16px 0", maxWidth: 880 }}>
        <div className="row" style={{ gap: 12, alignItems: "end", flexWrap: "wrap" }}>
          <div className="fg" style={{ minWidth: 180 }}>
            <label className="f">{t("i_col_property")}</label>
            <select className="inp" name="property" data-testid="expense-filter-property" defaultValue={params.property ?? ""}>
              <option value="">{t("i_expense_all")}</option>
              {choices.properties.map((property) => (
                <option key={property.id} value={property.id}>
                  {property.name}
                </option>
              ))}
            </select>
          </div>
          <div className="fg" style={{ minWidth: 180 }}>
            <label className="f">{t("i_expense_unit")}</label>
            <select className="inp" name="unit" data-testid="expense-filter-unit" defaultValue={params.unit ?? ""}>
              <option value="">{t("i_expense_all")}</option>
              {choices.units.map((unit) => (
                <option key={unit.id} value={unit.id}>
                  {displaySampleName(unit.property_name)} · {displaySampleName(unit.label)}
                </option>
              ))}
            </select>
          </div>
          <div className="fg" style={{ minWidth: 160 }}>
            <label className="f">{t("i_status")}</label>
            <select className="inp" name="status" data-testid="expense-filter-status" defaultValue={params.status ?? ""}>
              <option value="">{t("i_expense_all")}</option>
              {["draft", "submitted", "approved", "rejected", "posted", "void"].map((status) => (
                <option key={status} value={status}>
                  {t(expenseStatusKey(status))}
                </option>
              ))}
            </select>
          </div>
          <button className="btn" type="submit" data-testid="expense-filter-apply">
            {t("i_filter_apply")}
          </button>
        </div>
      </form>
      <div className="card">
        {rows.length === 0 ? (
          <ManagementEmptyState session={session} page="EXP" actionHref={newHref} />
        ) : (
          <RfTable testId="expense-list">
            <thead>
              <tr>
                <th>{t("i_expense_date")}</th>
                <th>{t("i_col_property")}</th>
                <th>{t("i_expense_unit")}</th>
                <th>{t("i_category")}</th>
                <th>{t("i_expense_vendor")}</th>
                <th>{t("i_note")}</th>
                <th className="num">{t("i_amount_label")}</th>
                <th>{t("i_status")}</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.id} data-testid="expense-row" data-status={row.status} data-included={row.included ? "true" : "false"}>
                  <Cell>{row.incurred_on}</Cell>
                  <Cell label={t("i_col_property")}>{displaySampleName(row.property_name)}</Cell>
                  <Cell label={t("i_expense_unit")}>{row.unit_label ? displaySampleName(row.unit_label) : dash}</Cell>
                  <Cell label={t("i_category")}>{categoryLabel(row.category)}</Cell>
                  <Cell label={t("i_expense_vendor")}>{row.vendor_name || dash}</Cell>
                  <Cell label={t("i_note")}>
                    {row.description || dash}
                    {row.ticket_id && row.ticket_number ? (
                      <div className="small">
                        <Link href={`/m/tickets/${row.ticket_id}`} data-testid="expense-ticket">
                          {t("i_expense_ticket", { number: row.ticket_number })}
                        </Link>
                      </div>
                    ) : null}
                  </Cell>
                  <Cell label={t("i_amount_label")} className="num">
                    {moneyLabel(row.amount_minor, row.currency, session.locale)}
                    {corrected(row) ? <div className="small" data-testid="expense-correction">{corrected(row)}</div> : null}
                  </Cell>
                  <Cell label={t("i_status")}>
                    <span className={`chip ${expenseStatusClass(row.status)}`} data-testid="expense-status">
                      {t(expenseStatusKey(row.status))}
                    </span>
                    <div className="small" data-testid="expense-included">
                      <ExpenseIncluded id={row.id} date={row.incurred_on} left={left} reported={Boolean(corrections?.get(row.id)?.reported.length)} locale={session.locale}>
                        {row.included ? t("i_expense_included") : t("i_expense_excluded")}
                      </ExpenseIncluded>
                    </div>
                  </Cell>
                  <Cell action>
                    <Link className="btn sm" href={`/m/expenses/${row.id}`}>
                      {action(row)}
                    </Link>
                  </Cell>
                </tr>
              ))}
            </tbody>
          </RfTable>
        )}
      </div>
    </>
  );
}
