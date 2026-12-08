import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import ts from "typescript";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { OwnerHomeV3, type EstimateRow, type OwnerHomeState } from "../components/v3/owner/home";
import { afterRenewalAnswer, nextRequest } from "../components/v3/o/renewal/renewal";
import { brandV3OwnerRenewalCopy } from "../i18n/lanes/brand-v3-owner-renewal";
import { maskOwnerRenewalTenants, parseOwnerRenewalHome, type OwnerRenewalAnswerInput, type OwnerRenewalAnswerResult, type OwnerRenewalHome, type RenewalQuestion } from "./b094-owner-renewal";
Object.assign(globalThis, { React });

// RO-RENEW R1 / OWN-36-AC1…AC3. All fixtures are synthetic, no reads or writes.
const router = { back() {}, forward() {}, refresh() {}, push() {}, replace() {}, prefetch() {} };
const question: RenewalQuestion = {
  leaseId: "00000000-0000-4000-8000-000000000001", tenant: "陳怡君", endDate: "2027-04-30",
  property: "測試公寓", unit: "A", room: null, revision: 2, proposalRevision: 0, proposalRent: null, undecided: false,
};
const lowerRent = { rentMinor: "1100000", currency: "TWD", minorUnit: 2 };
const ready: Extract<OwnerRenewalHome, { state: "ready" }> = {
  state: "ready", rule: "ask_every_time", today: "2027-03-02", questions: [question], renewed: [], moveOuts: [],
};
const estimate: EstimateRow = {
  ticketId: "ticket", versionId: "version", requestId: "request", version: "1", property: "測試公寓", item: "水龍頭",
  amount: "NT$5,200", vendor: null, scope: "測試範圍", managementExplanation: null, emergency: null,
};
const render = (renewal?: OwnerRenewalHome, state: OwnerHomeState = { status: "ready", rows: [] }, locale: "zh-TW" | "en" = "zh-TW") =>
  renderToStaticMarkup(<AppRouterContext.Provider value={router}>
    <OwnerHomeV3 name="測試屋主" locale={locale} firm="測試物業" state={state} renewal={renewal} />
  </AppRouterContext.Provider>);
const taskCard = (html: string) => {
  const start = html.indexOf('<section class="owner-task-card"');
  assert.ok(start >= 0);
  return html.slice(start, html.indexOf("</section>", start) + "</section>".length);
};
// Extract the whole rendered question, including any nested divs before a trailing reason.
const renewalQuestionMarkup = (html: string) => {
  const opening = /<div\b[^>]*\bdata-testid="owner-renewal-question"[^>]*>/.exec(html);
  assert.ok(opening, "renewal question exists");
  let depth = 0;
  for (const tag of html.slice(opening.index).matchAll(/<\/?div\b[^>]*>/g)) {
    depth += tag[0].startsWith("</") ? -1 : 1;
    if (depth === 0) return html.slice(opening.index, opening.index + tag.index! + tag[0].length);
  }
  return assert.fail("unbalanced renewal question markup");
};

test("RO-RENEW copy: verbatim approved r16 zh-TW and safe EN; r16 save failure", () => {
  const zh = brandV3OwnerRenewalCopy("zh-TW");
  // Spec-Change: B-094 RO-RENEW R2 rent line (hub #354, Ron 12/08 「A」)
  assert.deepEqual(zh, {
    question: "{tenant}的租約 {date} 到期，要續租嗎？",
    renew: "要續租", decline: "不續租", undecided: "尚未決定",
    ruleReason: "因為你的授權規則是「每次都問我」，才會徵詢你。",
    lowerRentReason: "新月租 {rent}，比現在低，依你的授權規則需由你決定。",
    renewed: "{tenant}續租到 {date}，月租 {rent}",
    renewedNoRent: "{tenant}續租到 {date}",
    moveOut: "{tenant} {date} 搬出，{company}會安排點交",
    tenantHidden: "租客", saveFailed: "尚未儲存成功，請再試一次。",
  });
  const en = brandV3OwnerRenewalCopy("en");
  assert.deepEqual(Object.keys(en), Object.keys(zh));
  assert.doesNotMatch(JSON.stringify(en), /\b(?:jobs?|contractor|ticket)\b/i);
  // r16 failure line (CoS 2026-12-06), not the older shared 「沒有存成功，請再試一次。」.
  assert.doesNotMatch(JSON.stringify(zh), /沒有存成功/);
});

