import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import ts from "typescript";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { TenantRepairProgressV3, visitLead, type VisitControls } from "../components/v3/tenant/repair";
import { TenantHomeV3 } from "../components/v3/tenant/home";
import { keptVisit, newRepairLabels, NewRepairError } from "../components/v3/tenant/repair-route";
import { NewRepairVisitForm } from "../components/v3/tenant/repair-new-visit";
import * as categoryModule from "./b128-repair-category";
import * as errorsModule from "./errors";
import * as repairRulesModule from "./repair-rules";
import * as rulesModule from "./b088-visit-rules";
import { brandV3TenantVisitCopy } from "../i18n/lanes/brand-v3-tenant-visit";
import { canonicalSlots, parseTenantVisits, sheetSlots, timeLeadApplies, visitFormInput, visitWhen, type TenantVisit } from "./b088-visit-rules";
import { repairStage, repairSteps, repairVisit, tenantRepairView, type TenantRepairProgress } from "./b090-tenant-lease-repair";
import { tenantHomeView } from "./b090-tenant-home";
import type { Session } from "./types";

// B-088 TEN-VISIT (TEN-56-AC1…AC4, TEN-56-AC9): pure rules, the RT-REPAIR / RT-HOME markup, the flag-OFF server actions
// and the createTicket no-visit identity with the pinned train baseline. DB behaviour is in b088-visit.integration.test.ts.

const BASE = "25ec96496d97eec305cda20e40d5ca3dedee9aed"; // migration train #286 head this item branched from
const T1 = "11111111-1111-4111-8111-111111111111", A1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const START = "2026-11-21T06:00:00.000Z"; // 11/21（六）14:00 in Asia/Taipei
const zh = brandV3TenantVisitCopy("zh-TW");

// ---------- rules ----------

test("TEN-56-AC1: slots are the three kinds in canonical order; 在家 needs one, 授權進入 may have none; anything else is refused", () => {
  assert.deepEqual(canonicalSlots(["weekend", "weekday_day", "weekend"]), ["weekday_day", "weekend"]);
  assert.equal(canonicalSlots(["midnight"]), null);
  assert.equal(canonicalSlots([1]), null);
  assert.deepEqual(visitFormInput("home", ["weekend"]), { choice: "home", slots: ["weekend"] });
  assert.equal(visitFormInput("home", []), "required");
  assert.equal(visitFormInput(null, ["weekend"]), "required");
  assert.equal(visitFormInput("", []), "required");
  // Spec-Change: MGT-205-AC9 (CoS 2026-12-22): 授權進入 is not offered on the tenant's form until somebody can be named to open the door.
  assert.equal(visitFormInput("authorised_entry", []), "invalid");
  assert.equal(visitFormInput("phone", ["weekend"]), "invalid", "no phone option (Ron chose two)");
  assert.equal(visitFormInput("home", ["weekend", "x"]), "invalid");
  assert.equal(sheetSlots([]), "required");
  assert.deepEqual(sheetSlots(["weekend", "weekday_evening"]), ["weekday_evening", "weekend"]);
  assert.equal(sheetSlots(["x"]), "invalid");
});

test("B-088: {date} is M/D（週） and {time} HH:mm in the property's timezone", () => {
  assert.deepEqual(visitWhen(START, "Asia/Taipei", "zh-TW"), { date: "11/21（六）", time: "14:00" });
  assert.deepEqual(visitWhen(START, "America/Los_Angeles", "zh-TW"), { date: "11/20（五）", time: "22:00" });
  assert.deepEqual(visitWhen(START, "Asia/Taipei", "en"), { date: "Sat 11/21", time: "14:00" });
  assert.throws(() => visitWhen("not a time", "Asia/Taipei", "zh-TW"));
  for (const status of ["open", "triaged", "assigned"]) assert.equal(timeLeadApplies(status), true, status);
  for (const status of ["in_progress", "on_hold", "resolved", "closed", "cancelled"]) assert.equal(timeLeadApplies(status), false, status);
});

const raw = (over: Record<string, unknown> = {}) => ({ ticket_id: T1, choice: "home", slots: ["weekend"], chosen_at: "2026-11-15T00:40:00.123456+00:00",
  current_slots: ["weekend"], state: "question", appointment_id: A1, start: START, end: "2026-11-21T07:00:00Z", timezone: "Asia/Taipei", ...over });
test("B-088 reader parse is strict: unknown keys, states, slots or a proposal id where none belongs are a read error", () => {
  assert.deepEqual(parseTenantVisits(null), []);
  const [v] = parseTenantVisits([raw()]);
  assert.deepEqual([v.ticketId, v.choice, v.state, v.appointmentId, v.currentSlots], [T1, "home", "question", A1, ["weekend"]]);
  assert.deepEqual(parseTenantVisits([raw({ choice: null, slots: null, chosen_at: null, current_slots: [] })])[0].choice, null);
  assert.equal(parseTenantVisits([raw({ state: "waiting", appointment_id: null, start: null, end: null })])[0].state, "waiting");
  for (const bad of [raw({ vendor: "x" }), raw({ state: "fixed" }), raw({ slots: ["midnight"] }), raw({ state: "waiting" }),
    raw({ state: "informed", appointment_id: A1 }), raw({ start: null }), raw({ ticket_id: "1" }), raw({ choice: "phone" }), raw({ timezone: "" })]) {
    assert.throws(() => parseTenantVisits([bad]), /Invalid visit read/, JSON.stringify(bad));
  }
  assert.throws(() => parseTenantVisits({}), /Invalid visit read/);
});

