import React, { Fragment } from "react";
import type { Locale } from "../../../../i18n";
import { brandV3ImportGridCopy, fillImportGrid } from "../../../../i18n/lanes/brand-v3-import-grid";
import { cellKey, rowStanding, type GridAt, type GridMapping, type GridReview, type GridRow, type GridYellow } from "../../../../lib/b058-import-grid";
import { IMPORT_FIELDS, type ImportField, type ImportIssue } from "../../../../server/owner-import";
import { EmptyIllustration } from "../../../empty-illustration";

/**
 * B-058 / DO-2 import grid presentation (no hooks; the client container owns state). States follow the approved
 * mockup (hub 69248d3, daily-ops-1112 `imp-*`): imp-upload, imp-loading, imp-grid / -all / -hover / -col, imp-done,
 * imp-error and imp-phone. imp-perm is the page's existing no-permission line. Look: Brand 3.0 tokens
 * (public/brand/v3/import-grid.css).
 */
export const IMPORT_DONE_HREF = "/m/leases";

type Copy = ReturnType<typeof brandV3ImportGridCopy>;

export function ImportSteps({ locale, at }: { locale: Locale; at: 1 | 2 | 3 | 4 }) {
  const c = brandV3ImportGridCopy(locale);
  const steps = [c.step1, c.step2, c.step3, c.step4];
  return <ol className="v3-imp-steps" data-testid="imp-steps">
    {steps.map((label, index) => <li key={label} aria-current={index + 1 === at ? "step" : undefined}>{label}</li>)}
  </ol>;
}

/** The server render and hydration: no viewport yet, so nothing of the grid or upload is mounted (AC17). */
export function ImportGateSkeleton() {
  return <section className="v3-imp" aria-busy="true" data-testid="imp-skeleton">
    <div className="v3-imp-card" aria-hidden="true"><span className="v3-imp-skeleton title" /><span className="v3-imp-skeleton" /><span className="v3-imp-skeleton" /></div>
  </section>;
}

/** imp-phone (MGT-117-AC17, AC3): the short notice and the optional secondary 「複製連結」. No primary, no grid, no SMS. */
export function ImportPhoneNotice({ locale, onCopy }: { locale: Locale; onCopy?: () => void }) {
  const c = brandV3ImportGridCopy(locale);
  return <section className="v3-imp" data-testid="imp-phone">
    <div className="v3-imp-state"><EmptyIllustration name="doc" /><h2>{c.phoneTitle}</h2><p>{c.phoneBody}</p>
      <button className="btn link" type="button" data-testid="imp-copy-link" onClick={onCopy}>{c.copyLink}</button></div>
  </section>;
}

function Privacy({ c }: { c: Copy }) {
  return <p className="v3-imp-note" role="note" data-testid="imp-privacy">{c.privacy}</p>;
}

export type FilePickerProps = { inputId: string; accept: string; onFile: (file: File) => void };
export function FileInput({ inputId, accept, onFile }: FilePickerProps) {
  return <input id={inputId} className="v3-imp-file" type="file" accept={accept} data-testid="imp-file"
    onChange={event => { const file = event.target.files?.[0]; event.target.value = ""; if (file) onFile(file); }} />;
}

/** imp-upload (AC1, AC2, AC13). */
export function ImportUploadView({ locale, picker, onTemplate, onDropFile }: {
  locale: Locale; picker: FilePickerProps; onTemplate?: () => void; onDropFile?: (file: File) => void;
}) {
  const c = brandV3ImportGridCopy(locale);
  return <section className="v3-imp" data-testid="imp-upload">
    <ImportSteps locale={locale} at={1} />
    <Privacy c={c} />
    <div className="v3-imp-drop" data-testid="imp-drop"
      onDragOver={event => event.preventDefault()}
      onDrop={event => { event.preventDefault(); const file = event.dataTransfer?.files?.[0]; if (file) onDropFile?.(file); }}>
      <b>{c.dropTitle}</b><span>{c.dropSub}</span>
      <FileInput {...picker} />
      <label className="btn pri" htmlFor={picker.inputId} data-testid="imp-choose">{c.choose}</label>
    </div>
    <p><button className="btn link" type="button" data-testid="imp-template" onClick={onTemplate}>{c.template}</button></p>
  </section>;
}

