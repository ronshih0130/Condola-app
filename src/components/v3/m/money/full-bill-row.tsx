"use client";

import React, { useId, useRef, useState } from "react";

/**
 * R36-BILL-FULL / -390: one lease's row and its breakdown, opened in place under the row (Design Session 2026-12-06:
 * in-row at 1280 too) and closed by 「收起」. Every number and sentence is rendered on the server; this only toggles.
 */
export function FullBillRowGroup({ leaseId, state, place, cells, breakdown, colSpan, collapse }: {
  leaseId: string; state: string; place: React.ReactNode; cells: React.ReactNode; breakdown: React.ReactNode | null;
  colSpan: number; collapse: string;
}) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const opener = useRef<HTMLButtonElement>(null);
  return <tbody data-testid="bills-lease" data-lease={leaseId}>
    <tr data-testid="bills-row" data-state={state} data-open={open ? "true" : "false"}>
      <td>{breakdown
        ? <button ref={opener} type="button" className="v3-j32-open" aria-expanded={open} aria-controls={id} onClick={() => setOpen(v => !v)}>{place}</button>
        : place}</td>
      {cells}
    </tr>
    {breakdown ? <tr className="v3-j32-breakdown-row" id={id} hidden={!open}><td colSpan={colSpan}>
      <div className="v3-j32-breakdown" data-testid="bills-breakdown">{breakdown}
        <button type="button" className="btn o" data-testid="bills-collapse" onClick={() => { setOpen(false); opener.current?.focus(); }}>{collapse}</button></div>
    </td></tr> : null}
  </tbody>;
}
