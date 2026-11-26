import React from "react";
import { ManagerStatusTag } from "./status-tag";

/** Domain-to-label adapter only; all approved tones/icons are resolved by status-tone. */
const statuses = {
  overdue: "逾期未繳", reported: "已回報・待確認", due_today: "待繳", partial: "部分已繳", paid: "已繳", future: "未到期", stopped: "已作廢",
  dispatch: "待派工", progress: "處理中", assigned: "已派工", done: "已完成", cancelled: "已取消",
} as const;
export function WideStatus({ status, children }: { status: keyof typeof statuses; children: React.ReactNode }) {
  return <ManagerStatusTag status={statuses[status]} fallback={<span className="v3-wide-status v3-wide-mute">{children}</span>}>{children}</ManagerStatusTag>;
}
