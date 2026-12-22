import type { StatusViewerRole } from "../../status-tone";
import React from "react";
import { makeT } from "../../../../i18n";
import Link from "@/components/link";
import { LinkedRows } from "@/components/row-links";
import { moneyPageCopy } from "../../../../i18n/lanes/brand-v3-money";
import { wideListCopy as c } from "../../../../i18n/lanes/brand-v3-wide-lists";
import { ticketRelayCopy } from "../../../../i18n/lanes/brand-v3-ticket-relay";
import { repairsOpsCopy } from "../../../../i18n/lanes/brand-v3-repairs-ops";
import type { RepairListResult } from "../../../../server/b057-repairs";
import { displaySampleName } from "../../../../server/sandbox-data";
import { listDate } from "../wide-list-format";
import { WideStatus } from "../wide-status";
import { repairAction, repairChip, repairsHref, type RepairsParams } from "./ops";

export function repairColumns(manager: boolean) { return c.repairs.filter(label => manager || label !== c.repairs[4]); }
export function WideRepairsTable({ data, params, empty, viewerRole = "manager" }: { viewerRole?: StatusViewerRole; data: Extract<RepairListResult, { state: "ready" }>; params: RepairsParams; empty?: React.ReactNode }) {
  data = { ...data, rows: data.wideRows ?? data.rows };
  const copy = repairsOpsCopy("zh-TW");
  return <div className="v3-wide-only">
    {data.filterCounts && <form className="v3-wide-filters" action="/m/tickets" method="get" aria-label={c.repairs[5]}>
      {(["all", "dispatch", "progress", "cancelled"] as const).map(filter => {
        const selected = filter === "all" ? data.filter === "default" : data.filter === filter;
        return <button key={filter} type="submit" name="filter" value={selected || filter === "all" ? "" : filter} aria-pressed={selected}>
          {filter === "all" ? moneyPageCopy("zh-TW").all : copy[filter]} {data.filterCounts![filter]}</button>;
      })}
    </form>}
    {data.rows.length === 0 ? empty : <table className="v3-wide-table" aria-label={makeT("zh-TW")("i_repair_page")} data-testid="repair-wide"><thead><tr>
    {repairColumns(data.canDispatch).map((label, i) => <th key={i} scope="col" className={i === 1 || i === 2 ? "v3-wide-number" : undefined}>{label || <span className="sr-only">{copy.view}</span>}</th>)}
  </tr></thead><LinkedRows>{data.rows.map(row => {
    const assigned = row.status === "assigned" && !row.jobDeclined;
    const action = repairAction(row, data.canDispatch, "zh-TW");
    const href = repairsHref({ filter: params.filter, panel: action.panel, ticket: row.id });
    return <tr key={row.id} data-clickable="">
      <td><span className="v3-wide-row-link"><strong>{displaySampleName(row.place)}</strong><small>{row.title}</small></span></td>
      <td className="v3-wide-number">{listDate(row.reportedDate, row.today)}</td>
      <td className="v3-wide-number">{row.bucket === "done" || row.bucket === "cancelled" || row.waitingDays == null ? "—" : c.days.replace("{n}", String(row.waitingDays))}</td>
      <td>{row.jobDeclined ? ticketRelayCopy("zh-TW").why.blocked_declined : row.handler ? displaySampleName(row.handler) : "—"}</td>
      {data.canDispatch && <td className="v3-wide-source">{row.ownerApproval ? c.approval[row.ownerApproval] : "—"}</td>}
      <td><WideStatus viewerRole={viewerRole} status={assigned ? "assigned" : row.bucket}>{assigned ? copy.assigned : repairChip(row, "zh-TW")}</WideStatus></td>
      <td className="v3-wide-action"><Link data-row-link="" aria-label={`${action.label} ${displaySampleName(row.place)} ${row.title}`} data-focus-key={`${row.id}:${action.panel}`} className={`btn ${row.bucket === "dispatch" && data.canDispatch ? "v3-ops-action" : "txt"}`} href={href} scroll={false}>{action.label}</Link></td>
    </tr>;
  })}</LinkedRows></table>}</div>;
}
