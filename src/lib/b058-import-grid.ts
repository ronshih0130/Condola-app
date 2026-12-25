import {
  IMPORT_FIELDS,
  REQUIRED_FIELDS,
  fieldAliases,
  hasFullFirstMonth,
  hasNoDeposit,
  hasOpenDeposit,
  ignoredNationalIdHeaders,
  isDebtHeader,
  importDateIso,
  issueFields,
  matchColumns,
  normHeader,
  tableToRows,
  validateImportRows,
  emptyMapping,
  type ColumnMapping,
  type ImportField,
  type ImportIssue,
  type ImportRequestRow,
  rentalKind,
  IMPORT_NOTICE,
} from "../server/owner-import";
import type { ImportRegion } from "../server/import-region";

/**
 * B-058 / DO-2 desktop import grid (MGT-117-AC4…AC10, AC15, AC16), pure and framework-free.
 *
 * `parseImportTable` is the deterministic parse adapter (design note §4): NO model or OCR call. It proposes a field
 * per header (owner-import#matchColumns, plus an alias-containment guess for headers matchColumns leaves unmapped),
 * normalizes the importer's own date forms to ISO for display (AC5), and flags cells:
 * - red: a certain error, from the same validateImportRows the server runs, plus the server preview's verdicts;
 * - yellow: a deterministic heuristic was applied (an ambiguous day/month order, a floor/room split, a header guessed
 *   by alias). Its interface is the plug-in point for a later model adapter, which only lands with the PLT-42 review.
 *
 * Eligibility (AC6, AC8): a row is importable only when it has no red cell and no unresolved yellow cell, the server
 * preview has checked its current content, and it is not already in Condola. A yellow cell resolves by 「套用建議」 or by
 * an edit committed with Enter (even unchanged), or by a blur after the value changed. Passing over a cell does not.
 */

/** Field per source column (index = column). null = （不匯入）. */
export type GridMapping = (ImportField | null)[];
export type YellowKind = "date" | "split" | "header";
export type GridYellow = {
  kind: YellowKind;
  /** What 「套用建議：{內容}」 shows: the ISO date, 「{樓}樓／{房}」, or the field label of a header guess. */
  suggestion: string;
  /** What applying writes into this cell (date, split); a header guess writes nothing (the column is confirmed). */
  value: string;
  /** split: the room number written to the room column. */
  room?: { col: number; value: string };
};
export type GridCell = { value: string; red: ImportIssue[]; yellow: GridYellow | null };
export type GridRow = {
  /** Data row index (0 = first row under the header). */
  index: number;
  /** Source line number shown in issues and sent to the server. */
  line: number;
  cells: GridCell[];
  /** Errors that sit on no mapped column (for example a required field whose column is （不匯入）). */
  rowIssues: ImportIssue[];
  request: ImportRequestRow;
  /** Stable content key for the server preview verdict of this exact row content. */
  key: string;
  /** The server preview has a verdict for this exact content. */
  checked: boolean;
  /** The server says the row is already in Condola (B-006 no-repeat rule); it is skipped, never re-created. */
  exists: boolean;
  /** What the server wants said beside a row that can be imported (MGT-222-AC5). */
  notices: ImportIssue[];
  /** A lease that began before today, with a deposit (MGT-186-AC8). */
  openDeposit: boolean;
  /** A lease whose deposit field is empty or 0. */
  noDeposit: boolean;
  /** A lease whose part first month is billed in full (MGT-185a-AC5). */
  fullFirstMonth: boolean;
};
export type ParsedGrid = { rows: GridRow[]; missing: ImportField[]; ignored: number[] };

export type GridInput = {
  /** Header row + data rows, current values (edits applied). */
  table: string[][];
  /** readSpreadsheet rowNumbers (aligned with table; index 0 is the header). */
  rowNumbers?: number[];
  mapping: GridMapping;
  /** Columns whose field is a header guess not yet confirmed (AC15 confirm, or an edit, resolves the cell). */
  pending?: boolean[];
  region: ImportRegion | null;
  today?: string;
  /** Server preview / commit verdicts keyed by GridRow.key. */
  verdicts?: ReadonlyMap<string, ImportIssue[]>;
  fieldName?: (field: ImportField) => string;
};

