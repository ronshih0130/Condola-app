import React from "react";
import type { OwnerPaymentRecord } from "../../../server/b062-owner-payments";
import { moneyLabel } from "../../../server/format";
const roles: Record<string, string> = { owner: "屋主", admin: "管理員", manager: "經理", accountant: "會計" };
export function PaymentRecords({ rows }: { rows: OwnerPaymentRecord[] | null }) {
  return <section className="v3-owner-home"><h1>款項紀錄</h1>
    {rows === null ? <p role="alert">目前無法載入，請再試一次。</p> : rows.length === 0 ? <p>尚無款項紀錄。</p> :
      rows.map((row, index) => {
        const month = row.confirmed_at.slice(0,7);
        const first = row.months[0], last = row.months[row.months.length-1];
        const period = first ? first === last ? Number(first.slice(5)) : Number(first.slice(5)) + "–" + Number(last.slice(5)) : "—";
        return <React.Fragment key={row.id}>
          {(index === 0 || rows[index-1].confirmed_at.slice(0,7) !== month) && <h2>{month.slice(0,4)} 年 {Number(month.slice(5))} 月</h2>}
          <div className="owner-task-card"><b>{row.property} {period} 月租金</b> {moneyLabel(row.amount_minor,row.currency,"zh-TW")}
            <p>{roles[row.actor_role ?? ""] ?? "—"}{row.actor_name ?? "—"}於 {row.confirmed_at} 確認收到</p></div>
        </React.Fragment>;
      })}
  </section>;
}
