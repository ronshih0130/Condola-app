import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { makeT } from "../i18n";
import { ImportGridView } from "../components/v3/m/import/import-grid-view";
import { desktopStore, gateMode } from "../lib/b058-desktop-gate";
import {
  commitGridCell, commitOutcome, currentTable, focusGridCell, gridSummary, moveGridCell, parseImportTable, proposeMapping,
  rowStanding, skippedRowsCsv, type GridAt, type GridCursor, type GridRow, type GridState,
} from "../lib/b058-import-grid";
import { loadGridFile, previewInBatches } from "../lib/b058-import-grid-io";
import { fieldLabel, templateHeaders, type ImportField, type ImportIssue, type ImportRequestRow } from "./owner-import";

// B-058 Codex r1 (FAIL at d02992be) regressions: MGT-117-AC6/AC7/AC8/AC14/AC16/AC17. Each test fails on d02992be.
const read = (path: string) => readFileSync(path, "utf8");
const TODAY = "2026-11-21";
const label = (field: ImportField) => fieldLabel(field, "zh-TW");
const t = makeT("zh-TW");
/** Template headers with 備註 renamed, so that column is a header guess: every non-empty note is a yellow cell. */
const headers = templateHeaders("zh-TW").map(header => header === "備註" ? "備註欄位" : header);
const NOTE = headers.indexOf("備註欄位");
function row(n: number, note: string, overrides: Record<string, string> = {}) {
  const values: Record<string, string> = { 物件名稱: `大樓${n}`, 地址: `台北市測試路 ${n} 號`, 屋主姓名: `屋主${n}`, 出租型態: "整層", "戶別／樓層": `${n}F`,
    月租: "12000", 備註欄位: note, ...overrides };
  return headers.map(header => values[header] ?? "");
}
const proposal = proposeMapping(headers);

/** The grid's pipeline as the client runs it: current table → parse → (every row preview-checked clean) → 要處理 list. */
function view(source: string[][], state: GridState) {
  const table = currentTable(source, state.edits);
  const base = { table, mapping: state.mapping, pending: state.pending, region: null, today: TODAY, fieldName: label };
  const first = parseImportTable(base);
  const parsed = parseImportTable({ ...base, verdicts: new Map(first.rows.map(r => [r.key, []])) });
  const fix = parsed.rows.filter(r => rowStanding(r, state.reviewed).needsWork);
  return { rows: parsed.rows, fix };
}
function render(rows: GridRow[], state: GridState, cursor: GridCursor, extra: Partial<React.ComponentProps<typeof ImportGridView>> = {}) {
  const summary = gridSummary(rows, state.reviewed);
  return renderToStaticMarkup(<ImportGridView locale="zh-TW" headers={headers} mapping={state.mapping} pending={state.pending} ignored={[]}
    rows={rows} reviewed={state.reviewed} mode="fix" focus={cursor.focus} draft={cursor.draft} dialog={null} notices={[]}
    counts={{ total: summary.total, needsWork: summary.needsWork.length, importable: summary.importable.length, skipped: summary.skipped.length }}
    canConfirm={false} fieldName={label} reason={issue => t(issue.key, issue.vars)} {...extra} />);
}
const inputValue = (html: string, at: GridAt) => new RegExp(`data-cell="${at.index}:${at.col}"[^>]*value="([^"]*)"`).exec(html)?.[1];

test("r1 BLOCKING 1 (MGT-117-AC7/AC16): Enter on a yellow cell in 要處理 moves to the next row with that row's own value", () => {
  const source = [headers, row(1, "A 原本"), row(2, "B 原本"), row(3, "C 原本")];
  let state: GridState = { mapping: proposal.mapping, pending: proposal.pending, edits: {}, reviewed: {} };
  let v = view(source, state);
  assert.deepEqual(v.fix.map(r => r.index), [0, 1, 2], "three yellow rows to handle");
  const [a, b] = v.fix;
  // Focus A's note, type, press Enter.
  const atA = { index: a.index, col: NOTE };
  let cursor = focusGridCell(v.rows, atA);
  assert.equal(cursor.draft, "A 原本");
  cursor = { ...cursor, draft: "A note" };
  state = commitGridCell(state, v.rows, cursor, atA, "enter");
  v = view(source, state);
  assert.deepEqual(v.fix.map(r => r.index), [1, 2], "A resolved and left 要處理");
  // Movement resolves against the list as it is now: the row after A (B), not position +1 (which would be C).
  const next = moveGridCell(v.fix, atA, "Enter", headers.length);
  assert.deepEqual(next, { index: b.index, col: NOTE });
  cursor = focusGridCell(v.rows, next!);
  assert.equal(cursor.draft, "B 原本");
  const html = render(v.rows, state, cursor);
  assert.equal(inputValue(html, { index: b.index, col: NOTE }), "B 原本", "B's input shows B's value");
  assert.doesNotMatch(html, /A note/, "A's draft is nowhere in the 要處理 view");
  // A late blur from A (the cursor already on B) writes nothing, so A's draft never lands in B.
  assert.equal(commitGridCell(state, v.rows, cursor, atA, "leave"), state);
  // The bug shape: a position-keyed cursor {row: 0} would now point at B with A's draft. Keyed by index, it does not.
  assert.equal(inputValue(render(v.rows, state, { focus: atA, draft: "A note" }), { index: b.index, col: NOTE }), "B 原本");
});

