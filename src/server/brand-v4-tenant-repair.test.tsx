import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { prerenderToNodeStream } from "react-dom/static";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import ts from "typescript";
import { NewRepairVisitFormV4, type NewRepairWordsV4 } from "../components/v4/repair-new";
import { TenantRepairErrorV4, TenantRepairListV4, TenantRepairNewV4, TenantRepairProgressV4 } from "../components/v4/tenant-repair";
import { TenantRepairStartV4 } from "../components/v4/tenant-repair-route";
import { newRepairLabels } from "../components/v3/tenant/repair-route";
import { makeT } from "../i18n";
import type { RepairCreateState, TenantVisit } from "./b088-visit-rules";
import { repairStage, repairSteps, type TenantRepairProgress, type TenantRepairView, type TenantRepairVisit } from "./b090-tenant-lease-repair";
import type { Session } from "./types";

(globalThis as { React?: typeof React }).React = React;
type List = Extract<TenantRepairView, { state: "list" }>;
type Progress = Extract<TenantRepairView, { state: "progress" }>;
const router = { push() {}, replace() {}, refresh() {}, back() {}, forward() {}, prefetch() {} } as never;
const text = (node: React.ReactNode) => renderToStaticMarkup(<AppRouterContext.Provider value={router}>{node}</AppRouterContext.Provider>).replaceAll("<!-- -->", "").replaceAll("&amp;", "&").replaceAll("\n", " ");
const solids = (html: string) => (html.match(/b4-btn pri/g) ?? []).length;
const noop = async () => {}, company = "示範物業", id = "11111111-1111-4111-8111-111111111111";
const row = (n: string, title: string, stage: "reported" | "dispatched" | "working" | "done" | "cancelled") => ({ id: id.replace(/1$/, n), number: n, title, category: "hvac", stage });
const visit = (extra: Partial<TenantRepairVisit> = {}): TenantRepairVisit => ({ choice: "home", currentSlots: ["weekday_evening", "weekend"], state: "none", appointmentId: null, when: null, ...extra });
const asked = visit({ state: "question", appointmentId: "a1", when: { date: "12/24（四）", time: "14:00" }, proposalReason: "晚上已排滿" });
const agreed = visit({ state: "agreed", appointmentId: "a1", when: { date: "12/24（四）", time: "19:00" }, autoSlot: "weekday_evening" });
const progress = (status: string, v: TenantRepairVisit | null = visit(), extra: Partial<TenantRepairProgress> = {}, over: Partial<Progress> = {}): Progress => {
  const stage = repairStage(status)!;
  return { state: "progress", repair: { id, number: "12", title: "冷氣不冷", description: "有風但是不涼。\n昨天晚上開始。", category: "hvac", status, stage, steps: repairSteps(stage, status === "closed" ? "2026-12-24" : null, v ? v.state : undefined), ...(v ? { visit: v } : {}), ...extra },
    comments: [{ id: "c0", body: null, internal: false, status_from: null, status_to: "open", at: "2026-12-21T13:40:00Z", author: "林租客" }, { id: "c1", body: "可以，約好時間會先告訴你。", internal: false, status_from: null, status_to: null, at: "2026-12-22T01:32:00Z", author: company }] as Progress["comments"],
    photos: [{ id: "p1", name: "a.jpg", internal: false }] as Progress["photos"], uploadRecovery: null, ...over };
};
const controls = { sheet: null, requestId: "r1", respond: noop, withdraw: noop, chooseAgain: noop, changeAnswer: noop };
type Props = Parameters<typeof TenantRepairProgressV4>[0];
const one = (view: Progress, extra: Partial<Props> = {}) => text(<TenantRepairProgressV4 view={view} kept={view.repair} locale="zh-TW" calendar="gregorian" company={company} group={false} controls={view.repair.visit ? controls : undefined}
  cancelling={false} failed={false} message={null} cancel={noop} {...extra} />);
