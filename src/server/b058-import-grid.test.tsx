import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import postcss from "postcss";
import ts from "typescript";
import { makeT } from "../i18n";
import { brandV3ImportGridCopy } from "../i18n/lanes/brand-v3-import-grid";
import { DESKTOP_QUERY, desktopStore, gateMode } from "../lib/b058-desktop-gate";
import {
  applyColumnFix, applySuggestion, cellKey, commitEdit, currentTable, floorRoomSplit, gridSummary, headerSignature, mapColumn,
  moveCell, normalizeSignatureHeaders, parseImportTable, proposeMapping, readGridDate, rememberedFits, rowStanding, rowsToCheck,
  skippedRowsCsv, type GridMapping, type GridState,
} from "../lib/b058-import-grid";
import { ImportGate } from "../components/v3/m/import/import-grid";
import { ImportDoneView, ImportErrorView, ImportGridView, ImportLoadingView, ImportUploadView } from "../components/v3/m/import/import-grid-view";
import { brandV3EnabledForOrg } from "./brand-v3";
import { GRID_SKIPPED_MAX, importGridEnabledForOrg, isGridMapping, parseGridAudit } from "./b058-import-grid";
import * as errorsModule from "./errors";
import { FlowError } from "./errors";
import { readCappedJson } from "./read-capped-json";
import { IMPORT_NOTICE, fieldLabel, templateHeaders, type ImportField, type ImportIssue } from "./owner-import";
import { can } from "./perms";
import { readImportBody } from "./import-batch";

// B-058 / DO-2 desktop import grid + phone notice (MGT-117-AC1…AC17; PLT-42 stays release-blocked, no model call).
const requireHere = createRequire(import.meta.url);
const read = (path: string) => readFileSync(path, "utf8");
const TODAY = "2026-11-21";
const ORG = "00000000-0000-4000-8000-000000000001";
const label = (field: ImportField) => fieldLabel(field, "zh-TW");
const zh = templateHeaders("zh-TW");
const col = (field: ImportField) => zh.indexOf(label(field));

/** A template-shaped row (every column), overridden by field. */
function dataRow(overrides: Partial<Record<ImportField, string>> = {}) {
  const base: Partial<Record<ImportField, string>> = {
    propertyName: "測試大樓", address: "台北市測試路 1 號", ownerName: "測試屋主", rentalMode: "整層", unitLabel: "5F",
    rent: "12000", tenantName: "王小明", tenantPhone: "0912000111", startDate: "2027-01-01", endDate: "2027-12-31",
    deposit: "24000", dueDay: "5",
  };
  const merged = { ...base, ...overrides };
  return zh.map((_, index) => {
    const field = Object.keys(merged).find(key => col(key as ImportField) === index) as ImportField | undefined;
    return field ? merged[field] ?? "" : "";
  });
}
function grid(rows: string[][], options: { mapping?: GridMapping; pending?: boolean[]; verdicts?: Map<string, ImportIssue[]> } = {}) {
  const table = [zh, ...rows];
  const proposal = proposeMapping(zh);
  return parseImportTable({ table, mapping: options.mapping ?? proposal.mapping, pending: options.pending ?? proposal.pending,
    region: null, today: TODAY, verdicts: options.verdicts, fieldName: label });
}
/** Every row checked by the server with no issue (the preview's clean verdict). */
function checked(rows: string[][], options: { mapping?: GridMapping; pending?: boolean[] } = {}) {
  const first = grid(rows, options);
  return grid(rows, { ...options, verdicts: new Map(first.rows.map(row => [row.key, []])) });
}

test("MGT-117-AC4: template headers map exactly; an alias guess is a yellow (pending) proposal; ID columns never map", () => {
  const exact = proposeMapping(zh);
  assert.equal(exact.mapping.filter(Boolean).length, zh.length, "every template header maps to its own field");
  assert.equal(exact.mapping[col("startDate")], "startDate");
  assert.ok(exact.pending.every(value => value === false));
  const guessed = proposeMapping(["起租日期", "租客電話號碼", "身分證字號", "姓名", "隨便"]);
  assert.deepEqual(guessed.mapping, ["startDate", "tenantPhone", null, null, null]);
  assert.deepEqual(guessed.pending, [true, true, false, false, false]);
  // A remembered mapping fits only the same column count, never maps an ID column, and never repeats a field.
  assert.deepEqual(rememberedFits(["startDate", null, "notes", null, null], ["起租日期", "a", "身分證字號", "b", "c"]), ["startDate", null, null, null, null]);
  assert.equal(rememberedFits(["startDate"], ["a", "b"]), null);
  assert.equal(rememberedFits(["startDate", "startDate"], ["a", "b"]), null);
  assert.equal(rememberedFits(["nope", null], ["a", "b"]), null);
});

test("MGT-117-AC5: the importer's date forms show as ISO with no flag; day/month order guesses are yellow; nothing is ROC-worded", () => {
  assert.deepEqual(readGridDate("2026/5/1", TODAY), { iso: "2026-05-01", ambiguous: false });
  assert.deepEqual(readGridDate("115/1/5", TODAY), { iso: "2026-01-05", ambiguous: false });
  assert.deepEqual(readGridDate("46143", TODAY), { iso: "2026-05-01", ambiguous: false });
  assert.deepEqual(readGridDate("05/07/2026", TODAY), { iso: "2026-07-05", ambiguous: true });
  assert.deepEqual(readGridDate("5/7", TODAY), { iso: "2026-07-05", ambiguous: true });
  assert.deepEqual(readGridDate("25/12/2026", TODAY), { iso: "2026-12-25", ambiguous: false });
  assert.deepEqual(readGridDate("12/25/2026", TODAY), { iso: "2026-12-25", ambiguous: false });
  assert.deepEqual(readGridDate("07/07/2026", TODAY), { iso: "2026-07-07", ambiguous: false });
  assert.equal(readGridDate("31/31/2026", TODAY), null);
  assert.equal(readGridDate("下個月", TODAY), null);
  const parsed = grid([dataRow({ startDate: "2027/1/1", endDate: "116/12/31" }), dataRow({ unitLabel: "6F", startDate: "05/07/2027" })]);
  assert.equal(parsed.rows[0].cells[col("startDate")].value, "2027-01-01");
  assert.equal(parsed.rows[0].cells[col("endDate")].value, "2027-12-31");
  assert.equal(parsed.rows[0].cells[col("startDate")].yellow, null);
  assert.deepEqual(parsed.rows[1].cells[col("startDate")].yellow, { kind: "date", suggestion: "2027-07-05", value: "2027-07-05" });
  assert.equal(parsed.rows[1].cells[col("startDate")].value, "05/07/2027", "a yellow cell keeps what was typed");
  // AC5 / DECISIONS 11-12 10:51: no 民國 or 西元 in any copy or rendered state.
  for (const locale of ["zh-TW", "en"] as const) {
    for (const value of Object.values(brandV3ImportGridCopy(locale))) assert.doesNotMatch(value, /民國|西元/);
  }
  const html = renderToStaticMarkup(<ImportGridView {...viewProps(parsed, {})} mode="all" />);
  assert.doesNotMatch(html, /民國|西元/);
});

