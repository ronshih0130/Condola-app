import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, readFileSync } from "node:fs";
import { B089_COPY } from "../i18n/lanes/brand-v3-b089";
import { launchListBrowser } from "./b131-render-fixtures";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import type { TenantLatestClosedLeaseForHandover } from "./tenant-lease-history";
import React, { Suspense } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { prerenderToNodeStream } from "react-dom/static";
import ts from "typescript";
import { brandV3TenantLeaseRepairCopy } from "../i18n/lanes/brand-v3-tenant-lease-repair";
import * as repairComponents from "../components/v3/tenant/repair";
import * as leaseComponents from "../components/v3/tenant/lease";
import { TenantRepairError, TenantRepairListV3, TenantRepairLoading, TenantRepairProgressV3, repairLead } from "../components/v3/tenant/repair";
import { TenantLeaseError, TenantLeaseLoading, TenantLeaseV3 } from "../components/v3/tenant/lease";
import { tenantShellCurrent } from "../components/v3/tenant/shell";
import { homeRepairStep } from "./b090-tenant-home-rules";
import * as repairRules from "./repair-rules";
import { repairStage, repairSteps, tenantLeaseTerms, tenantLeaseView, tenantRepairView, type TenantRepairProgress } from "./b090-tenant-lease-repair";
import type { TenantVisit, TimeState } from "./b088-visit-rules";
import type { Session } from "./types";

// B-090 slice 3 re-land (PENDING-RON PR-043): RT-REPAIR (TEN-56-AC4/AC5, read part) and RT-LEASE (TEN-57-AC1, read part).
// Stories: hub 07-brand/brand-3.0-1113/stories.md TEN-56/TEN-57; screens RT-REPAIR, RT-LEASE (+ state rows); frames
// 「報修・進度（師傅想約時間）」 and 「更多・我的租約（快到期）」; wording PR-023, the five status sentences PR-042.
// The brand_v3 OFF pages are covered in b090-flag-off-sql-parity.test.ts and b073-flag-off-endpoints.test.tsx.

