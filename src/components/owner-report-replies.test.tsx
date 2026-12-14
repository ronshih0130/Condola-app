import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { reportRepliesCopy } from "@/i18n/owner-finance-replies";
import type { RecordReportReplyInput } from "@/server/owner-finance-replies";
import type { RepliesPanelView } from "./owner-report-replies";

const requireHere = createRequire(import.meta.url);
const code = ts.transpileModule(readFileSync("src/components/owner-report-replies.tsx", "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
}).outputText;
const statementId = "statement";
const versionId = "v2";
const replyId = "reply";
const question = "這筆維修費有單據嗎？";
const initial = { latestVersionId: versionId, latestVersionNo: 2, displayedVersionId: versionId,
  confirmedCurrent: false, canReply: true, stale: false, hadEarlierConfirm: false, items: [] };
const newVersion = { ...initial, latestVersionId: "v3", latestVersionNo: 3, displayedVersionId: "v3", hadEarlierConfirm: true };
const unavailable = { state: "unavailable" as const };
const recorded = (input: RecordReportReplyInput) => ({
  state: "recorded" as const, replyId, statementId: input.statementId, versionId: input.versionId, kind: input.kind,
});
type Action = (input: RecordReportReplyInput) => Promise<ReturnType<typeof recorded> | typeof unavailable>;
type ReplyView = NonNullable<RepliesPanelView["replies"]>;
type Element = React.ReactElement<Record<string, unknown>>;

function elements(node: React.ReactNode): Element[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!React.isValidElement<Record<string, unknown>>(node)) return [];
  return [node, ...elements(node.props.children as React.ReactNode)];
}

// Run the actual event handlers with isolated hooks, as in paper-contract/card-interactions.test.tsx.
function harness(action: Action = async input => recorded(input)) {
  const state: unknown[] = [];
  const effects: { deps: unknown[]; cleanup?: () => void }[] = [];
  const refreshes: string[] = [];
  let stateIndex = 0, effectIndex = 0, updated = false;
  let afterRender: Array<() => void> = [];
  let view: RepliesPanelView = { statementId, replies: initial, transfers: null };
  let tree: React.ReactNode;
  const router = { refresh() { refreshes.push(renderToStaticMarkup(tree)); } };
  const mocks: Record<string, unknown> = {
    react: {
      useState(initialValue: unknown) {
        const index = stateIndex++;
        if (!(index in state)) state[index] = initialValue;
        return [state[index], (next: unknown) => {
          state[index] = typeof next === "function" ? next(state[index]) : next;
          updated = true;
        }];
      },
      useRef(initialValue: unknown) {
        const index = stateIndex++;
        if (!(index in state)) state[index] = { current: initialValue };
        return state[index];
      },
      useEffect(run: () => (() => void) | undefined, deps: unknown[]) {
        const index = effectIndex++;
        const prior = effects[index];
        if (prior && deps.every((dep, i) => Object.is(dep, prior.deps[i]))) return;
        afterRender.push(() => {
          prior?.cleanup?.();
          effects[index] = { deps, cleanup: run() };
        });
      },
    },
    "react/jsx-runtime": requireHere("react/jsx-runtime"),
    "next/navigation": { useRouter: () => router },
    "@/i18n/owner-finance-replies": { reportRepliesCopy },
    "@/server/owner-finance-replies-actions": { recordReportReplyAction: action },
  };
  const loaded = {} as typeof import("./owner-report-replies");
  new Function("require", "exports", code)((name: string) => {
    assert.ok(name in mocks, `unmocked import ${name}`);
    return mocks[name];
  }, loaded);

  function render(replies: ReplyView | null = view.replies, id = view.statementId) {
    view = { ...view, statementId: id, replies };
    do {
      stateIndex = 0;
      effectIndex = 0;
      updated = false;
      afterRender = [];
      tree = loaded.OwnerReportReplies({ view, locale: "zh-TW" });
    } while (updated);
    const html = renderToStaticMarkup(tree);
    afterRender.forEach(run => run());
    return html;
  }

  function control(type: string, label?: string) {
    render();
    const node = elements(tree).find(el => el.type === type && (label === undefined || el.props.children === label));
    assert.ok(node, label ?? type);
    return node;
  }

  return {
    render,
    submit(label: string) {
      return (control("button", label).props.onClick as () => Promise<void>)();
    },
    enterQuestion() {
      (control("textarea").props.onChange as (e: { target: { value: string } }) => void)({ target: { value: question } });
    },
    refreshes,
  };
}

test("OWN-03 / J7.6: one confirm action acknowledges immediately and reads back from props without a refresh", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  for (const version of [initial, { ...initial, latestVersionId: null, displayedVersionId: null, latestVersionNo: 1 }]) {
    let finish!: () => void;
    const action = t.mock.fn(async (input: RecordReportReplyInput) => {
      assert.equal(input.versionId, version.latestVersionId);
      await new Promise<void>(resolve => { finish = resolve; });
      return recorded(input);
    });
    const h = harness(action);
    h.render(version);
    const job = h.submit("確認此版本");
    assert.match(h.render(), /尚未確認目前版本/);
    assert.equal(h.refreshes.length, 0);
    finish();
    await job;
    const html = h.render();
    assert.ok(html.includes(`data-testid="owner-report-confirm-state">已確認目前版本（第 ${version.latestVersionNo} 版）。`));
    assert.doesNotMatch(html, />確認此版本<|>重試同一筆</);
    assert.match(html, /role="status">已送出。/);
    assert.match(h.render({ ...version, confirmedCurrent: true }), /已確認目前版本/);
    t.mock.timers.tick(10_000);
    assert.doesNotMatch(h.render(), /目前無法完成/);
    assert.match(h.render(version), /尚未確認目前版本/);
    assert.equal(action.mock.callCount(), 1);
    assert.deepEqual(h.refreshes, []);
  }
});

