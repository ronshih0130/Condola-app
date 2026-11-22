import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import * as grid from "../lib/b058-import-grid";
import { fieldLabel, templateHeaders, type ImportField } from "./owner-import";

// B-058 Codex r3 (FAIL at c7aaf5a5) regression, MGT-117-AC6/AC16: after any commit that keeps focus, the cursor's baseline
// is the newly stored value. rebaseCursor is read from the module namespace; on c7aaf5a5 (no rebase) the fallback is the
// identity, which is exactly what that commit did, so these tests fail on their own assertions there.
type Cursor = grid.GridCursor;
type At = grid.GridAt;
const TODAY = "2026-11-21";
const label = (field: ImportField) => fieldLabel(field, "zh-TW");
const headers = templateHeaders("zh-TW");
const col = (header: string) => headers.indexOf(header);
const NOTE = col("備註"), START = col("起租日"), NAME = col("物件名稱");
function row(n: number, values: Record<string, string>) {
  const all: Record<string, string> = { 物件名稱: `大樓${n}`, 地址: `台北市測試路 ${n} 號`, 屋主姓名: "屋主", 出租型態: "整層", "戶別／樓層": `${n}F`,
    月租: "12000", 租客姓名: "王小明", 租客電話: "0912000111", 起租日: "2027-01-01", 到期日: "2028-12-31", 押金: "24000", 繳租日: "5", ...values };
  return headers.map(header => all[header] ?? "");
}
const mapping = grid.proposeMapping(headers).mapping;
function view(source: string[][], state: grid.GridState) {
  const table = grid.currentTable(source, state.edits);
  const base = { table, mapping: state.mapping, pending: state.pending, region: null, today: TODAY, fieldName: label };
  const first = grid.parseImportTable(base);
  const parsed = grid.parseImportTable({ ...base, verdicts: new Map(first.rows.map(r => [r.key, []])) });
  return { rows: parsed.rows, fix: parsed.rows.filter(r => grid.rowStanding(r, state.reviewed).needsWork), table };
}
/** The component's re-parse step: the fix, else c7aaf5a5's behaviour (no rebase). */
const rebase = (cursor: Cursor, rows: grid.GridRow[]): Cursor =>
  typeof grid.rebaseCursor === "function" ? grid.rebaseCursor(cursor, rows) : cursor;
const fresh = (): grid.GridState => ({ mapping, pending: mapping.map(() => false), edits: {}, reviewed: {} });

test("r3 BLOCKING (exact repro): 全部, last row note edited + Enter (focus stays), typed back to the original + blur → stores the original", () => {
  const source = [headers, row(1, { 備註: "first" }), row(2, { 備註: "original note" })];
  let state = fresh();
  let v = view(source, state);
  const at = { index: 1, col: NOTE };
  let cursor: Cursor = { ...grid.focusGridCell(v.rows, at), draft: "edited note" };
  state = grid.commitGridCell(state, v.rows, cursor, at, "enter");
  assert.equal(grid.moveGridCell(v.rows, at, "Enter", headers.length), null, "the last row: Enter does not move");
  v = view(source, state);
  cursor = rebase(cursor, v.rows);
  assert.equal(cursor.base, "edited note", "r3-baseline: the baseline is the stored value");
  cursor = { ...cursor, draft: "original note" };
  state = grid.commitGridCell(state, v.rows, cursor, at, "leave");
  v = view(source, state);
  assert.equal(state.edits[grid.cellKey(1, NOTE)], "original note", "r3-baseline: typing the old value back is stored");
  assert.equal(v.rows[1].request.notes, "original note", "r3-baseline: and sent");
});

