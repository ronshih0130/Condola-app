"use client";

import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { ImportDepositLink } from "../../../import-deposit-link";
import { useLocale, useT } from "../../../locale";
import { claimFormSubmit, releaseFormSubmit } from "../../../submit-once";
import { brandV3ImportGridCopy } from "../../../../i18n/lanes/brand-v3-import-grid";
import { importPageCopy } from "../../../../i18n/lanes/import-page";
import { depositNote, firstMonthNote, noDepositNote, openingNote } from "../../../../i18n/lanes/import-notes";
import { csvDocument, readSpreadsheet } from "../../../../lib/spreadsheet";
import { desktopStore, gateMode, type GateMode } from "../../../../lib/b058-desktop-gate";
import {
  applyColumnFix, applySuggestion, cellKey, commitGridCell, commitOutcome, currentTable, cursorAfterSuggestion, focusGridCell, gridSummary, rowStanding,
  moveCell, moveGridCell, parseImportTable, rebaseCursor, refocusGridCell, rowsToCheck, skippedRowsCsv, type GridAt, type GridCursor, type GridRow, type GridState, type GridYellow,
} from "../../../../lib/b058-import-grid";
import { loadGridFile, previewInBatches } from "../../../../lib/b058-import-grid-io";
import {
  fieldLabel, ignoredNationalIdHeaders, openingBalanceRows, templateHeaders,
  type ImportField, type ImportIssue, type ImportRequestRow, type ImportResult,
} from "../../../../server/owner-import";
import type { ImportRegion } from "../../../../server/import-region";
import {
  ImportDoneView, ImportErrorView, ImportGateSkeleton, ImportGridView, ImportLoadingView, ImportPhoneNotice, ImportUploadView,
  columnFix, type ColumnDialog, type GridViewMode,
} from "./import-grid-view";

/**
 * B-058 / DO-2 (MGT-117). Mounted by /m/import only while brand_v3 and ai_import_grid are ON and the viewer has
 * props.edit (admin, manager). The gate decides with matchMedia('(min-width: 64em)') on mount and on every change:
 * below 64em only the phone notice is mounted (AC17), and a shrinking viewport unmounts the grid and drops its table.
 * File bytes stay in the browser; the parse step is the deterministic adapter (no model call). Writes happen only on
 * 「確認匯入」, through the existing POST /api/import commit, with only the importable rows (AC8, AC9).
 */
const DESKTOP = typeof window === "undefined" ? desktopStore(undefined) : desktopStore(window);
const ACCEPT = ".csv,.xlsx,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,image/*,.pdf,application/pdf";

type GateProps = { detailsEnabled?: boolean; region?: ImportRegion | null; bills?: boolean };

export function ImportGridGate(props: GateProps) {
  return <ImportGate mode={gateMode(useSyncExternalStore(DESKTOP.subscribe, DESKTOP.getSnapshot, DESKTOP.getServerSnapshot))} {...props} />;
}

/** What each gate decision mounts: pending → skeleton only; phone → the notice only; desktop → the grid app. */
export function ImportGate({ mode, detailsEnabled = false, region = null, bills = false }: GateProps & { mode: GateMode }) {
  const locale = useLocale();
  if (mode === "pending") return <ImportGateSkeleton />;
  if (mode === "phone") return <ImportPhoneNotice locale={locale} onCopy={copyPageLink} />;
  return <ImportGridApp detailsEnabled={detailsEnabled} region={region} bills={bills} />;
}

/** 「複製連結」: this page's URL to the clipboard. Nothing is sent anywhere (no SMS, 0 outbound). */
function copyPageLink() {
  try {
    void navigator.clipboard?.writeText(window.location.href).catch(() => {});
  } catch {
    // Clipboard unavailable: the notice stays as it is.
  }
}

type Phase =
  | { kind: "upload" }
  | { kind: "loading"; fileName: string }
  | { kind: "error"; fileName: string; notice?: string }
  | { kind: "grid" }
  | { kind: "done"; imported: number; skipped: number };
type Loaded = { fileName: string; source: string[][]; rowNumbers: number[]; signature: string };

