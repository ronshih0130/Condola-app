import Link from "@/components/link";
import type { Locale, T } from "@/i18n";
import { lateMoneyText } from "@/i18n/lanes/brand-v3-late-payment";
import { bookedCostLine } from "@/lib/repair-cost-words";
import { COST_BEARER_KEY } from "@/lib/repair-labels";
import { moneyLabel } from "@/server/format";
import { bookedAs } from "@/server/repair-cost-rules";

export type BookedRepairCost = {
  payer: string;
  cost: string | null;
  expense: { id: string; status: string; billTo: string; amount: string; day: string; month: string | null; start: string | null };
};

/** MGT-218-AC5: a booked cost on the repair, as text. `canOpen`: may open the expense, and so void it. A page with another look passes its classes. */
export function RepairCostBooked({ booked: { payer, cost, expense }, canOpen, currency, t, locale, look = { note: "small", label: "f" } }: {
  booked: BookedRepairCost; canOpen: boolean; currency: string; t: T; locale: Locale; look?: { box?: string; note: string; label: string; link?: string };
}) {
  const as = bookedAs({ payer, cost }, expense), money = (minor: string | number) => moneyLabel(minor, currency, locale);
  return (
    <div className={look.box} data-testid="repair-cost-booked">
      <p>{as ? bookedCostLine(t, as, money(expense.amount)) : t("i_repair_expense_linked")}</p>
      {expense.billTo === "owner" && expense.month
        ? <p className={look.note} data-testid="repair-cost-month">{lateMoneyText(locale, "saved", { day: expense.day, month: expense.month.slice(0, 7), start: expense.start, item: "expense" })}</p> : null}
      {as === "tenant" ? <p className={look.note}>{t("i_cost_tenant_note")}</p> : null}
      {as === "split" ? <p className={look.note}>{t("i_cost_rest", { amount: money(Number(cost) - Number(expense.amount)) })}</p> : null}
      <p><span className={look.label}>{t("i_repair_final")}</span> <span data-testid="repair-final">{cost === null ? "—" : money(cost)}</span></p>
      <p><span className={look.label}>{t("i_repair_bearer")}</span> <span data-testid="repair-bearer">{t(COST_BEARER_KEY[payer])}</span></p>
      {canOpen ? <>
        <p className={look.note}>{t("i_cost_change")}</p>
        <p><Link className={look.link} href={`/m/expenses/${expense.id}`} data-testid="repair-expense-view">{t("i_repair_saved_view")}</Link></p>
      </> : null}
    </div>
  );
}