test("flag off/forbidden/absent: identical markup for ready, empty and error estimate states", () => {
  for (const locale of ["zh-TW", "en"] as const) for (const state of [
    { status: "ready", rows: [] }, { status: "ready", rows: [estimate] }, { status: "error" },
  ] satisfies OwnerHomeState[]) {
    const baseline = render(undefined, state, locale);
    assert.equal(render({ state: "off" }, state, locale), baseline);
    assert.equal(render({ state: "forbidden" }, state, locale), baseline);
    assert.doesNotMatch(baseline, /owner-renewal/);
  }
});

test("OWN-36-AC1: questions precede estimates inside the task card, with stacked primary/outline/text and labelled group", () => {
  const html = render(ready, { status: "ready", rows: [estimate] });
  assert.match(html, /<h1[^>]*>測試屋主，有 2 件事項待你處理。<\/h1>/);
  const card = taskCard(html);
  assert.ok(card.indexOf('data-testid="owner-renewal-question"') < card.indexOf('data-testid="owner-estimate-row"'));
  assert.match(card, /role="group" aria-labelledby="([^"]+)" aria-busy="false"><p id="\1">陳怡君的租約 2027-04-30 到期，要續租嗎？<\/p>/);
  assert.match(card, /<button type="button" class="owner-action owner-primary">要續租<\/button><button type="button" class="owner-action">不續租<\/button><button type="button" class="owner-action owner-text" aria-pressed="false">尚未決定<\/button><p class="owner-renewal-rule">因為你的授權規則是「每次都問我」，才會徵詢你。<\/p>/);
  assert.doesNotMatch(card, /owner-empty|沒有存成功/);
  const only = render(ready);
  assert.match(only, /有 1 件事項待你處理。/);
  assert.doesNotMatch(only, /owner-empty/);
  assert.equal((taskCard(only).match(/<button /g) ?? []).length, 3);
  assert.match(render({ ...ready, questions: [{ ...question, undecided: true }] }), /aria-pressed="true">尚未決定/);
  assert.match(render({ ...ready, questions: [] }), /data-testid="owner-empty"/);
});

test("OWN-36-AC1…AC3: hidden names use 租客 on every question/notice, not the real name", () => {
  const withNotices: OwnerRenewalHome = { ...ready, renewed: [{
    ...question, endDate: "2028-04-30", rentMinor: "1850000", frequency: "monthly", currency: "TWD", minorUnit: 2,
  }], moveOuts: [{ ...question, tenant: "王小明", plannedOn: "2027-11-30" }] };
  const html = render(maskOwnerRenewalTenants(withNotices, false));
  assert.doesNotMatch(html, /陳怡君|王小明/);
  for (const line of ["租客的租約 2027-04-30 到期，要續租嗎？", "租客續租到 2028-04-30，月租 NT$18,500", "租客 11/30 搬出，測試物業會安排點交"]) assert.ok(html.includes(line), line);
});

test("OWN-36-AC2/AC3: quiet notes below the task card, exact scaled rent, no monthly clause for another frequency", () => {
  const html = render({
    ...ready, questions: [],
    renewed: [
      { ...question, endDate: "2028-04-30", rentMinor: "1850000", frequency: "monthly", currency: "TWD", minorUnit: 2 },
      { ...question, leaseId: "second", tenant: "王小明", endDate: "2028-05-01", rentMinor: "999", frequency: "weekly", currency: "TWD", minorUnit: 0 },
      { ...question, leaseId: "third", tenant: null, endDate: "2028-06-01", rentMinor: "9223372036854775807", frequency: "monthly", currency: "USD", minorUnit: 2 },
    ],
    moveOuts: [{ ...question, tenant: "王小明", plannedOn: "2027-11-30" }],
  });
  assert.match(taskCard(html), /data-testid="owner-empty"/);
  assert.doesNotMatch(taskCard(html), /owner-renewal-notice/);
  const notices = [...html.matchAll(/<p class="owner-renewal-notice" data-testid="owner-renewal-notice">(.*?)<\/p>/g)].map(m => m[1]);
  assert.deepEqual(notices, [
    "陳怡君續租到 2028-04-30，月租 NT$18,500",
    "王小明續租到 2028-05-01",
    "租客續租到 2028-06-01，月租 USD 92,233,720,368,547,758.07",
    "王小明 11/30 搬出，測試物業會安排點交",
  ]);
  assert.doesNotMatch(html, /<button/);
});