export const cellKey = (row: number, col: number) => `${row}:${col}`;

/** AC4: header → field proposals. Exact matches come from matchColumns; a guess (yellow) needs the user's confirm. */
export function proposeMapping(headers: string[]): { mapping: GridMapping; pending: boolean[] } {
  const matched = matchColumns(headers);
  const mapping: GridMapping = headers.map(() => null);
  for (const field of IMPORT_FIELDS) {
    const at = matched[field];
    if (at !== null && at !== undefined) mapping[at] = field;
  }
  const pending = headers.map(() => false);
  const ignored = new Set(nationalIdColumns(headers));
  const used = new Set(mapping.filter((field): field is ImportField => field !== null));
  headers.forEach((header, col) => {
    if (mapping[col] !== null || ignored.has(col) || isDebtHeader(header)) return;
    const key = normHeader(header);
    if (key.length < 2) return;
    let best: { field: ImportField; length: number } | null = null;
    let tie = false;
    for (const field of IMPORT_FIELDS) {
      if (used.has(field)) continue;
      for (const alias of fieldAliases(field)) {
        if (alias.length < 2 || !(key.includes(alias) || alias.includes(key))) continue;
        const length = Math.min(alias.length, key.length);
        if (!best || length > best.length) { best = { field, length }; tie = false; }
        else if (length === best.length && best.field !== field) tie = true;
      }
    }
    if (best && !tie) {
      mapping[col] = best.field;
      pending[col] = true;
      used.add(best.field);
    }
  });
  return { mapping, pending };
}

/** Columns whose header carries a national ID: never mapped, never sent (B-006). */
export function nationalIdColumns(headers: string[]): number[] {
  const labels = new Set(ignoredNationalIdHeaders(headers).map(label => normHeader(label)));
  return headers.flatMap((header, col) => labels.has(normHeader(header.trim())) ? [col] : []);
}

/** A per-column field list as owner-import's field → column map (first column wins; nothing else is invented). */
export function toColumnMapping(mapping: GridMapping): ColumnMapping {
  const out = emptyMapping();
  mapping.forEach((field, col) => {
    if (field && out[field] === null) out[field] = col;
  });
  return out;
}

/** AC15: map one column to a field. Any other column that had the field becomes （不匯入）; the column is confirmed. */
export function mapColumn(mapping: GridMapping, pending: boolean[], col: number, field: ImportField | null) {
  const next = mapping.map((current, index) => index === col ? field : field !== null && current === field ? null : current);
  const nextPending = pending.map((value, index) => index === col ? false : next[index] === null ? false : value);
  return { mapping: next, pending: nextPending };
}

const DIGITS: Record<string, number> = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
function smallNumber(text: string): number | null {
  if (/^\d{1,2}$/.test(text)) return Number(text);
  const match = /^([一二三四五六七八九])?(十)?([一二三四五六七八九])?$/.exec(text);
  if (!match || (!match[1] && !match[2] && !match[3])) return null;
  if (!match[2]) return match[3] || !match[1] ? null : DIGITS[match[1]];
  return (match[1] ? DIGITS[match[1]] : 1) * 10 + (match[3] ? DIGITS[match[3]] : 0);
}

/** 「三樓之二」 / 「3F之2」 → floor and room numbers. */
export function floorRoomSplit(raw: string): { floor: number; room: number } | null {
  const text = raw.normalize("NFKC").trim().replace(/\s+/g, "");
  const match = /^(.{1,3}?)(?:樓|F|f)之(.{1,3})$/.exec(text);
  if (!match) return null;
  const floor = smallNumber(match[1]);
  const room = smallNumber(match[2]);
  return floor && room ? { floor, room } : null;
}

