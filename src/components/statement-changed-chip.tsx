import React from "react";
import type { T } from "@/i18n";
import zh from "@/i18n/zh-TW.json";
import { ManagerStatusTag } from "@/components/v3/m/status-tag";

/** MGT-27 / R1-STMT and R1-STMT-ONE use the admitted version, even without ledger history. */
export function StatementChangedChip({ row, t }: { row: { status?: string; versionNo?: number }; t: T }) {
  const changed = row.status === "issued" && (row.versionNo ?? 0) > 1;
  if (!changed) return null;
  const label = t("i_stmt_changed");
  // R1-STMT uses info for this unlisted status. English carries the approved zh-TW label.
  const chip = <span className="chip info" lang="zh-TW">{label}</span>;
  return (
    <>
      {" "}
      <ManagerStatusTag status={zh.i_stmt_changed} fallback={chip}>{label}</ManagerStatusTag>
    </>
  );
}