test("r1 BLOCKING 1: arrowing past an unchanged yellow cell does not review it, and Up/Down follow source order", () => {
  const source = [headers, row(1, "A"), row(2, ""), row(3, "C")];
  let state: GridState = { mapping: proposal.mapping, pending: proposal.pending, edits: {}, reviewed: {} };
  const v = view(source, state);
  assert.deepEqual(v.fix.map(r => r.index), [0, 2], "the row with an empty note has no yellow cell");
  const atA = { index: 0, col: NOTE };
  state = commitGridCell(state, v.rows, focusGridCell(v.rows, atA), atA, "leave");
  assert.deepEqual(view(source, state).fix.map(r => r.index), [0, 2], "leaving unchanged is not a review");
  assert.deepEqual(moveGridCell(v.fix, atA, "ArrowDown", headers.length), { index: 2, col: NOTE });
  assert.deepEqual(moveGridCell(v.fix, { index: 2, col: NOTE }, "ArrowUp", headers.length), { index: 0, col: NOTE });
  assert.equal(moveGridCell(v.fix, { index: 2, col: NOTE }, "ArrowDown", headers.length), null);
  assert.deepEqual(moveGridCell(v.fix, atA, "ArrowLeft", headers.length, { start: 0, end: 0, length: 1 }), { index: 0, col: NOTE - 1 });
  assert.equal(moveGridCell(v.fix, atA, "ArrowLeft", headers.length, { start: 1, end: 1, length: 1 }), null);
  // A row that left the list: Left/Right land on the row that took its place.
  assert.deepEqual(moveGridCell(v.fix, { index: 1, col: 3 }, "ArrowRight", headers.length), { index: 2, col: 4 });
  // A changed value commits and reviews on leave.
  const changed = commitGridCell(state, v.rows, { focus: atA, draft: "A2" }, atA, "leave");
  assert.ok(changed.reviewed[`0:${NOTE}`]);
});

test("r1 BLOCKING 2 (MGT-117-AC14, B-006): X, Y and 下載略過的列 come from the commit response, not the rows sent", () => {
  const source = [headers, row(1, ""), row(2, ""), row(3, "", { 月租: "" })];
  const state: GridState = { mapping: proposal.mapping, pending: proposal.pending, edits: {}, reviewed: {} };
  const v = view(source, state);
  const summary = gridSummary(v.rows, state.reviewed);
  assert.deepEqual(summary.importable.map(r => r.line), [2, 3]);
  assert.deepEqual(summary.skipped.map(r => r.line), [4]);
  // Row 3 was imported elsewhere between preview and confirm: B-006 reuses it (duplicateRows 1, im_row_exists).
  const result = { duplicateRows: 1, warnings: [{ line: 3, severity: "warn" as const, key: "im_row_exists" }], errors: [] };
  const outcome = commitOutcome(summary.importable, summary.skipped, result);
  assert.equal(outcome.imported, 1);
  assert.equal(outcome.skippedCount, 2);
  assert.deepEqual(outcome.skipped.map(r => [r.line, r.exists]), [[3, true], [4, false]]);
  const csv = skippedRowsCsv(headers, outcome.skipped, t("im_problem_col"), r => r.exists ? t("im_row_exists") : "缺少「月租」");
  assert.deepEqual(csv.map(line => line[line.length - 1]), ["問題", "這些資料已經存在", "缺少「月租」"]);
  // Everything already stored: nothing imported, every sent row skipped.
  const all = commitOutcome(summary.importable, [], { duplicateRows: 2, errors: [],
    warnings: summary.importable.map(r => ({ line: r.line, severity: "warn" as const, key: "im_row_exists" })) });
  assert.deepEqual([all.imported, all.skippedCount], [0, 2]);
  // A clean commit: every sent row imported.
  assert.deepEqual(commitOutcome(summary.importable, summary.skipped, { duplicateRows: 0, warnings: [], errors: [] }).imported, 2);
  // Unmatched duplicates are never reported as imported.
  assert.deepEqual(commitOutcome(summary.importable, [], { duplicateRows: 1, warnings: [], errors: [] }).imported, 1);
  // The done screen uses the outcome.
  const app = read("src/components/v3/m/import/import-grid.tsx");
  assert.match(app, /const outcome = commitOutcome\(rows, summary\.skipped, result\);\n\s+setDoneRows\(outcome\.skipped\);/);
  assert.match(app, /setPhase\(\{ kind: "done", imported: outcome\.imported, skipped: outcome\.skippedCount \}\)/);
});