const requireHere = createRequire(import.meta.url);
const source = (path: string) => readFileSync(path, "utf8");
function compile(text: string, mocks: Record<string, unknown>) {
  const code = ts.transpileModule(text, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;
  const exports: Record<string, unknown> = {};
  new Function("require", "exports", code)((name: string) => {
    if (name === "next/link") name = "@/components/link"; // Historical source uses the original module.
    if (name in mocks) return mocks[name];
    if (["react", "react/jsx-runtime"].includes(name)) return requireHere(name);
    throw new Error(`Unmocked dependency: ${name}`);
  }, exports);
  return exports;
}
async function prerender(node: React.ReactNode) {
  const { prelude } = await prerenderToNodeStream(<>{node}</>);
  let out = "";
  for await (const chunk of prelude) out += chunk;
  return out.replace(/<!--\/?\$-->/g, "");
}
const quietly = async <T,>(fn: () => Promise<T>) => { const q = console.error; console.error = () => undefined; try { return await fn(); } finally { console.error = q; } };

const session = { userId: "u", orgId: "org", locale: "zh-TW", calendar: "gregorian", name: "陳怡君", kind: "tenant", leaseId: null } as unknown as Session;
const ID = { open: "11111111-1111-4111-8111-111111111111", assigned: "22222222-2222-4222-8222-222222222222", working: "33333333-3333-4333-8333-333333333333",
  closed: "44444444-4444-4444-8444-444444444444", cancelled: "55555555-5555-4555-8555-555555555555", other: "66666666-6666-4666-8666-666666666666" };
const row = (id: string, status: string, number: string, title: string) => ({ id, number, title, status, category: "plumbing", created_at: `2026-11-1${number}T00:00:00Z` });
const rows = [row(ID.open, "open", "1", "浴室天花板滴水"), row(ID.assigned, "assigned", "2", "冷氣不冷"), row(ID.working, "on_hold", "3", "門鎖"),
  row(ID.closed, "closed", "4", "燈泡"), row(ID.cancelled, "cancelled", "5", "取消的")];
const detail = (id: string, status: string, over: Record<string, unknown> = {}) => ({
  ticket: { id, number: rows.find(r => r.id === id)?.number ?? "9", title: "浴室天花板滴水", description: "浴室天花板在滴水，越來越嚴重。", status, category: "plumbing", place: "信義路", property_id: "p",
    property_name: "信義路", currency: "TWD", property_currency: "TWD", vendor_name: "陳師傅水電", estimated_cost: "450000", final_cost: "480000", cost_bearer: "owner",
    scheduled_on: "2026-11-21", completed_on: status === "closed" ? "2026-11-16" : null, expense_id: null, expense_status: null, ...over },
  comments: [{ id: "c1", body: "收到", internal: false, status_from: null, status_to: "open", at: "2026-11-15T00:40:00Z", author: "安居物業" },
    { id: "c2", body: "內部：估價 4500", internal: true, status_from: null, status_to: null, at: "2026-11-15T01:00:00Z", author: "王經理" }],
  photos: [{ id: "f1", name: "天花板_1.jpg", path: "x", mime: "image/jpeg", internal: false }, { id: "f2", name: "內部.jpg", path: "y", mime: "image/jpeg", internal: true }],
  hiddenPhotoCount: 0,
});
const statusOf = (id: string) => rows.find(r => r.id === id)?.status ?? "open";
const deps = (over: { repairs?: unknown; detail?: unknown } = {}) => ({
  repairs: (async () => over.repairs ?? rows) as never,
  detail: (async (_s: Session, id: string) => over.detail !== undefined ? over.detail : detail(id, statusOf(id))) as never,
  recovery: (async () => null) as never,
  shared: (async () => []) as never, // MGT-204: nobody else on the lease
  visitFlag: (async () => false) as never, // B-088's tenant_visit item flag OFF: the B-090 read part, unchanged
});
const progress = (status: string, over: Partial<TenantRepairProgress> = {}): TenantRepairProgress => {
  const stage = repairStage(status)!;
  return { id: ID.open, number: "1", title: "浴室天花板滴水", description: "浴室天花板在滴水，越來越嚴重。", category: "plumbing", status, stage,
    steps: repairSteps(stage, status === "closed" ? "2026-11-16" : null), ...over };
};
const progressHtml = (p: TenantRepairProgress, locale: "zh-TW" | "en" = "zh-TW") => renderToStaticMarkup(<TenantRepairProgressV3 repair={p} locale={locale} calendar="gregorian"
  company="安居物業" notices={<i data-n="notices" />} category={{ label: "問題類型", value: "水電" }} cancel={<i data-n="cancel" />} thread={<i data-n="thread" />} />);
/** Controls whose data (B-088 / B-089 / TEN-49) does not exist yet: never rendered on these pages. */
const OMITTED = /師傅想|可以嗎|>可以<|換個時間|取消授權進入|授權進入|師傅來的時候|約時間|約好時間|要續約|不續約|還沒決定|續約|你的回答會直接告訴|搬出|押金轉|保管/;

// ---------- RT-REPAIR rules and view ----------

test("TEN-56-AC4: every ticket status maps to one stage (open three = RT-HOME's steps); unknown statuses are not guessed", () => {
  const map: Record<string, string | null> = { open: "reported", triaged: "reported", assigned: "dispatched", in_progress: "working", on_hold: "working",
    resolved: "done", closed: "done", cancelled: "cancelled", vendor_proposed: null, "": null };
  for (const [status, stage] of Object.entries(map)) assert.equal(repairStage(status), stage, status);
  for (const status of ["open", "triaged", "assigned", "in_progress", "on_hold"]) assert.equal(repairStage(status), homeRepairStep(status), `${status}: same as the 首頁 card`);
});

test("TEN-56-AC4/AC5: steps 已回報 → 已派工 → 處理中 → 已完成 per stage (約好時間 waits for B-088); the date only on 已完成", () => {
  const shape = (stage: Parameters<typeof repairSteps>[0], on: string | null = null) => repairSteps(stage, on).map(s => `${s.id}:${s.state}${s.current ? "*" : ""}${s.date ? `@${s.date}` : ""}`);
  assert.deepEqual(shape("reported"), ["reported:now*", "dispatched:todo", "working:todo", "done:todo"]);
  assert.deepEqual(shape("dispatched"), ["reported:done", "dispatched:now*", "working:todo", "done:todo"]);
  assert.deepEqual(shape("working", "2026-11-16"), ["reported:done", "dispatched:done", "working:now*", "done:todo"], "a date on an unfinished repair is ignored");
  assert.deepEqual(shape("done", "2026-11-16"), ["reported:done", "dispatched:done", "working:done", "done:done*@2026-11-16"]);
  assert.deepEqual(shape("done", null), ["reported:done", "dispatched:done", "working:done", "done:done*"]);
  assert.deepEqual(shape("done", "16 Nov"), ["reported:done", "dispatched:done", "working:done", "done:done*"], "a malformed date is not shown");
  assert.deepEqual(repairSteps("cancelled", null), []);
});

test("TEN-56-AC4: the view opens only the tenant's own repair, drops internal lines and never carries costs or the vendor", async () => {
  const list = await tenantRepairView(session, "lease", undefined, deps());
  assert.equal(list.state, "list");
  assert.deepEqual(list.state === "list" && list.repairs.map(r => [r.number, r.stage]), [["1", "reported"], ["2", "dispatched"], ["3", "working"], ["4", "done"], ["5", "cancelled"]]);
  let detailReads = 0;
  const counting = { ...deps(), detail: (async (_s: Session, id: string) => { detailReads++; return detail(id, statusOf(id)); }) as never };
  // another lease's repair, a malformed id: the list, and the detail reader is not even called
  for (const id of [ID.other, "not-a-uuid", "", "1 OR 1=1"]) assert.equal((await tenantRepairView(session, "lease", id, counting)).state, "list", id);
  assert.equal(detailReads, 0);
  // the detail reader answering for a different id than asked (or nothing): still the list
  assert.equal((await tenantRepairView(session, "lease", ID.open, deps({ detail: detail(ID.other, "open") }))).state, "list");
  assert.equal((await tenantRepairView(session, "lease", ID.open, deps({ detail: null }))).state, "list");
  const view = await tenantRepairView(session, "lease", ID.closed, deps());
  assert.equal(view.state, "progress");
  if (view.state !== "progress") return;
  assert.equal(view.repair.stage, "done");
  assert.deepEqual(view.repair.steps.at(-1), { id: "done", state: "done", current: true, date: "2026-11-16" });
  assert.deepEqual(view.comments.map(c => c.id), ["c1"], "internal notes never reach the tenant view");
  assert.deepEqual(view.photos.map(p => p.id), ["f1"]);
  const json = JSON.stringify(view);
  for (const leak of ["450000", "480000", "陳師傅水電", "內部", "王經理", "owner", "2026-11-21"]) assert.ok(!json.includes(leak), leak);
});

test("G-ERR: a failing reader or an unknown status gives the error state, never a guessed one", async () => {
  await quietly(async () => {
    assert.deepEqual(await tenantRepairView(session, "lease", undefined, deps({ repairs: Promise.reject(new Error("db")) })), { state: "error" });
    const boom = { ...deps(), detail: (async () => { throw new Error("db"); }) as never };
    assert.deepEqual(await tenantRepairView(session, "lease", ID.open, boom), { state: "error" });
    assert.deepEqual(await tenantRepairView(session, "lease", ID.open, deps({ detail: detail(ID.open, "weird") })), { state: "error" });
  });
});

test("VEN-29-AC2/AC5: the reopen line gives way to the new agreed time without exposing the reason", async () => {
  const pending = { ...deps({ detail: detail(ID.open, "in_progress") }),
    reopenPending: async (_s: Session, leaseId: string, id: string) => {
      assert.equal(leaseId, "lease"); assert.equal(id, ID.open); return true;
    },
    visitFlag: async () => true, recorded: async () => null,
    visits: async () => [{ticketId: ID.open, choice: "home" as const, slots: ["weekend" as const], currentSlots: ["weekend" as const],
      chosenAt: null, state: "question" as const, appointmentId: ID.closed, start: "2026-12-12T00:00:00Z", end: null, timezone: "Asia/Taipei"}],
  };
  const result = await tenantRepairView(session, "lease", ID.open, pending);
  assert.ok(result.state === "progress");
  assert.equal(result.repair.reopened, true);
  assert.equal(result.repair.stage, "working");
  assert.equal(result.repair.visit?.state, "question");
  assert.equal(result.repair.visit?.appointmentId, ID.closed);
  assert.equal(result.repair.steps.find(step => step.id === "done")?.state, "todo");
  assert.doesNotMatch(JSON.stringify(result), /reopenReason|reopen_reason|reopenedAt/);
  const rendered = renderToStaticMarkup(<TenantRepairProgressV3 repair={result.repair} locale="zh-TW" calendar="gregorian"
    company="安居物業" notices={null} category={{label:"",value:""}} cancel={null} thread={null}
    controls={{sheet:null,requestId:ID.open,respond:async()=>{},withdraw:async()=>{},chooseAgain:async()=>{},changeAnswer:async()=>{}}} />);
  // Spec-Change: CoS 2026-12-11 RM-REOPEN r16 tone (Ron 11/23)
  assert.match(rendered,/安居物業已重開本案，將再安排處理。/);
  assert.match(rendered,/師傅想 .* 到，可以嗎？/);
  assert.match(rendered,/data-testid="tenant-visit-yes"/);
  const agreed = { ...pending, reopenPending: async () => false,
    visits: async () => (await pending.visits()).map(v => ({ ...v, state: "agreed" as const })) };
  const rescheduled = await tenantRepairView(session, "lease", ID.open, agreed);
  assert.ok(rescheduled.state === "progress");
  assert.equal(rescheduled.repair.reopened, undefined);
  // Spec-Change: CoS 2026-12-11 VEN-29-AC2/AC5
  assert.equal(rescheduled.repair.visit?.state, "agreed");
  const rescheduledHtml = progressHtml(rescheduled.repair);
  assert.match(rescheduledHtml, /師傅將於 12\/12（六） 08:00 到場。/);
  assert.doesNotMatch(rescheduledHtml, /已重開本案/);
  const justAgreed = await tenantRepairView(session, "lease", ID.open, { ...agreed, reopenPending: pending.reopenPending });
  assert.deepEqual(justAgreed, rescheduled, "an agreement between reads also clears the reopen line");

  const firstCycle = await tenantRepairView(session, "lease", ID.open, { ...agreed, reopenPending: async () => null });
  assert.ok(firstCycle.state === "progress");
  assert.equal(firstCycle.repair.visit?.state, "none");
});

test("TEN-56-AC4 (PR-042): the progress lead says whose turn / what is next, per stage (verbatim zh-TW)", () => {
  const lead = (status: string) => repairLead(repairStage(status)!, "zh-TW", "安居物業");
  assert.equal(lead("open"), "已回報，等安居物業派師傅。");
  assert.equal(lead("triaged"), "已回報，等安居物業派師傅。");
  assert.equal(lead("assigned"), "安居物業已經派師傅。");
  assert.equal(lead("in_progress"), "師傅處理中。");
  assert.equal(lead("on_hold"), "師傅處理中。");
  assert.equal(lead("resolved"), "這件報修已經完成。");
  assert.equal(lead("closed"), "這件報修已經完成。");
  assert.equal(lead("cancelled"), "這件報修已取消。");
  assert.equal(repairLead("dispatched", "en", "Anju"), "Anju has sent a technician.");
});

test("TEN-56-AC4/AC5: progress page per status — steps, 你送出的內容, 有問題傳訊息; 新增報修 only once it has ended; omitted controls absent", () => {
  for (const status of ["open", "triaged", "assigned", "in_progress", "on_hold", "resolved", "closed", "cancelled"]) {
    const out = progressHtml(progress(status));
    const stage = repairStage(status)!;
    assert.match(out, new RegExp(`data-stage="${stage}"`));
    assert.match(out, new RegExp(`<h1 class="t-rp-lead" data-testid="tenant-repair-lead">${repairLead(stage, "zh-TW", "安居物業")}</h1>`), status);
    assert.match(out, /<h2>你送出的內容<\/h2><p>浴室天花板在滴水，越來越嚴重。<\/p><p class="t-rp-kv"><span>問題類型<\/span><b>水電<\/b><\/p>/);
    assert.match(out, /<a class="t-rp-text" data-testid="tenant-repair-message" href="\/t\/messages">有問題傳訊息<\/a>/);
    const ended = stage === "done" || stage === "cancelled";
    assert.equal(/data-testid="tenant-repair-new" href="\/t\/repair#new-repair">新增報修</.test(out), ended, status);
    assert.match(out, /<i data-n="notices"><\/i>.*<i data-n="cancel"><\/i>.*<i data-n="thread"><\/i>/);
    assert.doesNotMatch(out, OMITTED, status);
    assert.doesNotMatch(out, /NT\$|收款|入帳|btn pri|陳師傅/, status);
    if (stage === "cancelled") { assert.doesNotMatch(out, /t-rp-steps/); assert.match(out, /<span class="t-rp-badge">已取消<\/span>/); continue; }
    // list-style:none drops list semantics in some screen readers: the steps keep an explicit list role.
    assert.match(out, /<ol class="t-rp-steps" role="list" data-testid="tenant-repair-steps">/, status);
    const steps = [...out.matchAll(/<li class="(done|now|todo)"( aria-current="step")?><i aria-hidden="true"><\/i>([^<]+)<\/li>/g)].map(m => `${m[3]}:${m[1]}${m[2] ? "*" : ""}`);
    const expected: Record<string, string[]> = {
      reported: ["已回報:now*", "已派工:todo", "處理中:todo", "已完成:todo"],
      dispatched: ["已回報:done", "已派工:now*", "處理中:todo", "已完成:todo"],
      working: ["已回報:done", "已派工:done", "處理中:now*", "已完成:todo"],
      done: ["已回報:done", "已派工:done", "處理中:done", status === "closed" ? "已完成・2026年11月16日:done*" : "已完成:done*"],
    };
    assert.deepEqual(steps, expected[stage], status);
  }
  const en = progressHtml(progress("closed"), "en");
  assert.match(en, />Done · Nov 16, 2026<\/li>/);
  assert.match(en, />What you sent<\/h2>/);
  assert.doesNotMatch(progressHtml(progress("open", { description: null })), /<h2>你送出的內容<\/h2><p>/, "no description: no empty paragraph");
});

test("RT-REPAIR list: the RT-HOME card per repair (報修・{title}, step badge, 看進度); empty state is drawing 08 with today's words", () => {
  const repairs = rows.map(r => ({ id: r.id, number: r.number, title: r.title, category: r.category, stage: repairStage(r.status) }));
  const out = renderToStaticMarkup(<TenantRepairListV3 repairs={repairs} locale="zh-TW" notices={null} empty={{ title: "還沒有報修紀錄", hint: "hint" }} newForm={<form data-n="form" />} />);
  assert.match(out, /^<section class="v3-tenant-repair" data-testid="tenant-repair-v3" data-view="list"><h1 class="t-rp-lead">報修<\/h1>/);
  const cards = [...out.matchAll(/<h2>([^<]+)<\/h2><span class="t-rp-badge" data-testid="tenant-repair-status-\d">([^<]+)<\/span><\/div><a class="t-rp-text" href="([^"]+)">看進度<\/a>/g)].map(m => [m[1], m[2], m[3]]);
  assert.deepEqual(cards, [["報修・浴室天花板滴水", "已回報", `/t/repair?id=${ID.open}`], ["報修・冷氣不冷", "已派工", `/t/repair?id=${ID.assigned}`],
    ["報修・門鎖", "處理中", `/t/repair?id=${ID.working}`], ["報修・燈泡", "已完成", `/t/repair?id=${ID.closed}`], ["報修・取消的", "已取消", `/t/repair?id=${ID.cancelled}`]]);
  assert.match(out, /<div class="t-rp-card t-rp-form" id="new-repair"><form data-n="form"><\/form><\/div><\/section>$/, "today's 新增報修 form stays");
  assert.doesNotMatch(out, OMITTED);
  assert.doesNotMatch(out, /repair-tenant-empty/);
  const empty = renderToStaticMarkup(<TenantRepairListV3 repairs={[]} locale="zh-TW" notices={null} empty={{ title: "還沒有報修紀錄", hint: "家裡有東西壞了" }} newForm={null} />);
  assert.match(empty, /data-testid="repair-tenant-empty"><svg class="v3-illustration" data-v3-illustration="08"/);
  assert.match(empty, /<p><b>還沒有報修紀錄<\/b><\/p><p class="t-rp-muted">家裡有東西壞了<\/p>/);
  const unknown = renderToStaticMarkup(<TenantRepairListV3 repairs={[{ ...repairs[0], stage: null }]} locale="zh-TW" notices={null} empty={{ title: "", hint: "" }} newForm={null} />);
  assert.doesNotMatch(unknown, /t-rp-badge/, "no badge rather than a guessed one");
});

test("after-start 12/24: the list's badge is the step that the repair's own page marks", () => {
  const badge = (status: string, state?: TimeState) => {
    const row = rows[0];
    const out = renderToStaticMarkup(<TenantRepairListV3 repairs={[{ id: row.id, number: row.number, title: row.title, category: row.category, stage: repairStage(status) }]}
      visits={state ? [{ ticketId: row.id, state } as TenantVisit] : []} locale="zh-TW" notices={null} empty={{ title: "", hint: "" }} newForm={null} />);
    return out.match(/<span class="t-rp-badge"[^>]*>([^<]+)</)![1];
  };
  assert.deepEqual((["agreed", "informed", "waiting", "question", "none", undefined] as const).map(state => badge("assigned", state)),
    ["約好時間", "約好時間", "約好時間", "約時間・等你確認", "已派工", "已派工"]);
  assert.equal(badge("open", "agreed"), "約好時間");
  // Once the work starts, and after it, the time no longer counts.
  assert.deepEqual(["in_progress", "closed", "cancelled"].map(status => badge(status, "agreed")), ["處理中", "已完成", "已取消"]);
  // Another tenant's repair: its card says when somebody comes, and its badge says the same.
  const shared = renderToStaticMarkup(<TenantRepairListV3 repairs={[]} shared={{ items: [{ repairCategory: null, category: "plumbing", stage: "dispatched", steps: [], when: { date: "11/20（五）", time: "10:30" } }], categoryLabel: () => "漏水" }}
    locale="zh-TW" notices={null} empty={{ title: "", hint: "" }} newForm={null} />);
  assert.match(shared, /<span class="t-rp-badge">約好時間<\/span>/);
});

test("after-start 12/24: the visits are read for the open repairs only, and a failed read leaves the list", async t => {
  const asked: unknown[] = [], logged: unknown[] = [];
  let fail = false;
  const { openVisits } = compile(source("src/server/tenant-open-visits.ts"), {
    "./b088-visit": { tenantVisits: async (_s: Session, lease: string, ids: string[]) => { asked.push([lease, ids]); if (fail) throw new Error("db"); return ids.map(ticketId => ({ ticketId })); } },
    "./errors": { logServerError: (where: string) => { logged.push(where); } },
  }) as typeof import("./tenant-open-visits");
  const repairs = rows.map(r => ({ id: r.id, number: r.number, title: r.title, category: r.category, stage: repairStage(r.status) }));
  assert.deepEqual(await openVisits(session, "lease-a", { state: "list", repairs, visitsOn: true }), [{ ticketId: ID.open }, { ticketId: ID.assigned }]);
  assert.deepEqual(await openVisits(session, "lease-a", { state: "list", repairs }), [], "without tenant_visit nothing is read");
  assert.deepEqual(asked, [["lease-a", [ID.open, ID.assigned]]]);
  fail = true;
  assert.deepEqual(await openVisits(session, "lease-a", { state: "list", repairs, visitsOn: true }), []);
  assert.deepEqual(logged, ["tenant_repair_list_visits"]);
});

test("G-LOAD / G-ERR: skeletons carry no status, count or amount; errors show the approved pair with 「再試一次」", () => {
  for (const out of [renderToStaticMarkup(<TenantRepairLoading />), renderToStaticMarkup(<TenantLeaseLoading />)]) {
    assert.match(out, /aria-busy="true"/);
    assert.equal(out.replace(/<[^>]+>/g, ""), "", "no text at all while loading");
  }
  assert.equal(renderToStaticMarkup(<TenantRepairError locale="zh-TW" retryHref={`/t/repair?id=${ID.open}`} />),
    `<section class="v3-tenant-repair" data-testid="tenant-repair-error"><h1 class="t-rp-lead">報修</h1><div class="t-rp-card" role="alert"><p>目前無法載入，請再試一次。</p><a class="t-rp-outline" href="/t/repair?id=${ID.open}">再試一次</a></div></section>`);
  assert.equal(renderToStaticMarkup(<TenantLeaseError locale="zh-TW" />),
    '<section class="v3-tenant-lease" data-testid="tenant-lease-error"><h1 class="t-ls-lead">我的租約</h1><div class="t-ls-card" role="alert"><p>目前無法載入，請再試一次。</p><a class="t-ls-outline" href="/t/lease">再試一次</a></div></section>');
});

// ---------- RT-LEASE rules and view ----------

const money = (over: Record<string, unknown> = {}) => ({ currency: "TWD", lease: { place: "信義路四段 120 號 2 樓", start_date: "2026-05-01", end_date: "2027-04-30",
  rent: "1850000", deposit: "3700000", due_day: 5, ...over } }) as Parameters<typeof tenantLeaseTerms>[0];
const leaseMoney = { id: "lease-a", currency: "TWD", rent: "1850000", deposit: "3700000", due_day: 5, start_date: "2026-05-01", end_date: "2027-04-30", status: "active",
  place: "信義路四段 120 號 2 樓", firm: "安居物業", first_period_basis: null };
const fullMoney = { currency: "TWD", lease: leaseMoney } as never;
const signed = [{ id: "pdf1", current: true, created_at: "2026-05-01T00:00:00Z" }, { id: "pdf0", current: false, created_at: "2026-04-01T00:00:00Z" }];

test("TEN-57-AC1: 我的租約 terms 物件／租期／租金／繳租日／押金 from the existing lease reader, read-only; renewal and deposit card absent", () => {
  assert.deepEqual(tenantLeaseTerms(money()), { place: "信義路四段 120 號 2 樓", start: "2026-05-01", end: "2027-04-30", rentMinor: 1_850_000, depositMinor: 3_700_000, currency: "TWD", dueDay: 5 });
  for (const bad of [0, 32, 2.5, null, Number.NaN]) assert.equal(tenantLeaseTerms(money({ due_day: bad })).dueDay, null, String(bad));
  const html = (terms = tenantLeaseTerms(money()), locale: "zh-TW" | "en" = "zh-TW") => renderToStaticMarkup(<TenantLeaseV3 terms={terms} locale={locale} calendar="gregorian"
    place="«信義路四段 120 號 2 樓»" before={<i data-n="before" />} after={<i data-n="after" />} />);
  const out = html();
  assert.match(out, /^<section class="v3-tenant-lease" data-testid="tenant-lease-v3"><h1 class="t-ls-lead">我的租約<\/h1><i data-n="before"><\/i><div class="t-ls-card" data-testid="tenant-lease-terms">/);
  const kv = [...out.matchAll(/<p class="t-ls-kv"[^>]*><span>([^<]+)<\/span><b[^>]*>([^<]+)<\/b><\/p>/g)].map(m => [m[1], m[2]]);
  assert.deepEqual(kv, [["物件", "«信義路四段 120 號 2 樓»"], ["租期", "2026年5月1日～2027年4月30日"], ["租金", "NT$18,500／月"], ["繳租日", "每月 5 日"], ["押金", "NT$37,000"]]);
  assert.match(out, /data-testid="tenant-lease-rent" data-minor="1850000"/);
  assert.match(out, /<\/div><i data-n="after"><\/i><\/section>$/);
  assert.doesNotMatch(out, OMITTED);
  assert.doesNotMatch(out, /btn pri|<button|<form|<input|收款|入帳/, "no button, form or field on the terms");
  assert.doesNotMatch(html(tenantLeaseTerms(money({ due_day: null }))), /繳租日/, "no due day rather than a wrong one");
  const roc = renderToStaticMarkup(<TenantLeaseV3 terms={tenantLeaseTerms(money())} locale="zh-TW" calendar="roc" place="x" before={null} after={null} />);
  assert.match(roc, /<span>租期<\/span><b>民國 115 年 5 月 1 日～民國 116 年 4 月 30 日<\/b>/, "the tenant's calendar setting is respected");
  assert.match(html(undefined, "en"), /<span>Rent<\/span><b class="t-ls-num">NT\$18,500 \/ month<\/b>.*<span>Rent due<\/span><b>Day 5 of each month<\/b>/);
});

// Spec-Change: db6c17ba 07-brand/brand-3.0-1113/stories.md:2475,5118 (TEN-62-AC2). Only an open signing reads photo readiness.
test("TEN-57-AC1 / TEN-62: the lease view reads terms and copies only, including empty and error states", async () => {
  const calls: unknown[][] = [];
  const rec = <V,>(name: string, value: V | (() => V)) => (async (...args: unknown[]) => { calls.push([name, ...args]); return typeof value === "function" ? (value as () => V)() : value; }) as never;
  const leaseDeps = (over: Record<string, unknown> = {}) => ({ money: rec("money", fullMoney), signed: rec("signed", signed), ...over });
  const view = await tenantLeaseView(session, "lease-a", leaseDeps());
  assert.deepEqual(calls, [["money", session, "lease-a"], ["signed", session, "lease-a"]]);
  assert.equal(view.state, "ready");
  assert.ok(view.state === "ready" && !("idGate" in view) && view.signedPdfs.length === 2 && view.terms.dueDay === 5);
  assert.deepEqual(await tenantLeaseView(session, "lease-a", leaseDeps({ money: rec("money", null) })), { state: "empty" });
  await quietly(async () => {
    for (const key of ["money", "signed"]) {
      assert.deepEqual(await tenantLeaseView(session, "lease-a", leaseDeps({ [key]: (async () => { throw new Error("db"); }) as never })), { state: "error" }, key);
    }
  });
});

test("TEN-55-AC1: aria-current is 報修 on the list and every progress page, 更多 (我的租約) on the lease page", () => {
  const more = [{ id: "lease", href: "/t/lease" }, { id: "history", href: "/t/history" }];
  for (const path of ["/t/repair", `/t/repair?id=${ID.open}`, `/t/repair?id=${ID.open}&cancel=1`, "/t/repair?done=1"]) assert.equal(tenantShellCurrent(path, more), "repair", path);
  for (const path of ["/t/lease", "/t/lease/"]) assert.equal(tenantShellCurrent(path, more), "lease", path);
});

test("Copy: the lane is complete in both locales, never says 收款 / 入帳 on the tenant side, and the slice-3 CSS is its own scoped tokens block", () => {
  const keys = (o: object, p = ""): string[] => Object.entries(o).flatMap(([k, v]) => typeof v === "object" && v ? keys(v, `${p}${k}.`) : [`${p}${k}`]);
  assert.deepEqual(keys(brandV3TenantLeaseRepairCopy("en")).sort(), keys(brandV3TenantLeaseRepairCopy("zh-TW")).sort());
  for (const file of ["src/i18n/lanes/brand-v3-tenant-lease-repair.ts", "src/components/v3/tenant/repair.tsx", "src/components/v3/tenant/lease.tsx",
    "src/components/v3/tenant/repair-route.tsx", "src/components/v3/tenant/lease-route.tsx", "src/server/b090-tenant-lease-repair.ts"]) assert.doesNotMatch(source(file), /收款|入帳|收租|代收/, file);
  const css = source("public/brand/v3/tenant.css");
  const start = css.indexOf("/* ===== B-090 slice 3");
  assert.ok(start > css.lastIndexOf(".v3-tenant-pay"), "the slice-3 block sits after every earlier rule");
  const block = css.slice(start).replace(/\/\*[\s\S]*?\*\//g, "");
  for (const rule of block.split("}").map(r => r.trim()).filter(Boolean)) {
    const selectors = rule.replace(/^@media[^{]*\{/, "").split("{")[0].split(",").map(s => s.trim()).filter(Boolean);
    for (const s of selectors) assert.ok(/^html\[data-brand="v2"\]\[data-brand-v3\] \.v3-tenant-(repair|lease)\b/.test(s), s);
  }
  assert.doesNotMatch(block, /#[0-9a-f]{3,8}\b|rgb\(/i, "tokens only");
  assert.doesNotMatch(css.slice(0, start), /\.v3-tenant-(repair|lease)\b/, "nothing of slice 3 outside its block");
});

// ---------- MGT-204-AC9b / PLT-60-AC14f-4: somebody else's repair on the same lease ----------
test("PLT-60-AC14f-4: another tenant's repair is a card with category, steps and the agreed visit, and nothing to open", async () => {
  const shared = (over: object) => async () => [{ repairCategory: null, category: "plumbing", status: "assigned", completedOn: null, visitAt: null, timezone: "Asia/Taipei", ...over }];
  const read = async (over: object, visits: boolean) => {
    const view = await tenantRepairView(session, "lease", undefined, { ...deps({ repairs: [] }), shared: shared(over) as never, visitFlag: (async () => visits) as never });
    return view.state === "list" ? view : assert.fail(view.state);
  };
  const render = (view: Awaited<ReturnType<typeof read>>) => renderToStaticMarkup(<TenantRepairListV3 repairs={view.repairs}
    shared={{ items: view.shared ?? [], categoryLabel: r => r.repairCategory ?? "其他" }} locale="zh-TW" notices={null} empty={{ title: "還沒有報修紀錄", hint: "hint" }} newForm={null} />);
  const visit = render(await read({ repairCategory: "漏水", visitAt: "2026-11-20T02:30:00Z" }, true));
  assert.match(visit, /data-testid="tenant-shared-repair"/);
  assert.match(visit, /報修・漏水/);
  assert.match(visit, /師傅將於 11\/20（五） 10:30 到場。/);
  assert.match(visit, /<li class="now" aria-current="step"|<li class="done"/);
  assert.doesNotMatch(visit, /<a |<button|還沒有報修紀錄/);
  // tenant_visit OFF: today's four steps and no time, whatever the reader returns
  const off = await read({ visitAt: "2026-11-20T02:30:00Z" }, false);
  assert.equal(off.shared?.[0].when, null);
  assert.deepEqual(off.shared?.[0].steps.map(s => s.id), ["reported", "dispatched", "working", "done"]);
  assert.match(render(off), /報修・其他/);
  assert.doesNotMatch(render(off), /到場/);
  assert.match(render(await read({ status: "closed", completedOn: "2026-11-16" }, true)), /已完成・2026年11月16日/);
});

test("PLT-60-AC14f-4: when the other tenants' cards can't be read, the tenant's own repairs and the form stay", async t => {
  const logged = t.mock.method(console, "error", () => {});
  const view = await tenantRepairView(session, "lease", undefined, { ...deps(), shared: (async () => { throw new Error("synthetic"); }) as never });
  assert.ok(view.state === "list");
  assert.equal(view.repairs.length, rows.length);
  assert.equal(view.shared, undefined);
  assert.match(JSON.stringify(logged.mock.calls.map(c => c.arguments)), /mgt204_shared_repairs/);
  const html = renderToStaticMarkup(<TenantRepairListV3 repairs={view.repairs} shared={undefined} locale="zh-TW" notices={null}
    empty={{ title: "還沒有報修紀錄", hint: "hint" }} newForm={<form data-testid="synthetic-form" />} />);
  assert.match(html, /浴室天花板滴水/);
  assert.match(html, /data-testid="synthetic-form"/);
});

// ---------- the brand_v3 ON routes ----------
const link = { __esModule: true, default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => <a href={href} {...rest}>{children}</a> };
const tFn = () => (key: string, vars?: unknown) => vars ? `${key}:${JSON.stringify(vars)}` : key;
const actions = { ticket: "/ticket" as never, cancel: "/cancel" as never };
type RepairState = { repairs?: unknown[]; failRepairs?: boolean };
function repairRouteMocks(state: RepairState) {
  const readRepairs = async () => { if (state.failRepairs) throw new Error("db"); return state.repairs ?? rows; };
  const readDetail = async (_s: Session, id: string) => rows.some(r => r.id === id) || id === ID.other ? detail(id, statusOf(id)) : null;
  return {
    "@/components/link": link,
    "../../../i18n": { makeT: tFn },
    "../../../lib/repair-labels": { REPAIR_CAT_KEY: { plumbing: "i_cat_plumbing" } },
    // B-064: the notification-landing helpers (only used with via=n; these renders carry none).
    "../notifications/tenant-landing": { tenantLanding: async () => assert.fail("no landing without via=n"), TenantLandingNotice: () => null },
    "../../../server/b090-tenant-lease-repair": { tenantRepairView: (s: Session, l: string, id: string | undefined) => tenantRepairView(s, l, id,
      { repairs: readRepairs as never, detail: readDetail as never, recovery: (async () => null) as never, shared: (async () => []) as never, visitFlag: (async () => false) as never }) },
    // B-088 modules the route imports (used only with tenant_visit ON), loaded only when the route asks for them.
    get "../../../i18n/lanes/brand-v3-tenant-visit"() { return requireHere("../i18n/lanes/brand-v3-tenant-visit"); },
    get "../../../server/b088-visit-rules"() { return requireHere("./b088-visit-rules"); },
    "../../../server/tenant-open-visits": { openVisits: async () => [] }, // its own test above
    "../../../server/helper-report": { helperTenantAudience: () => false, readHelperForm: () => assert.fail("PLT-60: no draft is read outside the helper test") },
    "../../../server/queries": { tenantLeases: () => assert.fail("PLT-78: only a link from the LINE group reads the leases here") },
    "../../../server/errors": { logServerError: () => {} },
    "../../../server/b088-visit-actions": { actionTenantRepairV3: "/ticket-v3", actionRespondTime: "/respond", actionWithdrawEntry: "/withdraw" },
    get "./repair-category"() { return requireHere("../components/v3/tenant/repair-category"); },
    get "./repair-new-visit"() { return requireHere("../components/v3/tenant/repair-new-visit"); },
    "../../../server/repair-rules": repairRules,
    "../../../server/types": {},
    "../../repair-thread": { RepairThread: (p: { ticketId: string; comments: { id: string }[]; photos: { id: string }[]; allowInternal: boolean; returnTo: string }) =>
      <i data-stub="thread" data-ticket={p.ticketId} data-comments={p.comments.map(c => c.id).join(",")} data-photos={p.photos.map(f => f.id).join(",")} data-internal={String(p.allowInternal)} data-return={p.returnTo} /> },
    "../../../server/brand-v4": { pageBrandV4: async () => false }, "../../v4/tenant-repair-route": {}, // 4.0 has its own test
    "../../ui": { ErrorBanner: ({ error }: { error?: string }) => error ? <div data-stub="error-banner">{error}</div> : null },
    "./repair": repairComponents,
  };
}
const renderRepairRoute = async (params: Record<string, string>, state: RepairState = {}) => {
  const { TenantRepairV3Route } = compile(source("src/components/v3/tenant/repair-route.tsx"), repairRouteMocks(state)) as { TenantRepairV3Route: React.FC<Record<string, unknown>> };
  return prerender(<TenantRepairV3Route session={session} leaseId="lease-a" company="安居物業" params={params} actions={actions} />);
};

test("TEN-56 ON: /t/repair shows the list or the own repair's progress with today's form, cancel and thread; the error state on a failed read", async () => {
  const list = await renderRepairRoute({});
  assert.match(list, /data-view="list"/);
  assert.match(list, /id="new-repair"><form action="\/ticket"><input type="hidden" name="leaseId" value="lease-a"\/><h3>i_repair_new<\/h3>/);
  // Spec-Change: stories.md Round 25 TEN-56-AC11; the remaining form stays intact.
  assert.match(list, /<legend class="f">類別（選填）<\/legend>/);
  assert.deepEqual([...list.matchAll(/class="t-rp-category-chip" aria-pressed="false">([^<]+)</g)].map(m => m[1]), ["漏水", "電力", "冷氣", "熱水器", "門鎖", "其他"]);
  assert.ok(list.includes('<div class="fg"><label class="f">i_repair_short</label><input class="inp" data-testid="repair-title" placeholder="i_ph_title" name="title" value=""/></div>'
    + '<div class="fg"><label class="f">i_repair_detail_optional</label><textarea class="inp" name="description"></textarea></div>'
    + '<button class="btn pri block" type="submit" data-testid="submit-repair">i_submit_repair</button></form>'));
  assert.equal((list.match(/btn pri/g) ?? []).length, 1, "the only solid button is today's 送出報修");
  assert.match(await renderRepairRoute({}, { repairs: [] }), /data-testid="repair-tenant-empty"><svg class="v3-illustration" data-v3-illustration="08"[^>]*>.*?<\/svg><p><b>i_repair_tenant_empty<\/b><\/p><p class="t-rp-muted">i_repair_tenant_empty_hint<\/p>/);
  assert.match(await renderRepairRoute({ done: "1" }), /data-testid="repair-sent"><p>i_repair_success_alone<\/p>/);
  assert.match(await renderRepairRoute({ error: "errors.generic" }), /<div data-stub="error-banner">errors.generic<\/div>/);
  // another lease's repair or a malformed id: the list, never its detail
  for (const id of [ID.other, "nope"]) { const out = await renderRepairRoute({ id }); assert.match(out, /data-view="list"/); assert.doesNotMatch(out, /data-stub="thread"/); }
  const open = await renderRepairRoute({ id: ID.open });
  assert.match(open, /data-view="progress" data-stage="reported"><h1 class="t-rp-lead" data-testid="tenant-repair-lead">已回報，等安居物業派師傅。<\/h1>/);
  assert.match(open, /<a href="\/t\/repair\?id=[^"]+&amp;cancel=1" class="t-rp-text" data-testid="repair-cancel">i_repair_cancel<\/a>/);
  assert.match(open, new RegExp(`<i data-stub="thread" data-ticket="${ID.open}" data-comments="c1" data-photos="f1" data-internal="false" data-return="tenant"></i>`), "the thread gets no internal line");
  assert.match(open, /<span>i_repair_type<\/span><b>i_cat_plumbing<\/b>/);
  assert.doesNotMatch(open, /btn pri|id="new-repair"|i_repair_mine/);
  const confirming = await renderRepairRoute({ id: ID.open, cancel: "1" });
  assert.match(confirming, /data-testid="repair-cancel-dialog".*<form action="\/cancel"><input type="hidden" name="ticketId" value="11111111-1111-4111-8111-111111111111"\/>.*data-testid="repair-cancel-submit".*data-testid="repair-cancel-back"/);
  assert.doesNotMatch(confirming, /data-testid="repair-cancel"[ >]/);
  const assigned = await renderRepairRoute({ id: ID.assigned, cancel: "1" });
  assert.match(assigned, /安居物業已經派師傅。.*data-testid="repair-cancel-locked">i_repair_cancel_locked</);
  assert.doesNotMatch(assigned, /repair-cancel-dialog/, "cancel is only offered while the repair is open");
  const sent = await renderRepairRoute({ id: ID.open, done: "1" });
  assert.match(sent, /data-testid="repair-sent"><p>i_repair_success_title:\{&quot;number&quot;:&quot;1&quot;\}<\/p><p>i_repair_success_hint<\/p>/);
  const cancelled = await renderRepairRoute({ id: ID.cancelled, cancelled: "1" });
  assert.match(cancelled, /這件報修已取消。.*data-testid="repair-cancelled-toast">i_repair_cancelled_toast/);
  assert.match(cancelled, /data-testid="tenant-repair-new" href="\/t\/repair#new-repair">新增報修</);
  assert.doesNotMatch(cancelled, /repair-cancel-locked|data-testid="repair-cancel"/);
  assert.match(await renderRepairRoute({ id: ID.closed }), /這件報修已經完成。.*已完成・2026年11月16日/);
  for (const out of [list, open, confirming, assigned, cancelled]) { assert.doesNotMatch(out, OMITTED); assert.doesNotMatch(out, /陳師傅|450000|480000|內部|王經理|收款|入帳/); }
  await quietly(async () => {
    assert.match(await renderRepairRoute({ id: ID.open }, { failRepairs: true }), new RegExp(`data-testid="tenant-repair-error">.*目前無法載入，請再試一次。</p><a class="t-rp-outline" href="/t/repair\\?id=${ID.open}">再試一次</a>`));
    assert.match(await renderRepairRoute({ id: "nope" }, { failRepairs: true }), /href="\/t\/repair">再試一次</);
  });
  // the fallback while the readers run is the skeleton
  const { TenantRepairV3Route } = compile(source("src/components/v3/tenant/repair-route.tsx"), repairRouteMocks({})) as { TenantRepairV3Route: (p: unknown) => React.ReactElement };
  const element = TenantRepairV3Route({ session, leaseId: "lease-a", company: "安居物業", params: {}, actions });
  assert.equal(element.type, Suspense);
  assert.equal(renderToStaticMarkup((element.props as { fallback: React.ReactElement }).fallback), renderToStaticMarkup(<TenantRepairLoading />));
});

type LeaseState = { settled?: boolean; money?: unknown; signed?: unknown[]; fail?: boolean; intentEnabled?: boolean; inactive?: boolean; handover?: boolean; paper?: boolean; onIntentRead?: () => void };
function leaseRouteMocks(state: LeaseState) {
  const fail = async <T,>(value: T) => { if (state.fail) throw new Error("db"); return value; };
  return {
    "@/components/link": link,
    "../../../i18n/lanes/brand-v3-b089": { B089_COPY },
    "../../../i18n": { makeT: tFn },
    "../../../i18n/tenant-signed-pdf": { tenantSignedPdfStrings: () => ({ title: "已簽署", notice: "n", current: "目前", historical: "舊", uploaded: "上傳", view: "看", download: "下載" }) },
    "../../../server/b090-tenant-lease-repair": { tenantLeaseView: (s: Session, l: string) => tenantLeaseView(s, l, {
      money: (async () => fail("money" in state ? state.money : fullMoney)) as never,
      signed: (async () => fail(state.signed ?? signed)) as never }) },
    "../../../server/paper-lease-history-time": { signedPdfUploadedAt: (v: string) => ({ label: `T(${v})` }) },
    // B001-S3: no 3.0 signing in these legacy lease renders.
    "../../../server/esign/signer-ui": { signerLeaseUI3: async () => null, signerCompletedUI3: async () => null, signerVoidedUI3: async () => null },
    "../../esign-signer-v3": { SignerPage3: ({ children }: { children: React.ReactNode }) => <>{children}</> },
    "../../../server/brand-v4": { pageBrandV4: async () => false }, "../../v4/signer-pages": {}, "../../v4/tenant-lease": {}, // 4.0 has its own test
    "../../esign-signer-v3-route": { signerPaperOpen3: async () => false, SignerRoute3: () => null, SignerPaper3: async () => state.paper ? <i data-stub="paper" /> : null, TenantSignedFile3: () => null, SignerVoidedNotice3: () => null },
    "./intent-entry": compile(source("src/components/v3/tenant/intent-entry.tsx"), {
      "../../../server/b089-tenant-intent": { tenantIntentEnabledForOrg: async () => !!state.intentEnabled, readTenantIntent: async () => { state.onIntentRead?.(); return ({
        status: "ready", today: "2026-11-28", endDate: "2027-01-15", calendar: "gregorian", active: !state.inactive,
        eligible: false, editable: false, staffActed: false, isAnswerer: false, choice: null, notice: null,
      }); } },
      "../../../server/b017-custom-role-governance": { guardEffectiveSession: async (s: Session) => s },
      "../../../server/errors": requireHere("./errors"), "./intent": requireHere("../components/v3/tenant/intent"),
      "./intent-model": requireHere("../components/v3/tenant/intent-model"),
    }),
    "../../../server/sandbox-data": { displaySampleName: (s: string) => `«${s}»` },
    "../../../server/types": {},
    "../../first-period-summary": { FirstPeriodSummary: () => <i data-stub="first-period" /> },
    "../../pdf-download-button": { PdfDownloadButton: (p: { href: string; testId: string }) => <i data-stub="pdf" data-href={p.href} data-testid={p.testId} /> },
    "./lease": leaseComponents,
    // Who may read the settlement: deposit-settlement-s1c.integration.test.ts.
    "../topup/entry": { TenantSettlementEntry: ({ leaseId }: { leaseId: string }) => state.settled ? <a data-stub="settlement">{leaseId}</a> : null },
    // UI-only admission double preserves the production selected-lease invariant; real admission is covered by DB integration.
    "./handover-entry": compile(source("src/components/v3/tenant/handover-entry.tsx"), {
      "@/components/link": link, "../../../i18n/lanes/brand-v3-tenant-handover": requireHere("../i18n/lanes/brand-v3-tenant-handover"),
      "./handover-card": requireHere("../components/v3/tenant/handover-card"),
      "../../../server/handover": { assertTenantHandoverAdmitted: async (s: Session, leaseId: string) => { if (!state.handover || s.leaseId !== leaseId) throw new Error("errors.notFound"); } },
    }),
  };
}
const renderLeaseRoute = async (state: LeaseState = {}) => {
  const { TenantLeaseV3Route } = compile(source("src/components/v3/tenant/lease-route.tsx"), leaseRouteMocks(state)) as { TenantLeaseV3Route: React.FC<Record<string, unknown>> };
  return prerender(<TenantLeaseV3Route session={{...session, leaseId: "lease-a"}} leaseId="lease-a" intentEnabled={state.intentEnabled} />);
};

test("TEN-57-AC1 ON: the terms card with PDF, signed copies, first-period summary and firm line; G-ERR on a failed read", async () => {
  const out = await renderLeaseRoute();
  assert.match(out, /^<section class="v3-tenant-lease" data-testid="tenant-lease-v3"><h1 class="t-ls-lead">我的租約<\/h1><div class="t-ls-card" data-testid="tenant-lease-terms">/);
  assert.match(out, /<span>物件<\/span><b>«信義路四段 120 號 2 樓»<\/b>/);
  assert.match(out, /<span>租金<\/span><b class="t-ls-num">NT\$18,500／月<\/b>.*<span>繳租日<\/span><b>每月 5 日<\/b>.*<span>押金<\/span><b class="t-ls-num">NT\$37,000<\/b>/);
  assert.match(out, /<span>租期<\/span><b>2026年5月1日～2027年4月30日<\/b>/);
  // Spec-Change: MGT-203-AC6: signed copies on the page replace the unsigned file; without one the download stays (below).
  assert.match(out, /<i data-stub="first-period"><\/i><div class="t-ls-card t-ls-docs"><section aria-label="已簽署">/);
  assert.doesNotMatch(out, /download-lease-pdf/);
  assert.match(out, /href="\/t\/lease\/signed\/pdf1" target="_blank" rel="noopener noreferrer">看<\/a> · <a href="\/t\/lease\/signed\/pdf1" download="">下載<\/a>.*href="\/t\/lease\/signed\/pdf0" target="_blank"/, "today's links kept");
  assert.match(out, /<p class="fn">i_firm_uses:\{&quot;firm&quot;:&quot;安居物業&quot;,&quot;brand&quot;:&quot;i_brand&quot;\}<\/p><\/section>$/);
  assert.doesNotMatch(out, /idv-gate|btn pri|<h2>i_rich_lease/);
  assert.doesNotMatch(out, OMITTED);
  const unsigned = await renderLeaseRoute({ signed: [] });
  assert.match(unsigned, /我的租約.*tenant-lease-terms/);
  assert.match(unsigned, /<i data-stub="first-period"><\/i><div class="t-ls-card t-ls-docs"><p><i data-stub="pdf" data-href="\/api\/pdf\/leases\/lease-a" data-testid="download-lease-pdf"><\/i><\/p><\/div>/);
  assert.doesNotMatch(unsigned, /aria-label="已簽署"|idv-gate|\/t\/id/);
  assert.equal(await renderLeaseRoute({ money: null }), "<p>i_empty</p>");
  assert.equal(await quietly(() => renderLeaseRoute({ fail: true })), renderToStaticMarkup(<TenantLeaseError locale="zh-TW" />));
  const { TenantLeaseV3Route } = compile(source("src/components/v3/tenant/lease-route.tsx"), leaseRouteMocks({})) as { TenantLeaseV3Route: (p: unknown) => React.ReactElement };
  // Spec-Change: TEN-60-AC3: the page is held while the tenant signs, so the loading boundary is one level further in.
  const element = (TenantLeaseV3Route({ session, leaseId: "lease-a" }).props as { children: React.ReactElement }).children;
  assert.equal(element.type, Suspense);
  assert.equal(renderToStaticMarkup((element.props as { fallback: React.ReactElement }).fallback), renderToStaticMarkup(<TenantLeaseLoading />));
});

test("TEN-48: the way to the sent settlement, on the lease's page and when only its closed page is left", async () => {
  for (const state of [{}, { intentEnabled: true, money: { currency: "TWD", lease: { ...leaseMoney, status: "ended" } } }])
    assert.match(await renderLeaseRoute({ ...state, settled: true }), /<a data-stub="settlement">lease-a<\/a>/);
});

// DS-2: hub #210 af845ed5, TEN-57 / TEN-58 AC1/AC2.
const ds2LeaseState = (kind: "future" | "ended" | "expired" | "moved-out"): LeaseState => ({
  handover: true, intentEnabled: true, inactive: true, paper: kind !== "future",
  money: { currency: "TWD", lease: { ...leaseMoney,
    ...(kind === "future" ? { start_date: "2026-12-01", end_date: "2027-01-15" } : {}),
    ...(kind === "ended" ? { status: "ended" } : {}),
    ...(kind === "expired" ? { end_date: "2026-11-27" } : {}),
  } },
});
test("TEN-57/TEN-58 DS-2 SSR: no lease, future lease parity, and ended/moved-out handover only", async () => {
  assert.equal(await renderLeaseRoute({ money: null, intentEnabled: true }), `<p>${B089_COPY.noLease}</p>`);
  const future = ds2LeaseState("future");
  const html = await renderLeaseRoute(future);
  assert.equal(html, await renderLeaseRoute({ ...future, intentEnabled: false }));
  assert.doesNotMatch(html, /idv-gate|\/t\/id/);
  assert.match(html, /我的租約.*tenant-lease-terms.*href="\/t\/handover\/lease-a"/);
  assert.doesNotMatch(html, /b089-intent|b089-nolease/);
  for (const kind of ["ended", "expired", "moved-out"] as const) {
    const closed = await renderLeaseRoute(ds2LeaseState(kind));
    assert.match(closed, /目前沒有進行中的租約。.*href="\/t\/handover\/lease-a"[^>]*>點交<\/a>/, kind);
    assert.equal((closed.match(/<a /g) ?? []).length, 1, kind);
    assert.doesNotMatch(closed, /tenant-lease-terms|idv-gate|b089-intent|<button|data-stub|i_firm_uses/, kind);
  }
});

test("TEN-57/TEN-58 DS-2 mounted SSR lease page", {timeout:120000}, async t => {
  const { chromium } = await import("playwright");
  if (!existsSync(chromium.executablePath()) && !existsSync("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome")) { t.skip("No local Chromium/Chrome"); return; }
  const browser = await launchListBrowser(); t.after(() => browser.close());
  const page = await browser.newPage();
  for (const state of [{ money: null, intentEnabled: true }, ds2LeaseState("future"), ds2LeaseState("ended"), ds2LeaseState("moved-out")]) {
    await page.setContent(await renderLeaseRoute(state));
    if (state.money === null) {
      assert.equal(await page.locator("body").innerText(), B089_COPY.noLease);
      assert.equal(await page.getByRole("link").count(), 0);
    } else if (!state.paper) {
      assert.equal(await page.getByTestId("idv-gate").count(), 0);
      assert.equal(await page.getByTestId("tenant-lease-terms").count(), 1);
      assert.equal(await page.getByRole("link", { name: "點交", exact: true }).getAttribute("href"), "/t/handover/lease-a");
    } else {
      assert.match(await page.locator("body").innerText(), /目前沒有進行中的租約。/);
      assert.equal(await page.getByRole("link").count(), 1);
      assert.equal(await page.getByRole("link", { name: "點交", exact: true }).getAttribute("href"), "/t/handover/lease-a");
      assert.equal(await page.getByTestId("tenant-lease-terms").count(), 0);
      assert.equal(await page.getByTestId("idv-gate").count(), 0);
    }
    assert.equal(await page.getByRole("button").count(), 0);
    assert.equal(await page.getByTestId("b089-intent").count(), 0);
  }
});

// ---------- the pages, brand_v3 ON: consent → session → flag → lease, then only the v3 route ----------
async function runPageOn(path: string, params: Record<string, string>, lease: unknown, options: {intentEnabled?: boolean; selected?: string; handover?: boolean; brandV3?: boolean; closed?: () => Promise<TenantLatestClosedLeaseForHandover>; pageSource?: string} = {}) {
  const currentSession = options.selected ? {...session, leaseId: options.selected} : session;
  const calls: string[] = [];
  let routeProps: Record<string, unknown> | null = null;
  const rec = <V,>(name: string, value: V) => async () => { calls.push(name); return value; };
  const legacyRead = (name: string) => async () => { calls.push(`legacy:${name}`); return null; };
  const mocks: Record<string, unknown> = {
    "@/server/consent-gate": { requireCurrentConsent: rec("consent", undefined) },
    "@/server/session": { getSession: rec("session", currentSession) },
    "@/server/brand-v3": { brandV3EnabledForOrg: rec("flag", options.brandV3 ?? true) },
    "@/lib/lease-open": { openLeaseCompany: (s: unknown, opened: unknown) => { assert.equal(options.brandV3 ?? true, true, "TEN-64-AC7 is Brand 3.0 only"); assert.equal(s, currentSession); assert.equal(opened, lease); } },
    "@/lib/tenant-lease": { selectedLease: async (s: unknown) => { calls.push(s === currentSession ? "lease(session)" : "lease(?)"); return { session: currentSession, lease }; } },
    // B-064: not a notification landing (no via=n) → the page uses selectedLease as before.
    "@/components/v3/notifications/tenant-landing": { tenantNotificationScope: async () => ({ state: "none" }), openRepairLease: async () => {} },
    "@/i18n": { makeT: tFn, dictionary: () => ({}) },
    "@/components/link": link,
    "@/server/actions": { actionCancelRepair: "/cancel", actionTicket: "/ticket" },
    "@/server/queries": { tenantRepairs: legacyRead("repairs"), ticketDetail: legacyRead("detail"), tenantLeaseMoney: legacyRead("money"), tenantSignedLeasePdfs: legacyRead("signed") },
    "@/server/upload-recovery": { ticketPhotoRecovery: legacyRead("recovery") },
    "@/server/id-docs": { loadLeaseIdCheck: legacyRead("id_check") },
    "@/server/id-sign-gate": { identityRequiredForSigningFor: legacyRead("id_required") },
    "@/server/repair-rules": repairRules,
    "@/components/v3/illustrations": { Illustration: () => null },
    "@/components/repair-thread": { RepairThread: () => null },
    "@/components/ui": { ErrorBanner: () => null, statusClass: () => "", statusKey: () => "" },
    "@/lib/repair-labels": { REPAIR_CAT_KEY: {} },
    "@/components/pdf-download-button": { PdfDownloadButton: () => null },
    "@/components/first-period-summary": { FirstPeriodSummary: () => null },
    "@/server/format": { formatDate: () => "", moneyLabel: () => "" },
    "@/server/sandbox-data": { displaySampleName: (s: string) => s },
    "@/i18n/tenant-signed-pdf": { tenantSignedPdfStrings: () => ({}) },
    "@/server/paper-lease-history-time": { signedPdfUploadedAt: () => null },
    // Spec-Change: PLT-78-AC4: a link to one repair asks whether it is of the LINE group's lease. Nobody here has a group.
    "@/components/v3/tenant/repair-route": { helperLink: async () => null, TenantRepairV3Route: (p: Record<string, unknown>) => { routeProps = p; return <i data-route="repair" />; } },
    "@/server/b089-tenant-intent": { tenantIntentEnabledForOrg: async () => !!options.intentEnabled },
    "@/server/tenant-lease-history": { tenantLatestClosedLeaseForHandover: async (s: Session) => {
      assert.equal(s, currentSession);
      calls.push("closed-handover");
      return options.closed ? options.closed() : { state: "ready", leaseId: options.handover ? options.selected ?? null : null };
    }, tenantEndedLeaseList: async () => { assert.fail("ended-only history must not be called by the lease page"); } },
    "@/i18n/lanes/brand-v3-b089": { B089_COPY },
    "@/components/v3/tenant/lease-route": { TenantLeaseV3Route: (p: Record<string, unknown>) => { routeProps = p; return <i data-route="lease" />; },
      ...Object.fromEntries(Object.entries(compile(source("src/components/v3/tenant/lease-route.tsx"), leaseRouteMocks({handover: options.handover}))).filter(([name]) => ["TenantLeaseHandoverOnly", "TenantLeaseHandoverSelection"].includes(name))) },
  };
  const page = compile(options.pageSource ?? source(path), mocks).default as (p: unknown) => Promise<React.ReactElement>;
  const html = await prerender(await page({ searchParams: Promise.resolve(params) }));
  return { calls, html, routeProps: routeProps as Record<string, unknown> | null };
}

const GROUP_LEASE = { leaseId: "lease-b", draftId: ID.open, draft: { category: "", title: "冷氣：不冷", description: "", visit: "" as const, slots: [], requestId: "" } };
test("PLT-78-AC4 a tenant with two leases: whatever the app has selected, the group's links open the group's lease, and never another one", async () => {
  const leases = [{ lease_id: "lease-a", firm_name: "安居物業" }, { lease_id: "lease-b", firm_name: "範例物業" }];
  const page = async (params: Record<string, string>, form: () => Promise<unknown>, audience = true) => {
    const calls: string[] = [], seen: string[] = [], base = repairRouteMocks({});
    const route = compile(source("src/components/v3/tenant/repair-route.tsx"), { ...base,
      // Its own markup: helper-explain.test.tsx.
      "./repair-new-visit": { NewRepairVisitForm: (p: { leaseId: string; helperDraft?: string; fromHelper?: boolean; prefill?: { title: string } }) =>
        <form><input name="leaseId" value={p.leaseId} readOnly /><input name="helperDraft" value={p.helperDraft} readOnly />{p.fromHelper ? <input name="from" value="helper" readOnly /> : null}{p.prefill?.title}</form> },
      "../../../server/queries": { tenantLeases: async () => leases, tenantRepairs: async (_s: Session, lease: string) => lease === "lease-b" ? [{ id: ID.open }] : [] },
      "../../../server/helper-report": { helperTenantAudience: () => audience, readHelperForm: () => { calls.push("form"); return form(); } },
      "../../../server/b090-tenant-lease-repair": { tenantRepairView: async (_s: Session, lease: string) => { seen.push(lease); return { state: "list", repairs: [], visitsOn: params.visits === "1" }; } } });
    const Page = compile(source("src/app/t/repair/page.tsx"), {
      ...Object.fromEntries(["illustrations", "@/i18n", "@/components/repair-thread", "@/components/ui", "@/lib/repair-labels", "@/server/queries", "@/server/upload-recovery"].map(name => [name, {}])),
      "@/components/v3/illustrations": {}, "@/i18n": { makeT: tFn }, "@/components/link": link, "@/server/repair-rules": repairRules, "@/server/actions": { actionTicket: "/ticket", actionCancelRepair: "/cancel" },
      "@/server/consent-gate": { requireCurrentConsent: async () => {} }, "@/server/session": { getSession: async () => ({ ...session, leaseId: "lease-a" }) },
      "@/server/brand-v3": { brandV3EnabledForOrg: async () => true }, "@/components/v3/notifications/tenant-landing": { tenantNotificationScope: async () => ({ state: "none" }), openRepairLease: async () => {} },
      "@/lib/lease-open": { openLeaseCompany: (_s: unknown, lease: { lease_id: string }) => assert.equal(lease.lease_id, "lease-a", "only the lease the page chose itself") },
      "@/lib/tenant-lease": { selectedLease: async (s: Session) => { calls.push("selected"); return { session: s, lease: leases[0] }; } }, "@/components/v3/tenant/repair-route": route }).default as (p: unknown) => Promise<React.ReactElement>;
    const html = await prerender(await Page({ searchParams: Promise.resolve(params) }));
    return { calls, seen, html, lease: html.match(/name="leaseId" value="([^"]+)"/)?.[1] ?? null };
  };
  const ok = async () => GROUP_LEASE;
  for (const visits of ["0", "1"]) {
    const form = await page({ new: "helper", visits }, ok);
    assert.deepEqual([form.lease, form.seen, form.calls], ["lease-b", ["lease-b"], ["form"]], "the picker is not asked");
    assert.match(form.html, new RegExp(`name="helperDraft" value="${ID.open}"`)); assert.match(form.html, /name="from" value="helper"/); assert.match(form.html, /冷氣：不冷/);
  }
  const empty = await page({ new: "helper" }, async () => ({ leaseId: "lease-b", draft: null }));
  assert.equal(empty.lease, "lease-b"); assert.match(empty.html, /name="from" value="helper"/, "a roommate's empty form too");
  // Not a tenant of the group's lease (any more), or the test is over: no form at all.
  for (const none of [await page({ new: "helper" }, async () => null), await page({ new: "helper" }, async () => ({ leaseId: "lease-x", draft: null })), await page({ new: "helper" }, ok, false)]) {
    assert.equal(none.lease, null); assert.doesNotMatch(none.html, /id="new-repair"/); assert.match(none.html, /errors\.notFound/);
  }
  await quietly(async () => {
    const failed = await page({ new: "helper" }, async () => { throw new Error("db"); });
    assert.equal(failed.lease, null); assert.match(failed.html, /tenant-repair-error/);
  });
  // 「查看報修」, the page after sending, and every link from there: 查看進度, 取消報修, a comment, a time.
  for (const params of [{ view: "list" }, { new: "helper", done: "1", id: ID.open }, { id: ID.open }, { id: ID.open, cancel: "1" }, { id: ID.open, change: "1" }] as Record<string, string>[]) {
    const seen = await page(params, ok); assert.deepEqual(seen.seen, ["lease-b"]);
    assert.doesNotMatch(seen.html, /冷氣：不冷/);
    assert.deepEqual((await page(params, async () => null)).seen, ["lease-a"], "no group: the ordinary page");
    await quietly(async () => { const down = await page(params, async () => { throw new Error("db"); }); assert.deepEqual([down.seen, down.lease], [[], null], "never the other lease's list and form"); });
  }
  assert.deepEqual((await page({ id: "00000000-0000-4000-8000-000000000001" }, ok)).seen, ["lease-a"], "a repair of the other lease");
  const plain = await page({}, () => assert.fail("read without a helper link"));
  assert.deepEqual([plain.lease, plain.calls], ["lease-a", ["selected"]]); assert.doesNotMatch(plain.html, /name="from"/);
  // A refused save and the page after sending stay with the group's lease.
  const { repairReturn } = await import("./b088-visit-rules"), sent = new FormData();
  assert.deepEqual([repairReturn(sent), repairReturn(sent, "x")], ["/t/repair", "/t/repair?done=1&id=x"]);
  sent.set("from", "helper"); assert.deepEqual([repairReturn(sent), repairReturn(sent, "x")], ["/t/repair?new=helper", "/t/repair?done=1&id=x&new=helper"]);
});

test("TEN-56 / TEN-57 ON pages: consent → session → flag → lease, then the v3 route with the page's lease and actions; no legacy read", async () => {
  const lease = { lease_id: "lease-a", firm_name: "安居物業" };
  const repair = await runPageOn("src/app/t/repair/page.tsx", { id: ID.open, cancel: "1" }, lease);
  assert.deepEqual(repair.calls, ["consent", "session", "flag", "lease(session)"]);
  assert.equal(repair.html, '<i data-route="repair"></i>');
  assert.deepEqual(repair.routeProps, { session, leaseId: "lease-a", company: "安居物業", params: { id: ID.open, cancel: "1" }, actions: { ticket: "/ticket", cancel: "/cancel" } });
  const leasePage = await runPageOn("src/app/t/lease/page.tsx", {}, lease);
  assert.deepEqual(leasePage.calls, ["consent", "session", "flag", "lease(session)"]);
  assert.equal(leasePage.html, '<i data-route="lease"></i>');
  assert.deepEqual(leasePage.routeProps, { session, leaseId: "lease-a" });
  for (const path of ["src/app/t/repair/page.tsx", "src/app/t/lease/page.tsx"]) {
    const none = await runPageOn(path, {}, null);
    assert.equal(none.html, "<p>i_empty</p>", `${path}: no lease, today's empty line`);
    assert.equal(none.routeProps, null);
  }
});

// Spec-Change: Ron review r1 2026-11-28 replaces impossible cookie-less admission with server selection.
// Spec-Change: hub #212 / approved DS-2 hub #215: one closed-lease query replaces ended-history paging.
test("TEN-58-AC1/AC2 r2: single ended lease without a selection cookie keeps only its admitted handover", async () => {
  assert.equal(session.leaseId, null);
  const result = await runPageOn("src/app/t/lease/page.tsx", {}, null, {
    intentEnabled: true, handover: true,
    closed: async () => ({ state: "ready", leaseId: "lease-a" }),
  });
  assert.match(result.html, /目前沒有進行中的租約。.*href="\/t\/lease\/closed-handover"[^>]*>點交<\/a>/);
  assert.equal((result.html.match(/<a /g) ?? []).length, 1);
  assert.doesNotMatch(result.html, /tenant-lease-terms|idv-gate|b089-intent|<button/);
  assert.deepEqual(result.calls, ["consent", "session", "flag", "lease(session)", "closed-handover"]);
});

test("TEN-58-AC1/AC2 r2: no eligible closed leases, unavailable or thrown read stays empty without a cookie", async () => {
  const readers: Array<() => Promise<TenantLatestClosedLeaseForHandover>> = [
    async () => ({ state: "ready", leaseId: null }),
    async () => ({ state: "unavailable" }),
    async () => { throw new Error("db"); },
  ];
  for (const closed of readers) {
    const result = await runPageOn("src/app/t/lease/page.tsx", {}, null, { intentEnabled: true, closed });
    assert.equal(result.html, `<p>${B089_COPY.noLease}</p>`);
    assert.ok(result.calls.includes("closed-handover"));
  }
});

test("TEN-58-AC1/AC2 DS-2: page uses the latest closed lease from one bounded read", async () => {
  let reads = 0;
  const result = await runPageOn("src/app/t/lease/page.tsx", {}, null, { intentEnabled: true, handover: true,
    closed: async () => { reads++; return { state: "ready", leaseId: "lease-b" }; },
  });
  assert.equal(reads, 1);
  assert.match(result.html, /href="\/t\/lease\/closed-handover"/);
  assert.doesNotMatch(result.html, /handover\/lease-[ac]/);
});

test("TEN-58-AC1/AC2 r2: either flag OFF matches 0247ca58 and current leases never read ended history", async () => {
  const path = "src/app/t/lease/page.tsx";
  const baseline = execFileSync("git", ["show", `0247ca58:${path}`], { encoding: "utf8" });
  const closed = async (): Promise<TenantLatestClosedLeaseForHandover> => { assert.fail("closed history must not be read"); };
  for (const brandV3 of [false, true]) for (const intentEnabled of [false, true]) {
    if (brandV3 && intentEnabled) continue;
    const options = { brandV3, intentEnabled, closed };
    const result = await runPageOn(path, {}, null, options);
    const before = await runPageOn(path, {}, null, { ...options, pageSource: baseline });
    assert.equal(result.html, before.html);
    assert.deepEqual(result.calls, before.calls);
  }
  const current = await runPageOn(path, {}, { lease_id: "lease-a" }, { intentEnabled: true, closed });
  assert.equal(current.html, '<i data-route="lease"></i>');
});

test("TEN-57-AC1 r2: signer precedes failing lease and intent readers even with intent ON", async () => {
  for (const failedReader of ["intent", "lease"]) {
    const calls: string[] = [];
    const mocks = leaseRouteMocks({ intentEnabled: true, onIntentRead: () => { calls.push("intent"); throw new Error("db"); } });
    mocks["../../../server/esign/signer-ui"].signerLeaseUI3 = async () => ({}) as never;
    mocks["../../esign-signer-v3-route"].SignerRoute3 = () => <i data-route="signer" /> as never;
    const readLease = mocks["../../../server/b090-tenant-lease-repair"].tenantLeaseView;
    mocks["../../../server/b090-tenant-lease-repair"].tenantLeaseView = async (s: Session, l: string) => {
      calls.push("lease");
      if (failedReader === "lease") throw new Error("db");
      return readLease(s, l);
    };
    const { TenantLeaseV3Route } = compile(source("src/components/v3/tenant/lease-route.tsx"), mocks) as { TenantLeaseV3Route: React.FC<Record<string, unknown>> };
    assert.equal(await prerender(<TenantLeaseV3Route session={session} leaseId="lease-a" intentEnabled />), '<i data-route="signer"></i>');
    assert.deepEqual(calls, []);
  }
});

// The picker only exposes pending_signature/active leases, so ended selection must also work at page entry.
test("TEN-57/TEN-58 DS-2 SSR page: expired selection keeps the admitted handover, absent or denied selection stays empty", async () => {
  const path = "src/app/t/lease/page.tsx";
  assert.equal((await runPageOn(path, {}, null, {intentEnabled: true})).html, `<p>${B089_COPY.noLease}</p>`);
  assert.equal((await runPageOn(path, {}, null, {intentEnabled: true, selected: "lease-a", handover: false})).html, `<p>${B089_COPY.noLease}</p>`);
  const closed = await runPageOn(path, {}, null, {intentEnabled: true, selected: "lease-a", handover: true});
  assert.match(closed.html, /目前沒有進行中的租約。.*href="\/t\/lease\/closed-handover"[^>]*>點交<\/a>/);
  assert.equal((closed.html.match(/<a /g) ?? []).length, 1);
  assert.doesNotMatch(closed.html, /tenant-lease-terms|idv-gate|b089-intent|<button/);
  assert.equal((await runPageOn(path, {}, null, {selected: "lease-a", handover: true})).html, "<p>i_empty</p>");
});

// Spec-Change: hub #212 / approved DS-2 hub #215, TEN-58-AC1/AC2.
test("TEN-58-AC1/AC2 DS-2: single terminated lease without selected injection keeps its admitted move-out handover", async () => {
  assert.equal(session.leaseId, null);
  const result = await runPageOn("src/app/t/lease/page.tsx", {}, null, {
    intentEnabled: true, handover: true,
    closed: async () => ({ state: "ready", leaseId: "terminated-lease" }),
  });
  assert.match(result.html, /目前沒有進行中的租約。.*href="\/t\/lease\/closed-handover"[^>]*>點交<\/a>/);
  assert.equal((result.html.match(/<a /g) ?? []).length, 1);
  assert.doesNotMatch(result.html, /tenant-lease-terms|idv-gate|b089-intent|<button/);
  assert.deepEqual(result.calls, ["consent", "session", "flag", "lease(session)", "closed-handover"]);
});

test("TEN-56-AC4 proxy decline exposes neither vendor nor private reason in progress or aria", async () => {
  const named = detail(ID.assigned, "assigned", { vendor_name: "PrivateVendor150", decline_reason: "PrivateReason150" });
  const view = await tenantRepairView(session, "lease", ID.assigned, deps({ detail: named }));
  assert.ok(view.state === "progress" && view.repair.id === ID.assigned);
  const html = progressHtml(view.repair);
  assert.match(html, /data-testid="tenant-repair-steps"/);
  assert.doesNotMatch(JSON.stringify(view) + html, /PrivateVendor150|PrivateReason150|decline_reason|vendor_name/);
});

test("TEN-62-AC1/3: no ID prompt outside open signing, including recorded paper", async () => {
  for (const paper of [false, true]) {
    const html = await renderLeaseRoute({ paper });
    assert.doesNotMatch(html, /idv-gate|\/t\/id/);
    assert.equal(html.includes('data-stub="paper"'), paper);
    assert.match(html, /tenant-lease-terms/);
  }
});