test("OWN-03 / J7.6: new props discard a confirmation of an earlier version", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const h = harness();
  await h.submit("確認此版本");
  assert.match(h.render(), /已確認目前版本/);
  const fresh = h.render(newVersion);
  assert.match(fresh, /報表已更新，請重新確認/);
  assert.match(fresh, />確認此版本</);
  assert.doesNotMatch(h.render(initial), /已確認目前版本/);
  t.mock.timers.tick(10_000);
  assert.doesNotMatch(h.render(), /目前無法完成/);
});

test("OWN-03 / J7.6: acknowledgement must match the statement and version in the action result", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  for (const mismatch of [{ statementId: "other" }, { versionId: null }]) {
    const h = harness(async input => ({ ...recorded(input), ...mismatch }));
    await h.submit("確認此版本");
    assert.match(h.render(), /尚未確認目前版本/);
    assert.doesNotMatch(h.render(), /已確認目前版本/);
  }
});

test("OWN-03 / J7.6: unavailable and thrown actions show the existing alert without acknowledging", async () => {
  for (const action of [async () => unavailable, async () => { throw Error("action failed"); }]) {
    const h = harness(action);
    await h.submit("確認此版本");
    assert.match(h.render(), /role="alert">目前無法完成。請重新整理後再試。/);
    assert.match(h.render(), /尚未確認目前版本/);
    assert.doesNotMatch(h.render(), /已確認目前版本|已送出/);
    assert.equal(h.refreshes.length, 0);
  }
});

test("OWN-03 / J7.6: missing readback reports failure after 10 seconds and clears on readback", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const h = harness();
  await h.submit("確認此版本");
  h.render();
  assert.equal(h.refreshes.length, 0);
  t.mock.timers.tick(9_999);
  assert.doesNotMatch(h.render({ ...initial }), /目前無法完成/);
  t.mock.timers.tick(1);
  assert.match(h.render(), /role="status">目前無法完成。請重新整理後再試。/);
  assert.match(h.render(), /已確認目前版本（第 2 版）/);
  assert.doesNotMatch(h.render(), />確認此版本</);
  assert.doesNotMatch(h.render({ ...initial, confirmedCurrent: true }), /目前無法完成/);
  assert.match(h.render(initial), /尚未確認目前版本/);
});

test("OWN-03 / J7.6: one dispute action acknowledges immediately and dedupes from props without a refresh", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const action = t.mock.fn(async (input: RecordReportReplyInput) => {
    assert.equal(input.body, question);
    assert.equal(input.kind, "dispute");
    return recorded(input);
  });
  const h = harness(action);
  h.enterQuestion();
  await h.submit("提出疑問");
  const html = h.render();
  assert.match(html, /<li>[^<]*這筆維修費有單據嗎？<\/li>/);
  assert.match(html, /role="status">已送出。/);
  assert.match(html, /<textarea[^>]*><\/textarea>/);
  assert.match(html, /尚未確認目前版本/);
  const fresh = h.render({ ...initial, items: [
    { id: replyId, versionNo: 2, kind: "dispute", body: question, createdAt: "2026-12-14", byOwner: true },
  ] });
  assert.equal(fresh.split(question).length - 1, 1);
  assert.match(fresh, /2026-12-14/);
  t.mock.timers.tick(10_000);
  assert.doesNotMatch(h.render(), /目前無法完成/);
  assert.ok(!h.render(initial).includes(question));
  assert.equal(action.mock.callCount(), 1);
  assert.deepEqual(h.refreshes, []);
});

test("OWN-03 / J7.6: a failed dispute unlocks retry with the same ID and frozen body", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  for (const failure of [async () => unavailable, async () => { throw Error("action failed"); }]) {
    const action = t.mock.fn<Action>(async input => recorded(input));
    action.mock.mockImplementationOnce(failure);
    const h = harness(action);
    h.enterQuestion();
    await h.submit("提出疑問");
    const failed = h.render();
    assert.doesNotMatch(failed, /處理中…/);
    assert.match(failed, /<textarea[^>]*disabled[^>]*>這筆維修費有單據嗎？<\/textarea>/);
    assert.match(failed, /<button type="button" class="btn">重試同一筆<\/button>/);
    await h.submit("重試同一筆");
    assert.equal(action.mock.callCount(), 2);
    assert.deepEqual(action.mock.calls[1].arguments[0], action.mock.calls[0].arguments[0]);
    assert.match(h.render(), /role="status">已送出。/);
  }
});

test("OWN-03 / J7.6: a failed confirm cannot lend its request ID to a new displayed version", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const action = t.mock.fn<Action>(async input => input.versionId === versionId ? unavailable : recorded(input));
  const h = harness(action);
  await h.submit("確認此版本");
  assert.match(h.render(), />重試同一筆</);
  assert.doesNotMatch(h.render(newVersion), />重試同一筆</);
  await h.submit("確認此版本");
  assert.equal(action.mock.callCount(), 2);
  const [first, second] = action.mock.calls.map(call => call.arguments[0]);
  assert.equal(second.versionId, newVersion.displayedVersionId);
  assert.notEqual(second.requestId, first.requestId);
  assert.match(h.render(), /已確認目前版本（第 3 版）/);
});