export function ImportGridApp({ detailsEnabled, region, bills = false }: { detailsEnabled: boolean; region: ImportRegion | null; bills?: boolean }) {
  const locale = useLocale();
  const t = useT();
  const c = brandV3ImportGridCopy(locale);
  const [phase, setPhase] = useState<Phase>({ kind: "upload" });
  const [file, setFile] = useState<File | null>(null);
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [grid, setGrid] = useState<GridState>({ mapping: [], pending: [], edits: {}, reviewed: {} });
  const [verdicts, setVerdicts] = useState<ReadonlyMap<string, ImportIssue[]>>(new Map());
  const [mode, setMode] = useState<GridViewMode>("fix");
  // Keyed by the row's stable index, never by its position in the filtered list (Codex r1 BLOCKING 1).
  const [cursor, setCursor] = useState<GridCursor>({ focus: null, draft: "" });
  const [peek, setPeek] = useState<GridAt | null>(null);
  const [pendingMove, setPendingMove] = useState<{ from: GridAt; key: string } | null>(null);
  const [dialog, setDialog] = useState<ColumnDialog | null>(null);
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [doneRows, setDoneRows] = useState<GridRow[]>([]);
  const [added, setAdded] = useState<GridRow[]>([]);
  const guard = useRef(false);
  const tableRef = useRef<HTMLDivElement>(null);
  // The current file load; aborted by a newer load and when the gate unmounts the grid (Codex r1 SHOULD 3).
  const loading = useRef<AbortController | null>(null);
  useEffect(() => () => loading.current?.abort(), []);
  const fieldName = useCallback((field: ImportField) => fieldLabel(field, locale), [locale]);

  const table = useMemo(() => (loaded ? currentTable(loaded.source, grid.edits) : []), [loaded, grid.edits]);
  const parsed = useMemo(() => loaded ? parseImportTable({
    table, rowNumbers: detailsEnabled ? loaded.rowNumbers : undefined, mapping: grid.mapping, pending: grid.pending, region, verdicts, fieldName,
  }) : { rows: [], missing: [], ignored: [] }, [loaded, table, detailsEnabled, grid.mapping, grid.pending, region, verdicts, fieldName]);
  const summary = useMemo(() => gridSummary(parsed.rows, grid.reviewed), [parsed.rows, grid.reviewed]);
  const headers = loaded?.source[0] ?? [];
  const visibleRows = mode === "fix" ? parsed.rows.filter(row => rowStanding(row, grid.reviewed).needsWork || row.notices.length > 0) : parsed.rows;

  // The server preview (B-006 no-repeat and conflict rules) for rows whose current content has no verdict yet.
  const [previewFailed, setPreviewFailed] = useState(false);
  const toCheck = useMemo(() => rowsToCheck(parsed.rows), [parsed.rows]);
  const checkKey = toCheck.map(row => row.key).join("\n");
  useEffect(() => {
    if (phase.kind !== "grid" || !loaded || !toCheck.length) return;
    // Cleanup (new content, or the gate unmounting the grid) aborts the outstanding fetch and stops further batches.
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void previewInBatches(toCheck, (rows, signal) => postPreview(loaded.fileName, rows, signal), controller.signal).then(found => {
        if (!found || controller.signal.aborted) return;
        setPreviewFailed(false);
        setVerdicts(previous => new Map([...previous, ...found]));
      }).catch(() => { if (!controller.signal.aborted) setPreviewFailed(true); });
    }, 300);
    return () => { controller.abort(); clearTimeout(timer); };
    // checkKey covers toCheck's content; the remaining inputs are stable for one loaded file.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [checkKey, phase.kind, loaded]);

  async function loadFile(next: File) {
    loading.current?.abort();
    const controller = new AbortController();
    loading.current = controller;
    setFile(next);
    setNotice("");
    setPhase({ kind: "loading", fileName: next.name });
    const outcome = await loadGridFile(next, {
      read: async (name, bytes) => readSpreadsheet(name, bytes, "auto", { reject1904: detailsEnabled }),
      lookup: lookupMapping,
    }, controller.signal);
    if (controller.signal.aborted || outcome.kind === "aborted") return;
    if (outcome.kind === "error") {
      setPhase({ kind: "error", fileName: next.name, notice: outcome.notice ? t(outcome.notice.key, outcome.notice.vars) : undefined });
      return;
    }
    const { mapping, pending, ...rest } = outcome.loaded;
    setLoaded(rest);
    setGrid({ mapping, pending, edits: {}, reviewed: {} });
    setVerdicts(new Map());
    setMode("fix");
    setCursor({ focus: null, draft: "" });
    setDialog(null);
    setPhase({ kind: "grid" });
  }

  const picker = { inputId: "v3-imp-file", accept: ACCEPT, onFile: (next: File) => void loadFile(next) };

  /** AC16 / design note §5: Enter commits and reviews even unchanged; leaving the cell commits (and reviews) only a
   *  changed value. Moving into the suggestion panel is not leaving the cell. */
  function commitAt(at: GridAt, how: "enter" | "leave", event?: React.FocusEvent<HTMLInputElement>) {
    const into = event?.relatedTarget;
    if (into instanceof Element && into.closest("[data-imp-panel]")) return;
    setGrid(state => commitGridCell(state, parsed.rows, cursor, at, how));
  }

  /** A focus event: back from the suggestion panel to the same cell keeps the typed draft (Codex r2 SHOULD). */
  function focusAt(at: GridAt) {
    setPeek(null);
    setCursor(previous => refocusGridCell(previous, parsed.rows, at));
  }

  // Codex r3: after every re-parse the cursor's baseline is the focused cell's stored value (before any later event).
  useLayoutEffect(() => { setCursor(previous => rebaseCursor(previous, parsed.rows)); }, [parsed.rows]);

  // Movement resolves against the list as it is after the commit re-filtered it.
  useEffect(() => {
    if (!pendingMove) return;
    setPendingMove(null);
    const next = moveGridCell(visibleRows, pendingMove.from, pendingMove.key, headers.length);
    if (!next) {
      if (!visibleRows.some(row => row.index === pendingMove.from.index)) setCursor({ focus: null, draft: "" });
      return;
    }
    setCursor(focusGridCell(parsed.rows, next));
    requestAnimationFrame(() => tableRef.current?.querySelector<HTMLInputElement>(`[data-cell="${next.index}:${next.col}"]`)?.focus());
  }, [pendingMove, visibleRows, parsed.rows, headers.length]);

  function onKey(event: React.KeyboardEvent<HTMLInputElement>, at: GridAt) {
    if (event.key === "Escape") { setCursor(focusGridCell(parsed.rows, at)); return; }
    if (event.key === "Tab" && !event.shiftKey) {
      // Keyboard path to 「套用建議」: Tab from a flagged cell goes to its suggestion panel above the table.
      const button = tableRef.current?.querySelector<HTMLButtonElement>("[data-imp-panel] button");
      if (button) { event.preventDefault(); button.focus(); }
      return;
    }
    const input = event.currentTarget;
    const caret = { start: input.selectionStart ?? 0, end: input.selectionEnd ?? 0, length: input.value.length };
    if (event.key === "Enter") {
      event.preventDefault();
      commitAt(at, "enter");
      setPendingMove({ from: at, key: "Enter" });
      return;
    }
    if (!moveCell({ row: 1, col: at.col }, event.key, { rows: 3, cols: headers.length }, caret)) return;
    event.preventDefault();
    commitAt(at, "leave");
    setPendingMove({ from: at, key: event.key });
  }

  /** From the suggestion panel, Escape or Shift+Tab returns to the cell it belongs to. */
  function onPanelKey(event: React.KeyboardEvent<HTMLElement>, at: GridAt) {
    if (event.key !== "Escape" && !(event.key === "Tab" && event.shiftKey)) return;
    event.preventDefault();
    tableRef.current?.querySelector<HTMLInputElement>(`[data-cell="${at.index}:${at.col}"]`)?.focus();
  }

  /** Leaving the suggestion panel for anywhere but its cell is leaving the cell: a typed draft is committed. */
  function onPanelBlur(event: React.FocusEvent<HTMLElement>, at: GridAt) {
    const into = event.relatedTarget;
    if (into instanceof Element && (into.closest("[data-imp-panel]") || into.matches(`[data-cell="${at.index}:${at.col}"]`))) return;
    commitAt(at, "leave");
  }

  function onSuggest(row: GridRow, col: number, yellow: GridYellow) {
    if (yellow.kind === "header") { setDialog({ kind: "map", col, field: grid.mapping[col] ?? null }); return; }
    setGrid(state => applySuggestion(state, row.index, col, yellow));
    setPeek(null);
    // The cursor takes the applied value, so a later blur cannot write the old draft back (Codex r2 BLOCKING); then back to
    // the cell (now resolved) so keyboard users keep their place. The button blocks the mouse-down focus move, so this
    // refocus may fire no focus event: the cursor must already be right.
    setCursor(previous => cursorAfterSuggestion(previous, { index: row.index, col }, yellow));
    requestAnimationFrame(() => tableRef.current?.querySelector<HTMLInputElement>(`[data-cell="${row.index}:${col}"]`)?.focus());
  }

  /** AC15 confirm, keyboard reachable: opening it focuses 「套用」; Escape cancels; closing returns to that column's header. */
  useEffect(() => {
    if (dialog) tableRef.current?.querySelector<HTMLButtonElement>('[data-testid="imp-col-apply"]')?.focus();
  }, [dialog]);
  function closeDialog() {
    const col = dialog?.col;
    setDialog(null);
    if (col !== undefined) requestAnimationFrame(() => tableRef.current?.querySelectorAll("th")[col]?.querySelector<HTMLElement>("button, select")?.focus());
  }
  function onDialogApply() {
    if (!dialog) return;
    setGrid(state => applyColumnFix(state, dialog.kind === "map" ? { kind: "map", col: dialog.col, field: dialog.field } : dialog, parsed.rows));
    closeDialog();
  }

  function reason(issue: ImportIssue) {
    return t(issue.key, issue.vars);
  }

  function describe(row: GridRow) {
    const reasons: string[] = [];
    for (const [col, cell] of row.cells.entries()) {
      if (cell.yellow && !grid.reviewed[cellKey(row.index, col)]) {
        if (cell.yellow.kind === "date") reasons.push(c.dateUnsure);
        continue;
      }
      for (const issue of cell.red) reasons.push(reason(issue));
    }
    for (const issue of row.rowIssues) reasons.push(reason(issue));
    if (row.exists) reasons.push(t("im_row_exists"));
    return [...new Set(reasons)].join("；");
  }

  function downloadSkipped(rows: GridRow[]) {
    const lines = skippedRowsCsv(headers, rows, t("im_problem_col"), describe);
    downloadBlob("condola-import-skipped.csv", new Blob([csvDocument(lines)], { type: "text/csv;charset=utf-8" }));
  }

  async function confirmImport() {
    if (!loaded || !claimFormSubmit(guard)) return;
    const rows = summary.importable;
    if (!rows.length || summary.waiting > 0) { releaseFormSubmit(guard); return; }
    setBusy(true);
    setNotice("");
    try {
      const result = await postCommit({
        fileName: loaded.fileName, rows: rows.map(row => row.request),
        gridSkipped: summary.skipped.length, headerSignature: loaded.signature, mapping: grid.mapping,
      }, (done, total) => setNotice(t("im_progress_n", { done, total })));
      const errors = result.errors.filter(issue => issue.severity === "error");
      if (errors.length) {
        // The commit saved nothing (one transaction). Its errors become red cells on those rows.
        setVerdicts(previous => {
          const next = new Map(previous);
          for (const row of rows) {
            const own = errors.filter(issue => issue.line === row.line);
            if (own.length) next.set(row.key, own);
          }
          return next;
        });
        setNotice(t("im_none"));
        return;
      }
      // X, Y and the download come from the commit response (B-006: a row already stored is skipped, not imported).
      const outcome = commitOutcome(rows, summary.skipped, result);
      setDoneRows(outcome.skipped);
      setAdded(outcome.added);
      setNotice("");
      setPhase({ kind: "done", imported: outcome.imported, skipped: outcome.skippedCount });
    } catch {
      setNotice(t("im_none"));
    } finally {
      setBusy(false);
      releaseFormSubmit(guard);
    }
  }

  if (phase.kind === "upload") {
    return <ImportUploadView locale={locale} picker={picker} onDropFile={next => void loadFile(next)}
      onTemplate={() => downloadBlob(`condola-import-${locale}.csv`, new Blob([csvDocument([templateHeaders(locale)])], { type: "text/csv;charset=utf-8" }))} />;
  }
  if (phase.kind === "loading") return <ImportLoadingView locale={locale} fileName={phase.fileName} />;
  if (phase.kind === "error") {
    return <ImportErrorView locale={locale} fileName={phase.fileName} notice={phase.notice} picker={picker} onRetry={() => { if (file) void loadFile(file); }} />;
  }
  const fileRow = (row: GridRow) => loaded?.rowNumbers[row.index + 1] ?? row.line;
  const leaseNotes = (rows: GridRow[], done: boolean) => !bills ? [] : [depositNote(locale, rows.filter(row => row.openDeposit).length),
    firstMonthNote(locale, rows.filter(row => row.fullFirstMonth).map(fileRow), done)].filter(Boolean);
  const openingNotice = openingNote(locale, openingBalanceRows(table), phase.kind === "done");
  if (phase.kind === "done") {
    return <ImportDoneView locale={locale} notice={openingNotice} notes={leaseNotes(added, true)} imported={phase.imported} skipped={phase.skipped} depositLink={<ImportDepositLink className="btn txt" />} onDownload={() => downloadSkipped(doneRows)} />;
  }

  const ignoredHeaders = ignoredNationalIdHeaders(headers);
  const notices = [
    ...(ignoredHeaders.length ? [importPageCopy(locale).ignored(ignoredHeaders)] : []),
    ...(openingNotice ? [openingNotice] : []),
    ...(parsed.missing.length ? [t("im_map_miss", { n: parsed.missing.length })] : []),
    ...(previewFailed ? [t("i_generic")] : []),
    ...(notice ? [notice] : []),
  ];
  return <div ref={tableRef}>
    <ImportGridView locale={locale} headers={headers} mapping={grid.mapping} pending={grid.pending} ignored={parsed.ignored}
      rows={parsed.rows} reviewed={grid.reviewed} mode={mode} focus={cursor.focus} peek={peek} draft={cursor.draft} dialog={dialog} notices={notices}
      notes={[noDepositNote(locale, summary.importable.filter(row => row.noDeposit).map(fileRow)), ...leaseNotes(summary.importable, false)].filter(Boolean)}
      counts={{ total: summary.total, needsWork: summary.needsWork.length, importable: summary.importable.length, skipped: summary.skipped.length }}
      canConfirm={!busy && summary.importable.length > 0 && summary.waiting === 0}
      fieldName={fieldName} reason={reason}
      on={{
        mode: next => { setMode(next); setCursor({ focus: null, draft: "" }); setPeek(null); },
        header: col => setDialog(columnFix(col, grid.pending, grid.mapping, parsed.rows, grid.reviewed)),
        map: (col, field) => setDialog({ kind: "map", col, field }),
        dialogApply: onDialogApply,
        dialogCancel: closeDialog,
        dialogKey: event => { if (event.key === "Escape") { event.preventDefault(); closeDialog(); } },
        focus: focusAt,
        peek: setPeek,
        draft: value => setCursor(previous => ({ ...previous, draft: value })),
        commit: (event, at) => commitAt(at, "leave", event),
        key: onKey,
        panelKey: onPanelKey,
        panelBlur: onPanelBlur,
        suggest: onSuggest,
        download: () => downloadSkipped(summary.skipped),
        confirm: () => void confirmImport(),
      }} />
  </div>;
}