test("unavailable: retry inside task card, estimates stay visible; unknown is not empty", () => {
  for (const rows of [[], [estimate]]) {
    const html = render({ state: "unavailable" }, { status: "ready", rows });
    const card = taskCard(html);
    assert.match(card, /role="alert"><p>目前無法載入，請再試一次。<\/p><button[^>]*>再試一次<\/button>/);
    assert.equal(card.includes('data-testid="owner-estimate-row"'), rows.length > 0);
    assert.doesNotMatch(card, /owner-empty|owner-renewal-question/);
  }
});

test("request id is reused for precisely the same choice/lease/revision, never for a different payload", () => {
  let id = 0;
  const uuid = () => `request-${++id}`;
  const first = nextRequest(null, question.leaseId, 2, 0, "renew", uuid);
  assert.deepEqual(first, { requestId: "request-1", leaseId: question.leaseId, expectedRevision: 2, expectedProposalRevision: 0, choice: "renew" });
  assert.equal(nextRequest(first, question.leaseId, 2, 0, "renew", uuid), first);
  const alternate = nextRequest(first, question.leaseId, 2, 0, "decline", uuid);
  assert.equal(alternate.requestId, "request-2");
  assert.equal(nextRequest(alternate, question.leaseId, 2, 0, "renew", uuid).requestId, "request-3");
  assert.equal(nextRequest(first, question.leaseId, 3, 0, "renew", uuid).requestId, "request-4");
  assert.equal(nextRequest(first, "other", 2, 0, "renew", uuid).requestId, "request-5");
});

test("answer reducer: renew/decline remove; undecided keeps with returned revision; stale refreshes; failures preserve prior choice", () => {
  const saved = { revision: 2, undecided: false };
  for (const choice of ["renew", "decline"] as const) for (const replayed of [false, true])
    assert.deepEqual(afterRenewalAnswer(saved, { ok: true, revision: 3, choice, replayed }), { saved, effect: "remove" });
  const undecided = afterRenewalAnswer(saved, { ok: true, revision: 3, choice: "undecided", replayed: false });
  assert.deepEqual(undecided, { saved: { revision: 3, undecided: true }, effect: "keep" });
  const first = nextRequest(null, question.leaseId, saved.revision, 0, "undecided", () => "first");
  const following = nextRequest(first, question.leaseId, undecided.saved.revision, 0, "renew", () => "second");
  assert.deepEqual(following, { requestId: "second", leaseId: question.leaseId, expectedRevision: 3, expectedProposalRevision: 0, choice: "renew" });
  for (const reason of ["conflict", "not_found"] as const)
    assert.deepEqual(afterRenewalAnswer(undecided.saved, { ok: false, reason }), { saved: undecided.saved, effect: "refresh" });
  for (const reason of ["off", "forbidden", "invalid", "failed"] as const)
    assert.deepEqual(afterRenewalAnswer(undecided.saved, { ok: false, reason }), { saved: undecided.saved, effect: "retry" });
  assert.deepEqual(afterRenewalAnswer(undecided.saved, "threw"), { saved: undecided.saved, effect: "retry" });
});