test("MGT-117-AC5: 「三樓之二」 on a by-room row is a yellow floor/room split; applying writes both cells", () => {
  assert.deepEqual(floorRoomSplit("三樓之二"), { floor: 3, room: 2 });
  assert.deepEqual(floorRoomSplit("12F之3"), { floor: 12, room: 3 });
  assert.deepEqual(floorRoomSplit("二十一樓之十"), { floor: 21, room: 10 });
  assert.equal(floorRoomSplit("三樓"), null);
  const rows = [dataRow({ rentalMode: "分租", unitLabel: "三樓之二", roomLabel: "" })];
  const parsed = grid(rows);
  const yellow = parsed.rows[0].cells[col("unitLabel")].yellow;
  assert.deepEqual(yellow, { kind: "split", suggestion: "3樓／2", value: "3樓", room: { col: col("roomLabel"), value: "2" } });
  const state = applySuggestion(blank(), 0, col("unitLabel"), yellow!);
  assert.equal(state.edits[cellKey(0, col("unitLabel"))], "3樓");
  assert.equal(state.edits[cellKey(0, col("roomLabel"))], "2");
  assert.ok(state.reviewed[cellKey(0, col("unitLabel"))]);
  // A whole-unit row keeps the label (no split, no yellow).
  assert.equal(grid([dataRow({ unitLabel: "三樓之二" })]).rows[0].cells[col("unitLabel")].yellow, null);
});

function blank(mapping: GridMapping = proposeMapping(zh).mapping): GridState {
  return { mapping, pending: mapping.map(() => false), edits: {}, reviewed: {} };
}

test("MGT-117-AC6/AC8: red is a certain error; an untouched yellow row is never importable; resolving it moves it into X", () => {
  const rows = [dataRow(), dataRow({ unitLabel: "6F", rent: "" }), dataRow({ unitLabel: "7F", startDate: "05/07/2027" })];
  let state = blank();
  const parse = () => {
    const table = currentTable([zh, ...rows], state.edits);
    const first = parseImportTable({ table, mapping: state.mapping, region: null, today: TODAY, fieldName: label });
    return parseImportTable({ table, mapping: state.mapping, region: null, today: TODAY, fieldName: label,
      verdicts: new Map(rowsToCheck(first.rows).map(row => [row.key, []])) });
  };
  let parsed = parse();
  assert.ok(parsed.rows[1].cells[col("rent")].red.some(issue => issue.key === "im_e_req"), "missing rent is red on its cell");
  let summary = gridSummary(parsed.rows, state.reviewed);
  assert.deepEqual(summary.importable.map(row => row.line), [2]);
  assert.deepEqual(summary.skipped.map(row => row.line), [3, 4]);
  assert.deepEqual(summary.needsWork.map(row => row.line), [3, 4]);
  // The untouched yellow row stays out of the commit.
  assert.equal(rowStanding(parsed.rows[2], state.reviewed).unresolved, true);
  assert.equal(rowStanding(parsed.rows[2], state.reviewed).importable, false);
  // Resolve it with 「套用建議」: it becomes importable once the preview has checked its new content.
  state = applySuggestion(state, 2, col("startDate"), parsed.rows[2].cells[col("startDate")].yellow!);
  parsed = parse();
  summary = gridSummary(parsed.rows, state.reviewed);
  assert.deepEqual(summary.importable.map(row => row.line), [2, 4]);
  assert.equal(parsed.rows[2].cells[col("startDate")].value, "2027-07-05");
  // Fix the red cell by an edit that passes validation.
  state = commitEdit(state, 1, col("rent"), "13000");
  parsed = parse();
  summary = gridSummary(parsed.rows, state.reviewed);
  assert.deepEqual([summary.importable.length, summary.skipped.length, summary.needsWork.length], [3, 0, 0]);
});

test("MGT-117-AC6: a yellow cell committed unchanged with Enter counts as reviewed; an invalid value then stays red", () => {
  const rows = [dataRow({ startDate: "05/07/2027" })];
  const parsed = checked(rows);
  let state = blank();
  // Passing over the cell (arrow keys, Tab or a click elsewhere blur it unchanged) is not a review: it stays yellow.
  const passed = commitEdit(state, 0, col("startDate"), "05/07/2027", false);
  assert.equal(rowStanding(parsed.rows[0], passed.reviewed).unresolved, true, "an unchanged blur never resolves a yellow cell");
  state = commitEdit(state, 0, col("startDate"), "05/07/2027");
  const standing = rowStanding(parsed.rows[0], state.reviewed);
  assert.equal(standing.unresolved, false);
  assert.equal(standing.red, true, "the unchanged text is not a date the importer accepts");
  assert.equal(standing.importable, false);
  // A header guess with a valid value: committing a cell resolves that cell; confirming the column resolves all.
  const headers = ["物件名稱", "地址", "屋主姓名", "出租型態", "戶別／樓層", "月租金額"];
  const proposal = proposeMapping(headers);
  assert.equal(proposal.mapping[5], "rent");
  assert.equal(proposal.pending[5], true);
  const table = [headers, ["A", "台北市 1 號", "屋主", "整層", "5F", "12000"], ["B", "台北市 2 號", "另一位屋主", "整層", "6F", "9000"]];
  const parse = (pending: boolean[]) => {
    const first = parseImportTable({ table, mapping: proposal.mapping, pending, region: null, today: TODAY, fieldName: label });
    return parseImportTable({ table, mapping: proposal.mapping, pending, region: null, today: TODAY, fieldName: label,
      verdicts: new Map(first.rows.map(row => [row.key, []])) });
  };
  const before = parse(proposal.pending);
  assert.deepEqual(before.rows[0].cells[5].yellow, { kind: "header", suggestion: "月租", value: "12000" });
  assert.equal(gridSummary(before.rows, {}).importable.length, 0);
  assert.equal(gridSummary(before.rows, commitEdit(blank(proposal.mapping), 0, 5, "12000").reviewed).importable.length, 1);
  const confirmed = applyColumnFix({ ...blank(proposal.mapping), pending: proposal.pending }, { kind: "map", col: 5, field: "rent" }, before.rows);
  assert.deepEqual(confirmed.pending, [false, false, false, false, false, false]);
  assert.equal(gridSummary(parse(confirmed.pending).rows, confirmed.reviewed).importable.length, 2);
});