/** MGT-117-AC10 lookup; any failure is "nothing remembered" (the proposal stays). */
async function lookupMapping(signature: string, signal: AbortSignal): Promise<unknown> {
  try {
    const response = await fetch("/api/import/mapping", {
      method: "POST", headers: { "content-type": "application/json" }, credentials: "same-origin",
      body: JSON.stringify({ headerSignature: signature }), signal,
    });
    if (!response.ok) return null;
    return ((await response.json()) as { mapping?: unknown }).mapping ?? null;
  } catch {
    return null;
  }
}

async function postPreview(fileName: string, rows: ImportRequestRow[], signal: AbortSignal) {
  const response = await fetch("/api/import", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ mode: "preview", fileName, rows }), signal,
  });
  const body = (await response.json()) as { issues?: ImportIssue[] };
  if (!response.ok) throw body;
  return body.issues ?? [];
}

type CommitBody = { fileName: string; rows: ImportRequestRow[]; gridSkipped: number; headerSignature: string; mapping: (ImportField | null)[] };

/** The existing commit path (one transaction, streamed progress) with the grid's audit fields (PLT-42-AC4). */
async function postCommit(body: CommitBody, onProgress: (done: number, total: number) => void): Promise<ImportResult> {
  const response = await fetch("/api/import", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ mode: "commit", ...body }),
  });
  if (!response.ok || !response.body) throw new Error("commit");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let result: ImportResult | null = null;
  const consume = (line: string) => {
    if (!line.trim()) return;
    const event = JSON.parse(line) as { type?: string; done?: number; total?: number; result?: ImportResult };
    if (event.type === "progress" && typeof event.done === "number" && typeof event.total === "number") onProgress(event.done, event.total);
    else if (event.type === "result" && event.result) result = event.result;
    else if (event.type === "error") throw new Error("commit");
  };
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) consume(line);
  }
  buffer += decoder.decode();
  if (buffer.trim()) consume(buffer);
  if (!result) throw new Error("commit");
  return result;
}

function downloadBlob(name: string, blob: Blob) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  URL.revokeObjectURL(url);
}