const pad = (value: number) => String(value).padStart(2, "0");
function calendar(year: number, month: number, day: number): string | null {
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const iso = `${year}-${pad(month)}-${pad(day)}`;
  const check = new Date(`${iso}T00:00:00Z`);
  return check.getUTCFullYear() === year && check.getUTCMonth() + 1 === month && check.getUTCDate() === day ? iso : null;
}

/**
 * AC5 date reading. The importer's own forms become ISO with no flag. Day and month written without a year, or with
 * both parts ≤ 12 and different, are ambiguous (yellow): the suggestion reads day first (the approved mockup's 「5/7」 →
 * 2026-07-05) in the region's current year. A part over 12 fixes the order (no flag). Anything else stays as typed.
 */
export function readGridDate(raw: string, today: string): { iso: string; ambiguous: boolean } | null {
  const known = importDateIso(raw);
  if (known) return { iso: known, ambiguous: false };
  const text = raw.normalize("NFKC").trim().replace(/\s+/g, "");
  const withYear = /^(\d{1,2})[./-](\d{1,2})[./-](\d{4})$/.exec(text);
  const noYear = withYear ? null : /^(\d{1,2})[./-](\d{1,2})$/.exec(text);
  const match = withYear ?? noYear;
  if (!match) return null;
  const a = Number(match[1]), b = Number(match[2]);
  const year = withYear ? Number(withYear[3]) : Number(today.slice(0, 4));
  if (a > 12 && b > 12) return null;
  const dayFirst = a > 12 || !(b > 12);
  const iso = dayFirst ? calendar(year, b, a) : calendar(year, a, b);
  if (!iso) return null;
  return { iso, ambiguous: !withYear || (a <= 12 && b <= 12 && a !== b) };
}

const DATE_FIELDS = new Set<ImportField>(["startDate", "endDate"]);

function rentalIsRoom(raw: string) {
  return rentalKind(raw) === "room";
}

/** Server and commit issues that block a row (errors), and the already-in-Condola verdict. */
function blocking(issue: ImportIssue) {
  return issue.severity === "error";
}