test("TEN-56-AC4 / AC9 (r2 #1): steps — 約好時間 current and unfinished while asked or waiting, current and done once agreed or informed", () => {
  const shape = (status: string, state: Parameters<typeof repairSteps>[2]) =>
    repairSteps(repairStage(status)!, null, state).map(s => `${s.id}:${s.state}${s.current ? "*" : ""}`);
  assert.deepEqual(shape("assigned", "question"), ["reported:done", "dispatched:done", "scheduled:now*", "working:todo", "done:todo"]);
  assert.deepEqual(shape("assigned", "waiting"), ["reported:done", "dispatched:done", "scheduled:now*", "working:todo", "done:todo"], "waiting stays on 約好時間, not done");
  assert.deepEqual(shape("open", "waiting"), ["reported:done", "dispatched:done", "scheduled:now*", "working:todo", "done:todo"]);
  assert.deepEqual(shape("assigned", "agreed"), ["reported:done", "dispatched:done", "scheduled:done*", "working:todo", "done:todo"]);
  assert.deepEqual(shape("assigned", "informed"), ["reported:done", "dispatched:done", "scheduled:done*", "working:todo", "done:todo"]);
  assert.deepEqual(shape("assigned", "none"), ["reported:done", "dispatched:now*", "scheduled:todo", "working:todo", "done:todo"]);
  assert.deepEqual(shape("in_progress", "agreed"), ["reported:done", "dispatched:done", "scheduled:done", "working:now*", "done:todo"]);
  // the view drops time states once work has started
  const visit: TenantVisit = { ticketId: T1, choice: "home", slots: ["weekend"], chosenAt: null, currentSlots: ["weekend"], state: "question",
    appointmentId: A1, start: START, end: null, timezone: "Asia/Taipei" };
  assert.deepEqual(repairVisit(visit, "assigned", "zh-TW"), { choice: "home", currentSlots: ["weekend"], state: "question", appointmentId: A1,
    when: { date: "11/21（六）", time: "14:00" } });
  assert.deepEqual(repairVisit(visit, "in_progress", "zh-TW").state, "none");
  assert.equal(repairVisit({ ...visit, state: "informed", appointmentId: null }, "assigned", "zh-TW").appointmentId, null);
  assert.deepEqual(repairVisit(undefined, "assigned", "zh-TW"), { choice: null, currentSlots: [], state: "none", appointmentId: null, when: null });
});

// ---------- RT-REPAIR markup ----------

const controls = (sheet: VisitControls["sheet"] = null): VisitControls => ({ sheet, requestId: "rq", respond: "/respond" as never, withdraw: "/withdraw" as never, chooseAgain: "/again" as never, changeAnswer: "/change" as never });
const when = { date: "11/21（六）", time: "14:00" };
function progress(status: string, visit: TenantRepairProgress["visit"]): TenantRepairProgress {
  const stage = repairStage(status)!;
  return { id: T1, number: "1", title: "浴室天花板滴水", description: "越來越嚴重。", category: "plumbing", status, stage,
    steps: repairSteps(stage, null, visit?.state ?? "none"), visit };
}
const html = (p: TenantRepairProgress, c: VisitControls | undefined = controls()) => renderToStaticMarkup(<TenantRepairProgressV3 repair={p} locale="zh-TW"
  calendar="gregorian" company="安居物業" notices={null} category={{ label: "問題類型", value: "水電" }} cancel={null} thread={null} controls={c} />);
const steps = (out: string) => [...out.matchAll(/<li class="(done|now|todo)"( aria-current="step")?><i aria-hidden="true"><\/i>([^<]+)<\/li>/g)].map(m => `${m[3]}:${m[1]}${m[2] ? "*" : ""}`);
/** Slot pills in order: [label, value, checked], attribute order independent. */
const pillsOf = (out: string) => [...out.matchAll(/<input type="checkbox" name="slots"([^>]*)\/> ([^<]+)</g)]
  .map(m => [m[2], /value="(\w+)"/.exec(m[1])![1], / checked=""/.test(m[1])] as const);
const solid = (out: string) => [...out.matchAll(/class="btn pri"[^>]*>([^<]+)</g)].map(m => m[1]);
const home = (state: "question" | "agreed" | "waiting" | "informed" | "none", over: Partial<NonNullable<TenantRepairProgress["visit"]>> = {}) =>
  ({ choice: "home" as const, currentSlots: ["weekday_day", "weekend"] as ("weekday_day" | "weekend")[], state,
    appointmentId: state === "question" || state === "agreed" ? A1 : null, when: state === "waiting" || state === "none" ? null : when, ...over });

test("TEN-56-AC3: the time question — lead, 「可以」 as the one solid button, 「換個時間」 outline, the frame helper, 約時間・等你確認", () => {
  const out = html(progress("assigned", home("question")));
  assert.match(out, /<h1 class="t-rp-lead" data-testid="tenant-repair-lead">師傅想 11\/21（六） 14:00 到，可以嗎？<\/h1>/);
  assert.deepEqual(solid(out), ["可以"]);
  assert.match(out, /<form action="\/respond"><input type="hidden" name="ticketId" value="11111111-1111-4111-8111-111111111111"\/><input type="hidden" name="appointmentId" value="aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"\/><input type="hidden" name="requestId" value="rq"\/><input type="hidden" name="response" value="accepted"\/><button class="btn pri" type="submit" data-testid="tenant-visit-yes">可以<\/button><\/form>/);
  assert.match(out, /<a class="t-rp-outline" data-testid="tenant-visit-change" href="\/t\/repair\?id=11111111-1111-4111-8111-111111111111&amp;change=1">換個時間<\/a>/);
  assert.match(out, /<p class="t-rp-muted">「換個時間」會從你勾的時段（平日白天、週末）再挑一個。<\/p>/);
  assert.deepEqual(steps(out), ["已回報:done", "已派工:done", "約時間・等你確認:now*", "處理中:todo", "已完成:todo"]);
  assert.match(out, /<span>師傅來的時候<\/span><b>我會在家，請先與我約定時間<\/b>/);
  assert.doesNotMatch(out, /取消授權進入|tenant-visit-change-sheet/);
  const noSlots = html(progress("assigned", home("question", { choice: null, currentSlots: [] })));
  assert.doesNotMatch(noSlots, /會從你勾的時段/, "the helper only when the tenant has current slots");
  assert.doesNotMatch(noSlots, /tenant-visit-choice/, "no visit row: no visit line");
});

test("TEN-56-AC9 「換個時間」 sheet: all three pills with the current ones selected, 「送出」 solid and 「先不要」; none selected only with no current slots", () => {
  const out = html(progress("assigned", home("question")), controls("change"));
  assert.match(out, /data-testid="tenant-visit-change-sheet"><h2 id="tenant-visit-change-title">換個時間<\/h2><p>請從你方便的時段挑選，師傅會再提出時間。<\/p><form action="\/respond">/);
  assert.match(out, /<input type="hidden" name="response" value="change_requested"\/>/);
  assert.deepEqual(pillsOf(out).map(([label, , on]) => `${label}:${on ? "on" : "off"}`), ["平日白天:on", "平日晚上:off", "週末:on"]);
  assert.deepEqual(solid(out), ["可以", "送出"]);
  assert.match(out, /<button class="btn pri" type="submit">送出<\/button><a class="t-rp-text" href="\/t\/repair\?id=11111111-1111-4111-8111-111111111111">先不要<\/a>/);
  const fresh = html(progress("assigned", home("question", { choice: null, currentSlots: [] })), controls("change"));
  assert.deepEqual(pillsOf(fresh).map(([, , on]) => on), [false, false, false], "no visit row, no earlier 換個時間: none selected");
  // the subsequent proposal after a 換個時間 to {weekend} on a pre-B-088 repair: 週末 pre-selected (current slots)
  const after = html(progress("assigned", home("question", { choice: null, currentSlots: ["weekend"] })), controls("change"));
  assert.deepEqual(pillsOf(after).map(([, value, on]) => `${value}:${on}`), ["weekday_day:false", "weekday_evening:false", "weekend:true"]);
  // 授權進入 never offers the sheet
  assert.doesNotMatch(html(progress("assigned", { ...home("informed"), choice: "authorised_entry" }), controls("change")), /tenant-visit-change-sheet/);
});

