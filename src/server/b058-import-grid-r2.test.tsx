import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import * as grid from "../lib/b058-import-grid";
import { fieldLabel, templateHeaders, type ImportField } from "./owner-import";

// B-058 Codex r2 (FAIL at a2831eb4) regressions, MGT-117-AC6/AC16. The helpers are read from the module namespace and,
// where a2831eb4 had none, the test falls back to exactly what a2831eb4's component did, so on that commit these tests
// fail on their own assertions (not on a missing import).
type Cursor = grid.GridCursor;
type At = grid.GridAt;
const TODAY = "2026-11-21";
const label = (field: ImportField) => fieldLabel(field, "zh-TW");
const headers = templateHeaders("zh-TW").map(header => header === "備註" ? "備註欄位" : header);
const NOTE = headers.indexOf("備註欄位");
const START = headers.indexOf("起租日");
function row(n: number, values: Record<string, string>) {
  const all: Record<string, string> = { 物件名稱: `大樓${n}`, 地址: `台北市測試路 ${n} 號`, 屋主姓名: "屋主", 出租型態: "整層", "戶別／樓層": `${n}F`,
    月租: "12000", 租客姓名: "王小明", 租客電話: "0912000111", 到期日: "2028-12-31", 押金: "24000", 繳租日: "5", ...values };
  return headers.map(header => all[header] ?? "");
}
const proposal = grid.proposeMapping(headers);
function view(source: string[][], state: grid.GridState) {
  const table = grid.currentTable(source, state.edits);
  const base = { table, mapping: state.mapping, pending: state.pending, region: null, today: TODAY, fieldName: label };
  const first = grid.parseImportTable(base);
  const parsed = grid.parseImportTable({ ...base, verdicts: new Map(first.rows.map(r => [r.key, []])) });
  return { rows: parsed.rows, fix: parsed.rows.filter(r => grid.rowStanding(r, state.reviewed).needsWork) };
}
/** The component's focus handler: the fixed helper, else a2831eb4's `focusGridCell(parsed.rows, at)`. */
const onFocus = (cursor: Cursor, rows: grid.GridRow[], at: At): Cursor =>
  typeof grid.refocusGridCell === "function" ? grid.refocusGridCell(cursor, rows, at) : grid.focusGridCell(rows, at);
/** The component's 「套用建議」 cursor update: the fixed helper, else a2831eb4 re-focusing from the pre-apply rows. */
const afterSuggest = (cursor: Cursor, rowsBefore: grid.GridRow[], at: At, yellow: grid.GridYellow): Cursor =>
  typeof grid.cursorAfterSuggestion === "function" ? grid.cursorAfterSuggestion(cursor, at, yellow)
    : cursor.focus ? grid.focusGridCell(rowsBefore, cursor.focus) : { focus: null, draft: "" };

test("r2 BLOCKING (MGT-117-AC6): mouse 「套用建議」 then leaving the cell keeps the applied value", () => {
  // A yellow date in a row that still has another unresolved cell (a guessed-header note), so it stays in 要處理.
  const source = [headers, row(1, { 起租日: "05/07/2027", 備註欄位: "看一下" })];
  let state: grid.GridState = { mapping: proposal.mapping, pending: proposal.pending, edits: {}, reviewed: {} };
  let v = view(source, state);
  const at = { index: 0, col: START };
  const yellow = v.rows[0].cells[START].yellow!;
  assert.equal(yellow.value, "2027-07-05");
  let cursor = grid.focusGridCell(v.rows, at);
  assert.equal(cursor.draft, "05/07/2027");
  // Click 套用建議 (mouse-down is prevented, so the input keeps focus and no new focus event follows).
  const before = v.rows;
  state = grid.applySuggestion(state, 0, START, yellow);
  cursor = afterSuggest(cursor, before, at, yellow);
  v = view(source, state);
  assert.deepEqual(v.fix.map(r => r.index), [0], "the row still has its unresolved note");
  assert.equal(cursor.draft, "2027-07-05", "r2-stale-draft: the cursor holds the applied value");
  // Leave the cell (blur).
  const left = grid.commitGridCell(state, v.rows, cursor, at, "leave");
  assert.equal(left.edits[grid.cellKey(0, START)], "2027-07-05", "r2-stale-draft: the blur does not write the old draft back");
  assert.equal(view(source, left).rows[0].cells[START].value, "2027-07-05");
  // Defence in depth: even a stale cursor (draft = its untouched base) never writes the old value back.
  const stale = grid.focusGridCell(before, at);
  assert.equal(grid.commitGridCell(state, v.rows, stale, at, "leave").edits[grid.cellKey(0, START)], "2027-07-05", "r2-stale-draft: stale cursor");
  // A floor/room split moves the cursor on the room cell too.
  if (typeof grid.cursorAfterSuggestion === "function") {
    const split = { kind: "split" as const, suggestion: "3樓／2", value: "3樓", room: { col: 7, value: "2" } };
    assert.deepEqual(grid.cursorAfterSuggestion({ focus: { index: 4, col: 7 }, draft: "", base: "" }, { index: 4, col: 6 }, split),
      { focus: { index: 4, col: 7 }, draft: "2", base: "2" });
    const other = { focus: { index: 5, col: 1 }, draft: "x", base: "y" };
    assert.equal(grid.cursorAfterSuggestion(other, { index: 4, col: 6 }, split), other, "another cell's cursor is untouched");
  }
});