/** imp-loading (AC11). */
export function ImportLoadingView({ locale, fileName }: { locale: Locale; fileName: string }) {
  const c = brandV3ImportGridCopy(locale);
  return <section className="v3-imp" aria-busy="true" data-testid="imp-loading">
    <ImportSteps locale={locale} at={2} />
    <div className="v3-imp-card"><p className="v3-imp-loading" role="status"><span className="v3-imp-spinner" aria-hidden="true" />{c.loading}</p>
      <p className="v3-imp-sub">{fileName}</p></div>
  </section>;
}

/** imp-error (AC11): the chosen file is kept; 「再試一次」 re-reads it, 「換一個檔案」 picks another. */
export function ImportErrorView({ locale, fileName, notice, picker, onRetry }: {
  locale: Locale; fileName: string; notice?: string; picker: FilePickerProps; onRetry?: () => void;
}) {
  const c = brandV3ImportGridCopy(locale);
  return <section className="v3-imp" data-testid="imp-error">
    <ImportSteps locale={locale} at={1} />
    <p className="v3-imp-alert bad" role="alert">{c.failed}{notice ? <><br />{notice}</> : null}</p>
    <div className="v3-imp-drop">
      <b data-testid="imp-kept-file">{fileName}</b><span>{c.failedKept}</span>
      <div className="v3-imp-actions">
        <button className="btn pri" type="button" data-testid="imp-retry" onClick={onRetry}>{c.retry}</button>
        <FileInput {...picker} />
        <label className="btn" htmlFor={picker.inputId}>{c.another}</label>
      </div>
    </div>
  </section>;
}

/** imp-done (AC14). */
export function ImportDoneView({ locale, imported, skipped, notice, notes = [], onDownload, depositLink }: { locale: Locale; imported: number; skipped: number; notice?: string; notes?: string[]; onDownload?: () => void; depositLink?: React.ReactNode }) {
  const c = brandV3ImportGridCopy(locale);
  return <section className="v3-imp" data-testid="imp-done">
    <ImportSteps locale={locale} at={4} />
    <p className="v3-imp-alert" role="status" data-testid="imp-done-line">{fillImportGrid(c.done, { x: imported, y: skipped })}</p>
    {notice ? <p className="v3-imp-alert" data-testid="imp-notice">{notice}</p> : null}
    {notes.map(note => <p className="v3-imp-alert" key={note} data-testid="imp-lease-note">{note}</p>)}
    <div className="v3-imp-actions">
      {skipped > 0 ? <button className="btn" type="button" data-testid="imp-done-download" onClick={onDownload}>{c.downloadSkipped}</button> : null}
      {depositLink}
      <a className="btn pri" href={IMPORT_DONE_HREF} data-testid="imp-finish">{c.finish}</a>
    </div>
  </section>;
}

export type GridViewMode = "fix" | "all";
export type ColumnDialog = { kind: "map"; col: number; field: ImportField | null } | { kind: "dates"; col: number };
export type GridViewProps = {
  locale: Locale;
  headers: string[];
  mapping: GridMapping;
  pending: boolean[];
  ignored: number[];
  rows: GridRow[];
  reviewed: GridReview;
  mode: GridViewMode;
  counts: { total: number; needsWork: number; importable: number; skipped: number };
  canConfirm: boolean;
  /** The focused cell, by the row's stable index (never its position in the filtered list). */
  focus: GridAt | null;
  /** The flagged cell under the pointer (AC6 hover); the focused cell otherwise. */
  peek?: GridAt | null;
  draft: string;
  dialog: ColumnDialog | null;
  notices: string[];
  /** What happens to the deposits and the first rent of the leases (MGT-186-AC8, MGT-185a-AC5). */
  notes?: string[];
  fieldName: (field: ImportField) => string;
  reason: (issue: ImportIssue) => string;
  on?: {
    mode?: (mode: GridViewMode) => void;
    header?: (col: number) => void;
    map?: (col: number, field: ImportField | null) => void;
    dialogApply?: () => void;
    dialogCancel?: () => void;
    dialogKey?: (event: React.KeyboardEvent<HTMLElement>) => void;
    focus?: (at: GridAt) => void;
    peek?: (at: GridAt) => void;
    draft?: (value: string) => void;
    commit?: (event: React.FocusEvent<HTMLInputElement>, at: GridAt) => void;
    key?: (event: React.KeyboardEvent<HTMLInputElement>, at: GridAt) => void;
    panelKey?: (event: React.KeyboardEvent<HTMLElement>, at: GridAt) => void;
    panelBlur?: (event: React.FocusEvent<HTMLElement>, at: GridAt) => void;
    suggest?: (row: GridRow, col: number, yellow: GridYellow) => void;
    download?: () => void;
    confirm?: () => void;
  };
};

