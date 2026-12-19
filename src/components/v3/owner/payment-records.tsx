import React from "react";
import type { OwnerPaymentRecord } from "../../../server/b062-owner-payments";
import { moneyLabel } from "../../../server/format";
import { makeT, type Locale } from "../../../i18n";
import { ownerPaymentCopy, ownerPaymentMonth } from "../../../i18n/lanes/brand-v3-owner-payment";
const roles: Record<string, string> = { owner: "i_role_owner", admin: "i_role_admin", manager: "i_role_manager", accountant: "i_role_accountant" };
export function PaymentRecords({ rows, locale = "zh-TW" }: { rows: OwnerPaymentRecord[] | null; locale?: Locale }) {
  const copy = ownerPaymentCopy(locale);
  const t = makeT(locale);
  return <section className="v3-owner-home"><h1>{copy.records}</h1>
    {rows === null ? <p role="alert">{copy.readFailed}</p> : rows.length === 0 ? <p>{copy.empty}</p> :
      rows.map((row, index) => {
        const month = row.confirmed_at.slice(0,7);
        const first = row.months[0], last = row.months[row.months.length-1];
        const period = first ? first === last ? ownerPaymentMonth(Number(first.slice(5)), locale) : ownerPaymentMonth(Number(first.slice(5)), locale) + "–" + ownerPaymentMonth(Number(last.slice(5)), locale) : "—";
        return <React.Fragment key={row.id}>
          {(index === 0 || rows[index-1].confirmed_at.slice(0,7) !== month) && <h2>{locale === "en" ? ownerPaymentMonth(Number(month.slice(5)), locale) + " " + month.slice(0,4) : month.slice(0,4) + " 年 " + Number(month.slice(5)) + " 月"}</h2>}
          <div className="owner-task-card"><b>{copy.row(row.property, period, moneyLabel(row.amount_minor, row.currency, locale))}</b>
            <p>{copy.attribution(roles[row.actor_role ?? ""] ? t(roles[row.actor_role ?? ""]) : "—", row.actor_name ?? "—", row.confirmed_at)}</p></div>
        </React.Fragment>;
      })}
  </section>;
}