test("r2 SHOULD (MGT-117-AC16): Tab into the suggestion panel and back (Shift+Tab or Escape) keeps the typed draft; moving on commits it", () => {
  const source = [headers, row(1, { 起租日: "2027-01-01", 備註欄位: "原本" }), row(2, { 起租日: "2027-01-01", 備註欄位: "第二列" })];
  const state: grid.GridState = { mapping: proposal.mapping, pending: proposal.pending, edits: {}, reviewed: {} };
  const v = view(source, state);
  const at = { index: 0, col: NOTE };
  for (const back of ["Shift+Tab", "Escape"]) {
    let cursor = grid.focusGridCell(v.rows, at);
    cursor = { ...cursor, draft: "edited note" };
    // Tab into the panel: the blur goes into [data-imp-panel], which is not leaving the cell (nothing is committed).
    // Shift+Tab / Escape from the panel focuses the cell input again: one focus event on the same cell.
    cursor = onFocus(cursor, v.rows, at);
    assert.equal(cursor.draft, "edited note", `r2-panel-draft: ${back} back keeps what was typed`);
    // Moving on (ArrowDown leaves the cell) commits it and counts as the user's review.
    const moved = grid.commitGridCell(state, v.rows, cursor, at, "leave");
    assert.equal(moved.edits[grid.cellKey(0, NOTE)], "edited note", `r2-panel-draft: ${back} then moving on stores the edit`);
    assert.ok(moved.reviewed[grid.cellKey(0, NOTE)]);
    assert.deepEqual(grid.moveGridCell(view(source, moved).fix, at, "ArrowDown", headers.length), { index: 1, col: NOTE });
  }
  // A focus on another cell still starts from that cell's own value.
  const other = onFocus({ focus: at, draft: "edited note", base: "原本" }, v.rows, { index: 1, col: NOTE });
  assert.equal(other.draft, "第二列");
});

test("r2 wiring: the component uses the fixed cursor helpers and commits a typed draft when the panel is left onward", () => {
  const app = readFileSync("src/components/v3/m/import/import-grid.tsx", "utf8");
  assert.match(app, /setCursor\(previous => refocusGridCell\(previous, parsed\.rows, at\)\);/, "r2-panel-draft: focus events keep the same cell's draft");
  assert.match(app, /setCursor\(previous => cursorAfterSuggestion\(previous, \{ index: row\.index, col \}, yellow\)\);/, "r2-stale-draft: 套用建議 updates the cursor");
  assert.doesNotMatch(app, /focusGridCell\(parsed\.rows, cursor\.focus\)/, "r2-stale-draft: no pre-apply refocus");
  assert.match(app, /function onPanelBlur[\s\S]{0,400}commitAt\(at, "leave"\);/, "r2-panel-draft: Tab onward from the panel commits");
  const view = readFileSync("src/components/v3/m/import/import-grid-view.tsx", "utf8");
  assert.match(view, /onBlur=\{event => on\?\.panelBlur\?\.\(event, \{ index: active\.row\.index, col: active\.col \}\)\}/, "r2-panel-draft: panel blur wired");
});