class FakeMedia {
  matches = true;
  listeners = new Set<() => void>();
  addEventListener(_type: "change", listener: () => void) { this.listeners.add(listener); }
  removeEventListener(_type: "change", listener: () => void) { this.listeners.delete(listener); }
  set(matches: boolean) { this.matches = matches; for (const listener of [...this.listeners]) listener(); }
}
/** The gate unmounting the grid when the viewport drops below 64em, wired to the grid's AbortController. */
function gateWith(controller: AbortController) {
  const media = new FakeMedia();
  const store = desktopStore({ matchMedia: () => media });
  store.subscribe(() => { if (gateMode(store.getSnapshot()) !== "desktop") controller.abort(); });
  return media;
}

test("r1 SHOULD 3 (MGT-117-AC17): a resize to phone during preview aborts the fetch and stops the next batch", async () => {
  const source = [headers, ...Array.from({ length: 101 }, (_, n) => row(n + 1, ""))];
  const rows = view(source, { mapping: proposal.mapping, pending: proposal.pending, edits: {}, reviewed: {} }).rows;
  const controller = new AbortController();
  const media = gateWith(controller);
  const sizes: number[] = [];
  const signals: AbortSignal[] = [];
  const post = async (batch: ImportRequestRow[], signal: AbortSignal) => {
    sizes.push(batch.length);
    signals.push(signal);
    media.set(false); // the viewport shrinks while the first batch is in flight
    return [] as ImportIssue[];
  };
  assert.equal(await previewInBatches(rows, post, controller.signal), null, "nothing is applied");
  assert.deepEqual(sizes, [100], "no second batch after the grid unmounted");
  assert.equal(signals[0].aborted, true, "the outstanding fetch got the aborted signal");
  // Without a resize both batches run.
  const all: number[] = [];
  const found = await previewInBatches(rows, async batch => { all.push(batch.length); return []; }, new AbortController().signal);
  assert.deepEqual(all, [100, 1]);
  assert.equal(found?.size, 101);
});

test("r1 SHOULD 3 (MGT-117-AC17): a resize to phone during loading aborts the mapping lookup and drops the file", async () => {
  const controller = new AbortController();
  const media = gateWith(controller);
  const seen: AbortSignal[] = [];
  const csv = [headers, row(1, "")].map(line => line.join(",")).join("\n");
  const file = { name: "名單.csv", arrayBuffer: async () => new TextEncoder().encode(csv).buffer as ArrayBuffer };
  const outcome = await loadGridFile(file, {
    read: async () => ({ rows: [headers, row(1, "")], rowNumbers: [1, 2] }),
    lookup: (_signature, signal) => {
      seen.push(signal);
      const pending = new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(new Error("aborted"))));
      media.set(false); // the viewport shrinks while the lookup is in flight
      return pending;
    },
  }, controller.signal);
  assert.deepEqual(outcome, { kind: "aborted" });
  assert.equal(seen[0]?.aborted, true);
  // A resize before the read: no read at all.
  const early = new AbortController();
  let reads = 0;
  early.abort();
  assert.deepEqual(await loadGridFile(file, { read: async () => { reads += 1; return { rows: [], rowNumbers: [] }; }, lookup: async () => null }, early.signal), { kind: "aborted" });
  assert.equal(reads, 0);
  // Screenshots and PDF stay the AC11 failure; a desktop load still reaches the grid.
  assert.deepEqual(await loadGridFile({ name: "名單.png", arrayBuffer: async () => new ArrayBuffer(0) }, { read: async () => ({ rows: [], rowNumbers: [] }), lookup: async () => null }, new AbortController().signal), { kind: "error" });
  const ok = await loadGridFile(file, { read: async () => ({ rows: [headers, row(1, "")], rowNumbers: [1, 2] }), lookup: async () => null }, new AbortController().signal);
  assert.equal(ok.kind, "grid");
  // The component wires both: the preview effect aborts on cleanup; unmount aborts the current load.
  const app = read("src/components/v3/m/import/import-grid.tsx");
  assert.match(app, /return \(\) => \{ controller\.abort\(\); clearTimeout\(timer\); \};/);
  assert.match(app, /useEffect\(\(\) => \(\) => loading\.current\?\.abort\(\), \[\]\);/);
  assert.match(app, /body: JSON\.stringify\(\{ mode: "preview", fileName, rows \}\), signal,/);
  assert.match(app, /body: JSON\.stringify\(\{ headerSignature: signature \}\), signal,/);
});