/** The deterministic parse adapter (design note §4). */
export function parseImportTable(input: GridInput): ParsedGrid {
  const { table, mapping } = input;
  const headers = table[0] ?? [];
  const width = Math.max(headers.length, mapping.length);
  const ignored = nationalIdColumns(headers);
  const safeMapping = mapping.map((field, col) => ignored.includes(col) ? null : field);
  const columnMap = toColumnMapping(safeMapping);
  const today = input.region?.today ?? input.today ?? new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Taipei" }).format(new Date());
  const pending = input.pending ?? [];
  const label = input.fieldName ?? ((field: ImportField) => field);
  const roomCol = columnMap.roomLabel;
  const modeCol = columnMap.rentalMode;
  // Display (and send) values: the importer's date forms as ISO (AC5); yellow cells keep what was typed.
  const yellows = new Map<string, GridYellow>();
  const shown = table.map((cells, rowIndex) => {
    if (rowIndex === 0) return [...cells];
    const data = rowIndex - 1;
    return Array.from({ length: width }, (_, col) => {
      const value = String(cells[col] ?? "");
      const field = safeMapping[col];
      if (!field || !value.trim()) return value;
      if (pending[col]) {
        yellows.set(cellKey(data, col), { kind: "header", suggestion: label(field), value });
        return value;
      }
      if (DATE_FIELDS.has(field)) {
        const read = readGridDate(value, today);
        if (!read) return value;
        if (read.ambiguous) { yellows.set(cellKey(data, col), { kind: "date", suggestion: read.iso, value: read.iso }); return value; }
        return read.iso;
      }
      if (field === "unitLabel" && roomCol !== null && modeCol !== null && rentalIsRoom(String(cells[modeCol] ?? ""))
        && !String(cells[roomCol] ?? "").trim()) {
        const split = floorRoomSplit(value);
        if (split) yellows.set(cellKey(data, col), {
          kind: "split", suggestion: `${split.floor}樓／${split.room}`, value: `${split.floor}樓`, room: { col: roomCol, value: String(split.room) },
        });
      }
      return value;
    });
  });
  const requests = tableToRows(shown, columnMap, input.rowNumbers);
  const parsed = validateImportRows(requests, today, input.region), day = input.region?.today ?? today;
  const fieldColumns = new Map<ImportField, number[]>();
  safeMapping.forEach((field, col) => { if (field) fieldColumns.set(field, [...(fieldColumns.get(field) ?? []), col]); });
  const rows: GridRow[] = requests.map((request, index) => {
    const key = JSON.stringify(request);
    const verdict = input.verdicts?.get(key);
    const cells: GridCell[] = Array.from({ length: width }, (_, col) => ({
      value: shown[index + 1]?.[col] ?? "", red: [], yellow: yellows.get(cellKey(index, col)) ?? null,
    }));
    const rowIssues: ImportIssue[] = [];
    for (const issue of [...(parsed[index]?.issues ?? []), ...(verdict ?? [])]) {
      if (!blocking(issue)) continue;
      const cols = [...new Set(issueFields(issue).flatMap(field => fieldColumns.get(field) ?? []))];
      if (cols.length) for (const col of cols) cells[col].red.push(issue);
      else rowIssues.push(issue);
    }
    return {
      index, line: request.line, cells, rowIssues, request, key, checked: verdict !== undefined,
      exists: Boolean(verdict?.some(issue => issue.key === "im_row_exists")),
      openDeposit: Boolean(parsed[index] && hasOpenDeposit(parsed[index], day)),
      noDeposit: Boolean(parsed[index] && hasNoDeposit(parsed[index])),
      fullFirstMonth: Boolean(parsed[index] && hasFullFirstMonth(parsed[index], day)),
      notices: (verdict ?? []).filter(issue => issue.key === IMPORT_NOTICE),
    };
  });
  const missing = REQUIRED_FIELDS.filter(field => columnMap[field] === null);
  return { rows, missing, ignored };
}

export type GridReview = Readonly<Record<string, true>>;

/** One row's standing under the eligibility rule. */
export function rowStanding(row: GridRow, reviewed: GridReview) {
  const unresolved = row.cells.some((cell, col) => cell.yellow !== null && !reviewed[cellKey(row.index, col)]);
  const red = row.rowIssues.length > 0 || row.cells.some(cell => cell.red.length > 0);
  // A row the client already rejects is never sent to the preview, so it never waits for a verdict.
  return {
    unresolved, red,
    needsWork: unresolved || red,
    importable: !unresolved && !red && row.checked && !row.exists,
    waiting: !red && !row.checked,
  };
}

/** AC7 / AC8 counts: N rows, M to handle, X importable, Y skipped; recalculated after every change. */
export function gridSummary(rows: GridRow[], reviewed: GridReview) {
  const importable: GridRow[] = [], skipped: GridRow[] = [], needsWork: GridRow[] = [];
  let waiting = 0;
  for (const row of rows) {
    const standing = rowStanding(row, reviewed);
    if (standing.needsWork) needsWork.push(row);
    if (standing.importable) importable.push(row); else skipped.push(row);
    if (standing.waiting) waiting += 1;
  }
  return { total: rows.length, importable, skipped, needsWork, waiting };
}

/** Rows the preview still has to check: content the client does not reject, with no verdict yet. A row whose only
 *  open point is a yellow cell with a valid value (a header guess, a floor/room split) is checked too. */
export function rowsToCheck(rows: GridRow[]) {
  return rows.filter(row => !row.checked && row.rowIssues.length === 0 && row.cells.every(cell => cell.red.length === 0));
}

export type GridEdits = Readonly<Record<string, string>>;
export type GridState = { mapping: GridMapping; pending: boolean[]; edits: GridEdits; reviewed: GridReview };