type Path = { name: string; run: () => { state: grid.GridState; rows: grid.GridRow[]; cursor: Cursor; at: At; source: string[][] }; retype: string; shown: string };
const paths: Path[] = [
  { name: "Enter on the last row in 全部", retype: "大樓2", shown: "新名稱", run: () => {
    const source = [headers, row(1, {}), row(2, {})];
    const at = { index: 1, col: NAME };
    let state = fresh();
    const v = view(source, state);
    const cursor = { ...grid.focusGridCell(v.rows, at), draft: "新名稱" };
    state = grid.commitGridCell(state, v.rows, cursor, at, "enter");
    return { state, rows: view(source, state).rows, cursor, at, source };
  } },
  { name: "Enter in 要處理 on a row that stays open, with no row below", retype: "大樓1", shown: "新名稱", run: () => {
    const source = [headers, row(1, { 月租: "" })];
    const at = { index: 0, col: NAME };
    let state = fresh();
    const v = view(source, state);
    const cursor = { ...grid.focusGridCell(v.rows, at), draft: "新名稱" };
    state = grid.commitGridCell(state, v.rows, cursor, at, "enter");
    const after = view(source, state);
    assert.deepEqual(after.fix.map(r => r.index), [0], "the row is still open (rent)");
    assert.equal(grid.moveGridCell(after.fix, at, "Enter", headers.length), null);
    return { state, rows: after.rows, cursor, at, source };
  } },
  { name: "「套用建議」 on the focused cell", retype: "05/07/2027", shown: "2027-07-05", run: () => {
    const source = [headers, row(1, { 起租日: "05/07/2027", 月租: "" })];
    const at = { index: 0, col: START };
    let state = fresh();
    const v = view(source, state);
    const yellow = v.rows[0].cells[START].yellow!;
    let cursor = grid.focusGridCell(v.rows, at);
    state = grid.applySuggestion(state, 0, START, yellow);
    if (typeof grid.cursorAfterSuggestion === "function") cursor = grid.cursorAfterSuggestion(cursor, at, yellow);
    return { state, rows: view(source, state).rows, cursor, at, source };
  } },
  { name: "the column date fix on the focused cell", retype: "05/07/2027", shown: "2027-07-05", run: () => {
    const source = [headers, row(1, { 起租日: "05/07/2027", 月租: "" })];
    const at = { index: 0, col: START };
    let state = fresh();
    const v = view(source, state);
    const cursor = grid.focusGridCell(v.rows, at);
    state = grid.applyColumnFix(state, { kind: "dates", col: START }, v.rows);
    return { state, rows: view(source, state).rows, cursor, at, source };
  } },
  { name: "remapping the focused column (a date column becomes ISO)", retype: "2027/3/4", shown: "2027-03-04", run: () => {
    const source = [headers, row(1, { 備註: "2027/3/4", 月租: "" })];
    const at = { index: 0, col: NOTE };
    let state = fresh();
    const v = view(source, state);
    const cursor = grid.focusGridCell(v.rows, at);
    state = { ...state, mapping: grid.mapColumn(state.mapping, state.pending, START, null).mapping };
    state = { ...state, mapping: grid.mapColumn(state.mapping, state.pending, NOTE, "startDate").mapping };
    return { state, rows: view(source, state).rows, cursor, at, source };
  } },
];

test("r3 table: after every commit-and-stay path the cursor shows the stored value, and typing the old value back is stored", () => {
  for (const path of paths) {
    const { state: after, rows, cursor: before, at, source } = path.run();
    const cursor = rebase(before, rows);
    assert.equal(cursor.base, grid.cellValue(rows, at), `r3-baseline: ${path.name}: baseline = stored value`);
    assert.equal(cursor.draft, path.shown, `r3-baseline: ${path.name}: the input shows the stored value`);
    // Type the old value back and leave the cell.
    const typed = { ...cursor, draft: path.retype };
    const left = grid.commitGridCell(after, rows, typed, at, "leave");
    assert.equal(left.edits[grid.cellKey(at.index, at.col)], path.retype, `r3-baseline: ${path.name}: the typed value is stored`);
    assert.equal(view(source, left).table[at.index + 1][at.col], path.retype, `r3-baseline: ${path.name}: and is the cell's source`);
    // Leaving without typing stores nothing new.
    assert.equal(grid.commitGridCell(after, rows, cursor, at, "leave"), after, `${path.name}: untouched leave is a no-op`);
  }
});

test("r3: rebaseCursor keeps a typed draft, follows an untouched one, and is a no-op when in sync", () => {
  if (typeof grid.rebaseCursor !== "function") assert.fail("r3-baseline: rebaseCursor is missing");
  const rows = view([headers, row(1, { 備註: "now" })], fresh()).rows;
  const at = { index: 0, col: NOTE };
  const synced = { focus: at, draft: "x", base: "now" };
  assert.equal(grid.rebaseCursor(synced, rows), synced);
  assert.deepEqual(grid.rebaseCursor({ focus: at, draft: "old", base: "old" }, rows), { focus: at, draft: "now", base: "now" });
  assert.deepEqual(grid.rebaseCursor({ focus: at, draft: "typed", base: "old" }, rows), { focus: at, draft: "typed", base: "now" });
  const none = { focus: null, draft: "", base: "" };
  assert.equal(grid.rebaseCursor(none, rows), none);
  const gone = { focus: { index: 9, col: NOTE }, draft: "a", base: "a" };
  assert.equal(grid.rebaseCursor(gone, rows), gone);
  const app = readFileSync("src/components/v3/m/import/import-grid.tsx", "utf8");
  assert.match(app, /useLayoutEffect\(\(\) => \{ setCursor\(previous => rebaseCursor\(previous, parsed\.rows\)\); \}, \[parsed\.rows\]\);/,
    "r3-baseline: every re-parse rebases the cursor");
});