/** Whether the column header offers an AC15 fix: a pending header guess, or yellow dates in the column. */
export function columnFix(col: number, pending: boolean[], mapping: GridMapping, rows: GridRow[], reviewed: GridReview): ColumnDialog | null {
  if (pending[col] && mapping[col]) return { kind: "map", col, field: mapping[col] };
  if (rows.some(row => row.cells[col]?.yellow?.kind === "date" && !reviewed[cellKey(row.index, col)])) return { kind: "dates", col };
  return null;
}

const LEGEND_ID = "v3-imp-legend";

/** imp-grid / -all / -hover / -col (AC4…AC9, AC15, AC16). */
export function ImportGridView(props: GridViewProps) {
  const { locale, headers, mapping, pending, ignored, rows, reviewed, mode, counts, focus, draft, dialog, on } = props;
  const c = brandV3ImportGridCopy(locale);
  const shown = mode === "fix" ? rows.filter(row => rowStanding(row, reviewed).needsWork || row.notices.length > 0) : rows;
  const flags = (row: GridRow | undefined, col: number) => {
    const cell = row?.cells[col];
    const yellow = row && cell?.yellow && !reviewed[cellKey(row.index, col)] ? cell.yellow : null;
    const red = !yellow && cell?.red.length ? cell.red : null;
    return { yellow, red };
  };
  // AC6 (mockup imp-grid-hover): the reason and 「套用建議：{內容}」 for the hovered or focused flagged cell, shown above
  // the table so the scrolling grid never clips it.
  const at = props.peek ?? focus;
  const activeRow = at ? shown.find(row => row.index === at.index) : undefined;
  const activeFlags = at ? flags(activeRow, at.col) : { yellow: null, red: null };
  const active = at && activeRow && (activeFlags.yellow || activeFlags.red) ? { row: activeRow, col: at.col, ...activeFlags } : null;
  return <section className="v3-imp" data-testid="imp-grid" data-mode={mode}>
    <ImportSteps locale={locale} at={3} />
    <Privacy c={c} />
    <p className="v3-imp-help" data-testid="imp-no-write">{c.noWrite}</p>
    {props.notices.map(notice => <p className="v3-imp-alert bad" role="alert" key={notice} data-testid="imp-notice">{notice}</p>)}
    {props.notes?.map(note => <p className="v3-imp-alert" key={note} data-testid="imp-lease-note">{note}</p>)}
    <div className="v3-imp-toolbar">
      <div className="v3-imp-seg" role="group" aria-label={c.viewAria}>
        <button type="button" aria-pressed={mode === "fix"} data-testid="imp-view-fix" onClick={() => on?.mode?.("fix")}>{fillImportGrid(c.fix, { n: counts.needsWork })}</button>
        <button type="button" aria-pressed={mode === "all"} data-testid="imp-view-all" onClick={() => on?.mode?.("all")}>{fillImportGrid(c.all, { n: counts.total })}</button>
      </div>
      <p className="v3-imp-legend" id={LEGEND_ID} data-testid="imp-legend">{c.legend}</p>
    </div>
    {dialog ? <div className="v3-imp-dialog" role="dialog" aria-label={c.colAria} aria-describedby="v3-imp-col-question" data-testid="imp-col-dialog"
      onKeyDown={event => on?.dialogKey?.(event)}>
      <p id="v3-imp-col-question">{dialog.kind === "dates" ? c.colDates : fillImportGrid(c.colMap, { f: dialog.field ? props.fieldName(dialog.field) : c.noImport })}</p>
      <div className="v3-imp-actions">
        <button className="btn pri" type="button" data-testid="imp-col-apply" onClick={on?.dialogApply}>{c.apply}</button>
        <button className="btn" type="button" data-testid="imp-col-cancel" onClick={on?.dialogCancel}>{c.cancel}</button>
      </div>
    </div> : null}
    {active ? <div className="v3-imp-dialog" role="group" aria-label={c.cellAria} data-testid="imp-cell-panel" data-imp-panel=""
      onKeyDown={event => on?.panelKey?.(event, { index: active.row.index, col: active.col })}
      onBlur={event => on?.panelBlur?.(event, { index: active.row.index, col: active.col })}>
      {active.red ? active.red.map((issue, index) => <p key={index}>{props.reason(issue)}</p>) : null}
      {active.yellow?.kind === "date" ? <p>{c.dateUnsure}</p> : null}
      {active.yellow ? <div className="v3-imp-actions"><button className="btn" type="button" data-testid="imp-suggest"
        onMouseDown={event => event.preventDefault()} onClick={() => on?.suggest?.(active.row, active.col, active.yellow!)}>
        {fillImportGrid(c.suggest, { v: active.yellow.suggestion })}</button></div> : null}
    </div> : null}
    <div className="v3-imp-wrap">
      <table className="v3-imp-grid" data-testid="imp-table">
        <thead><tr>{headers.map((header, col) => {
          const fix = columnFix(col, pending, mapping, rows, reviewed);
          const locked = ignored.includes(col);
          return <th key={col} scope="col" className={pending[col] ? "is-yellow" : undefined}>
            {fix ? <button className="v3-imp-head" type="button" data-testid="imp-col-fix" onClick={() => on?.header?.(col)}>{header}</button>
              : <span className="v3-imp-head">{header}</span>}
            <select className="v3-imp-map" aria-label={fillImportGrid(c.mapAria, { h: header })} data-testid="imp-map" disabled={locked}
              value={locked ? "" : mapping[col] ?? ""} onChange={event => on?.map?.(col, (event.target.value || null) as ImportField | null)}>
              <option value="">{c.noImport}</option>
              {locked ? null : IMPORT_FIELDS.map(field => <option key={field} value={field}>{props.fieldName(field)}</option>)}
            </select>
          </th>;
        })}</tr></thead>
        <tbody>{shown.map(row => <Fragment key={row.index}><tr data-line={row.line} data-testid="imp-row">
          {headers.map((_, col) => {
            const cell = row.cells[col];
            const { yellow, red } = flags(row, col);
            const here = { index: row.index, col };
            const focused = focus?.index === row.index && focus.col === col;
            const state = yellow ? "is-yellow" : red ? "is-red" : "";
            // Codex r1 SHOULD 4: a flagged cell is described by its own reason (approved strings only) and the legend.
            const reasonId = `v3-imp-why-${row.index}-${col}`;
            const why = red ? red.map(issue => props.reason(issue)) : yellow ? [yellow.kind === "date" ? c.dateUnsure : fillImportGrid(c.suggest, { v: yellow.suggestion })] : [];
            return <td key={col} className={`v3-imp-td ${state}`.trim()} data-state={yellow ? "yellow" : red ? "red" : "ok"}
              onMouseEnter={yellow || red ? () => on?.peek?.(here) : undefined}>
              <input className="v3-imp-cell" data-cell={`${row.index}:${col}`} aria-label={`${headers[col]} ${row.line}`}
                aria-invalid={red ? true : undefined} aria-describedby={why.length ? `${reasonId} ${LEGEND_ID}` : undefined}
                value={focused ? draft : cell?.value ?? ""}
                onFocus={() => on?.focus?.(here)} onChange={event => on?.draft?.(event.target.value)}
                onBlur={event => on?.commit?.(event, here)} onKeyDown={event => on?.key?.(event, here)} />
              {why.length ? <span className="v3-imp-sr" id={reasonId}>{why.join("；")}</span> : null}
            </td>;
          })}
        </tr>
          {row.notices.map(issue => <tr key={issue.key} data-testid="imp-row-notice"><td colSpan={headers.length}><p className="v3-imp-help">{props.reason(issue)}</p></td></tr>)}
        </Fragment>)}</tbody>
      </table>
    </div>
    <div className="v3-imp-bar" data-testid="imp-bar">
      <span data-testid="imp-counts">{fillImportGrid(c.counts, { x: counts.importable, y: counts.skipped })}</span>
      <span className="sp" />
      <button className="btn link" type="button" data-testid="imp-download" disabled={counts.skipped === 0} onClick={on?.download}>{c.downloadSkipped}</button>
      <button className="btn pri" type="button" data-testid="imp-confirm" disabled={!props.canConfirm} onClick={on?.confirm}>{c.confirm}</button>
    </div>
  </section>;
}