test("MGT-117-AC8/AC14: rows already in Condola or not yet checked by the preview are skipped, never sent", () => {
  const rows = [dataRow(), dataRow({ unitLabel: "6F" })];
  const first = grid(rows);
  assert.deepEqual(rowsToCheck(first.rows).map(row => row.line), [2, 3]);
  assert.equal(gridSummary(first.rows, {}).waiting, 2);
  assert.equal(gridSummary(first.rows, {}).importable.length, 0);
  const verdicts = new Map<string, ImportIssue[]>([
    [first.rows[0].key, []],
    [first.rows[1].key, [{ line: 3, severity: "warn", key: "im_row_exists" }]],
  ]);
  const after = grid(rows, { verdicts });
  const summary = gridSummary(after.rows, {});
  assert.deepEqual(summary.importable.map(row => row.line), [2]);
  assert.deepEqual(summary.skipped.map(row => row.line), [3]);
  assert.equal(summary.needsWork.length, 0, "an existing row is not something to fix");
  // A server or commit error lands as red on the field's cell.
  const conflict = grid(rows, { verdicts: new Map([[first.rows[0].key, [{ line: 2, severity: "error", key: "im_e_occupied" }]], [first.rows[1].key, []]]) });
  assert.ok(conflict.rows[0].cells[col("unitLabel")].red.some(issue => issue.key === "im_e_occupied"));
});

test("MGT-117-AC4: unmapped required fields are reported; the row's own error is not on any cell", () => {
  const proposal = proposeMapping(zh);
  const mapping = mapColumn(proposal.mapping, proposal.pending, col("rent"), null).mapping;
  const parsed = grid([dataRow()], { mapping });
  assert.deepEqual(parsed.missing, ["rent"]);
  assert.ok(parsed.rows[0].rowIssues.some(issue => issue.key === "im_e_req"));
  assert.equal(gridSummary(parsed.rows, {}).importable.length, 0);
});

test("MGT-117-AC10: header signature = SHA-256 of JSON.stringify(trim → NFKC → lower-case → collapsed whitespace)", async () => {
  assert.deepEqual(normalizeSignatureHeaders(["  Ｒｅｎｔ  ", "Tenant \t  Name", "起租日"]), ["rent", "tenant name", "起租日"]);
  const a = await headerSignature(["Rent", "Tenant Name"]);
  assert.match(a, /^[0-9a-f]{64}$/);
  assert.equal(await headerSignature([" ｒｅｎｔ ", "tenant   name"]), a);
  assert.notEqual(await headerSignature(["Tenant Name", "Rent"]), a, "order matters");
  assert.notEqual(await headerSignature(["Rent", "Tenant Name", ""]), a, "count matters");
  // Codex r2 SHOULD: no delimiter join, so a header that contains the old delimiter cannot collide.
  assert.notEqual(await headerSignature(["a\u001Fb", "c"]), await headerSignature(["a", "b\u001Fc"]));
  const { createHash } = await import("node:crypto");
  assert.equal(a, createHash("sha256").update(JSON.stringify(["rent", "tenant name"])).digest("hex"));
});

test("MGT-117-AC8: 「下載略過的列」 is the skipped rows only, current values, with one reason column", () => {
  const rows = [dataRow(), dataRow({ unitLabel: "6F", rent: "" })];
  const parsed = checked(rows);
  const summary = gridSummary(parsed.rows, {});
  const t = makeT("zh-TW");
  const csv = skippedRowsCsv(zh, summary.skipped, t("im_problem_col"), row => row.cells.flatMap(cell => cell.red.map(issue => t(issue.key, issue.vars))).join("；"));
  assert.deepEqual(csv[0], [...zh, "問題"]);
  assert.equal(csv.length, 2);
  assert.equal(csv[1][col("unitLabel")], "6F");
  assert.match(csv[1][zh.length], /缺少「月租」/);
});

test("MGT-117-AC16 arrow keys and AC15 column fixes are pure reducers", () => {
  const dims = { rows: 3, cols: 4 };
  assert.deepEqual(moveCell({ row: 1, col: 1 }, "ArrowUp", dims), { row: 0, col: 1 });
  assert.deepEqual(moveCell({ row: 1, col: 1 }, "ArrowDown", dims), { row: 2, col: 1 });
  assert.deepEqual(moveCell({ row: 1, col: 1 }, "Enter", dims), { row: 2, col: 1 });
  assert.equal(moveCell({ row: 2, col: 1 }, "ArrowDown", dims), null);
  assert.equal(moveCell({ row: 0, col: 0 }, "ArrowLeft", dims), null);
  assert.deepEqual(moveCell({ row: 1, col: 1 }, "ArrowLeft", dims, { start: 0, end: 0, length: 3 }), { row: 1, col: 0 });
  assert.equal(moveCell({ row: 1, col: 1 }, "ArrowLeft", dims, { start: 2, end: 2, length: 3 }), null, "caret inside the text edits");
  assert.equal(moveCell({ row: 1, col: 1 }, "ArrowRight", dims, { start: 0, end: 3, length: 3 }), null, "a selection edits");
  assert.deepEqual(moveCell({ row: 1, col: 1 }, "ArrowRight", dims, { start: 3, end: 3, length: 3 }), { row: 1, col: 2 });
  assert.equal(moveCell({ row: 1, col: 1 }, "a", dims), null);
  // Mapping a column to a field takes it away from any other column, and confirms the column.
  const mapped = mapColumn(["rent", null, "notes"], [false, true, false], 1, "rent");
  assert.deepEqual(mapped, { mapping: [null, "rent", "notes"], pending: [false, false, false] });
  // 「把這一欄的日期都轉成 2026-05-01 這種格式？」 applies every yellow date in that column, and nothing else.
  const rows = [dataRow({ startDate: "05/07/2027" }), dataRow({ unitLabel: "6F", startDate: "06/08/2027", endDate: "05/12/2027" })];
  const parsed = grid(rows);
  const fixed = applyColumnFix(blank(), { kind: "dates", col: col("startDate") }, parsed.rows);
  assert.equal(fixed.edits[cellKey(0, col("startDate"))], "2027-07-05");
  assert.equal(fixed.edits[cellKey(1, col("startDate"))], "2027-08-06");
  assert.equal(fixed.edits[cellKey(1, col("endDate"))], undefined);
});

class FakeMedia {
  matches: boolean;
  listeners = new Set<() => void>();
  constructor(matches: boolean) { this.matches = matches; }
  addEventListener(_type: "change", listener: () => void) { this.listeners.add(listener); }
  removeEventListener(_type: "change", listener: () => void) { this.listeners.delete(listener); }
  set(matches: boolean) { this.matches = matches; for (const listener of [...this.listeners]) listener(); }
}

