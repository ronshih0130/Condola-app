import React from "react";
import { ResponsiveList } from "../m/responsive-list";

/** §5 DataTable (data-components §7) through the one ResponsiveList entry: the table in a flush card when the list
 * has room (ResponsiveList's measured 960px content width, MGT-166-AC1), the card list otherwise. Header row white,
 * 500, sticky under the top bar; first and last cells 24px in, 8px between columns from 8 columns up (Round 28);
 * numbers right-aligned and tabular; one-line rows 52, two-line rows 64; hover only on pointer devices. On the card
 * list each column name is kept for screen readers only (clip-path: inset(50%)). No sorting, selection or column
 * picking (data-components §10). */
export type Column = { key: string; label: string; numeric?: boolean };
export type Row = { key: string; cells: Record<string, React.ReactNode>; sub?: React.ReactNode };
export type Total = { label: React.ReactNode; cells: Record<string, React.ReactNode> };

export function DataTable({ label, columns, rows, total, enabled = true, before, after, ...rest }: {
  label: string; columns: readonly Column[]; rows: readonly Row[]; total?: Total; enabled?: boolean;
  before?: React.ReactNode; after?: React.ReactNode; "data-testid"?: string;
}) {
  const [first, ...others] = columns;
  const dense = columns.length >= 8;
  const wide = <div className="v3-wide-only">
    <table className={`v3k-table${dense ? " v3k-table-dense" : ""}`} aria-label={label}>
      <thead><tr>{columns.map(column => <th key={column.key} scope="col" className={column.numeric ? "v3k-num" : undefined}>{column.label}</th>)}</tr></thead>
      <tbody>{rows.map(row => <tr key={row.key} className={row.sub ? "v3k-tr-2" : undefined}>
        <td>{row.cells[first.key]}{row.sub ? <span className="v3k-cell-sub">{row.sub}</span> : null}</td>
        {others.map(column => <td key={column.key} className={column.numeric ? "v3k-num" : undefined}>{row.cells[column.key]}</td>)}
      </tr>)}</tbody>
      {total ? <tfoot><tr><td>{total.label}</td>
        {others.map(column => <td key={column.key} className={column.numeric ? "v3k-num" : undefined}>{total.cells[column.key]}</td>)}</tr></tfoot> : null}
    </table>
  </div>;
  return <ResponsiveList as="section" className="v3k v3k-card v3k-card-flush" enabled={enabled} before={before} after={after} wide={wide}>
    <ul className="v3-narrow-only v3k-rows" aria-label={label} data-testid={rest["data-testid"]}>
      {rows.map(row => <ListRow key={row.key} title={row.cells[first.key]} sub={row.sub}>
        <span className="v3k-row-cells">{others.map(column => <span key={column.key} className="v3k-row-cell"><span className="v3k-sr">{column.label}</span>{row.cells[column.key]}</span>)}</span>
      </ListRow>)}
    </ul>
  </ResponsiveList>;
}

/** §5 清單列 (a row inside a card): one line ≥ 52, two lines ≥ 64; 12px block padding; 1px --c-divider between rows. */
export function ListRow({ title, sub, children }: { title: React.ReactNode; sub?: React.ReactNode; children?: React.ReactNode }) {
  return <li className={`v3k v3k-row${sub ? " v3k-row-2" : ""}`}>
    <span className="v3k-row-main"><span className="v3k-row-title">{title}</span>{sub ? <span className="v3k-cell-sub">{sub}</span> : null}</span>
    {children}
  </li>;
}

export function ListRows({ label, children }: { label?: string; children: React.ReactNode }) {
  return <ul className="v3k v3k-rows" aria-label={label}>{children}</ul>;
}
