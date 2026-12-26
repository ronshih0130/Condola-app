import { requireCurrentConsent } from "@/server/consent-gate";
import Link from "@/components/link";
import { makeT } from "@/i18n";
import { sameBillCopy } from "@/i18n/lanes/brand-v3-same-bill";
import { ExpenseForm } from "@/components/expense-form";
import { ExpenseFormV4 } from "@/components/v4/expense-form";
import { ExpenseFrameV4 } from "@/components/v4/expense-frame";
import { errorText } from "@/i18n/errors";
import { expenseSavesText } from "@/i18n/lanes/brand-v4-expense-new";
import { ErrorBanner, PageHeader, expenseCategoryKey } from "@/components/ui";
import { actionCreateExpense } from "@/server/auth-actions";
import { brandV3ReadForOrg } from "@/server/brand-v3";
import { pageBrandV4 } from "@/server/brand-v4";
import { EXPENSE_CATEGORIES, expenseFormOptions } from "@/server/expenses";
import { taipeiToday } from "@/server/money";
import { getSession } from "@/server/session";
import { actionSameTaipowerBill } from "@/server/taipower-action";

export const dynamic = "force-dynamic";

export default async function NewExpensePage({
  searchParams,
}: {
  searchParams: Promise<{ error?: string; property?: string; vendor?: string }>;
}) {
  await requireCurrentConsent(undefined, "page");
  const session = await getSession();
  const t = makeT(session.locale);
  const params = await searchParams;
  const choices = await expenseFormOptions(session);
  const propertyId = choices.properties.some((property) => property.id === params.property) ? params.property ?? "" : "";
  const categories = EXPENSE_CATEGORIES.map((value) => ({ value, label: t(expenseCategoryKey(value)) }));
  const v3 = await brandV3ReadForOrg(session.orgId), v4 = v3 && await pageBrandV4(session.orgId);
  const form = {
    action: actionCreateExpense,
    check: v3 ? { ask: actionSameTaipowerBill, leave: <Link className={v4 ? "b4-btn pri" : "btn pri"} href="/m/expenses" data-testid="same-bill-leave">{sameBillCopy(session.locale).leave}</Link> } : undefined,
    properties: choices.properties,
    units: choices.units.map((unit) => ({ id: unit.id, propertyId: unit.property_id, label: unit.label })),
    vendors: choices.vendors,
    categories,
    lockFinancial: false,
    locale: session.locale,
    submitLabel: t("i_expense_new"),
    defaults: {
      propertyId,
      unitId: "",
      category: "repair",
      amount: "",
      incurredOn: taipeiToday(),
      // Several have this name: the choice stands below it.
      vendorName: choices.vendors.find((vendor) => vendor.id === params.vendor)?.name ?? "",
      note: "",
    },
  };
  if (v4) return <ExpenseFrameV4 backHref="/m/expenses" back={t("i_nav_expenses")} title={t("i_expense_new")} testId="expense-new-v4">
    {params.error ? <p className="b4-note danger" role="alert" data-testid="error-banner">{errorText(t, params.error)}</p> : null}
    <ExpenseFormV4 {...form} says={expenseSavesText(session.locale)} />
  </ExpenseFrameV4>;
  return (
    <>
      <PageHeader title={t("i_expense_new")} crumb={<Link href="/m/expenses">{t("i_nav_expenses")}</Link>} />
      <ErrorBanner t={t} error={params.error} />
      <ExpenseForm {...form} />
    </>
  );
}