test("TEN-56-AC9 agreed and waiting leads (Q27, Q28): agreed keeps 「換個時間」; waiting has no action and stays on 約好時間 unfinished", () => {
  const agreed = html(progress("assigned", home("agreed")));
  assert.match(agreed, /tenant-repair-lead">師傅將於 11\/21（六） 14:00 到場。<\/h1>/);
  assert.match(agreed, /data-testid="tenant-visit-change" href="[^"]+&amp;change=1">換個時間<\/a>/);
  assert.deepEqual(solid(agreed), [], "no solid button once agreed");
  assert.deepEqual(steps(agreed), ["已回報:done", "已派工:done", "約好時間:done*", "處理中:todo", "已完成:todo"]);
  const waiting = html(progress("assigned", home("waiting")));
  assert.match(waiting, /tenant-repair-lead">已請師傅換個時間，等他提新的時間。<\/h1>/);
  assert.doesNotMatch(waiting, /tenant-visit-time|btn pri/);
  assert.deepEqual(steps(waiting), ["已回報:done", "已派工:done", "約好時間:now*", "處理中:todo", "已完成:todo"], "current = 約好時間, not done; 已派工 not current");
});

test("TEN-56-AC2 / AC3 授權進入: informed only, 「取消授權進入」 text opens the AC9 sheet with all three pills; never on 在家 or ended repairs", () => {
  const entry = { ...home("informed"), choice: "authorised_entry" as const, currentSlots: [] };
  const out = html(progress("assigned", entry));
  assert.match(out, /tenant-repair-lead">師傅 11\/21（六） 14:00 會進屋<\/h1>/);
  assert.match(out, /<a class="t-rp-text" data-testid="tenant-visit-withdraw" href="\/t\/repair\?id=[^"]+&amp;withdraw=1">取消授權進入<\/a>/);
  assert.deepEqual(solid(out), []);
  assert.match(out, /<span>師傅來的時候<\/span><b>我不在也可以進來（授權進入）<\/b>/);
  assert.doesNotMatch(out, /可以嗎|tenant-visit-yes/);
  const sheet = html(progress("assigned", entry), controls("withdraw"));
  assert.match(sheet, /data-testid="tenant-visit-withdraw-sheet"><h2 id="tenant-visit-withdraw-title">取消授權進入？<\/h2><p>取消後，師傅需先與你約定時間。請勾選你方便的時段。<\/p><form action="\/withdraw">/);
  assert.deepEqual(pillsOf(sheet).map(([label, , on]) => `${label}:${on}`), ["平日白天:false", "平日晚上:false", "週末:false"], "all three kinds; 授權進入 saved with no slots");
  assert.match(sheet, /<button class="btn pri" type="submit">確定取消授權<\/button><a class="t-rp-text" href="[^"]+">先不要<\/a>/);
  // 授權進入 with no proposal: still withdrawable; ended: not
  assert.match(html(progress("open", { ...entry, state: "none", when: null })), /tenant-visit-withdraw/);
  assert.doesNotMatch(html(progress("closed", { ...entry, state: "none", when: null })), /取消授權進入/);
  for (const state of ["question", "agreed", "waiting", "none"] as const) assert.doesNotMatch(html(progress("assigned", home(state))), /取消授權進入/, state);
});

test("TEN-56-AC4: no visit data renders today's page; the tenant page never shows costs, the vendor or internal lines", () => {
  const out = html(progress("assigned", undefined), undefined);
  assert.match(out, /tenant-repair-lead">安居物業已經派師傅。<\/h1>/);
  assert.doesNotMatch(out, /tenant-visit|btn pri|師傅來的時候/);
  assert.equal(visitLead(undefined, "zh-TW"), null);
  for (const state of ["question", "agreed", "waiting", "informed"] as const) assert.doesNotMatch(html(progress("assigned", home(state))), /NT\$|收款|入帳|陳師傅|內部/);
});

// ---------- tenant_visit item flag (PR-008) on the view and the form ----------

test("PR-008: the repair view reads visits only with tenant_visit ON; OFF is the B-090 view (four steps, no visit, no read)", async () => {
  const session = { userId: "u", orgId: "o", locale: "zh-TW", kind: "tenant" } as unknown as Session;
  const row = { id: T1, number: "1", title: "浴室天花板滴水", status: "assigned", category: "plumbing" };
  const detail = { ticket: { ...row, description: "x", completed_on: null }, comments: [], photos: [] };
  const visit: TenantVisit = { ticketId: T1, choice: "home", slots: ["weekend"], chosenAt: null, currentSlots: ["weekend"], state: "question",
    appointmentId: A1, start: START, end: null, timezone: "Asia/Taipei" };
  let reads = 0;
  const deps = (on: boolean) => ({ repairs: (async () => [row]) as never, detail: (async () => detail) as never, recovery: (async () => null) as never,
    shared: (async () => []) as never, visitFlag: (async () => on) as never, recorded: async () => null, visits: (async () => { reads++; return [visit]; }) as never });
  const off = await tenantRepairView(session, "lease", T1, deps(false));
  assert.ok(off.state === "progress" && !("visit" in off.repair));
  assert.deepEqual(off.state === "progress" && off.repair.steps.map(s => s.id), ["reported", "dispatched", "working", "done"]);
  assert.equal(reads, 0, "no visit read with the item flag OFF");
  assert.deepEqual(await tenantRepairView(session, "lease", undefined, deps(false)), { state: "list", repairs: [{ id: T1, number: "1", title: "浴室天花板滴水", category: "plumbing", stage: "dispatched" }] });
  const on = await tenantRepairView(session, "lease", T1, deps(true));
  assert.ok(on.state === "progress" && on.repair.visit?.state === "question");
  assert.deepEqual(on.state === "progress" && on.repair.steps.map(s => `${s.id}:${s.state}`), ["reported:done", "dispatched:done", "scheduled:now", "working:todo", "done:todo"]);
  assert.equal((await tenantRepairView(session, "lease", undefined, deps(true))).state === "list" && (await tenantRepairView(session, "lease", undefined, deps(true)) as { visitsOn?: true }).visitsOn, true);
});

const labels = newRepairLabels(((key: string) => key) as never, "zh-TW", "安居物業");
test("TEN-56-AC1 RT-REPAIR-NEW (tenant_visit ON): today's fields, then the visit section (在家, whom to ask, three slot checkboxes, request id), then 送出報修", () => {
  const on = renderToStaticMarkup(<NewRepairVisitForm leaseId="lease-a" requestId={A1} action={(async () => null) as never} labels={labels} />);
  assert.match(on, /^<form data-testid="repair-new-visit" action="[^"]*"><input type="hidden" name="leaseId" value="lease-a"\/><h3>i_repair_new<\/h3><div class="fg" data-testid="repair-category">/);
  // Spec-Change: stories.md Round 25 TEN-56-AC11 replaces the v3 category select.
  assert.match(on, /<legend class="f">類別（選填）<\/legend>/);
  assert.deepEqual([...on.matchAll(/class="t-rp-category-chip" aria-pressed="false">([^<]+)</g)].map(m => m[1]), ["漏水", "電力", "冷氣", "熱水器", "門鎖", "其他"]);
  assert.match(on, /<fieldset class="fg t-rp-visit" data-testid="repair-visit"><legend class="f">師傅來的時候<\/legend><input type="hidden" name="requestId" value="aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"\/>/);
  // Spec-Change: MGT-205-AC9 (CoS 2026-12-22): 在家 is the only choice, so there are no radios; the form says whom to ask instead.
  assert.match(on, /<input type="hidden" name="visit" value="home"\/><p>我會在家，請先與我約定時間<\/p><p class="t-rp-muted">如到訪時無人在家，請聯絡安居物業安排。<\/p><\/fieldset>/);
  assert.doesNotMatch(on, /type="radio"|authorised_entry|授權進入/);
  assert.match(on, /<legend class="f">方便的時段（可以多選）<\/legend>/);
  assert.deepEqual(pillsOf(on).map(([label, value, checked]) => `${label}:${value}:${checked}`), ["平日白天:weekday_day:false", "平日晚上:weekday_evening:false", "週末:weekend:false"]);
  assert.match(on, /<\/fieldset><button class="btn pri block" type="submit" data-testid="submit-repair">i_submit_repair<\/button><\/form>/);
  assert.doesNotMatch(on, /repair-visit-failed|repair-visit-required/, "no error before a save");
});

const requireHere = createRequire(import.meta.url);
function compile(text: string, mocks: Record<string, unknown>) {
  const code = ts.transpileModule(text, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;
  const exports: Record<string, unknown> = {};
  new Function("require", "exports", code)((name: string) => {
    if (name in mocks) return mocks[name];
    if (["react", "react/jsx-runtime"].includes(name)) return requireHere(name);
    throw new Error(`Unmocked dependency: ${name}`);
  }, exports);
  return exports;
}

// ---------- GS-02 recovery, from the action to the page (Codex code r1 SHOULD) ----------

function compileActions(over: Record<string, unknown>) {
  const redirects: string[] = [];
  const actions = compile(readFileSync("src/server/b088-visit-actions.ts", "utf8"), {
    "next/navigation": { redirect: (to: string) => { redirects.push(to); throw Object.assign(new Error("NEXT_REDIRECT"), { digest: `NEXT_REDIRECT;${to}` }); } },
    "@/server/b017-custom-role-governance": { guardEffectiveSession: async (s: unknown) => s },
    "./brand-v3": { brandV3EnabledForOrg: async () => true },
    "./consent-gate": { requireCurrentConsent: async () => undefined },
    "./errors": errorsModule,
    "./b128-repair-category": categoryModule,
    "./repair-rules": repairRulesModule,
    "./session": { getSession: async () => ({ kind: "tenant", orgId: "o", userId: "u" }) },
    "./b088-visit-rules": rulesModule,
    ...over,
  }) as Record<string, (...args: unknown[]) => Promise<unknown>>;
  return { actions, redirects };
}
const filled = () => {
  const form = new FormData();
  for (const [k, v] of [["leaseId", "lease-a"], ["requestId", A1], ["category", "plumbing"], ["title", "浴室天花板滴水"], ["description", "越來越嚴重。"], ["visit", "home"], ["slots", "weekday_evening"], ["slots", "weekend"]]) form.append(k, v);
  return form;
};

test("a refused 新增報修 says why, with the company's name and no retry: moved out, or never lived there", () => {
  for (const [locale, error, text] of [["zh-TW", "errors.repairMovedOut", "依安居物業的紀錄，你已搬離此處，因此無法新增報修。如有需要，請聯絡安居物業。先前的報修和訊息仍可查看。"],
    ["zh-TW", "errors.repairNotLiving", "只有目前住在此處的租客可以新增報修。如有需要，請聯絡安居物業。"],
    ["en", "errors.repairNotLiving", "Only tenants who currently live here can report a repair. If you need help, please contact 安居物業."]] as const) {
    const out = renderToStaticMarkup(<NewRepairVisitForm leaseId="lease-a" requestId={A1} action={(async () => null) as never} labels={newRepairLabels(((key: string) => key) as never, locale, "安居物業")}
      initial={{ error, attempt: 1, draft: null } as never} />);
    assert.ok(out.includes(`data-testid="repair-visit-failed"><p>${text}</p></div>`), error);
    assert.equal(renderToStaticMarkup(<NewRepairError t={((key: string) => key) as never} error={error} locale={locale} company="安居物業" />).replace(/<[^>]+>/g, ""), text, "the form without visits");
  }
});

test("GS-02 failed 新增報修: the action returns the typed draft; the form comes back with every value kept and 「再試一次」", async () => {
  let created = 0;
  const { actions, redirects } = compileActions({
    "./domain": { createTicket: async () => { created++; throw new errorsModule.FlowError("errors.generic"); } },
    "./b088-visit": { tenantVisitEnabledForOrg: async () => true, respondTime: async () => "recorded", withdrawEntry: async () => "recorded" },
  });
  const quiet = console.error; console.error = () => undefined;
  let state: unknown;
  try { state = await actions.actionTenantRepairV3(null, filled()); } finally { console.error = quiet; }
  assert.equal(created, 1);
  assert.deepEqual(redirects, [], "a failed save stays on the form (no redirect that would drop the inputs)");
  assert.deepEqual(state, { error: "errors.generic", attempt: 1, draft: { category: "plumbing", title: "浴室天花板滴水", description: "越來越嚴重。",
    visit: "home", slots: ["weekday_evening", "weekend"], requestId: A1 } });
  const out = renderToStaticMarkup(<NewRepairVisitForm leaseId="lease-a" requestId="ffffffff-ffff-4fff-8fff-ffffffffffff" action={(async () => null) as never} labels={labels} initial={state as never} />);
  assert.match(out, /data-testid="repair-visit-failed"><p>沒有存成功，請再試一次。<\/p><button class="t-rp-outline" type="submit" data-testid="repair-visit-retry">再試一次<\/button><\/div>/);
  assert.match(out, /name="repairCategory" value=""/, "legacy draft has no R25 category");
  assert.match(out, /name="title"[^>]*value="浴室天花板滴水"/);
  assert.match(out, /<textarea class="inp" name="description">越來越嚴重。<\/textarea>/);
  // Spec-Change: MGT-205-AC9 (CoS 2026-12-22): one choice, no radios.
  assert.match(out, /<input type="hidden" name="visit" value="home"\/>/);
  assert.deepEqual(pillsOf(out).map(([, value, checked]) => `${value}:${checked}`), ["weekday_day:false", "weekday_evening:true", "weekend:true"]);
  assert.match(out, new RegExp(`name="requestId" value="${A1}"`), "the retry reuses the same request id");
  // a missing slot is the required-fields line, with the draft kept and no retry button
  const required = await actions.actionTenantRepairV3(state, (() => { const f = filled(); f.delete("slots"); return f; })());
  assert.deepEqual([(required as { error: string }).error, (required as { attempt: number }).attempt], ["errors.required", 2]);
  const again = renderToStaticMarkup(<NewRepairVisitForm leaseId="lease-a" requestId={A1} action={(async () => null) as never} labels={labels} initial={required as never} />);
  assert.match(again, /data-testid="repair-visit-required"><p>i_required<\/p><\/div>/);
  assert.match(again, /name="title"[^>]*value="浴室天花板滴水"/);
});

test("photos with a report: only a form that says so gets the repair back; a refusal is the same", async () => {
  const { actions, redirects } = compileActions({
    "./domain": { createTicket: async () => "ticket-1" },
    "./b088-visit": { tenantVisitEnabledForOrg: async () => true, respondTime: async () => "recorded", withdrawEntry: async () => "recorded" },
  });
  const withPhotos = (() => { const f = filled(); f.set("photos", "1"); return f; })();
  const state = await actions.actionTenantRepairV3(null, withPhotos) as { error: string; sent?: object };
  assert.deepEqual(redirects, []); assert.deepEqual([state.error, state.sent], ["", { id: "ticket-1", href: "/t/repair?done=1&id=ticket-1" }]);
  withPhotos.delete("slots");
  const refused = await actions.actionTenantRepairV3(null, withPhotos) as { error: string; sent?: object };
  assert.deepEqual([refused.error, refused.sent], ["errors.required", undefined]);
});

test("a report sent again after a lost answer: the repair of the first try comes back, with or without photos; a first try never looks", async () => {
  let found: string | null = "ticket-1"; const looked: unknown[] = [];
  const again = (key: string) => compileActions({
    "./domain": { createTicket: async () => { throw new errorsModule.FlowError(key); } },
    "./b088-visit": { tenantVisitEnabledForOrg: async () => true, respondTime: async () => "recorded", withdrawEntry: async () => "recorded" },
    "./report-again": { findSentReport: async (_: unknown, lease: string, draft: { title: string }) => { looked.push([lease, draft.title]); return found; } },
  });
  const form = (over: Record<string, string>) => { const f = filled(); for (const [k, v] of Object.entries(over)) f.set(k, v); return f; };
  const required = again("errors.required"), changed = again("errors.helperDraftChanged");
  assert.deepEqual((await required.actions.actionTenantRepairV3(null, form({ again: "1", photos: "1" })) as { sent: object }).sent, { id: "ticket-1", href: "/t/repair?done=1&id=ticket-1" });
  await assert.rejects(changed.actions.actionTenantRepairV3(null, form({ again: "1" })), /NEXT_REDIRECT/); assert.deepEqual(changed.redirects, ["/t/repair?done=1&id=ticket-1"]);
  assert.equal(looked.length, 2);
  assert.equal((await required.actions.actionTenantRepairV3(null, form({ photos: "1" })) as { error: string }).error, "errors.required"); assert.equal(looked.length, 2, "only a repeated try");
  found = null; assert.equal((await required.actions.actionTenantRepairV3(null, form({ again: "1" })) as { error: string }).error, "errors.required");
});

test("the repair of the first try: a tenant's own, the same words, of the last day, the newest", async () => {
  const { findSentReport } = await import("./report-again");
  const now = Date.parse("2026-12-24T03:00:00Z"), at = (hours: number) => new Date(now - hours * 3_600_000).toISOString().replace("T", " ").replace("Z", "+00");
  const row = (id: string, title: string, hours: number) => ({ id, title, created_at: at(hours) });
  const rows = [row("other-title", "x", 1), row("other-words", "水龍頭", 2), row("first", "水龍頭", 3), row("older", "水龍頭", 4), row("old", "水龍頭", 25)];
  const words: Record<string, string> = { "other-words": "別的", first: "漏水", older: "漏水", old: "漏水" }, opened: string[] = [];
  const find = (over: object = {}, list = rows, kind = "tenant") => findSentReport({ kind } as never, "L", { title: " 水龍頭 ", description: "漏水 ", ...over } as never,
    { now, repairs: (async () => list) as never, open: (async (_: unknown, __: string, id: string) => { opened.push(id); return { state: "progress", repair: { description: words[id] } }; }) as never });
  assert.equal(await find(), "first"); assert.deepEqual(opened, ["other-words", "first"], "only the same title is opened, and nothing after the match");
  assert.equal(await find({}, rows.slice(4)), null, "a day ago is another report");
  assert.equal(await find({ description: "冷氣" }), null); assert.equal(await find({ title: " " }), null); assert.equal(await find({}, rows, "staff"), null);
});

test("GS-02 stale 「換個時間」: the kept slots survive the failed save, a newer proposal and the reopened sheet (and 先不要)", async () => {
  const { actions, redirects } = compileActions({
    "./domain": { createTicket: async () => T1 },
    "./b088-visit": { tenantVisitEnabledForOrg: async () => true, respondTime: async () => "rejected_conflict", withdrawEntry: async () => "recorded" },
  });
  const form = new FormData();
  for (const [k, v] of [["ticketId", T1], ["requestId", A1], ["appointmentId", A1], ["response", "change_requested"], ["slots", "weekend"]]) form.append(k, v);
  await assert.rejects(actions.actionRespondTime(form), /NEXT_REDIRECT/);
  const params = (url: string) => Object.fromEntries(new URL(url, "http://x").searchParams);
  assert.equal(redirects.length, 1);
  assert.deepEqual(params(redirects[0]), { id: T1, failed: "1", slots: "weekend" });
  // the page after the redirect shows the NEWER proposal; the tenant's saved slots are weekday_day only
  const newer = progress("assigned", home("question", { currentSlots: ["weekday_day"] }));
  const first = keptVisit(newer, params(redirects[0]));
  const page = html(first.repair, { ...controls(), keep: first.keep });
  const change = /data-testid="tenant-visit-change" href="([^"]+)"/.exec(page)![1].replace(/&amp;/g, "&");
  assert.deepEqual(params(change), { id: T1, change: "1", slots: "weekend" }, "the 換個時間 link carries the kept slots");
  const reopened = keptVisit(newer, params(change));
  const sheet = html(reopened.repair, { ...controls("change"), keep: reopened.keep });
  assert.deepEqual(pillsOf(sheet).map(([, value, checked]) => `${value}:${checked}`), ["weekday_day:false", "weekday_evening:false", "weekend:true"]);
  const notNow = /href="([^"]+)">先不要</.exec(sheet)![1].replace(/&amp;/g, "&");
  assert.deepEqual(params(notNow), { id: T1, slots: "weekend" }, "先不要 keeps them too");
  // without kept slots nothing is added
  assert.deepEqual(keptVisit(newer, { id: T1 }), { repair: newer, keep: "" });
});

// ---------- RT-HOME ----------

test("RT-HOME (TEN-56-AC3): a time question is the card line with 「去確認」 (text, no solid button); agreed / informed lines; others unchanged", async () => {
  const repairs = [
    { id: T1, title: "浴室天花板滴水", status: "assigned", created_at: "2026-11-15T00:00:00Z" },
    { id: "22222222-2222-4222-8222-222222222222", title: "冷氣", status: "assigned", created_at: "2026-11-14T00:00:00Z" },
    { id: "33333333-3333-4333-8333-333333333333", title: "門鎖", status: "assigned", created_at: "2026-11-13T00:00:00Z" },
  ];
  const visits: TenantVisit[] = [
    { ticketId: repairs[0].id, choice: "home", slots: ["weekend"], chosenAt: null, currentSlots: ["weekend"], state: "question", appointmentId: A1, start: START, end: null, timezone: "Asia/Taipei" },
    { ticketId: repairs[1].id, choice: "home", slots: ["weekend"], chosenAt: null, currentSlots: ["weekend"], state: "agreed", appointmentId: A1, start: START, end: null, timezone: "Asia/Taipei" },
    { ticketId: repairs[2].id, choice: "home", slots: ["weekend"], chosenAt: null, currentSlots: ["weekend"], state: "waiting", appointmentId: null, start: null, end: null, timezone: "Asia/Taipei" },
  ];
  const session = { userId: "u", orgId: "o", locale: "zh-TW", kind: "tenant" } as unknown as Session;
  const ready = { state: "ready" as const, bill: { state: "paid" as const, overdue: false, balanceMinor: 0, paidMinor: 100, currency: "TWD" },
    facts: { pendingMinor: 0, nextDue: null, overdue: null, paidMonth: "2026-11" }, redo: false };
  let asked: string[] = [];
  const view = await tenantHomeView(session, "lease", { read: (async () => ready) as never, repairs: (async () => repairs) as never,
    visitFlag: (async () => true) as never, visits: (async (_s: Session, _l: string, ids: string[]) => { asked = ids; return visits; }) as never });
  assert.deepEqual(asked, repairs.map(r => r.id), "one read for the open repairs on the cards");
  assert.equal(view.state, "ready");
  if (view.state !== "ready") return;
  const out = renderToStaticMarkup(<TenantHomeV3 view={view} locale="zh-TW" name="陳怡君" company="安居物業" />);
  const cards = [...out.matchAll(/<h2>([^<]+)<\/h2><span class="t-home-badge">([^<]+)<\/span><\/div>(?:<p data-testid="tenant-home-repair-time">([^<]+)<\/p>)?<a class="t-home-text" href="([^"]+)">([^<]+)<\/a>/g)]
    .map(m => [m[1], m[2], m[3] ?? "", m[5]]);
  assert.deepEqual(cards, [
    ["報修・浴室天花板滴水", "已派工", "師傅想 11/21（六） 14:00 到，可以嗎？", "去確認"],
    ["報修・冷氣", "約好時間", "師傅將於 11/21（六） 14:00 到場。", "看進度"],
    ["報修・門鎖", "已派工", "", "看進度"],
  ]);
  assert.doesNotMatch(out, /btn pri/, "首頁 has no solid button");
  // a failed visit read is the error state (never a card without its question)
  const failed = await tenantHomeView(session, "lease", { read: (async () => ready) as never, repairs: (async () => repairs) as never,
    visitFlag: (async () => true) as never, visits: (async () => { throw new Error("db"); }) as never }).catch(() => ({ state: "threw" }));
  // tenant_visit OFF (PR-008): no visit read at all, today's cards
  let read = false;
  const off = await tenantHomeView(session, "lease", { read: (async () => ready) as never, repairs: (async () => repairs) as never,
    visitFlag: (async () => false) as never, visits: (async () => { read = true; return visits; }) as never });
  assert.equal(read, false);
  assert.ok(off.state === "ready" && off.repairs.every(r => !("time" in r)));
  const quiet = console.error; console.error = () => undefined;
  try { assert.deepEqual(failed, { state: "error" }); } finally { console.error = quiet; }
});

// ---------- copy ----------

test("P52: every zh-TW string is verbatim from the approved frames / stories / TEN-56-AC9 (hub 6d2e469)", () => {
  assert.deepEqual(zh, {
    visitLabel: "師傅來的時候", home: "我會在家，請先與我約定時間", entry: "我不在也可以進來（授權進入）", entryNote: "僅限此件報修，可隨時取消。",
    // Spec-Change: MGT-205-AC9 (CoS 2026-12-22).
    nobodyHome: "如到訪時無人在家，請聯絡{company}安排。",
    // Spec-Change: adopted by the CoS 2026-12-22: a new repair by somebody who has moved out is refused.
    movedOut: "依{company}的紀錄，你已搬離此處，因此無法新增報修。如有需要，請聯絡{company}。先前的報修和訊息仍可查看。",
    // Spec-Change: adopted, Design 2026-12-23: the same place, somebody who never lived there, such as a guarantor.
    notLiving: "只有目前住在此處的租客可以新增報修。如有需要，請聯絡{company}。",
    slotsLabel: "方便的時段（可以多選）", slots: { weekday_day: "平日白天", weekday_evening: "平日晚上", weekend: "週末" }, sentHome: "我會在家，請先與我約定時間",
    question: "師傅想 {date} {time} 到，可以嗎？", yes: "可以", change: "換個時間", changeHint: "「換個時間」會從你勾的時段（{slots}）再挑一個。", slotJoin: "、",
    changeSheetLine: "請從你方便的時段挑選，師傅會再提出時間。", send: "送出", notNow: "先不要", agreed: "師傅將於 {date} {time} 到場。",
    // Spec-Change approved Round 8 TEN-56-AC8 and R13 D4/D6.
    autoAgreement:"此時間在你勾選的時段（{slot}）內，已直接約定。如不方便，可以更換。",
    phoneAgreement:"此為電話約定的時間。", proposalReason:"師傅說明：{reason}",
    waiting: "已請師傅換個時間，等他提新的時間。", informed: "師傅 {date} {time} 會進屋", withdraw: "取消授權進入", withdrawTitle: "取消授權進入？",
    withdrawLine: "取消後，師傅需先與你約定時間。請勾選你方便的時段。", withdrawConfirm: "確定取消授權", scheduled: "約好時間", scheduledAsk: "約時間・等你確認",
    confirm: "去確認", homeAgreed: "師傅將於 {date} {time} 到場。", saveFailed: "沒有存成功，請再試一次。", retry: "再試一次",
  });
  assert.deepEqual(Object.keys(brandV3TenantVisitCopy("en")), Object.keys(zh));
});

// ---------- createTicket without a visit choice is the baseline, byte for byte ----------

test("B-088 parity (r1 NIT): createTicket without a visit runs the pinned baseline's statements and parameters (tenant and staff branches)", () => {
  const body = (source: string) => {
    const start = source.indexOf("export async function createTicket(");
    const end = source.indexOf("\nexport async function updateTicket(", start);
    assert.ok(start >= 0 && end > start);
    return source.slice(start, end);
  };
  const head = body(readFileSync("src/server/domain.ts", "utf8"));
  const base = body(execFileSync("git", ["show", `${BASE}:src/server/domain.ts`], { encoding: "utf8" }));
  const added = [
    "  visit?: VisitInput & { requestId: string },\n",
    "  // B-088 (TEN-56-AC1): only the tenant 3.0 form passes a visit choice; without one, every statement below is unchanged.\n",
    "  if (visit && session.kind !== \"tenant\") throw new FlowError(\"errors.forbidden\");\n",
    "      if (visit) await recordInitialVisitOn(client, session, ticket.id, visit);\n",
  ];
  let stripped = head;
  for (const line of added) {
    assert.equal(stripped.split(line).length, 2, `exactly one ${JSON.stringify(line)}`);
    stripped = stripped.replace(line, "");
  }
  // Spec-Change: Round 25 TEN-56-AC11 / PR-087 a (Ron 2026-11-24). Remove only the optional B-128 branch;
  // new runtime parity tests also compare the actual SQL/parameters for omitted fields.
  stripped = stripped.replace("; repairCategory?: unknown", "")
    .replace('  const repairCategory = parseRepairCategory(input.repairCategory);\n', '')
    .replace('  if (repairCategory !== undefined && (session.kind !== "tenant" || !(await brandV3EnabledForOrg(session.orgId)))) throw new FlowError("errors.notFound");\n', '')
    .replace('${repairCategory === undefined ? "" : ", repair_category"}', '')
    .replace('${repairCategory === undefined ? "" : ",$13"}', '')
    .replace('          ...(repairCategory === undefined ? [] : [repairCategory]),\n', '')
    .replace('repairCategory ? REPAIR_CATEGORY_TICKET_CATEGORY[repairCategory] : (input.category || "other")', 'input.category || "other"');
  // Spec-Change: B-074 A3 / MGT-143-AC3. Remove only the optional staff request-receipt branch (each line exactly once);
  // without a receipt every statement and parameter is the baseline's. Its DB behaviour: b074-photo-repair.integration.test.ts.
  for (const line of [
    "  receipt?: { requestId: string; digest: string },\n",
    "  // B-074 A3 (MGT-143-AC3): only the staff photo-first repair passes a request receipt; without one, nothing changes.\n",
    "  if (receipt && session.kind !== \"staff\") throw new FlowError(\"errors.forbidden\");\n",
    "    if (receipt) {\n      // One request key per attempt: a retry after a lost answer returns the repair the first attempt created.\n" +
      "      const prior = await one<{ id: string | null }>(client, `SELECT app.b074_photo_repair_lookup($1,$2,$3)::text AS id`, [session.orgId, receipt.requestId, receipt.digest]);\n" +
      "      if (prior.id) return { ticketId: prior.id, tryoutOrgId: null };\n    }\n",
    "    if (receipt) await client.query(`SELECT app.b074_photo_repair_store($1,$2,$3,$4)`, [session.orgId, receipt.requestId, receipt.digest, ticket.id]);\n",
  ]) {
    assert.equal(stripped.split(line).length, 2, `exactly one ${JSON.stringify(line)}`);
    stripped = stripped.replace(line, "");
  }
  // Spec-Change: PLT-60 (Ron 2026-12-22, one staging test). Remove only the statement that ends the tenant's own LINE group draft. It runs
  // only inside the staging window (helperWindow) or for a form opened from a draft; b128-repair-category.test.tsx proves no extra statement otherwise.
  for (const line of [
    "; helperDraft?: string",
    "      // PLT-60 (staging test): the form ends this tenant's open LINE group draft, so 「確認」 cannot make a second repair. A form\n" +
      "      // opened from a draft is refused when that draft was already confirmed or closed.\n",
    "      if (input.helperDraft !== undefined && !isUuid(input.helperDraft)) throw new FlowError(\"errors.notFound\");\n",
    "      if (input.helperDraft !== undefined || helperWindow(process.env, new Date())) {\n" +
      "        const { open } = await one<{ open: boolean }>(client, \"SELECT app.helper_form_sent($1,$2) AS open\", [input.leaseId, input.helperDraft ?? null]);\n" +
      "        if (!open) throw new FlowError(\"errors.helperDraftChanged\");\n      }\n",
  ]) {
    assert.equal(stripped.split(line).length, 2, `exactly one ${JSON.stringify(line)}`);
    stripped = stripped.replace(line, "");
  }
  // Spec-Change: MGT-205-AC1 / AC5 (CoS 2026-12-22). Remove only the optional staff branch that says whose repair it is and records the
  // answer (each line exactly once); without it every statement and parameter is the baseline's. DB behaviour: staff-visit-answer.integration.test.ts.
  for (const line of [
    "  reporter?: StaffReporter,\n",
    "  // MGT-205 (AC1, AC5): only the staff 3.0 forms say whose repair it is and when that tenant is home; without it, nothing changes.\n",
    "  if (reporter && session.kind !== \"staff\") throw new FlowError(\"errors.forbidden\");\n",
    "    if (reporter) await recordStaffReporterOn(client, session, ticket.id, reporter);\n",
  ]) {
    assert.equal(stripped.split(line).length, 2, `exactly one ${JSON.stringify(line)}`);
    stripped = stripped.replace(line, "");
  }
  // Spec-Change: CoS 2026-12-22; Design 2026-12-23. Remove only the check that somebody who doesn't live there reports nothing new
  // (exactly once). It reads one yes or no before the repair, and only when it refuses whether they ever lived there; DB behaviour: visit-choice-after-reopen.integration.test.ts.
  for (const line of [
    "      // Somebody who has moved out reports nothing new; the insert policy says the same. First: after a terminated lease they can't read the home either.\n",
    "      if (!(await one<{ ok: boolean }>(client, `SELECT app.tenant_lives_there($1) AS ok`, [input.leaseId])).ok) {\n" +
      "        // A guarantor never lived there, so the sentence about moving out isn't theirs.\n" +
      "        const { lived } = await one<{ lived: boolean }>(client, `SELECT EXISTS (SELECT 1 FROM lease_parties lp JOIN contacts c ON c.id = lp.contact_id\n" +
      "          WHERE lp.lease_id = $1 AND c.user_id = $2 AND lp.role IN ('primary','co_tenant','occupant')) AS lived`, [input.leaseId, session.userId]);\n" +
      "        throw new FlowError(lived ? \"errors.repairMovedOut\" : \"errors.repairNotLiving\");\n" +
      "      }\n",
  ]) {
    assert.equal(stripped.split(line).length, 2, `exactly one ${JSON.stringify(line)}`);
    stripped = stripped.replace(line, "");
  }
  // Spec-Change: MGT-204-AC10 (CoS 2026-12-23). Remove only the question, right after the tenant's insert, whether staff took this person off
  // the lease while the insert waited (exactly once); a no refuses the repair. DB behaviour: mgt204-add-cotenant.integration.test.ts.
  const stillTenant = "      // MGT-204-AC10: the insert waits while staff take this person off the lease. Whoever reported a repair can open it, so ask again.\n" +
    "      if (!(await one<{ ok: boolean }>(client, `SELECT app.is_lease_tenant($1) AS ok`, [input.leaseId])).ok) throw new FlowError(\"errors.forbidden\");\n";
  assert.equal(stripped.split(stillTenant).length, 2);
  assert.ok(head.indexOf(stillTenant) > head.indexOf("INSERT INTO maintenance_tickets") && head.indexOf(stillTenant) < head.indexOf("app.note_ticket_opened"),
    "asked in the tenant's half only, after the insert and before anything else is written");
  stripped = stripped.replace(stillTenant, "");
  // Spec-Change: the next number is read on the transaction's own connection, so a report never holds one connection while it waits for a second.
  assert.equal(stripped.split("await nextTicketNumber(client, lease.org_id)").length, 2);
  stripped = stripped.replace("await nextTicketNumber(client, lease.org_id)", "await nextTicketNumber(lease.org_id)");
  // Spec-Change: staff take the company's number lock before they read the number, as the tenant's half does; nothing else in their half changes.
  const staffLock = "    // The tenant's form and the helper wait at this lock too: without it, two repairs saved at the same moment read the same number and the later one is refused.\n" +
    "    await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`tickets:${session.orgId}`]);\n";
  assert.equal(stripped.split(staffLock).length, 2);
  assert.ok(head.indexOf(staffLock) > head.indexOf("app.b074_photo_repair_lookup") && head.indexOf(staffLock) < head.indexOf("coalesce(max(ticket_number), 1000)"),
    "the lock comes after the look for an earlier attempt and before the number is read");
  stripped = stripped.replace(staffLock, "");
  assert.equal(stripped, base, "every other character of createTicket (all SQL text and parameters) equals the baseline");
  assert.ok(head.indexOf("if (visit) await recordInitialVisitOn") > head.indexOf("app.note_ticket_opened") && head.indexOf("if (visit) await recordInitialVisitOn") < head.indexOf("tryoutOrgId: lease.org_id"),
    "the visit write sits only in the tenant branch, after the opening comment");
});

test("B118 and B095 D4/D6: explicit agreement basis and current vendor reason only",()=>{
 const extended={proposal_reason:"測試原因",phone_agreed:false,auto_slot:null};
 const [question]=parseTenantVisits([raw(extended)]);
 assert.equal(question.proposalReason,"測試原因");
 const out=html(progress("assigned",home("question",{proposalReason:question.proposalReason})));
 assert.match(out,/師傅說明：測試原因/);
 const [auto]=parseTenantVisits([raw({...extended,state:"agreed",proposal_reason:null,auto_slot:"weekend"})]);
 assert.equal(auto.autoSlot,"weekend");
 const agreed=html(progress("assigned",home("agreed",{autoSlot:"weekend"})));
 assert.match(agreed,/此時間在你勾選的時段（週末）內/);
 assert.doesNotMatch(agreed,/tenant-visit-yes/);
 assert.match(agreed,/換個時間/);
 const phone=html(progress("assigned",home("agreed",{phoneAgreed:true})));
 assert.match(phone,/此為電話約定的時間/);
 assert.throws(()=>parseTenantVisits([raw({...extended,state:"agreed",proposal_reason:null,phone_agreed:true,auto_slot:"weekend"})]),/Invalid visit read/);
 assert.throws(()=>parseTenantVisits([raw({...extended,phone:"synthetic"})]),/Invalid visit read/);
});