test("MGT-117-AC17 phone gate: decided by matchMedia(min-width: 64em) on mount and on every change; nothing mounts below it", () => {
  const media = new FakeMedia(true);
  const queries: string[] = [];
  const store = desktopStore({ matchMedia: query => { queries.push(query); return media; } });
  assert.equal(store.getServerSnapshot(), null);
  assert.equal(gateMode(store.getServerSnapshot()), "pending");
  assert.equal(gateMode(store.getSnapshot()), "desktop");
  let changes = 0;
  const stop = store.subscribe(() => { changes += 1; });
  media.set(false);
  assert.equal(changes, 1);
  assert.equal(gateMode(store.getSnapshot()), "phone", "a viewport that shrinks mid-session leaves the grid");
  stop();
  media.set(true);
  assert.equal(changes, 1, "unsubscribed");
  assert.ok(queries.every(query => query === DESKTOP_QUERY && query === "(min-width: 64em)"));
  assert.equal(gateMode(desktopStore(undefined).getSnapshot()), "pending", "no matchMedia: undecided, skeleton only");
  // What each decision mounts. Pending (server render, hydration) and phone mount no upload, parse or grid.
  const html = (mode: "pending" | "phone" | "desktop") => renderToStaticMarkup(<ImportGate mode={mode} />);
  for (const mode of ["pending", "phone"] as const) {
    const markup = html(mode);
    assert.doesNotMatch(markup, /type="file"|<table|imp-upload|imp-grid|imp-drop|imp-template/, mode);
  }
  assert.match(html("pending"), /data-testid="imp-skeleton"/);
  const phone = html("phone");
  assert.match(phone, /批次匯入請用電腦/);
  // Spec-Change: hub tone-formal-r16.md § 第 16b 輪 (Ron 2026-11-30 「A 全部照建議改 (Recommended)」): pre-r16 3.0 strings, built pages too.
  assert.match(phone, /大量匯入請使用電腦操作，手機版不提供此功能。/);
  assert.match(phone, /複製連結/);
  assert.doesNotMatch(phone, /btn pri|<a |href=/, "no primary action into the grid; no link elsewhere");
  assert.match(html("desktop"), /data-testid="imp-upload"/);
  assert.match(html("desktop"), /type="file"/);
  // The client gate reads that store through useSyncExternalStore (server snapshot = skeleton).
  const source = read("src/components/v3/m/import/import-grid.tsx");
  assert.match(source, /useSyncExternalStore\(DESKTOP\.subscribe, DESKTOP\.getSnapshot, DESKTOP\.getServerSnapshot\)/);
  assert.doesNotMatch(read("public/brand/v3/import-grid.css"), /@media[^{]*(max|min)-width[^{]*\{[^}]*display:\s*none/, "no CSS-only hiding of the grid");
});

function viewProps(parsed: ReturnType<typeof grid>, reviewed: Record<string, true>) {
  const summary = gridSummary(parsed.rows, reviewed);
  const proposal = proposeMapping(zh);
  return {
    locale: "zh-TW" as const, headers: zh, mapping: proposal.mapping, pending: proposal.pending, ignored: parsed.ignored,
    rows: parsed.rows, reviewed, mode: "fix" as const, focus: null, draft: "", dialog: null, notices: [],
    counts: { total: summary.total, needsWork: summary.needsWork.length, importable: summary.importable.length, skipped: summary.skipped.length },
    canConfirm: summary.importable.length > 0, fieldName: label, reason: (issue: ImportIssue) => makeT("zh-TW")(issue.key, issue.vars),
  };
}

test("MGT-222-AC5: the notice stands beside its row in both views; the row stays importable", () => {
  const lines = [dataRow(), dataRow({ unitLabel: "6F" })], vars = { a: "河岸大樓", b: "河岸" };
  // As the server's preview sends it.
  const parsed = grid(lines, { verdicts: new Map(grid(lines).rows.map((row, at) => [row.key, at === 1 ? [{ line: row.line, severity: "warn" as const, key: IMPORT_NOTICE, vars }] : []])) });
  assert.equal(gridSummary(parsed.rows, {}).importable.length, 2);
  for (const mode of ["fix", "all"] as const) {
    const html = renderToStaticMarkup(<ImportGridView {...viewProps(parsed, {})} mode={mode} />);
    assert.equal(html.match(/data-testid="imp-row"/g)?.length, mode === "fix" ? 1 : 2, mode);
    assert.match(html, /<tr data-testid="imp-row-notice"><td colSpan="\d+"><p[^>]*>租多啦沒有名稱為「河岸」的物件。這個地址的這一戶登記在「河岸大樓」，匯入後，租約會放在「河岸大樓」。<\/p>/);
    assert.match(html, /要處理 0 筆/);
  }
});

test("MGT-117-AC4…AC9, AC13: the grid states carry the approved copy, the toggle, the legend and the sticky bar", () => {
  const parsed = checked([dataRow(), dataRow({ unitLabel: "6F", rent: "" }), dataRow({ unitLabel: "7F", startDate: "05/07/2027" })]);
  const fix = renderToStaticMarkup(<ImportGridView {...viewProps(parsed, {})} />);
  assert.match(fix, /data-mode="fix"/);
  assert.match(fix, /要處理 2 筆/);
  assert.match(fix, /全部 3 筆/);
  assert.match(fix, /紅底：確定有錯，需要修改。黃底：AI 不太確定，請你查看。/);
  assert.match(fix, /你確認前不會寫入任何資料，AI 不會自己匯入。/);
  assert.match(fix, /我們只會送解析需要的欄位，不會拿你的客戶資料去做訓練。/);
  assert.match(fix, /1 筆可匯入、2 筆略過/);
  assert.match(fix, /確認匯入/);
  assert.match(fix, /下載略過的列/);
  assert.doesNotMatch(fix, /套用建議|data-testid="imp-cell-panel"/, "the suggestion shows only for the hovered or focused cell");
  // imp-grid-hover: the focused (or hovered) flagged cell's reason and 「套用建議：{內容}」, above the table.
  const focused = renderToStaticMarkup(<ImportGridView {...viewProps(parsed, {})} focus={{ index: 2, col: col("startDate") }} />);
  assert.match(focused, /role="group" aria-label="儲存格建議"/);
  assert.match(focused, /日期格式還不確定/);
  assert.match(focused, /套用建議：2027-07-05/);
  const hovered = renderToStaticMarkup(<ImportGridView {...viewProps(parsed, {})} peek={{ index: 1, col: col("rent") }} />);
  assert.match(hovered, /缺少「月租」/);
  assert.doesNotMatch(hovered, /套用建議/, "a red cell is fixed by an edit, not a suggestion");
  assert.doesNotMatch(renderToStaticMarkup(<ImportGridView {...viewProps(parsed, {})} focus={{ index: 1, col: 0 }} />), /imp-cell-panel/, "an OK cell has no panel");
  assert.equal(fix.match(/data-testid="imp-row"/g)?.length, 2, "要處理 shows only rows to handle");
  assert.match(fix, /aria-label="起租日 對應欄"/);
  assert.match(fix, /（不匯入）/);
  assert.match(fix, /data-state="red"/);
  assert.match(fix, /data-state="yellow"/);
  const all = renderToStaticMarkup(<ImportGridView {...viewProps(parsed, {})} mode="all" />);
  assert.equal(all.match(/data-testid="imp-row"/g)?.length, 3);
  const dialog = renderToStaticMarkup(<ImportGridView {...viewProps(parsed, {})} dialog={{ kind: "map", col: 0, field: "startDate" }} />);
  assert.match(dialog, /把這一欄都對成「起租日」？/);
  assert.match(dialog, />套用</);
  assert.match(dialog, />取消</);
  const dates = renderToStaticMarkup(<ImportGridView {...viewProps(parsed, {})} dialog={{ kind: "dates", col: col("startDate") }} />);
  assert.match(dates, /把這一欄的日期都轉成 2026-05-01 這種格式？/);
  // Every control in the sheet is a ≥44px target and the sheet is tokens only, scoped like the other v3 sheets.
  const css = read("public/brand/v3/import-grid.css");
  postcss.parse(css).walkRules(rule => {
    if (rule.parent?.type === "atrule" && /keyframes/.test((rule.parent as postcss.AtRule).name)) return;
    for (const selector of rule.selectors) assert.ok(selector.startsWith('html[data-brand="v2"][data-brand-v3] '), selector);
  });
  assert.doesNotMatch(css, /gradient\(|#[a-f0-9]{3,8}\b|rgba?\(/i);
  for (const selector of [".v3-imp .btn", ".v3-imp-seg button", ".v3-imp-cell", ".v3-imp-map", ".v3-imp-head"]) {
    assert.match(css, new RegExp(`${selector.replace(/[.]/g, "\\.")} \\{[^}]*min-height:44px`), selector);
  }
});

test("MGT-117-AC1/AC2/AC11/AC14: upload, loading, error (file kept) and done states", () => {
  const picker = { inputId: "f", accept: ".csv", onFile: () => {} };
  const upload = renderToStaticMarkup(<ImportUploadView locale="zh-TW" picker={picker} />);
  assert.match(upload, /把檔案拖進來，或點一下選檔/);
  assert.match(upload, /支援 Excel／CSV，也能上傳租約名單的截圖或 PDF。/);
  assert.match(upload, /下載官方範本（找不到現成檔案時再用）/);
  assert.match(upload, /class="btn link"[^>]*data-testid="imp-template"/, "the template is a secondary link, not the main button");
  assert.match(upload, /class="btn pri"[^>]*data-testid="imp-choose"/);
  assert.match(upload, /我們只會送解析需要的欄位/);
  const loading = renderToStaticMarkup(<ImportLoadingView locale="zh-TW" fileName="租約名單.xlsx" />);
  assert.match(loading, /AI 正在讀你的檔案，稍等一下⋯⋯/);
  assert.match(loading, /租約名單\.xlsx/);
  const error = renderToStaticMarkup(<ImportErrorView locale="zh-TW" fileName="名單.png" picker={picker} />);
  assert.match(error, /這個檔案讀不到，換一個或再試一次。你剛剛選的檔案還在。/);
  assert.match(error, /data-testid="imp-kept-file">名單\.png</);
  assert.match(error, /再試一次/);
  assert.match(error, /換一個檔案/);
  const done = renderToStaticMarkup(<ImportDoneView locale="zh-TW" imported={3} skipped={2} />);
  assert.match(done, /已匯入 3 筆，略過 2 筆。略過的列可以下載回去改好再上傳。/);
  assert.match(done, /下載略過的列/);
  assert.match(done, /href="\/m\/leases"/);
  // Screenshots and PDF need OCR (a model call, release-blocked): the client routes them to the failure state.
  const app = read("src/components/v3/m/import/import-grid.tsx");
  const io = read("src/lib/b058-import-grid-io.ts");
  assert.match(io, /if \(!isSpreadsheet\(file\.name\)\) return \{ kind: "error" \};/);
  for (const source of [app, io]) assert.doesNotMatch(source, /openai|anthropic|ocr\(|tesseract|https?:\/\//i, "no model, OCR or outbound call");
  assert.equal([...app.matchAll(/fetch\("([^"]+)"/g)].map(match => match[1]).sort().join(","), "/api/import,/api/import,/api/import/mapping");
});

// P52 verbatim copy: every zh-TW value is an approved string from the spec (20-build/specs/B-058.md, ACs) or its
// approved mockup (hub 69248d3, daily-ops-1112 imp-*). Placeholders compare as {}.
const APPROVED = [
  // MGT-117 ACs, verbatim.
  "把檔案拖進來，或點一下選檔。支援 Excel／CSV，也能上傳租約名單的截圖或 PDF。", "下載官方範本（找不到現成檔案時再用）",
  "紅底：確定有錯，需要修改。黃底：AI 不太確定，請你查看。", "套用建議：{內容}", "全部 {N} 筆", "要處理 {M} 筆", "{X} 筆可匯入、{Y} 筆略過",
  "確認匯入", "下載略過的列", "你確認前不會寫入任何資料，AI 不會自己匯入。", "AI 正在讀你的檔案，稍等一下⋯⋯",
  "這個檔案讀不到，換一個或再試一次。你剛剛選的檔案還在。", "我們只會送解析需要的欄位，不會拿你的客戶資料去做訓練。",
  "已匯入 {X} 筆，略過 {Y} 筆。略過的列可以下載回去改好再上傳。", "把這一欄都對成「起租日」？", "把這一欄的日期都轉成 2026-05-01 這種格式？",
  "批次匯入請用電腦", "大量匯入請使用電腦操作，手機版不提供此功能。", "複製連結",
  // Approved mockup words.
  "上傳", "AI 解析", "核對表格", "選擇檔案", "把檔案拖進來，或點一下選檔", "支援 Excel／CSV，也能上傳租約名單的截圖或 PDF。",
  "你剛剛選的檔案還在，可以換一個或再試一次。", "再試一次", "換一個檔案", "日期格式還不確定", "套用", "取消", "完成", "（不匯入）",
  "要看哪些列", "{} 對應欄", "整欄修正", "儲存格建議",
];
const shape = (text: string) => text.replace(/\{[^}]*\}/g, "{}").replace(/「起租日」/g, "「{}」");

test("P52: the import grid lane holds only approved zh-TW strings, and both locales carry the same keys", () => {
  const zhCopy = brandV3ImportGridCopy("zh-TW"), enCopy = brandV3ImportGridCopy("en");
  const approved = new Set(APPROVED.map(shape));
  for (const [key, value] of Object.entries(zhCopy)) assert.ok(approved.has(shape(value)), `${key}: ${value}`);
  assert.deepEqual(Object.keys(enCopy).sort(), Object.keys(zhCopy).sort());
  // AC1's main line is the mockup's title + sub, i.e. the spec sentence split once.
  assert.equal(`${zhCopy.dropTitle}。${zhCopy.dropSub}`, APPROVED[0]);
  for (const value of Object.values(enCopy)) assert.doesNotMatch(value, /[一-鿿]/);
});

test("MGT-117-AC9/AC12: the commit body's grid fields are strict, and only admin/manager can import", () => {
  assert.equal(can("admin", "props.edit"), true);
  assert.equal(can("manager", "props.edit"), true);
  for (const role of ["accountant", "maintenance"] as const) assert.equal(can(role, "props.edit"), false, role);
  const sig = "a".repeat(64);
  assert.deepEqual(parseGridAudit({ gridSkipped: 2, headerSignature: sig, mapping: ["rent", null] }), { gridSkipped: 2, headerSignature: sig, mapping: ["rent", null] });
  assert.deepEqual(parseGridAudit({ gridSkipped: 0 }), { gridSkipped: 0 });
  assert.deepEqual(parseGridAudit({ gridSkipped: GRID_SKIPPED_MAX }), { gridSkipped: GRID_SKIPPED_MAX });
  for (const bad of [null, [], "x", { gridSkipped: -1 }, { gridSkipped: 1.5 }, { gridSkipped: GRID_SKIPPED_MAX + 1 }, { gridSkipped: "2" },
    { headerSignature: "A".repeat(64) }, { headerSignature: "a".repeat(63) }, { mapping: [] }, { mapping: ["rent", "rent"] }, { mapping: ["nope"] },
    { mapping: Array.from({ length: 201 }, () => null) }]) {
    assert.throws(() => parseGridAudit(bad), (error: unknown) => error instanceof FlowError && error.key === "im_body", JSON.stringify(bad));
  }
  assert.equal(isGridMapping([null, "notes"]), true);
  // MGT-185a-AC5: a page or a remembered mapping from before still names 期初欠款. Only that column is dropped.
  assert.deepEqual(parseGridAudit({ mapping: ["rent", "opening", null] }), { mapping: ["rent", null, null] });
});

test("import body: grid fields are carried raw only on a commit; without them the body keys are exactly today's", async () => {
  const body = async (value: unknown) => readImportBody(new Request("http://localhost/api/import", { method: "POST", body: JSON.stringify(value) }));
  assert.deepEqual(Object.keys(await body({ mode: "commit", fileName: "a.csv", rows: [] })).sort(), ["fileName", "mode", "rows"]);
  assert.deepEqual(Object.keys(await body({ mode: "preview", fileName: "a.csv", rows: [], gridSkipped: 1 })).sort(), ["fileName", "mode", "rows"]);
  const withGrid = await body({ mode: "commit", fileName: "a.csv", rows: [], gridSkipped: 1, extra: true });
  assert.deepEqual(withGrid.gridFields, { gridSkipped: 1, headerSignature: undefined, mapping: undefined });
});

test("ai_import_grid predicate is strict boolean true and never rejects (fail closed)", async () => {
  for (const [value, expected] of [[true, true], ["true", false], [1, false], [null, false], [undefined, false], [{}, false]] as const) {
    assert.equal(await importGridEnabledForOrg(ORG, async () => value), expected, String(value));
  }
  for (const orgId of ["", null, undefined]) assert.equal(await importGridEnabledForOrg(orgId, async () => true), false);
  assert.equal(await importGridEnabledForOrg(ORG, async () => { throw new Error("down"); }), false);
  assert.equal(await importGridEnabledForOrg(ORG, (() => { throw new Error("sync"); }) as never), false);
  assert.match(read("ops/flags.yaml"), /^  ai_import_grid:\n    owner: PE\n    expires_at: "[^"]+"\n    default: false\n[\s\S]*?PLT-42-AC1…AC4/m);
  // No migration and no platform_settings seed in this build.
  let seeded = "";
  try { seeded = execFileSync("git", ["grep", "-l", "ai_import_grid", "--", "supabase"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }); }
  catch { seeded = ""; } // git grep exits 1 when nothing matches
  assert.equal(seeded.trim(), "");
});

// ---- /m/import flag OFF renders exactly origin/main's page (REVIEW-CHECKLIST 13) ----
const BASE = "ef8e7c0e1366e41e24534ba36810d51448696ce0"; // origin/main this build is based on
const PAGE = "src/app/m/import/page.tsx";
function compile(source: string, resolve: (name: string) => unknown) {
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;
  const exports: Record<string, unknown> = {};
  new Function("require", "exports", code)((name: string) => {
    if (name === "react" || name === "react/jsx-runtime") return requireHere(name);
    return resolve(name);
  }, exports);
  return exports;
}
type PageCase = { env: "on" | "off"; region: "ok" | "throws"; allowed: boolean; v3: boolean | "throw"; flag: boolean | "throw"; bills?: boolean; deposits?: boolean };
async function renderPage(source: string, scenario: PageCase) {
  const calls: string[] = [];
  const touched: string[] = [];
  const v3Module = new Proxy({}, { get: (_target, key) => { if (typeof key === "string" && key !== "__esModule") touched.push(key); return () => <i data-v3-grid="mounted" />; } });
  const session = { userId: "u", orgId: ORG, environment: "live", locale: "zh-TW", kind: "staff", role: scenario.allowed ? "manager" : "accountant" };
  const modules: Record<string, unknown> = {
    "@/server/b017-custom-role-governance": { guardEffectiveSession: async (value: unknown, key: string) => { calls.push(`guard:${key}`); return value; } },
    "@/server/consent-gate": { requireCurrentConsent: async (...args: unknown[]) => { calls.push(`consent:${JSON.stringify(args)}`); return null; } },
    "@/i18n": { makeT },
    "@/components/import-deposit-link": { ImportDepositOffer: ({ on, children }: { on: boolean; children: React.ReactNode }) => on ? <div data-deposits="on">{children}</div> : <>{children}</> },
    "@/server/import-deposit-list": { importDepositSwitches: async () => scenario.deposits === true },
    "@/components/import-wizard": { ImportWizard: (props: unknown) => <div data-wizard={JSON.stringify(props)} /> },
    "@/components/ui": { PageHeader: (props: { title: string; crumb: string }) => <h1 data-crumb={props.crumb}>{props.title}</h1> },
    "@/server/perms": { can: (_s: unknown, key: string) => { calls.push(`can:${key}`); return scenario.allowed; } },
    "@/server/session": { getSession: async () => { calls.push("session"); return session; } },
    "@/server/db": { tx: async () => { calls.push("tx"); if (scenario.region === "throws") throw new Error("region"); return { jurisdictionId: "j", today: TODAY }; } },
    "@/server/import-region-context": { loadImportRegion: () => calls.push("region") },
    "@/server/brand-v3": { brandV3EnabledForOrg: (orgId: string) => brandV3EnabledForOrg(orgId, {}, async () => {
      calls.push("flag:brand_v3"); if (scenario.v3 === "throw") throw new Error("v3"); return scenario.v3; }, async () => true) },
    "@/server/brand-v4": { pageBrandV4: async () => false },
    "@/server/b058-import-grid": { importGridEnabledForOrg: (orgId: string) => importGridEnabledForOrg(orgId, async () => {
      calls.push("flag:ai_import_grid"); if (scenario.flag === "throw") throw new Error("grid"); return scenario.flag; }) },
    "@/components/v3/m/import/import-grid": v3Module,
    "@/server/j32-full-bill-preview": { fullBillEnabledForOrg: async () => scenario.bills === true },
    "@/server/billing-preview-rules": { billingPreviewsEnabled: async () => true },
  };
  const previous = process.env.IMPORT_ERROR_DETAILS_ENABLED;
  if (scenario.env === "on") process.env.IMPORT_ERROR_DETAILS_ENABLED = "true"; else delete process.env.IMPORT_ERROR_DETAILS_ENABLED;
  try {
    const page = compile(source, name => {
      if (!(name in modules)) throw new Error(`Unmocked dependency: ${name}`);
      return modules[name];
    }).default as () => Promise<React.ReactElement>;
    const html = renderToStaticMarkup(await page());
    return { html, calls, touched };
  } finally {
    if (previous === undefined) delete process.env.IMPORT_ERROR_DETAILS_ENABLED; else process.env.IMPORT_ERROR_DETAILS_ENABLED = previous;
  }
}

test("/m/import with ai_import_grid OFF (or brand_v3 OFF, or either lookup failing) renders origin/main's page byte for byte", async () => {
  const before = execFileSync("git", ["show", `${BASE}:${PAGE}`], { encoding: "utf8" });
  const now = read(PAGE);
  const offs: Pick<PageCase, "v3" | "flag">[] = [{ v3: false, flag: true }, { v3: "throw", flag: true }, { v3: true, flag: false }, { v3: true, flag: "throw" }, { v3: false, flag: false }];
  let compared = 0;
  for (const env of ["on", "off"] as const) for (const region of ["ok", "throws"] as const) for (const allowed of [true, false]) for (const off of offs) {
    const scenario = { env, region, allowed, ...off };
    const label = JSON.stringify(scenario);
    const base = await renderPage(before, scenario);
    const head = await renderPage(now, scenario);
    // MGT-197-AC9: a company on brand 3.0 without the grid tells the wizard so, for the sentence about the management fee. Nothing else differs.
    const told = off.v3 === true && head.html.includes("data-wizard");
    assert.equal(head.html, told ? base.html.replace("}\"></div>", ",&quot;brandV3&quot;:true}\"></div>") : base.html, label);
    assert.equal(head.html.includes("brandV3"), told, label);
    assert.deepEqual(head.calls.filter(call => !call.startsWith("flag:")), base.calls, `${label}: same reads in the same order`);
    assert.deepEqual(head.touched, [], `${label}: the v3 grid module is never used`);
    // The flags are read only after consent, session and permission, ai_import_grid only after brand_v3 ON, and never
    // for a viewer without props.edit or when the region is unavailable.
    const flags = head.calls.filter(call => call.startsWith("flag:"));
    if (!allowed || (env === "on" && region === "throws")) assert.deepEqual(flags, [], label);
    else assert.deepEqual(flags, off.v3 === true ? ["flag:brand_v3", "flag:ai_import_grid"] : ["flag:brand_v3"], label);
    compared += 1;
  }
  assert.equal(compared, 40);
});

test("MGT-186-AC8: the import speaks of bills only in a company that has the full bill preview", async () => {
  for (const bills of [true, false]) {
    const { html } = await renderPage(read(PAGE), { env: "off", region: "ok", allowed: true, v3: false, flag: false, bills });
    assert.equal(html.includes("&quot;bills&quot;:true"), bills);
  }
});

test("MGT-240-AC7: the import asks for the deposit list only where its switch is on, never before 3.0", async () => {
  for (const [v3, flag, deposits] of [[true, false, true], [true, true, true], [true, false, false], [false, false, true]] as const) {
    const { html } = await renderPage(read(PAGE), { env: "off", region: "ok", allowed: true, v3, flag, deposits });
    assert.equal(html.includes('data-deposits="on"'), v3 && deposits, JSON.stringify([v3, flag, deposits]));
  }
});

test("MGT-117-AC12: flag ON, a viewer without props.edit sees the no-permission line and no upload; admin/manager get the grid", async () => {
  const now = read(PAGE);
  const denied = await renderPage(now, { env: "off", region: "ok", allowed: false, v3: true, flag: true });
  assert.match(denied.html, /data-testid="forbidden"/);
  // Spec-Change: copy audit Ruling 1, A P2 身分
  assert.match(denied.html, /這個身分不能做這件事/);
  assert.doesNotMatch(denied.html, /data-v3-grid|data-wizard|type="file"/);
  assert.deepEqual(denied.touched, []);
  const allowed = await renderPage(now, { env: "off", region: "ok", allowed: true, v3: true, flag: true });
  assert.match(allowed.html, /data-v3-grid="mounted"/);
  assert.match(allowed.html, /href="\/brand\/v3\/import-grid\.css"/);
  assert.doesNotMatch(allowed.html, /data-wizard/);
  assert.deepEqual(allowed.touched, ["ImportGridGate"]);
});

// ---- POST /api/import: the grid fields are read only while both flags are ON ----
async function runImportRoute(body: unknown, flags: { v3: boolean; grid: boolean | "throw" }) {
  const calls: string[] = [];
  const commits: unknown[] = [];
  const route = compile(read("src/app/api/import/route.ts"), name => {
    const modules: Record<string, unknown> = {
      "@/server/b017-custom-role-governance": { guardEffectiveSession: async (value: unknown) => value },
      "@/server/consent-gate": { requireCurrentConsent: async () => null },
      "next/server": { NextResponse: { json: (value: unknown, init?: ResponseInit) => Response.json(value, init) } },
      "@/server/errors": errorsModule,
      "@/server/import-batch": {
        readImportBody, previewImport: async () => [], dryRunImport: async () => ({}),
        commitImportBatch: async (_session: unknown, input: unknown) => { commits.push(input); return { errors: [] }; },
      },
      "@/server/session": { readSession: async () => ({ kind: "staff", orgId: ORG, role: "admin" }) },
      "@/server/brand-v3": { brandV3EnabledForOrg: async () => { calls.push("flag:brand_v3"); return flags.v3; } },
      "@/server/b058-import-grid": {
        importGridEnabledForOrg: (orgId: string) => importGridEnabledForOrg(orgId, async () => {
          calls.push("flag:ai_import_grid"); if (flags.grid === "throw") throw new Error("down"); return flags.grid; }),
        parseGridAudit,
      },
    };
    if (!(name in modules)) throw new Error(`Unmocked dependency: ${name}`);
    return modules[name];
  });
  const response = await (route.POST as (request: Request) => Promise<Response>)(new Request("http://localhost/api/import", { method: "POST", body: JSON.stringify(body) }));
  if (response.headers.get("content-type")?.includes("ndjson")) await response.text();
  return { status: response.status, calls, commits };
}

test("POST /api/import: OFF ignores the grid fields (today's commit input, no extra validation); ON validates and records them", async () => {
  const rows = [{ line: 2 }];
  const sig = "b".repeat(64);
  const plain = await runImportRoute({ mode: "commit", fileName: "a.csv", rows }, { v3: true, grid: true });
  assert.deepEqual(plain.commits, [{ fileName: "a.csv", rows }]);
  assert.deepEqual(plain.calls, [], "no grid fields: no flag read at all (the wizard path)");
  for (const flags of [{ v3: false, grid: true }, { v3: true, grid: false }, { v3: true, grid: "throw" as const }]) {
    for (const extra of [{ gridSkipped: 3, headerSignature: sig, mapping: ["rent"] }, { gridSkipped: -5, headerSignature: "nope" }]) {
      const run = await runImportRoute({ mode: "commit", fileName: "a.csv", rows, ...extra }, flags);
      assert.equal(run.status, 200, JSON.stringify(flags));
      assert.deepEqual(run.commits, [{ fileName: "a.csv", rows }], `${JSON.stringify(flags)}: exactly today's commit input`);
    }
  }
  const on = await runImportRoute({ mode: "commit", fileName: "a.csv", rows, gridSkipped: 3, headerSignature: sig, mapping: ["rent", null] }, { v3: true, grid: true });
  assert.deepEqual(on.commits, [{ fileName: "a.csv", rows, grid: { gridSkipped: 3, headerSignature: sig, mapping: ["rent", null] } }]);
  assert.deepEqual(on.calls, ["flag:brand_v3", "flag:ai_import_grid"]);
  const malformed = await runImportRoute({ mode: "commit", fileName: "a.csv", rows, gridSkipped: 99999 }, { v3: true, grid: true });
  assert.equal(malformed.status, 400);
  assert.deepEqual(malformed.commits, []);
});

// ---- POST /api/import/mapping past the gate (the OFF 404s are in b073-flag-off-endpoints.test.tsx) ----
async function runMappingRoute(options: { allowed?: boolean; contentType?: string; body?: string; mapping?: unknown }) {
  const calls: string[] = [];
  const route = compile(read("src/app/api/import/mapping/route.ts"), name => {
    const modules: Record<string, unknown> = {
      "@/server/brand-v3": { brandV3EnabledForOrg: async () => true },
      "@/server/b058-import-grid": {
        GRID_LOOKUP_BODY_LIMIT: 1024, isHeaderSignature: (value: unknown) => typeof value === "string" && /^[0-9a-f]{64}$/.test(value),
        importGridEnabledForOrg: async () => true,
        authorizeImportGrid: async (session: unknown) => { calls.push("permission"); return options.allowed === false ? null : session; },
        rememberedImportMapping: async (_session: unknown, signature: string) => { calls.push(`read:${signature}`); return options.mapping ?? null; },
      },
      "@/server/flag-gate": compile(read("src/server/flag-gate.ts"), inner => ({
        "@/server/consent-gate": { requireCurrentConsent: async () => null },
        "@/server/session": { readSession: async () => ({ kind: "staff", orgId: ORG, role: "manager" }) },
        "@/server/errors": { logServerError: () => calls.push("log") },
      } as Record<string, unknown>)[inner]),
      "@/server/read-capped-json": { readCappedJson },
    };
    return modules[name];
  });
  const response = await (route.POST as (request: Request) => Promise<Response>)(new Request("http://localhost/api/import/mapping", {
    method: "POST", headers: { origin: "http://localhost", ...(options.contentType === undefined ? { "content-type": "application/json" } : options.contentType ? { "content-type": options.contentType } : {}) },
    body: options.body ?? JSON.stringify({ headerSignature: "c".repeat(64) }),
  }));
  return { status: response.status, body: response.status === 200 ? await response.json() : null, calls };
}

test("POST /api/import/mapping: props.edit (403), JSON only (415), a valid signature (400), then the org's remembered mapping", async () => {
  assert.deepEqual(await runMappingRoute({ allowed: false }), { status: 403, body: null, calls: ["permission"] });
  assert.equal((await runMappingRoute({ contentType: "text/plain" })).status, 415);
  assert.equal((await runMappingRoute({ body: JSON.stringify({ headerSignature: "XYZ" }) })).status, 400);
  assert.equal((await runMappingRoute({ body: "{" })).status, 400);
  const found = await runMappingRoute({ mapping: ["rent", null] });
  assert.deepEqual(found, { status: 200, body: { mapping: ["rent", null] }, calls: ["permission", `read:${"c".repeat(64)}`] });
  assert.deepEqual((await runMappingRoute({})).body, { mapping: null });
});

test("MGT-185a-AC5: a column about debts is never taken for another field", () => {
  for (const header of ["期初欠款", "期初欠款（含電費）", "押金欠款", "租客欠款", "電費欠款", "期初欠款備註", "Opening balance notes", "Deposit arrears", "Rent in arrears"]) {
    assert.deepEqual(proposeMapping(["物件名稱", header]), { mapping: ["propertyName", null], pending: [false, false] }, header);
  }
  assert.deepEqual(proposeMapping(["Rent (paid in arrears)"]).mapping, ["rent"]);
});
