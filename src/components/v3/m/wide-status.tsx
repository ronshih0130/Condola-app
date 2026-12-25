import type { StatusViewerRole } from "../status-tone";
import React from "react";
import { ManagerStatusTag } from "./status-tag";

/** Domain-to-label adapter only; all approved tones/icons are resolved by status-tone. */
const statuses = {
  overdue: "逾期未繳", reported: "已回報・待確認", due_today: "待繳", partial: "部分已繳", paid: "已繳", settled: "已用押金扣抵", future: "未到期",
  dispatch: "待派工", progress: "處理中", assigned: "已派工", done: "已完成", cancelled: "已取消",
} as const;
export function WideStatus({ status, children, viewerRole }: { viewerRole?: StatusViewerRole; status: keyof typeof statuses; children: React.ReactNode }) {
  return <ManagerStatusTag status={statuses[status]} viewerRole={viewerRole}>{children}</ManagerStatusTag>;
}