test("question styles: brand-scoped, full width and at least 44px; ready-only link", () => {
  const css = readFileSync("public/brand/v3/owner-renewal.css", "utf8");
  assert.match(css, /\.owner-renewal-question > \.owner-action \{ width:100%; min-height:44px; \}/);
  assert.doesNotMatch(css, /gradient\(|#[a-f0-9]{3,8}\b/i);
  assert.match(readFileSync("src/app/o/page.tsx", "utf8"), /renewal\.state === "ready" \? <link rel="stylesheet" href="\/brand\/v3\/owner-renewal\.css"/);
});

for (const proposalRevision of [0, 3]) test(`client answer wiring (proposal revision ${proposalRevision}): in-flight lock, failure retry replays exact request, undecided advances revision, decline removes and refreshes`, async () => {
  const file = resolve("src/components/v3/o/renewal/renewal.tsx");
  const req = createRequire(file);
  const slots: unknown[] = [];
  let cursor = 0, removed = 0, refreshed = 0;
  let staleMessage = "";
  const calls: OwnerRenewalAnswerInput[] = [];
  let complete: (result: OwnerRenewalAnswerResult) => void = () => { throw new Error("no pending answer"); };
  const hooks = {
    ...React,
    useId: () => "question",
    useState(initial: unknown) {
      const i = cursor++;
      if (!(i in slots)) slots[i] = initial;
      return [slots[i], (next: unknown) => { slots[i] = next; }];
    },
    useRef(initial: unknown) {
      const i = cursor++;
      if (!(i in slots)) slots[i] = { current: initial };
      return slots[i];
    },
  };
  const mocks: Record<string, unknown> = {
    react: hooks,
    "next/navigation": { useRouter: () => ({ refresh: () => { refreshed++; } }) },
    "../../../../server/b094-owner-renewal-actions": {
      answerOwnerRenewalAction: (input: OwnerRenewalAnswerInput) => {
        calls.push(input);
        return new Promise<OwnerRenewalAnswerResult>(resolve => { complete = resolve; });
      },
    },
  };
  const compiled = ts.transpileModule(readFileSync(file, "utf8"), { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX,
  } }).outputText;
  const exports: Record<string, unknown> = {};
  new Function("require", "exports", compiled)((name: string) => name in mocks ? mocks[name] : req(name), exports);
  const Component = exports.OwnerRenewalQuestion as (props: { question: RenewalQuestion; rule: string; locale: "zh-TW"; onRemove: () => void; onStale: (message: string) => void }) => React.ReactElement;
  type Node = React.ReactElement<{ children?: React.ReactNode; disabled?: boolean; onClick?: () => void; "aria-busy"?: boolean; "aria-pressed"?: boolean }>;
  const all = (node: React.ReactNode): Node[] => React.Children.toArray(node).flatMap(child => {
    if (!React.isValidElement(child)) return [];
    const element = child as Node;
    return [element, ...all(element.props.children)];
  });
  const draw = () => { cursor = 0; return all(Component({ question: {...question, proposalRevision, proposalRent: proposalRevision === 0 ? null : lowerRent}, rule: proposalRevision === 0 ? "ask_every_time" : "delegate_unless_lower", onStale: message => { staleMessage = message; }, locale: "zh-TW", onRemove: () => { removed++; } })); };
  const button = (label: string, nodes = draw()) => {
    const found = nodes.find(n => n.type === "button" && n.props.children === label);
    assert.ok(found, label);
    return found;
  };
  const flush = () => new Promise<void>(resolve => setImmediate(resolve));

  button("尚未決定").props.onClick!();
  const pending = draw();
  assert.equal(pending[0].props["aria-busy"], true);
  assert.ok(pending.filter(n => n.type === "button").every(n => n.props.disabled));
  button("要續租", pending).props.onClick!(); // even a stale event cannot submit twice
  assert.equal(calls.length, 1);
  assert.equal(calls[0].expectedProposalRevision, proposalRevision);
  complete({ ok: false, reason: "failed" });
  await flush();
  assert.ok(draw().some(n => n.props.children === "尚未儲存成功，請再試一次。"));
  assert.ok(!draw().some(n => n.type === "button" && n.props.children === "再試一次"), "one action on failure: no separate retry button");
  button("尚未決定").props.onClick!();
  assert.deepEqual(calls[1], calls[0], "tapping the same answer again retries the exact original payload");
  complete({ ok: true, choice: "undecided", revision: 3, replayed: true });
  await flush();
  assert.equal(button("尚未決定").props["aria-pressed"], true);
  assert.ok(!draw().some(n => n.props.children === "尚未儲存成功，請再試一次。"));
  assert.equal(removed, 0);
  assert.equal(refreshed, 0);
  button("不續租").props.onClick!();
  assert.equal(calls[2].expectedRevision, 3);
  assert.notEqual(calls[2].requestId, calls[1].requestId);
  complete({ ok: true, choice: "decline", revision: 4, replayed: false });
  await flush();
  assert.equal(removed, 1);
  assert.equal(refreshed, 1);
  button("要續租").props.onClick!();
  complete({ ok: false, reason: "conflict" });
  await flush();
  assert.equal(staleMessage, "狀態已變更，請重新整理。");
  assert.equal(refreshed, 2);
  assert.equal(removed, 1, "stale answer does not remove or change the prior saved intent");
  staleMessage = "";
  button("要續租").props.onClick!();
  complete({ ok: false, reason: "not_found" });
  await flush();
  assert.equal(staleMessage, "狀態已變更，請重新整理。");
  assert.equal(refreshed, 3);
  assert.equal(removed, 1);
});

test("OWN-36-AC1 R2: conditional owner question shows the saved lower rent, and proposal revision scopes retries", () => {
  const html = render({ ...ready, rule: "delegate_unless_lower", questions: [{ ...question, proposalRevision: 3, proposalRent: lowerRent }] });
  assert.match(html, /owner-renewal-question/);
  // Spec-Change: B-094 RO-RENEW R2 rent line (hub #354, Ron 12/08 「A」)
  assert.doesNotMatch(html, /每次都問我/);
  const questionMarkup = renewalQuestionMarkup(html);
  // Spec-Change: B-094 RO-RENEW R2 rent line (hub #354, Ron 12/08 「A」)
  assert.equal((questionMarkup.match(/<p(?:\s|>)/g) ?? []).length, 2, "question and reason paragraph");
  // Spec-Change: B-094 RO-RENEW R2 rent line (hub #354, Ron 12/08 「A」)
  assert.doesNotMatch(questionMarkup, /租金不降|交給管理方|每次都問我/);
  const lowerReason = '<p class="owner-renewal-rule">新月租 NT$11,000，比現在低，依你的授權規則需由你決定。</p>';
  assert.ok(questionMarkup.includes(lowerReason));
  assert.doesNotMatch(taskCard(html), /租金不降|交給管理方/);
  assert.equal((taskCard(html).match(/<button /g) ?? []).length, 3);
  const askedHtml = render({ ...ready, questions: [{ ...question, proposalRevision: 3 }] });
  const asked = renewalQuestionMarkup(askedHtml);
  assert.equal((asked.match(/<p(?:\s|>)/g) ?? []).length, 2, "question and reason paragraph");
  assert.match(asked, /<p class="owner-renewal-rule">因為你的授權規則是「每次都問我」，才會徵詢你。<\/p>/);
  const reason = '<p class="owner-renewal-rule">因為你的授權規則是「每次都問我」，才會徵詢你。</p>';
  assert.doesNotMatch(askedHtml, /新月租/);
  // Spec-Change: B-094 RO-RENEW R2 rent line (hub #354, Ron 12/08 「A」)
  assert.equal(questionMarkup, asked.replace(reason, lowerReason), "only the reason paragraph differs between rules");
  // Spec-Change: B-094 RO-RENEW R2 rent line (hub #354, Ron 12/08 「A」)
  assert.equal(taskCard(html), taskCard(askedHtml).replace(reason, lowerReason), "no additional rule-specific markup elsewhere in the task card");
  for (const rule of ["delegate_notify", "unknown", "constructor"]) {
    const other = render({ ...ready, rule, questions: [{ ...question, proposalRevision: 3 }] });
    assert.doesNotMatch(renewalQuestionMarkup(other), /owner-renewal-rule|新月租|每次都問我/);
  }
  // A nested button wrapper must not hide a later reason paragraph from the assertion.
  const nested = asked.replace("<button", "<div><button").replace(/(<\/button>)(<p class="owner-renewal-rule">)/, "$1</div>$2");
  assert.notEqual(nested, asked);
  assert.equal(renewalQuestionMarkup(nested + "<div>outside the question</div>"), nested);
  const first = nextRequest(null, question.leaseId, 2, 3, "renew", () => "first");
  assert.equal(nextRequest(first, question.leaseId, 2, 3, "renew", () => "unused"), first);
  assert.deepEqual(nextRequest(first, question.leaseId, 2, 4, "renew", () => "second"),
    { ...first, requestId: "second", expectedProposalRevision: 4 });
});

test("OWN-36-AC1 R2: parser requires saved rent for the lower-rent rule only", () => {
  const snapshot = ready;
  const lower = { ...snapshot, rule: "delegate_unless_lower", questions: [{ ...question, proposalRevision: 3, proposalRent: lowerRent }] };
  assert.deepEqual(parseOwnerRenewalHome(lower)?.questions[0]?.proposalRent, lowerRent);
  assert.equal(parseOwnerRenewalHome(snapshot)?.questions[0]?.proposalRent, null);
  assert.throws(() => parseOwnerRenewalHome({ ...snapshot, questions: lower.questions }), /Invalid renewal question/);
  for (const proposalRent of [null, undefined, { ...lowerRent, rentMinor: 1100000 }, { ...lowerRent, minorUnit: -1 }]) {
    assert.throws(() => parseOwnerRenewalHome({ ...lower, questions: [{ ...lower.questions[0], proposalRent }] }), /Invalid renewal question/);
  }
});