/** Source table with the user's committed edits applied. */
export function currentTable(source: string[][], edits: GridEdits): string[][] {
  const headerWidth = source[0]?.length ?? 0;
  return source.map((cells, rowIndex) => {
    if (rowIndex === 0) return cells;
    const width = Math.max(cells.length, headerWidth);
    const out = [...cells];
    for (let col = 0; col < width; col++) {
      const edited = edits[cellKey(rowIndex - 1, col)];
      if (edited !== undefined) out[col] = edited;
    }
    return out;
  });
}

/**
 * AC16: an edit committed with Enter, or a blur after the value changed. Only an explicit Enter or a real change counts
 * as the user's review of that cell; moving off an unchanged yellow cell (arrow keys, Tab, a click elsewhere) does not,
 * so a heuristic value is never imported just by passing over it (Mac review of the first build).
 */
export function commitEdit(state: GridState, row: number, col: number, value: string, review = true): GridState {
  const key = cellKey(row, col);
  return { ...state, edits: { ...state.edits, [key]: value }, reviewed: review ? { ...state.reviewed, [key]: true } : state.reviewed };
}

/** AC6 「套用建議：{內容}」 on one cell. A header guess opens the column confirm instead (caller), so it is not here. */
export function applySuggestion(state: GridState, row: number, col: number, yellow: GridYellow): GridState {
  if (yellow.kind === "header") return state;
  let next = commitEdit(state, row, col, yellow.value);
  if (yellow.kind === "split" && yellow.room) next = commitEdit(next, row, yellow.room.col, yellow.room.value);
  return next;
}

export type ColumnFix = { kind: "map"; col: number; field: ImportField | null } | { kind: "dates"; col: number };

/** AC15: the column-header fix, applied only after the user's confirm. */
export function applyColumnFix(state: GridState, fix: ColumnFix, rows: GridRow[]): GridState {
  if (fix.kind === "map") return { ...state, ...mapColumn(state.mapping, state.pending, fix.col, fix.field) };
  let next = state;
  for (const row of rows) {
    const yellow = row.cells[fix.col]?.yellow;
    if (yellow?.kind === "date") next = applySuggestion(next, row.index, fix.col, yellow);
  }
  return next;
}

/** A remembered mapping (AC10) replaces the proposal only when it fits these columns; ID columns stay （不匯入）. */
export function rememberedFits(remembered: unknown, headers: string[]): GridMapping | null {
  if (!Array.isArray(remembered) || remembered.length !== headers.length) return null;
  const fields = new Set<string>(IMPORT_FIELDS);
  const seen = new Set<string>();
  const ignored = new Set(nationalIdColumns(headers));
  const out: GridMapping = [];
  for (const [col, value] of remembered.entries()) {
    if (value === null || ignored.has(col)) { out.push(null); continue; }
    if (typeof value !== "string" || !fields.has(value) || seen.has(value)) return null;
    seen.add(value);
    out.push(value as ImportField);
  }
  return out;
}

/** Header normalization for the signature: trim, NFKC, lower-case, collapse inner whitespace; order and count kept. */
export function normalizeSignatureHeaders(headers: string[]): string[] {
  return headers.map(header => String(header ?? "").trim().normalize("NFKC").toLowerCase().replace(/\s+/g, " "));
}

/** AC10 header signature: SHA-256 (hex) of JSON.stringify(normalized headers) — an unambiguous serialization. */
export async function headerSignature(headers: string[]): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(normalizeSignatureHeaders(headers)));
  const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, "0")).join("");
}

export type CellPos = { row: number; col: number };
export type Caret = { start: number; end: number; length: number };

/**
 * AC16 arrow keys. Up and Down always move; Left and Right move only when the caret sits at the start or the end
 * of the text with nothing selected, so editing inside a cell still works. Enter moves down after committing.
 * Returns the next position, or null when the key does not move (edge, or not a movement key).
 */
