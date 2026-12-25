import { notFound, redirect } from "next/navigation";
import Link from "@/components/link";
import { PageHeader } from "@/components/ui";
import { CorrectForm } from "@/components/v3/m/expenses/correct-form";
import { ExpenseFrameV4 } from "@/components/v4/expense-frame";
import { makeT } from "@/i18n";
import { expenseCorrectStaffCopy } from "@/i18n/lanes/brand-v3-expense-correct-staff";
import { fill, taipowerCopy } from "@/i18n/lanes/brand-v3-taipower";
import { brandV3EnabledForOrg } from "@/server/brand-v3";
import { pageBrandV4 } from "@/server/brand-v4";
import { requireCurrentConsent } from "@/server/consent-gate";
import { actionCorrectExpense } from "@/server/expense-correction-action";
import { majorInput } from "@/server/expenses";
import { displaySampleName } from "@/server/sandbox-data";
import { getSession } from "@/server/session";
import { unpaidBillFor } from "@/server/statement-corrections";

export const dynamic = "force-dynamic";

/** MGT-198-AC8e, 3.0 only: 更正 on a registration whose Taipower bill was left to the owner. It has no expense yet. */
export default async function CorrectBillPage({ searchParams }: { searchParams: Promise<{ run?: string }> }) {
  await requireCurrentConsent(undefined, "page");
  const session = await getSession();
  if (!await brandV3EnabledForOrg(session.orgId)) notFound();
  const { run = "" } = await searchParams, bill = await unpaidBillFor(session, run);
  if (!bill) redirect("/m/rent/utilities");
  if (bill.older.length) redirect(`/m/rent/utilities?run=${encodeURIComponent(run)}`);
  const t = makeT(session.locale), c = expenseCorrectStaffCopy(session.locale), tc = taipowerCopy(session.locale);
  const back = `/m/rent/utilities?run=${encodeURIComponent(run)}`, place = `${displaySampleName(bill.property)} · ${displaySampleName(bill.unit)} · ${fill(tc.period, { from: bill.from, to: bill.to })}`;
  const v4 = await pageBrandV4(session.orgId);
  const form = <CorrectForm v4={v4} copy={c} calculate={session.locale === "en" ? c.calculate : t("i_utility_preview")} edit={c.edit} now={null} initial={{ amount: bill.amount === null ? "" : majorInput(bill.amount), billTo: "manager" }}
    expenseId="" runId={run} bill action={actionCorrectExpense}
    choices={[{ value: "owner", label: tc.company, effect: tc.companyEffect }, { value: "manager", label: tc.owner, effect: tc.ownerEffect }]} />;
  if (v4) return <ExpenseFrameV4 backHref={back} back={tc.bill} title={c.title} testId="expense-correct-v4"><p className="b4-m">{place}</p>{form}</ExpenseFrameV4>;
  return <>
    <link rel="stylesheet" href="/brand/v3/taipower.css" />
    <PageHeader title={c.title} crumb={<Link href={back}>{tc.bill}</Link>} />
    <p>{place}</p>
    {form}
  </>;
}
