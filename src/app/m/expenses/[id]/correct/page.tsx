import { notFound, redirect } from "next/navigation";
import Link from "@/components/link";
import { PageHeader, expenseCategoryKey } from "@/components/ui";
import { CorrectForm } from "@/components/v3/m/expenses/correct-form";
import { ExpenseFrameV4 } from "@/components/v4/expense-frame";
import { makeT } from "@/i18n";
import { expenseCorrectStaffCopy } from "@/i18n/lanes/brand-v3-expense-correct-staff";
import { fill, taipowerCopy } from "@/i18n/lanes/brand-v3-taipower";
import { brandV3EnabledForOrg } from "@/server/brand-v3";
import { pageBrandV4 } from "@/server/brand-v4";
import { requireCurrentConsent } from "@/server/consent-gate";
import { actionCorrectExpense } from "@/server/expense-correction-action";
import { getExpense, majorInput } from "@/server/expenses";
import { moneyLabel } from "@/server/format";
import { displaySampleName } from "@/server/sandbox-data";
import { getSession } from "@/server/session";
import { readExpenseCorrections } from "@/server/statement-corrections";

export const dynamic = "force-dynamic";

/** MGT-198-AC8f, 3.0 only: 更正 for an expense on an issued owner report. */
export default async function CorrectExpensePage({ params }: { params: Promise<{ id: string }> }) {
  await requireCurrentConsent(undefined, "page");
  const session = await getSession();
  if (!await brandV3EnabledForOrg(session.orgId)) notFound();
  const { id } = await params, row = await getExpense(session, id);
  if (!row) notFound();
  const overview = (await readExpenseCorrections(session, [row.id])).get(row.id);
  if (!overview?.reported.length || overview.older.length || !["approved", "posted"].includes(row.status) || Number(row.amount_minor) <= 0) redirect(`/m/expenses/${row.id}`);
  const t = makeT(session.locale), c = expenseCorrectStaffCopy(session.locale), tc = taipowerCopy(session.locale), bill = Boolean(row.period_end);
  const last = overview.steps[overview.steps.length - 1], owner = last ? last.nowOwner : row.bill_to === "owner";
  // The owner pays this bill now, so the last amount the company paid is what the field starts with.
  const amount = bill && last && !owner ? overview.steps.filter(step => step.now !== "0").pop()?.now ?? row.amount_minor : last?.now ?? row.amount_minor;
  const name = row.description?.trim() || (expenseCategoryKey(row.category) ? t(expenseCategoryKey(row.category)) : row.category);
  const place = `${displaySampleName(row.property_name)}${row.unit_label ? ` · ${displaySampleName(row.unit_label)}` : ""} · ${bill && row.period_start ? fill(tc.period, { from: row.period_start, to: row.period_end! }) : row.incurred_on}`;
  const v4 = await pageBrandV4(session.orgId);
  const form = <CorrectForm v4={v4} copy={c} calculate={session.locale === "en" ? c.calculate : t("i_utility_preview")} edit={c.edit} now={fill(c.now, { amount: moneyLabel(last?.now ?? row.amount_minor, row.currency, session.locale) })}
    initial={{ amount: majorInput(amount), billTo: owner ? "owner" : "manager" }} expenseId={row.id} bill={bill} action={actionCorrectExpense}
    choices={bill ? [{ value: "owner", label: tc.company, effect: tc.companyEffect }, { value: "manager", label: tc.owner, effect: tc.ownerEffect }]
      : [{ value: "owner", label: t("i_bearer_owner") }, { value: "manager", label: t("i_bearer_manager") }]} />;
  if (v4) return <ExpenseFrameV4 backHref={`/m/expenses/${row.id}`} back={name} title={c.title} testId="expense-correct-v4"><p className="b4-m">{place}</p>{form}</ExpenseFrameV4>;
  return <>
    <link rel="stylesheet" href="/brand/v3/taipower.css" />
    <PageHeader title={c.title} crumb={<Link href={`/m/expenses/${row.id}`}>{name}</Link>} />
    <p>{place}</p>
    {form}
  </>;
}