export function moveCell(pos: CellPos, key: string, dims: { rows: number; cols: number }, caret?: Caret): CellPos | null {
  const collapsed = !caret || caret.start === caret.end;
  let next: CellPos;
  if (key === "ArrowUp") next = { row: pos.row - 1, col: pos.col };
  else if (key === "ArrowDown" || key === "Enter") next = { row: pos.row + 1, col: pos.col };
  else if (key === "ArrowLeft" && collapsed && (!caret || caret.start === 0)) next = { row: pos.row, col: pos.col - 1 };
  else if (key === "ArrowRight" && collapsed && (!caret || caret.end === caret.length)) next = { row: pos.row, col: pos.col + 1 };
  else return null;
  if (next.row < 0 || next.col < 0 || next.row >= dims.rows || next.col >= dims.cols) return null;
  return next;
}

/** 「下載略過的列」: the skipped rows only, current values, with one reason column (a client-side CSV). */
export function skippedRowsCsv(headers: string[], skipped: GridRow[], problemLabel: string, describe: (row: GridRow) => string): string[][] {
  const width = Math.max(headers.length, ...skipped.map(row => row.cells.length));
  return [
    [...Array.from({ length: width }, (_, col) => headers[col] ?? ""), problemLabel],
    ...skipped.map(row => [...Array.from({ length: width }, (_, col) => row.cells[col]?.value ?? ""), describe(row)]),
  ];
}

/** The commit body's PLT-42-AC4 audit fields (design note §7, §8). */
export type GridAuditInput = { gridSkipped: number; headerSignature: string; mapping: GridMapping };

/**
 * Codex r1 BLOCKING 1: the grid cursor is keyed by the row's stable identity (GridRow.index), never by its position in
 * the filtered 要處理 list, so a row that resolves and leaves the list can neither lend its draft to the row that moves
 * into its place nor make navigation skip that row.
 */
export type GridAt = { index: number; col: number };
/**
 * `base` is the cell value the draft started from. A draft equal to its base is untouched: if the cell's value changed
 * underneath it (「套用建議」, a column fix), the untouched draft is stale and is never written back (Codex r2 BLOCKING).
 * Without a base (older callers) the draft is compared with the current value.
 */
export type GridCursor = { focus: GridAt | null; draft: string; base?: string };

export const cellValue = (rows: readonly GridRow[], at: GridAt) => rows.find(row => row.index === at.index)?.cells[at.col]?.value ?? "";
const sameCell = (a: GridAt | null, b: GridAt) => !!a && a.index === b.index && a.col === b.col;

/** Focus a cell: the draft starts from that row's own current value. */
export function focusGridCell(rows: readonly GridRow[], at: GridAt): GridCursor {
  const value = cellValue(rows, at);
  return { focus: at, draft: value, base: value };
}

/**
 * A focus event on a cell. Coming back to the cell the cursor is already on (from its suggestion panel with Escape or
 * Shift+Tab) keeps what was typed (Codex r2 SHOULD); any other cell, or a cell whose value changed underneath, starts
 * from its current value.
 */
export function refocusGridCell(cursor: GridCursor, rows: readonly GridRow[], at: GridAt): GridCursor {
  if (sameCell(cursor.focus, at) && (cursor.base === undefined || cursor.base === cellValue(rows, at))) return cursor;
  return focusGridCell(rows, at);
}

/**
 * After 「套用建議」 the cursor on that cell (or on the room cell a floor/room split writes) holds the applied value, so a
 * later blur can never write the old draft back (Codex r2 BLOCKING).
 */
export function cursorAfterSuggestion(cursor: GridCursor, at: GridAt, yellow: GridYellow): GridCursor {
  if (yellow.kind === "header" || !cursor.focus) return cursor;
  if (sameCell(cursor.focus, at)) return { focus: cursor.focus, draft: yellow.value, base: yellow.value };
  if (yellow.room && sameCell(cursor.focus, { index: at.index, col: yellow.room.col })) {
    return { focus: cursor.focus, draft: yellow.room.value, base: yellow.room.value };
  }
  return cursor;
}