const list = (view: Partial<List>, extra: Partial<Parameters<typeof TenantRepairListV4>[0]> = {}) => text(<TenantRepairListV4 view={{ state: "list", repairs: [], ...view }} visits={[]} locale="zh-TW" company={company} message={null} canReport group={false} {...extra} />);
const words: NewRepairWordsV4 = { ...newRepairLabels(makeT("zh-TW"), "zh-TW", company), missingTitle: "請填寫簡短說明" };
const now = (html: string) => html.match(/<li class="(?:nw|dn)" aria-current="step">([^<]+)/)?.[1];

test("list: open repairs before earlier ones, each with whose turn it is; one 「新增報修」 to a page of its own", () => {
  const html = list({ repairs: [row("1", "冷氣不冷", "reported"), row("2", "燈不亮", "done"), row("3", "門鎖", "cancelled"), row("4", "漏水", "working")] });
  assert.match(html, /進行中<\/h2>.*冷氣不冷<\/b><br\/>已回報，等示範物業派師傅。.*漏水<\/b><br\/>師傅處理中。.*之前的報修<\/h2>.*燈不亮<\/b><br\/>已完成.*門鎖<\/b><br\/>已取消/);
  assert.match(html, new RegExp(`href="/t/repair\\?id=${id}"`));
  assert.match(html, /id="new-repair"[^>]*href="\/t\/repair\?new=1"|href="\/t\/repair\?new=1"[^>]*id="new-repair"/);
  assert.equal(solids(html), 1);
  assert.doesNotMatch(html, /<form/);
});

test("list: a time that waits for an answer, and an agreed one, stand in the row", () => {
  const v = (n: string, state: TenantVisit["state"]) => ({ ticketId: id.replace(/1$/, n), choice: "home", currentSlots: [], state, appointmentId: "a", start: "2026-12-24T11:00:00Z", timezone: "Asia/Taipei" }) as unknown as TenantVisit;
  const html = list({ repairs: [row("1", "冷氣不冷", "dispatched"), row("2", "漏水", "dispatched")] }, { visits: [v("1", "question"), v("2", "agreed")] });
  assert.match(html, /冷氣不冷<\/b><br\/>師傅想 12\/24[^<]* 19:00 到，可以嗎？/);
  assert.match(html, /漏水<\/b><br\/>師傅將於 12\/24[^<]* 19:00 到場。/);
});

