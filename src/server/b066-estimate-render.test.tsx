import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { VendorCaseView, type VendorCaseViewProps } from "../components/v3/vendor/vendor-case";
import { VendorCasePhotos } from "../components/v3/vendor/vendor-case-photos";
import { EstimateReadError, EstimateSkeleton, VendorEstimateView, type VendorEstimateViewProps } from "../components/v3/vendor/vendor-estimate";
import { EstimateApproverRemoved, TicketEstimatesV3 } from "../components/v3/m/tickets/ticket-estimates";
import { estimateStateCopy, vendorEstimateCopy } from "../i18n/lanes/brand-v3-vendor-estimate";
import { vendorCaseCopy } from "../i18n/lanes/brand-v3-vendor-case";
import type { ManagerEstimateRow } from "../lib/b066-estimate";

// B-066 (VF-2) render tests. Story IDs: VEN-19-AC1, AC2, AC3, AC5, AC6, AC8, AC9, AC10, AC11, AC12; VEN-20-AC3;
// MGT-123-AC1, AC5, AC6, AC7. Frames: VF-2 est / est-v2 / est-over / est-ok, R10-RVJOB-EST, R10-EST-HINT,
// R10-EST-BACK-VEN, R10-MEST-RO.
const token = Buffer.alloc(32, 7).toString("base64url");
const solids = (html: string) => (html.match(/class="v-token-primary/g) ?? []).length;
const zh = vendorEstimateCopy("zh-TW"), states = estimateStateCopy("zh-TW"), caseZh = vendorCaseCopy("zh-TW");
const DROPPED = /這筆估價超過公司門檻|可依約定開工|>範圍<|>送出<|>退回<|>要求補充資料<|轉給屋主核准|請廠商再改/;

test("P52: every new string is verbatim from the approved frames and ACs, with en key parity", () => {
  const expected = {
    // Spec-Change: hub tone-formal-r16.md § 第 16b 輪 (Ron 2026-11-30 「A 全部照建議改 (Recommended)」): pre-r16 3.0 strings, built pages too.
    fill: "填估價", empty: "本案尚無估價。", amount: "金額", submittedAt: "送出時間", content: "內容",
    hint: "金額超過公司門檻的話，送出後會先給屋主核准。", submit: "送出估價", submitVersion: "送出第 {n} 版", cancel: "取消",
    compareLead: "核准前可以再送一版，兩版都可以對照。", version: "第 {n} 版", vendorVersion: "{vendor} 第 {n} 版", current: "（目前）",
    rowVersion: "版本", rowApprovedVersion: "核准版本", rowStatus: "狀態",
    approvedRule: "若再改金額，須再送一版並重新確認，不會默默覆蓋已核准的版本。", back: "回到本案", sendAgain: "再送一版",
    reason: "原因：{reason}", versionLine: "第 {n} 版 {amount}・{day}", headLine: "{vendor}送了 {n} 版估價。", section: "估價",
  };
  assert.deepEqual(zh, expected);
  assert.deepEqual(states, { pending_approval: "待屋主核准", pendingLine: "金額超過門檻，要等屋主核准才能開工。", approved: "估價已核准",
    rejected: "屋主退回了估價", more_information: "屋主要求補充資料" });
  assert.deepEqual(Object.keys(vendorEstimateCopy("en")).sort(), Object.keys(zh).sort());
  assert.deepEqual(Object.keys(estimateStateCopy("en")).sort(), Object.keys(states).sort());
  for (const [key, value] of Object.entries({ leadFill: "已接案。先填估價，或直接處理。", beforePhoto: "拍處理前照片",
    leadApproved: "估價已核准，下一步：跟租客約時間。", photosEmpty: "此組尚無照片。" })) assert.equal(caseZh[key as keyof typeof caseZh], value, key);
});

const estimateView = (props: Partial<VendorEstimateViewProps> = {}) => renderToStaticMarkup(<VendorEstimateView locale="zh-TW" token={token}
  heading="信義路 2 樓・浴室天花板滴水" compose={false} requestId="00000000-0000-4000-8000-000000000009" headId={null} currency="TWD"
  minorUnit={2} cards={[]} latest={null} {...props} />);
const cards = [
  { jobVersionNo: 1, amount: "NT$4,800", submittedAt: "11/18 10:20", workScope: "更換止水墊片", isCurrent: false },
  { jobVersionNo: 2, amount: "NT$7,600", submittedAt: "11/19 15:05", workScope: "更換止水墊片＋天花板局部修補", isCurrent: true },
];

test("VEN-19-AC5: est-empty, est-loading (no amount, never NT$0) and est-error in place", () => {
  const empty = estimateView();
  for (const text of ["本案尚無估價。", ">填估價<", `/v/${token}/estimate?compose=1`, "<svg"]) assert.ok(empty.includes(text), text);
  assert.equal(solids(empty), 1);
  assert.doesNotMatch(empty, /送出金額和範圍後/);
  const loading = renderToStaticMarkup(<EstimateSkeleton />);
  assert.doesNotMatch(loading.replace(/<[^>]*>/g, ""), /NT\$|\d/, "no amount text while loading");
  assert.match(loading, /aria-busy="true"/);
  const error = renderToStaticMarkup(<EstimateReadError locale="zh-TW" heading="h" />);
  assert.ok(error.includes("目前無法載入，請再試一次。") && error.includes(">再試一次<"));
});

test("VEN-19-AC9 / AC2: compose always shows the static hint, never a threshold; with versions it compares oldest first", () => {
  const first = estimateView({ compose: true });
  for (const text of ["金額超過公司門檻的話，送出後會先給屋主核准。", ">金額<", ">內容<", ">送出估價<", ">取消<"]) assert.ok(first.includes(text), text);
  assert.equal(solids(first), 1);
  assert.doesNotMatch(first, /將顯示為|門檻是|5,000|NT\$/);
  const second = estimateView({ compose: true, cards, headId: "00000000-0000-4000-8000-000000000001" });
  for (const text of ["核准前可以再送一版，兩版都可以對照。", "第 1 版<", "第 2 版（目前）", "送出時間", "11/19 15:05", "更換止水墊片＋天花板局部修補",
    ">送出第 3 版<", "金額超過公司門檻的話，送出後會先給屋主核准。"]) assert.ok(second.includes(text), text);
  assert.ok(second.indexOf("第 1 版") < second.indexOf("第 2 版"), "oldest first");
  assert.match(second, /<span class="v-est-num">NT\$7,600<\/span>/, "one unbroken tabular span (VEN-19-AC6)");
  assert.doesNotMatch(second, DROPPED);
});

test("VEN-19-AC3 / AC12: est-over uses the shared over-threshold words and shows 再送一版 directly (outline)", () => {
  const html = estimateView({ cards, latest: { kind: "over", jobVersionNo: 2, amount: "NT$7,600" } });
  for (const text of [">版本<", "第 2 版", "NT$7,600", ">待屋主核准<", "金額超過門檻，要等屋主核准才能開工。", ">回到本案<", ">再送一版<"]) assert.ok(html.includes(text), text);
  assert.equal(solids(html), 1);
  assert.match(html, /class="v-token-secondary v-case-block"[^>]*>再送一版</);
  assert.doesNotMatch(html, DROPPED);
});

test("VEN-19-AC4 / AC12: est-ok says 估價已核准 with the approved rule; 回到本案 only, 再送一版 sits in RV-JOB 其他", () => {
  const html = estimateView({ cards: cards.slice(0, 1), latest: { kind: "ok", jobVersionNo: 1, amount: "NT$4,800" } });
  for (const text of [">核准版本<", ">估價已核准<", "若再改金額，須再送一版並重新確認，不會默默覆蓋已核准的版本。", ">回到本案<"]) assert.ok(html.includes(text), text);
  assert.equal(solids(html), 1);
  assert.doesNotMatch(html, /再送一版<|回報施工/);
  assert.doesNotMatch(html, DROPPED);
});

test("VEN-19-AC11 / AC12: a returned estimate shows the owner's words, reason, version line and a solid 再送一版", () => {
  for (const [state, lead] of [["rejected", "屋主退回了估價"], ["more_information", "屋主要求補充資料"]] as const) {
    const html = estimateView({ cards, latest: { kind: "returned", state, jobVersionNo: 2, amount: "NT$7,600", day: "11/19", reason: "想先看看只換墊片要多少。" } });
    for (const text of [lead, "原因：想先看看只換墊片要多少。", "第 2 版 <span class=\"v-est-num\">NT$7,600</span>・11/19", ">再送一版<", ">回到本案<"]) assert.ok(html.includes(text), text);
    assert.equal(solids(html), 1);
    assert.doesNotMatch(html, DROPPED);
  }
});

const caseView = (overrides: Partial<VendorCaseViewProps> = {}) => renderToStaticMarkup(<VendorCaseView locale="zh-TW" token={token}
  heading="信義路 2 樓・浴室天花板滴水" company="安居物業" stage="open" presetDate={null} scheduledOn={null}
  ownerWaitVersion={null} estimates {...overrides} />);

test("VEN-19-AC8: RV-JOB fill stage is lead + solid 填估價 + outline 拍處理前照片 + 其他; no fill without the prop", () => {
  const html = caseView({ estimate: { kind: "fill" } });
  for (const text of ["已接案。先填估價，或直接處理。", ">填估價<", `/v/${token}/estimate?compose=1`, ">拍處理前照片<", `/v/${token}/photos?phase=before`, ">其他<"]) assert.ok(html.includes(text), text);
  assert.equal(solids(html), 1);
  assert.equal(caseView(), caseView({ estimate: null, revision: null }), "absent and null props render today's view");
  assert.doesNotMatch(caseView(), /填估價|再送一版/);
});

test("VEN-19-AC1 / AC10: approved lead with no solid and 其他 › 再送一版; report-ready keeps 回報完工 and still lists 再送一版 (T-AC10b)", () => {
  const approved = caseView({ estimate: { kind: "approved" }, revision: "other" });
  assert.ok(approved.includes("估價已核准，下一步：跟租客約時間。"));
  assert.equal(solids(approved), 0);
  assert.match(approved, /href="[^"]*\/estimate\?compose=1">再送一版</);
  const ready = caseView({ estimate: null, revision: "other", report: true });
  assert.equal(solids(ready), 1);
  assert.ok(ready.includes("data-testid=\"vendor-case-report\"") && ready.includes(">再送一版<"));
  for (const relay of ["dispatch", "confirm_cost", "report_cost"] as const) {
    const held = caseView({ estimate: { kind: "approved" }, revision: "other", relay });
    assert.ok(held.includes(">再送一版<"), relay);
    assert.doesNotMatch(held, /估價已核准，下一步/, relay);
  }
});

test("VEN-19-AC11: returned block with a solid 再送一版; a relay moves the revision to 其他; RV-JOB-WAIT shows it as outline", () => {
  const returned = { kind: "returned" as const, state: "rejected" as const, reason: "想先看看只換墊片要多少。", jobVersionNo: 2, amount: "NT$7,600", day: "11/19" };
  const html = caseView({ estimate: returned, revision: "solid" });
  for (const text of ["屋主退回了估價", "原因：想先看看只換墊片要多少。", "第 2 版 <span class=\"v-case-num\">NT$7,600</span>・11/19", ">再送一版<"]) assert.ok(html.includes(text), text);
  assert.equal(solids(html), 1);
  const held = caseView({ estimate: returned, revision: "solid", relay: "dispatch" });
  assert.doesNotMatch(held, /屋主退回了估價/);
  assert.match(held, /<li><a href="[^"]*\/estimate\?compose=1">再送一版<\/a><\/li>/);
  const wait = caseView({ stage: "owner_wait", ownerWaitVersion: 3, waitVersion: 1, revision: "outline" });
  assert.ok(wait.includes("看估價（第 1 版，待屋主核准）"), "MGT-123-AC6: this job's own number");
  assert.match(wait, /class="v-token-secondary v-case-block"[^>]*>再送一版</);
  assert.equal(solids(wait), 0, "GS-26: no solid while waiting");
  const foreign = caseView({ stage: "owner_wait", ownerWaitVersion: 3, waitVersion: null, revision: null });
  assert.doesNotMatch(foreign, /看估價|再送一版/, "another job's waiting head: no link, no revision");
  assert.ok(caseView({ stage: "owner_wait", ownerWaitVersion: 2 }).includes("看估價（第 2 版，待屋主核准）"), "absent waitVersion: today's behaviour");
});

test("VEN-20-AC3: an empty photo group says so on an open case; a closed case keeps its info line only", () => {
  const messages = { size: "s", type: "t", heic: "h", limit: "l" };
  const base = { company: "安居物業", closed: false, decision: "accepted" as const, agreedCompletionOn: null, scheduledOn: null, ownerWaitVersion: null,
    estimates: true, photos: [], estimate: null };
  const open = renderToStaticMarkup(<VendorCasePhotos locale="zh-TW" token={token} heading="h" phase="before" value={base} messages={messages} />);
  assert.ok(open.includes("此組尚無照片。"));
  const closed = renderToStaticMarkup(<VendorCasePhotos locale="zh-TW" token={token} heading="h" phase="before" value={{ ...base, closed: true }} messages={messages} />);
  assert.doesNotMatch(closed, /這一組還沒有照片/);
});

const row = (patch: Partial<ManagerEstimateRow>): ManagerEstimateRow => ({ versionId: "00000000-0000-4000-8000-000000000001", versionNo: 1, jobVersionNo: 1,
  vendorJobId: "00000000-0000-4000-8000-0000000000a1", vendorName: "陳師傅", amountMinor: "480000", currency: "TWD", minorUnit: 2, workScope: "更換止水墊片",
  isCurrent: false, state: "superseded", submittedAt: "2026-11-18T02:20:00+00:00", timezone: "Asia/Taipei", ...patch });
const two = [row({}), row({ versionId: "00000000-0000-4000-8000-000000000002", versionNo: 2, jobVersionNo: 2, amountMinor: "760000",
  workScope: "更換止水墊片＋天花板局部修補", isCurrent: true, state: "pending_approval", submittedAt: "2026-11-19T07:05:00+00:00" })];

test("MGT-123-AC1 / AC5 / AC7: m-est is read only, oldest first, with 送出時間 and the shared over-threshold words", () => {
  const html = renderToStaticMarkup(<TicketEstimatesV3 locale="zh-TW" estimates={{ state: "ready", rows: [...two].reverse() }} />);
  for (const text of ["陳師傅送了 2 版估價。", ">第 1 版<", ">第 2 版（目前）<", "NT$4,800", "NT$7,600", "11/18 10:20", "11/19 15:05",
    "更換止水墊片＋天花板局部修補", ">待屋主核准<", "金額超過門檻，要等屋主核准才能開工。"]) assert.ok(html.includes(text), text);
  assert.ok(html.indexOf("第 1 版") < html.indexOf("第 2 版"));
  assert.doesNotMatch(html, /<button|<form|<input|<a /, "read only");
  assert.doesNotMatch(html, DROPPED);
  for (const [state, words] of [["policy_qualified", "估價已核准"], ["approved", "估價已核准"], ["rejected", "屋主退回了估價"], ["more_information", "屋主要求補充資料"]] as const) {
    const out = renderToStaticMarkup(<TicketEstimatesV3 locale="zh-TW" estimates={{ state: "ready", rows: [two[0], { ...two[1], state }] }} />);
    assert.ok(out.includes(`>${words}<`), state);
    assert.doesNotMatch(out, /金額超過門檻/, state);
  }
  assert.equal(renderToStaticMarkup(<TicketEstimatesV3 locale="zh-TW" estimates={{ state: "off" }} />), "");
  assert.equal(renderToStaticMarkup(<TicketEstimatesV3 locale="zh-TW" estimates={{ state: "ready", rows: [] }} />), "");
  const error = renderToStaticMarkup(<TicketEstimatesV3 locale="zh-TW" estimates={{ state: "unavailable" }} />);
  assert.ok(error.includes("目前無法載入，請再試一次。") && error.includes("再試一次"));
});

test("PLT-77: when the person who approved has been removed, staff read to confirm it with the owner again", () => {
  const show = (locale: "zh-TW" | "en") => renderToStaticMarkup(<EstimateApproverRemoved locale={locale} />);
  assert.match(show("zh-TW"), /^<p[^>]*role="status"[^>]*>先前核准估價的人已取消加入，請再向屋主確認。<\/p>$/);
  assert.match(show("en"), />The person who approved this estimate has been removed\. Please confirm it with the owner again\.<\/p>$/);
});

test("MGT-123-AC6: after a re-dispatch each card names its vendor; the head line counts the current vendor's own versions", () => {
  const rows = [row({}), row({ versionId: "00000000-0000-4000-8000-000000000003", versionNo: 2, jobVersionNo: 1, vendorJobId: "00000000-0000-4000-8000-0000000000b1",
    vendorName: "林師傅", isCurrent: true, state: "policy_qualified" })];
  const html = renderToStaticMarkup(<TicketEstimatesV3 locale="zh-TW" estimates={{ state: "ready", rows }} />);
  for (const text of [">陳師傅 第 1 版<", ">林師傅 第 1 版（目前）<", "林師傅送了 1 版估價。", ">估價已核准<"]) assert.ok(html.includes(text), text);
});

test("VEN-19-AC6 / AC7: amounts are one unbroken tabular span; 390 and 1280 share one model (CSS only)", () => {
  for (const file of ["public/brand/v3/vendor-estimate.css", "public/brand/v3/ticket-estimates.css"]) {
    const css = readFileSync(file, "utf8");
    assert.match(css, /-num \{ font-variant-numeric: tabular-nums; white-space: nowrap; \}/, file);
    for (const line of css.split("\n").filter(line => line.includes("{") && !line.startsWith("@media"))) assert.match(line, /^\.(?:v-token-v3|v3-est) /, line);
  }
  assert.match(readFileSync("public/brand/v3/vendor-case.css", "utf8"), /\.v-case-num \{ font-variant-numeric: tabular-nums; white-space: nowrap; \}/);
  assert.match(readFileSync("public/brand/v3/vendor-estimate.css", "utf8"), /\.v-est-text \{[^}]*min-height: 44px/);
});
