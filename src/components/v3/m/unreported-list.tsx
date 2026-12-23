import React from "react";
import { makeT, type Locale } from "@/i18n";
import { monthName } from "@/i18n/lanes/brand-v3-late-payment";
import { renewalV3Copy } from "@/i18n/lanes/brand-v3-renewal";
import { unreportedCopy } from "@/i18n/lanes/brand-v3-unreported";
import { displaySampleName } from "@/sample-name";
import { signedMoney } from "@/server/statement-format";
import type { UnreportedItem } from "@/server/unreported-items";
import { Cell, RfTable } from "../../rf";
import { expenseCategoryKey } from "../../ui";
import { CountUnreported } from "./count-unreported";

/** MGT-200-AC8: each item with its own button. Without `canChoose` (stmt.generate) the list is for reading only. */
export function UnreportedList({ items, locale, canChoose, action }: {
  items: UnreportedItem[]; locale: Locale; canChoose: boolean; action: React.ComponentProps<typeof CountUnreported>["action"];
}) {
  const t = makeT(locale), copy = unreportedCopy(locale), retry = renewalV3Copy(locale);
  return (
    <div className="card">
      <RfTable testId="unreported-list">
        <thead>
          <tr>
            <th>{t("s_f14abad")}</th>
            <th>{t("i_col_property")}</th>
            <th>{t("i_expense_unit")}</th>
            <th>{t("i_owner")}</th>
            <th>{t("i_description")}</th>
            <th className="num">{t("i_amount_label")}</th>
            {canChoose && <th />}
          </tr>
        </thead>
        <tbody>
          {items.map((item) => {
            const amount = signedMoney(BigInt(item.amount), item.currency, locale, true);
            const owners = item.owners.map(displaySampleName).join(locale === "en" ? ", " : "、");
              const month = monthName(locale, item.month, item.month.slice(0, 4) !== item.day.slice(0, 4));
            const category = item.category ? expenseCategoryKey(item.category) : null;
            const what = item.kind === "payment" ? t("i_audit_rec_payment") : item.text || (category ? t(category) : item.category);
            return (
              <tr key={item.id} data-testid="unreported-row" data-kind={item.kind}>
                <Cell>{item.day}</Cell>
                <Cell label={t("i_col_property")}>{displaySampleName(item.property)}</Cell>
                <Cell label={t("i_expense_unit")}>{item.unit ? displaySampleName(item.unit) : "—"}</Cell>
                <Cell label={t("i_owner")}>{owners}</Cell>
                <Cell label={t("i_description")}>{what}</Cell>
                <Cell label={t("i_amount_label")} className="num">{amount}</Cell>
                {canChoose && <Cell action>
                  <CountUnreported item={{ kind: item.kind, id: item.id, month: item.month }} label={copy.count.replace("{month}", month)}
                    text={copy.confirm.replace("{month}", month).replace("{amount}", () => amount).replace("{owner}", () => owners)}
                    cancel={t("i_cancel")} stale={retry.stale} failed={retry.saveFailed} action={action} />
                </Cell>}
              </tr>
            );
          })}
        </tbody>
      </RfTable>
    </div>
  );
}