test("list: another tenant's repair shows its category, stage and agreed time, and opens nothing", () => {
  const shared = (over: object) => ({ repairCategory: "漏水", category: "plumbing", stage: "dispatched" as const, steps: [], when: null, ...over });
  const html = list({ repairs: [], shared: [shared({}), shared({ repairCategory: "電力", when: { date: "12/26", time: "10:00" } }), shared({ repairCategory: "門鎖", stage: "done" })] });
  assert.match(html, /漏水<\/b><br\/><span class="b4-m">已派工.*電力<\/b><br\/><span class="b4-m">師傅將於 12\/26 10:00 到場。.*之前的報修.*門鎖<\/b><br\/><span class="b4-m">已完成/);
  assert.doesNotMatch(html, /href="\/t\/repair\?id=/);
});

test("list: empty says so with the way forward; without the right to report there is no button; a failed read can be tried again", () => {
  const empty = list({});
  assert.match(empty, /尚無報修紀錄.*家裡有東西壞了/); assert.equal(solids(empty), 1);
  const closed = list({}, { canReport: false, message: "找不到" });
  assert.equal(solids(closed), 0); assert.match(closed, /role="alert"[^>]*>找不到/); assert.doesNotMatch(closed, /新增報修/);
  assert.match(text(<TenantRepairErrorV4 locale="zh-TW" retryHref="/t/repair?id=x" />), /目前無法載入，請再試一次。.*href="\/t\/repair\?id=x"[^>]*>再試一次/);
});

const fields = (html: string) => [...html.matchAll(/<(?:input|textarea)[^>]*name="([^"]+)"/g)].map(m => m[1]).sort();
const form = (state: RepairCreateState = null) => text(<NewRepairVisitFormV4 leaseId="l" fromHelper={false} requestId="r" action={async () => null} words={words} initial={state} />);
test("new: the same fields as the 3.0 form, photos that are not posted with it, one solid button", async () => {
  const { NewRepairVisitForm } = await import("../components/v3/tenant/repair-new-visit");
  const group = { leaseId: "l", fromHelper: true, helperDraft: "d", requestId: "r", action: async () => null };
  assert.deepEqual(fields(text(<NewRepairVisitFormV4 {...group} words={words} />)), fields(text(<NewRepairVisitForm {...group} labels={words} />)));
  const html = text(<TenantRepairNewV4 locale="zh-TW" leaseId="l" group={false} message={null} words={words} visitsOn requestId="r" create={async () => null} ticket={noop} />);
  assert.match(html, /<h1 class="b4-h1">新增報修<\/h1>/); assert.match(html, /class="b4-back"[^>]*href="\/t\/repair"|href="\/t\/repair"[^>]*class="b4-back"|data-testid="tenant-repair-back"/);
  assert.match(html, /<label class="b4-f">簡短說明<input/, "the optional fields say 選填, so this one carries no star");
  assert.match(html, /我會在家，請先與我約定時間.*如到訪時無人在家，請聯絡示範物業安排。/);
  assert.equal(solids(html), 1); assert.match(html, /新增照片（選填）<\/b><input type="file" multiple="" accept="[^"]*heif" disabled=""\/>/, "waits for the page's script; no name: the form itself never carries a file");
  const plain = text(<TenantRepairNewV4 locale="zh-TW" leaseId="l" group={false} message="有誤" words={words} visitsOn={false} requestId="r" create={async () => null} ticket={noop} />);
  assert.doesNotMatch(plain, /name="slots"|name="visit"/); assert.match(plain, /role="alert"[^>]*>有誤/);
});

test("new: a missing field says so itself, everything typed stays, and a refusal has no retry", () => {
  const state = (error: string, title: string, slots: string[]): RepairCreateState => ({ error, attempt: 1, draft: { category: "other", repairCategory: "冷氣", title, description: "有風", visit: "home", slots, requestId: "kept" } });
  const both = form(state("errors.required", " ", []));
  assert.match(both, /aria-invalid="true"/); assert.match(both, /repair-title-required">請填寫簡短說明/); assert.match(both, /repair-times-required">還有必填欄位沒有填/);
  assert.match(both, /有風<\/textarea>/); assert.match(both, /name="requestId" value="kept"/);
  const times = form(state("errors.required", "冷氣不冷", []));
  assert.doesNotMatch(times, /repair-title-required/); assert.match(times, /value="冷氣不冷"/);
  assert.match(form(state("errors.generic", "冷氣不冷", ["weekend"])), /沒有存成功，請再試一次。.*value="weekend"[^>]*>.*>再試一次<\/button>/);
  assert.match(form(state("errors.repairMovedOut", "冷氣不冷", ["weekend"])), /你已搬離此處.*>送出報修<\/button>/);
});

test("one repair, sent: title, line, whose turn, what was sent, messages; it can be cancelled", () => {
  const html = one(progress("open"));
  assert.match(html, /<h1 class="b4-h1">冷氣不冷<\/h1><ol class="b4-steps".*已回報，等示範物業派師傅。/);
  assert.equal(now(html), "已回報"); assert.equal(solids(html), 0);
  assert.match(html, /回報時間<\/dt><dd>2026\/12\/21.*問題類型<\/dt><dd>冷氣.*方便的時段<\/dt><dd>平日晚上、週末/);
  assert.match(html, /<b>示範物業<\/b>.*可以，約好時間會先告訴你。/); assert.doesNotMatch(html, /林租客/, "the filing itself is the reported date, not a message");
  assert.match(html, /<summary class="b4-btn wide">留言或加照片/); assert.match(html, /\/api\/tickets\/photos\/p1/);
  assert.match(html, new RegExp(`id=${id}&cancel=1`)); assert.doesNotMatch(html, /repair-cancel-locked/);
  // Once somebody is on it, 3.0's sentence says why it can't be cancelled here; a job that is over has nothing to cancel.
  for (const status of ["assigned", "in_progress", "on_hold"]) { const later = one(progress(status)); assert.match(later, /repair-cancel-locked">已安排廠商，如需取消請聯絡管理公司。</, status); assert.doesNotMatch(later, /cancel=1/); }
  for (const status of ["closed", "cancelled"]) assert.doesNotMatch(one(progress(status)), /repair-cancel/, status);
});

test("a time outside the tenant's own is a question: 「可以」 is the one solid button, and the line stays at 已派工", () => {
  const html = one(progress("assigned", asked));
  assert.match(html, /師傅想 12\/24（四） 14:00 到，可以嗎？.*師傅說明：晚上已排滿.*name="response" value="accepted".*>可以<\/button>.*&change=1[^>]*>換個時間/);
  assert.equal(solids(html), 1); assert.equal(now(html), "已派工");
  assert.equal(now(one(progress("assigned", visit({ state: "waiting" })))), "已派工");
  const ok = one(progress("assigned", agreed));
  assert.equal(now(ok), "約好時間"); assert.equal(solids(ok), 0); assert.match(ok, /此時間在你勾選的時段（平日晚上）內/);
});

test("panels: 換個時間 keeps the times of a failed save and says what went wrong inside; the page's facts stay the saved ones", () => {
  const view = progress("assigned", asked), kept = { ...view.repair, visit: { ...asked, currentSlots: ["weekday_day" as const] } };
  const html = one(view, { kept, failed: true, controls: { ...controls, sheet: "change", keep: "&slots=weekday_day" } });
  const dialog = html.slice(html.indexOf("<dialog"));
  assert.match(dialog, /tenant-visit-failed">沒有存成功，請再試一次。.*value="change_requested".*value="weekday_day"[^>]*checked=""|checked=""[^>]*value="weekday_day"/);
  assert.match(dialog, /先不要/); assert.equal(html.split("tenant-visit-failed").length, 2, "said once");
  assert.match(html, /方便的時段<\/dt><dd>平日晚上、週末/);
  assert.doesNotMatch(one(progress("assigned", visit({ state: "waiting" })), { controls: { ...controls, sheet: "change" } }), /<dialog/, "nothing to change any more");
  const cancel = one(progress("open"), { cancelling: true });
  assert.match(cancel, /<dialog.*確定取消這筆報修？.*b4-btn del wide[^>]*>取消報修<\/button>.*>返回</);
});

test("the company's note, a reopened repair and 授權進入 keep their own ways out", () => {
  const noted = one(progress("assigned", visit({ recorded: { slots: ["weekend"], canChange: true, reopenId: null } })));
  assert.match(noted, /記下你方便的時段：週末。如不正確，請修改時段。.*>修改時段</); assert.doesNotMatch(noted, /tenant-visit-choice/, "never shown as the tenant's own answer");
  const again = one(progress("in_progress", visit({ currentSlots: [], chooseAgain: "e1" }), { reopened: true }));
  assert.match(again, /示範物業已重開本案，將再安排處理。.*name="reopenId" value="e1".*>送出</); assert.equal(solids(again), 1);
  assert.match(one(progress("open", visit({ currentSlots: [], chooseAgain: "", byStaff: true }))), /示範物業已為你建立此筆報修。/);
  const entry = progress("assigned", visit({ choice: "authorised_entry", withdraw: "without_times" }));
  assert.match(one(entry), /&withdraw=1[^>]*>取消授權進入/);
  const sheet = one(entry, { controls: { ...controls, sheet: "withdraw" } });
  assert.match(sheet, /name="withoutTimes" value="1"/); assert.doesNotMatch(sheet.slice(sheet.indexOf("<dialog")), /name="slots"/);
});

test("done and cancelled lead to a new repair; a cancelled one draws no line and takes no more messages", () => {
  const done = one(progress("closed"));
  assert.match(done, /這件報修已經完成。.*href="\/t\/repair\?new=1"[^>]*>新增報修/); assert.equal(now(done), "已完成"); assert.match(done, />已完成・2026\/12\/24</);
  const off = one(progress("cancelled"));
  assert.match(off, /這件報修已取消。/); assert.doesNotMatch(off, /b4-steps|留言或加照片|cancel=1/); assert.match(off, /可以，約好時間會先告訴你。/);
});

test("a page of the LINE group's lease leads back to that lease, never to the picker's", () => {
  assert.match(list({}, { group: true }), /\/t\/repair\?new=1&view=list/);
  const html = one(progress("closed"), { group: true });
  assert.match(html, /href="\/t\/repair\?view=list"/); assert.match(html, /href="\/t\/repair\?new=1&view=list"/);
});

const session = { userId: "u", orgId: "o", locale: "zh-TW", calendar: "gregorian", kind: "tenant" } as unknown as Session;
test("which address shows the form: 新增報修 and the group's link do; a sent, unknown or refused one shows the list", async () => {
  const start = async (params: object, extra: object = {}, view: Partial<List> = { visitsOn: true }) => text(await TenantRepairStartV4({ view: { state: "list", repairs: [], ...view }, session, leaseId: "l", company, params, helper: null, closed: false,
    labels: words, ticket: noop, ...extra } as Parameters<typeof TenantRepairStartV4>[0]));
  assert.match(await start({ new: "1" }), /data-view="new"/);
  const group = await start({ new: "helper" }, { helper: { leaseId: "l", draftId: "d", draft: { category: "", title: "冷氣：不冷", description: "", visit: "", slots: [], requestId: "" } } });
  assert.match(group, /name="from" value="helper"/); assert.match(group, /name="helperDraft" value="d"/); assert.match(group, /value="冷氣：不冷"/);
  for (const params of [{}, { done: "1", new: "helper" }, { id, new: "1" }, { error: "errors.generic" }]) assert.match(await start(params), /data-view="list"/, JSON.stringify(params));
  assert.match(await start({ done: "1" }), /role="status"[^>]*>報修已送出，你可以在「報修」查看進度。/);
  const closed = await start({ new: "helper" }, { closed: true });
  assert.match(closed, /data-view="list"/); assert.doesNotMatch(closed, /新增報修/);
  assert.match(await start({ error: "errors.required" }, {}, {}), /data-view="new".*還有必填欄位沒有填/, "without the visit times the form's own error comes back to the form");
});

test("the 3.0 route draws 4.0 only with the switch on, with the same reads", async () => {
  const requireHere = createRequire(import.meta.url), reads: string[] = [];
  const route = (on: boolean, view: unknown) => {
    const code = ts.transpileModule(readFileSync("src/components/v3/tenant/repair-route.tsx", "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;
    const exports: Record<string, unknown> = {};
    new Function("require", "exports", code)((name: string) => name.endsWith("server/brand-v4") ? { pageBrandV4: async (org: string) => { assert.equal(org, "o"); return on; } }
      : name.endsWith("server/b090-tenant-lease-repair") ? { tenantRepairView: async (_s: Session, lease: string, asked?: string) => { reads.push(`${lease}:${asked ?? ""}`); return view; } }
        : name.startsWith("@/") ? requireHere(`../${name.slice(2)}`) : name.startsWith(".") ? requireHere(name.startsWith("../../../") ? `../${name.slice(9)}` : name.startsWith("../../") ? `../components/${name.slice(6)}` : name.startsWith("../") ? `../components/v3/${name.slice(3)}` : `../components/v3/tenant/${name.slice(2)}`) : requireHere(name), exports);
    return exports.TenantRepairV3Route as React.FC<Record<string, unknown>>;
  };
  const html = async (on: boolean, view: unknown, params = {}) => {
    const Route = route(on, view), { prelude } = await prerenderToNodeStream(<AppRouterContext.Provider value={router}><Route session={session} leaseId="l" company={company} params={params} actions={{ ticket: noop, cancel: noop }} /></AppRouterContext.Provider>);
    let out = ""; for await (const chunk of prelude) out += chunk; return out;
  };
  const views: [unknown, object][] = [[{ state: "list", repairs: [] }, {}], [progress("open"), { id }], [{ state: "error" }, {}]];
  for (const [view, params] of views) {
    const on = await html(true, view, params), off = await html(false, view, params);
    assert.match(on, /data-testid="tenant-repair-v4"/); assert.doesNotMatch(on, /v3-tenant-repair/);
    assert.match(off, /v3-tenant-repair/); assert.doesNotMatch(off, /class="b4/);
  }
  assert.deepEqual(reads, ["l:", "l:", `l:${id}`, `l:${id}`, "l:", "l:"]);
});