test("r1 SHOULD 4 (MGT-117-AC6/AC15): flagged cells are described by their reason and the legend; suggestion and column confirm are keyboard reachable", () => {
  const source = [headers, row(1, "看一下"), row(2, "", { 月租: "" })];
  const state: GridState = { mapping: proposal.mapping, pending: proposal.pending, edits: {}, reviewed: {} };
  const v = view(source, state);
  const html = render(v.rows, state, { focus: { index: 0, col: NOTE }, draft: "看一下" });
  const RENT = headers.indexOf("月租");
  const describedBy = (at: GridAt) => new RegExp(`data-cell="${at.index}:${at.col}"[^>]*aria-describedby="([^"]*)"`).exec(html)?.[1];
  const text = (id: string) => new RegExp(`id="${id}"[^>]*>([^<]*)<`).exec(html)?.[1];
  const yellowIds = describedBy({ index: 0, col: NOTE })!.split(" ");
  assert.deepEqual(yellowIds, [`v3-imp-why-0-${NOTE}`, "v3-imp-legend"]);
  assert.equal(text(yellowIds[0]), "套用建議：備註");
  // Spec-Change: hub tone-formal-r16.md § 第 16b 輪 (Ron 2026-11-30 「A 全部照建議改 (Recommended)」): pre-r16 3.0 strings, built pages too.
  assert.equal(text("v3-imp-legend"), "紅底：確定有錯，需要修改。黃底：AI 不太確定，請你查看。");
  const redIds = describedBy({ index: 1, col: RENT })!.split(" ");
  assert.equal(text(redIds[0]), "缺少「月租」");
  assert.match(html, new RegExp(`data-cell="1:${RENT}"[^>]*aria-invalid="true"`));
  assert.equal(describedBy({ index: 0, col: 0 }), undefined, "an OK cell has no description");
  // The focused yellow cell's 「套用建議」 is a real button in a labelled group; the column confirm is a labelled dialog.
  assert.match(html, /role="group" aria-label="儲存格建議" data-testid="imp-cell-panel" data-imp-panel=""><div class="v3-imp-actions"><button class="btn" type="button" data-testid="imp-suggest">套用建議：備註<\/button>/);
  const dialog = render(v.rows, state, { focus: null, draft: "" }, { dialog: { kind: "map", col: NOTE, field: "notes" } });
  assert.match(dialog, /role="dialog" aria-label="整欄修正" aria-describedby="v3-imp-col-question"/);
  assert.match(dialog, /<p id="v3-imp-col-question">把這一欄都對成「備註」？<\/p>/);
  assert.match(dialog, /<button class="btn pri" type="button" data-testid="imp-col-apply">套用<\/button><button class="btn" type="button" data-testid="imp-col-cancel">取消<\/button>/);
  // Keyboard wiring: Tab from a flagged cell goes to its suggestion; Escape / Shift+Tab come back; the confirm takes focus
  // on open and Escape cancels it, returning to that column's header.
  const app = read("src/components/v3/m/import/import-grid.tsx");
  assert.match(app, /if \(event\.key === "Tab" && !event\.shiftKey\) \{[\s\S]{0,200}querySelector<HTMLButtonElement>\("\[data-imp-panel\] button"\);\n\s+if \(button\) \{ event\.preventDefault\(\); button\.focus\(\); \}/);
  assert.match(app, /if \(event\.key !== "Escape" && !\(event\.key === "Tab" && event\.shiftKey\)\) return;/);
  assert.match(app, /if \(dialog\) tableRef\.current\?\.querySelector<HTMLButtonElement>\('\[data-testid="imp-col-apply"\]'\)\?\.focus\(\);/);
  assert.match(app, /dialogKey: event => \{ if \(event\.key === "Escape"\) \{ event\.preventDefault\(\); closeDialog\(\); \} \}/);
  const css = read("public/brand/v3/import-grid.css");
  assert.match(css, /\.v3-imp-sr \{ position:absolute; width:1px; height:1px; overflow:hidden; clip-path:inset\(50%\);/);
});
