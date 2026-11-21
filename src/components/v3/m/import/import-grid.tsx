"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useLocale, useT } from "../../../locale";
import { claimFormSubmit, releaseFormSubmit } from "../../../submit-once";
import { brandV3ImportGridCopy } from "../../../../i18n/lanes/brand-v3-import-grid";
import { csvDocument, readSpreadsheet } from "../../../../lib/spreadsheet";
import { desktopStore, gateMode, type GateMode } from "../../../../lib/b058-desktop-gate";
import {
  applyColumnFix, applySuggestion, cellKey, commitEdit, currentTable, gridSummary, headerSignature, moveCell, parseImportTable,
  proposeMapping, rememberedFits, rowsToCheck, skippedRowsCsv, type GridRow, type GridState, type GridYellow,
} from "../../../../lib/b058-import-grid";
import {
  IMPORT_MAX_ROWS, IMPORT_PREVIEW_BATCH, fieldLabel, ignoredNationalIdHeaders, templateHeaders,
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

type GateProps = { detailsEnabled?: boolean; region?: ImportRegion | null };

export function ImportGridGate(props: GateProps) {
  return <ImportGate mode={gateMode(useSyncExternalStore(DESKTOP.subscribe, DESKTOP.getSnapshot, DESKTOP.getServerSnapshot))} {...props} />;
}

/** What each gate decision mounts: pending → skeleton only; phone → the notice only; desktop → the grid app. */
export function ImportGate({ mode, detailsEnabled = false, region = null }: GateProps & { mode: GateMode }) {
  const locale = useLocale();
  if (mode === "pending") return <ImportGateSkeleton />;
  if (mode === "phone") return <ImportPhoneNotice locale={locale} onCopy={copyPageLink} />;
  return <ImportGridApp detailsEnabled={detailsEnabled} region={region} />;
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

const isSpreadsheet = (file: File) => /\.(csv|xlsx)$/i.test(file.name);

export function ImportGridApp({ detailsEnabled, region }: { detailsEnabled: boolean; region: ImportRegion | null }) {
  const locale = useLocale();
  const t = useT();
  const c = brandV3ImportGridCopy(locale);
  const [phase, setPhase] = useState<Phase>({ kind: "upload" });
  const [file, setFile] = useState<File | null>(null);
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [grid, setGrid] = useState<GridState>({ mapping: [], pending: [], edits: {}, reviewed: {} });
  const [verdicts, setVerdicts] = useState<ReadonlyMap<string, ImportIssue[]>>(new Map());
  const [mode, setMode] = useState<GridViewMode>("fix");
  const [focus, setFocus] = useState<{ row: number; col: number } | null>(null);
  const [peek, setPeek] = useState<{ row: number; col: number } | null>(null);
  const [draft, setDraft] = useState("");
  const [dialog, setDialog] = useState<ColumnDialog | null>(null);
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [doneRows, setDoneRows] = useState<GridRow[]>([]);
  const guard = useRef(false);
  const tableRef = useRef<HTMLDivElement>(null);
  const fieldName = useCallback((field: ImportField) => fieldLabel(field, locale), [locale]);

  const table = useMemo(() => (loaded ? currentTable(loaded.source, grid.edits) : []), [loaded, grid.edits]);
  const parsed = useMemo(() => loaded ? parseImportTable({
    table, rowNumbers: detailsEnabled ? loaded.rowNumbers : undefined, mapping: grid.mapping, pending: grid.pending, region, verdicts, fieldName,
  }) : { rows: [], missing: [], ignored: [] }, [loaded, table, detailsEnabled, grid.mapping, grid.pending, region, verdicts, fieldName]);
  const summary = useMemo(() => gridSummary(parsed.rows, grid.reviewed), [parsed.rows, grid.reviewed]);
  const headers = loaded?.source[0] ?? [];
  const visibleRows = mode === "fix" ? summary.needsWork : parsed.rows;

  // The server preview (B-006 no-repeat and conflict rules) for rows whose current content has no verdict yet.
  const [previewFailed, setPreviewFailed] = useState(false);
  const toCheck = useMemo(() => rowsToCheck(parsed.rows), [parsed.rows]);
  const checkKey = toCheck.map(row => row.key).join("\n");
  useEffect(() => {
    if (phase.kind !== "grid" || !loaded || !toCheck.length) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      void (async () => {
        const found = new Map<string, ImportIssue[]>();
        for (let offset = 0; offset < toCheck.length; offset += IMPORT_PREVIEW_BATCH) {
          const batch = toCheck.slice(offset, offset + IMPORT_PREVIEW_BATCH);
          const issues = await postPreview(loaded.fileName, batch.map(row => row.request));
          for (const row of batch) found.set(row.key, issues.filter(issue => issue.line === row.line));
        }
        if (cancelled) return;
        setPreviewFailed(false);
        setVerdicts(previous => new Map([...previous, ...found]));
      })().catch(() => { if (!cancelled) setPreviewFailed(true); });
    }, 300);
    return () => { cancelled = true; clearTimeout(timer); };
    // checkKey covers toCheck's content; the remaining inputs are stable for one loaded file.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [checkKey, phase.kind, loaded]);

  async function loadFile(next: File) {
    setFile(next);
    setNotice("");
    setPhase({ kind: "loading", fileName: next.name });
    // Screenshots and PDF need OCR, a model call that stays release-blocked (PLT-42): the AC11 failure, file kept.
    if (!isSpreadsheet(next)) { setPhase({ kind: "error", fileName: next.name }); return; }
    try {
      const bytes = new Uint8Array(await next.arrayBuffer());
      const read = await readSpreadsheet(next.name, bytes, "auto", { reject1904: detailsEnabled });
      if (read.rows.length < 2) { setPhase({ kind: "error", fileName: next.name, notice: t("im_empty") }); return; }
      if (read.rows.length - 1 > IMPORT_MAX_ROWS) {
        setPhase({ kind: "error", fileName: next.name, notice: t("im_too_many", { n: read.rows.length - 1, max: IMPORT_MAX_ROWS }) });
        return;
      }
      const sourceHeaders = read.rows[0] ?? [];
      const signature = await headerSignature(sourceHeaders);
      const proposal = proposeMapping(sourceHeaders);
      const remembered = rememberedFits(await lookupMapping(signature), sourceHeaders);
      setLoaded({ fileName: next.name, source: read.rows, rowNumbers: read.rowNumbers, signature });
      setGrid({
        mapping: remembered ?? proposal.mapping,
        pending: remembered ? sourceHeaders.map(() => false) : proposal.pending,
        edits: {}, reviewed: {},
      });
      setVerdicts(new Map());
      setMode("fix");
      setFocus(null);
      setDialog(null);
      setPhase({ kind: "grid" });
    } catch {
      setPhase({ kind: "error", fileName: next.name });
    }
  }

  const picker = { inputId: "v3-imp-file", accept: ACCEPT, onFile: (next: File) => void loadFile(next) };

  /** AC16 / design note §5: Enter commits the cell and counts as the user's review even if unchanged; a blur commits it
   *  and counts as review only when the value changed. Moving into the cell's suggestion panel is not a blur out of it. */
  function commitFocused(event?: React.FocusEvent<HTMLInputElement>) {
    if (!focus) return;
    const into = event?.relatedTarget;
    if (into instanceof Element && into.closest("[data-imp-panel]")) return;
    const row = visibleRows[focus.row];
    if (!row) return;
    const changed = draft !== (row.cells[focus.col]?.value ?? "");
    setGrid(state => commitEdit(state, row.index, focus.col, draft, !event || changed));
  }

  function focusCell(rowAt: number, col: number) {
    const row = visibleRows[rowAt];
    setFocus({ row: rowAt, col });
    setDraft(row?.cells[col]?.value ?? "");
  }

  function onKey(event: React.KeyboardEvent<HTMLInputElement>, rowAt: number, col: number) {
    if (event.key === "Escape") { setDraft(visibleRows[rowAt]?.cells[col]?.value ?? ""); return; }
    const input = event.currentTarget;
    const next = moveCell({ row: rowAt, col }, event.key, { rows: visibleRows.length, cols: headers.length },
      { start: input.selectionStart ?? 0, end: input.selectionEnd ?? 0, length: input.value.length });
    if (event.key === "Enter") { event.preventDefault(); commitFocused(); }
    if (!next) return;
    // Moving focus blurs this cell, which commits it (review only if its value changed).
    event.preventDefault();
    requestAnimationFrame(() => tableRef.current?.querySelector<HTMLInputElement>(`[data-cell="${next.row}:${next.col}"]`)?.focus());
  }

  function onSuggest(row: GridRow, col: number, yellow: GridYellow) {
    if (yellow.kind === "header") { setDialog({ kind: "map", col, field: grid.mapping[col] ?? null }); return; }
    setGrid(state => applySuggestion(state, row.index, col, yellow));
    setFocus(null);
    setPeek(null);
  }

  function onDialogApply() {
    if (!dialog) return;
    setGrid(state => applyColumnFix(state, dialog.kind === "map" ? { kind: "map", col: dialog.col, field: dialog.field } : dialog, parsed.rows));
    setDialog(null);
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
      setDoneRows(summary.skipped);
      setNotice("");
      setPhase({ kind: "done", imported: rows.length, skipped: summary.skipped.length });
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
  if (phase.kind === "done") {
    return <ImportDoneView locale={locale} imported={phase.imported} skipped={phase.skipped} onDownload={() => downloadSkipped(doneRows)} />;
  }

  const ignoredHeaders = ignoredNationalIdHeaders(headers);
  const notices = [
    ...(ignoredHeaders.length ? [t("im_ignored", { cols: ignoredHeaders.join("、") })] : []),
    ...(parsed.missing.length ? [t("im_map_miss", { n: parsed.missing.length })] : []),
    ...(previewFailed ? [t("i_generic")] : []),
    ...(notice ? [notice] : []),
  ];
  return <div ref={tableRef}>
    <ImportGridView locale={locale} headers={headers} mapping={grid.mapping} pending={grid.pending} ignored={parsed.ignored}
      rows={parsed.rows} reviewed={grid.reviewed} mode={mode} focus={focus} peek={peek} draft={draft} dialog={dialog} notices={notices}
      counts={{ total: summary.total, needsWork: summary.needsWork.length, importable: summary.importable.length, skipped: summary.skipped.length }}
      canConfirm={!busy && summary.importable.length > 0 && summary.waiting === 0}
      fieldName={fieldName} reason={reason}
      on={{
        mode: next => { setMode(next); setFocus(null); setPeek(null); },
        header: col => setDialog(columnFix(col, grid.pending, grid.mapping, parsed.rows, grid.reviewed)),
        map: (col, field) => setDialog({ kind: "map", col, field }),
        dialogApply: onDialogApply,
        dialogCancel: () => setDialog(null),
        focus: (row, col) => { setPeek(null); focusCell(row, col); },
        peek: (row, col) => setPeek({ row, col }),
        draft: setDraft,
        commit: commitFocused,
        key: onKey,
        suggest: onSuggest,
        download: () => downloadSkipped(summary.skipped),
        confirm: () => void confirmImport(),
      }} />
  </div>;
}

/** MGT-117-AC10 lookup; any failure is "nothing remembered" (the proposal stays). */
async function lookupMapping(signature: string): Promise<unknown> {
  try {
    const response = await fetch("/api/import/mapping", {
      method: "POST", headers: { "content-type": "application/json" }, credentials: "same-origin",
      body: JSON.stringify({ headerSignature: signature }),
    });
    if (!response.ok) return null;
    return ((await response.json()) as { mapping?: unknown }).mapping ?? null;
  } catch {
    return null;
  }
}

async function postPreview(fileName: string, rows: ImportRequestRow[]) {
  const response = await fetch("/api/import", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ mode: "preview", fileName, rows }),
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