/**
 * Codex r3 BLOCKING: keep the cursor's baseline equal to the focused cell's stored value after ANY change that keeps focus
 * (Enter that does not move, 「套用建議」, a column fix, a remap). Run on every re-parse. When the stored value moved: an
 * untouched draft follows it (it would otherwise be stale), a typed draft is kept, and in both cases the baseline becomes
 * the stored value, so typing the old value back afterwards is a real change and is committed.
 * Returns the same object when nothing changed.
 */
export function rebaseCursor(cursor: GridCursor, rows: readonly GridRow[]): GridCursor {
  if (!cursor.focus || !rows.some(row => row.index === cursor.focus!.index)) return cursor;
  const current = cellValue(rows, cursor.focus);
  if (cursor.base === current) return cursor;
  const untouched = cursor.base === undefined ? cursor.draft === current : cursor.draft === cursor.base;
  return { focus: cursor.focus, draft: untouched ? current : cursor.draft, base: current };
}

/**
 * Commit the focused cell. Enter always commits and counts as the user's review (even unchanged); leaving the cell
 * (a blur, Tab or an arrow key) commits only a changed value and then counts as review. A commit for a cell the cursor
 * is not on is ignored, so a late blur from the previous cell can never write the next cell's draft. An untouched
 * draft whose cell changed underneath (stale) commits the current value, never the old one.
 */
export function commitGridCell(state: GridState, rows: readonly GridRow[], cursor: GridCursor, at: GridAt, how: "enter" | "leave"): GridState {
  if (!sameCell(cursor.focus, at)) return state;
  if (!rows.some(row => row.index === at.index)) return state;
  const current = cellValue(rows, at);
  const typed = cursor.base === undefined ? cursor.draft !== current : cursor.draft !== cursor.base;
  const value = typed ? cursor.draft : current;
  if (how === "leave" && value === current) return state;
  return commitEdit(state, at.index, at.col, value, true);
}

/**
 * AC16 movement resolved against the CURRENT list (after the commit re-filtered it): Down/Enter go to the first row
 * after the one left (by source order), Up to the last row before it; Left/Right stay on that row when it is still
 * listed, else on the row that took its place. Left/Right move only with the caret at the text's edge (see moveCell).
 */
export function moveGridCell(visible: readonly GridRow[], from: GridAt, key: string, cols: number, caret?: Caret): GridAt | null {
  const step = moveCell({ row: 1, col: from.col }, key, { rows: 3, cols }, caret);
  if (!step) return null;
  const after = visible.find(row => row.index > from.index);
  const before = [...visible].reverse().find(row => row.index < from.index);
  if (step.row === 2) return after ? { index: after.index, col: from.col } : null;
  if (step.row === 0) return before ? { index: before.index, col: from.col } : null;
  const same = visible.find(row => row.index === from.index) ?? after ?? before;
  return same ? { index: same.index, col: step.col } : null;
}

/**
 * Codex r1 BLOCKING 2: the done screen and 「下載略過的列」 come from the commit response, keeping B-006 semantics. A sent
 * row the server reports as already stored (im_row_exists; counted in duplicateRows, nothing created) was not
 * imported by this confirm: it is skipped, and it is in the download with the 「這些資料已經存在」 reason.
 */
export function commitOutcome(sent: readonly GridRow[], gridSkipped: readonly GridRow[],
  result: { duplicateRows: number; warnings: readonly ImportIssue[]; errors: readonly ImportIssue[] }) {
  const existing = new Set(result.warnings.filter(issue => issue.key === "im_row_exists").map(issue => issue.line));
  const imported = sent.filter(row => !existing.has(row.line));
  const already = sent.filter(row => existing.has(row.line)).map(row => ({ ...row, exists: true }));
  const skipped = [...gridSkipped, ...already].sort((a, b) => a.index - b.index);
  // duplicateRows counts the same rows; a mismatch means the lines could not be matched, so do not over-report imports.
  const unmatched = Math.max(0, result.duplicateRows - already.length);
  return { imported: imported.length - Math.min(unmatched, imported.length), added: imported, skipped, skippedCount: skipped.length + unmatched };
}
