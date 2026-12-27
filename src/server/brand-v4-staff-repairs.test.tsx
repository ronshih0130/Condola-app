import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import ts from "typescript";
import { DispatchPanelV4, DispatchedPanelV4, ProgressPanelV4, StaffRepairsForbiddenV4, StaffRepairsV4 } from "../components/v4/staff-repairs";
import { DispatchDrawer, DispatchedDrawer, ProgressDrawer, RepairsForbidden, RepairsView } from "../components/v3/m/tickets/ops";
import type { TodayRepairRow, TodayRepairs } from "./b3-today-repairs";
import type { RepairListResult, RepairPanel, RepairRow } from "./b057-repairs";

(globalThis as { React?: typeof React }).React = React;
type Ready = Extract<RepairListResult, { state: "ready" }>;
const router = { push() {}, replace() {}, refresh() {}, back() {}, forward() {}, prefetch() {} } as never;
const text = (node: React.ReactNode) => renderToStaticMarkup(<AppRouterContext.Provider value={router}>{node}</AppRouterContext.Provider>).replaceAll("<!-- -->", "").replaceAll("&amp;", "&").replaceAll("\u00a0", " ");
const id = (n: number) => `11111111-1111-4111-8111-11111111111${n}`, noop = async () => {};
const row = (n: number, title: string, status: RepairRow["status"], bucket: RepairRow["bucket"], extra: Partial<RepairRow> = {}): RepairRow => ({ id: id(n), number: String(n), title, place: "示範公寓 4A", status, bucket, handler: null, ...extra });
const turn = (n: number, holder: TodayRepairRow["holder"], step: TodayRepairRow["step"], extra: Partial<TodayRepairRow> = {}): TodayRepairRow => ({ ticketId: id(n), holder, step, rule: "R1", since: null, sinceExact: true, viewerCanAct: holder === "manager", timezone: "Asia/Taipei", place: "", title: "", why: null, dayNumber: null, ...extra });
const turns = (mine: TodayRepairRow[], others: TodayRepairRow[] = []): TodayRepairs => ({ state: "ready", counts: [], yourTurn: mine.length, mine, others });
const data = (rows: RepairRow[], extra: Partial<Ready> = {}): Ready => ({ state: "ready", filter: "default", open: rows.filter(r => r.bucket !== "done").length, cancelled: 0, rows, wideRows: rows, notice: false, canDispatch: true, canCreate: true, wideReady: true,
  filterCounts: { all: rows.length, dispatch: 0, progress: 0, cancelled: 0 }, ...extra });
const list = (value: RepairListResult, seen: TodayRepairs | null = null, params = {}) => text(<StaffRepairsV4 data={value} turns={seen} locale="zh-TW" params={params} />);
const group = (html: string, key: string) => html.match(new RegExp(`data-testid="b4-repairs-${key}".*?</section>`))?.[0] ?? "";
const button = (html: string) => [...html.matchAll(/class="b4-btn"[^>]*?href="([^"]+)"[^>]*>([^<]+)<|<a (?=[^>]*class="b4-btn")[^>]*href="([^"]+)"[^>]*>([^<]+)</g)].map(m => [m[2] ?? m[4], m[1] ?? m[3]]);

test("the list stands in the order of whose turn it is, with the button 今天 has", () => {
  const rows = [row(1, "冷氣不冷", "open", "dispatch"), row(2, "熱水器不熱", "assigned", "progress", { handler: "示範水電" }), row(3, "洗手台堵塞", "resolved", "done"), row(4, "漏水", "assigned", "dispatch", { jobDeclined: true }), row(5, "燈不亮", "closed", "done"), row(6, "門鎖", "in_progress", "progress", { handler: "王小明" })];
  const html = list(data(rows), turns([turn(3, "manager", "confirm_cost", { dayNumber: 2 }), turn(1, "manager", "dispatch"), turn(4, "manager", "dispatch", { why: "declined" }), turn(6, "manager", "in_progress")], [turn(2, "vendor", "do_repair", { dayNumber: 3 })]));
  assert.match(html, /4 件報修尚未結案。.*待你處理<\/h2>.*洗手台堵塞.*費用待核對，第 2 天.*冷氣不冷.*待派工.*漏水.*廠商未接此案.*門鎖.*王小明.*處理中.*等待他人<\/h2>.*熱水器不熱.*示範水電<br\/>等廠商到場維修，第 3 天.*已完成<\/h2>.*燈不亮/);
  assert.deepEqual(button(group(html, "mine")), [["核對費用", `/m/tickets/${id(3)}`], ["派工", `/m/tickets?panel=dispatch&ticket=${id(1)}`], ["重新派工", `/m/tickets?panel=dispatch&ticket=${id(4)}`], ["更新進度", `/m/tickets?panel=progress&ticket=${id(6)}`]]);
  assert.deepEqual(button(group(html, "waiting")), []); assert.match(group(html, "waiting"), new RegExp(`href="/m/tickets/${id(2)}"`));
  assert.doesNotMatch(html, /b4-btn pri|師傅/);
  // The number everybody calls a repair by opens the grey line, in every group.
  assert.deepEqual([...html.matchAll(/class="b4-m">(#\d+ [^<]*)<br/g)].map(m => m[1]), ["#3 示範公寓 4A", "#1 示範公寓 4A", "#4 示範公寓 4A", "#6 示範公寓 4A，王小明", "#2 示範公寓 4A，示範水電", "#5 示範公寓 4A"]);
});

test("the panel to dispatch opens only where it can dispatch; an unshared link says so in its own line", () => {
  const html = list(data([row(1, "漏水", "assigned", "progress"), row(2, "門鎖", "assigned", "progress")]), turns([turn(1, "manager", "dispatch", { why: "link" })], [turn(2, "vendor", "do_repair", { why: "unshared" })]));
  assert.deepEqual(button(group(html, "mine")), [["派工", `/m/tickets/${id(1)}`]]);
  assert.match(html, /廠商的連結已失效<\/span>/);
  assert.match(html, /等廠商到場維修<br\/>尚未把連結傳給廠商。請先確認分享內容。/);
});

test("MGT-184-AC4: with a vendor who can't see the job yet, the button is 「確認分享內容」 and opens that form, not 「派工」", () => {
  const html = list(data([row(1, "漏水", "assigned", "progress", { handler: "示範水電" }), row(2, "門鎖", "open", "dispatch")]), turns([turn(1, "manager", "dispatch", { why: "unshared" }), turn(2, "manager", "dispatch")]));
  assert.match(html, /漏水.*示範水電.*尚未把連結傳給廠商。請先確認分享內容。/);
  assert.deepEqual(button(group(html, "mine")), [["確認分享內容", `/m/tickets/${id(1)}?sheet=sharing`], ["派工", `/m/tickets?panel=dispatch&ticket=${id(2)}`]]);
});

test("a repair whose turn is not known keeps the stage and the button of the 3.0 list; none is lost", () => {
  const rows = [row(1, "冷氣不冷", "open", "dispatch"), row(2, "熱水器不熱", "assigned", "progress"), row(3, "燈不亮", "closed", "done")];
  for (const seen of [null, { state: "unavailable" } as const, turns([])]) {
    const html = list(data(rows), seen, { filter: "progress" });
    assert.deepEqual(button(group(html, "mine")), [["派工", `/m/tickets?filter=progress&panel=dispatch&ticket=${id(1)}`]]);
    assert.match(group(html, "progress"), /處理中<\/h2>.*熱水器不熱.*已派工/); assert.deepEqual(button(group(html, "progress"))[0][0], "更新進度");
    assert.match(group(html, "done"), /燈不亮/);
  }
});

test("維修人員: no 派工, and turns meant for the management team are not used", () => {
  const rows = [row(1, "冷氣不冷", "open", "dispatch"), row(2, "門鎖", "in_progress", "progress")];
  const html = list(data(rows, { canDispatch: false, notice: true }), turns([turn(1, "manager", "confirm_cost")]));
  assert.match(html, /維修人員只會看到分派給自己單位的工單。/);
  assert.doesNotMatch(html, /panel=dispatch|核對費用|待你處理/);
  assert.deepEqual(button(group(html, "progress")), [["更新進度", `/m/tickets?panel=progress&ticket=${id(2)}`]]);
  assert.match(list(data([], { canDispatch: false })), /尚無分派給你的工單。/);
});

test("filters keep their counts; empty, filtered-empty, failed and forbidden each say what to do", () => {
  const cancelled = row(1, "門鎖", "cancelled", "cancelled");
  const only = list(data([], { filter: "cancelled", wideRows: [cancelled], cancelled: 1, filterCounts: { all: 2, dispatch: 1, progress: 1, cancelled: 1 } }), turns([turn(1, "manager", "dispatch")]));
  assert.match(only, /href="\/m\/tickets"[^>]*>全部 <span class="num">2/); assert.match(only, /aria-current="page"[^>]*>已取消 <span class="num">1/);
  assert.match(group(only, "cancelled"), /門鎖/); assert.equal(group(only, "mine"), "");
  assert.match(list(data([], { filter: "dispatch", filterCounts: { all: 2, dispatch: 0, progress: 2, cancelled: 0 } })), /找不到符合的報修.*點「全部」看所有報修。/);
  const empty = list(data([])); assert.match(empty, /沒有未結案的報修/); assert.equal((empty.match(/幫租客新增報修<\/a>/g) ?? []).length, 1);
  assert.match(list({ state: "unavailable" }, null, { filter: "progress" }), /role="alert".*資料載入失敗.*href="\/m\/tickets\?filter=progress"[^>]*>再試一次/);
  assert.match(text(<StaffRepairsForbiddenV4 locale="zh-TW" />), /你沒有查看此頁的權限/);
});

const ready = (extra: object = {}): RepairPanel => ({ state: "ready", kind: "dispatch", ticket: { id: id(1), number: "1", title: "冷氣不冷", place: "示範公寓 4A", status: "open" }, handler: null, value: "open", options: ["open"], canReassign: false, memberId: null, members: [{ id: "m1", name: "王小明" }], dispatchable: true, ...extra }) as RepairPanel;
/** Every field the action gets: name, value, whether it must be filled in or is switched off, and its choices. */
const fields = (html: string) => [...html.matchAll(/<(fieldset|input|select|option|textarea)\b([^>]*)>/g)].map(([, tag, rest]) => [tag, ...["name", "value", "type", "maxLength"].map(key => rest.match(new RegExp(`\\b${key}="([^"]*)"`))?.[1] ?? ""), ...["required", "disabled", "selected", "checked"].filter(key => new RegExp(`\\b${key}=""`).test(rest))].join("|"));
const common = { locale: "zh-TW" as const, closeHref: "/m/tickets?filter=progress", action: noop }, vendors = [{ id: "v1", name: "示範水電" }];

test("the panels send exactly the fields of the 3.0 drawers", () => {
  for (const params of [{}, { filter: "progress", failed: "1" }, { filter: "bad" }]) {
    for (const [panel, choices] of [[ready(), vendors], [ready(), null], [ready(), []], [ready({ jobDeclined: true }), vendors], [ready({ jobDeclined: true }), []], [ready({ dispatchable: false }), vendors]] as const) {
      const v3 = text(<DispatchDrawer {...common} params={params} panel={panel} vendors={choices as never} />), v4 = text(<DispatchPanelV4 {...common} params={params} panel={panel} vendors={choices as never} />);
      assert.deepEqual(fields(v4), fields(v3)); assert.equal(v4.includes("確認派工"), v3.includes("確認派工")); assert.equal(v4.includes("儲存未完成"), v3.includes("儲存未完成"));
    }
    for (const over of [{}, { options: ["in_progress", "done"], value: "in_progress", canReassign: true, memberId: "m1", handler: "王小明" }, { options: ["assigned", "in_progress"], value: "assigned", canReassign: true }, { options: ["open", "assigned"] }]) {
      const panel = ready({ kind: "progress", ...over }), v3 = text(<ProgressDrawer {...common} params={params} panel={panel} />), v4 = text(<ProgressPanelV4 {...common} params={params} panel={panel} />);
      assert.deepEqual(fields(v4), fields(v3)); assert.equal(v4.includes("儲存進度"), v3.includes("儲存進度"));
    }
  }
});

test("the panel with the link: share or copy, a vendor who can't open it, a note that was not saved", () => {
  const retry = { ticketId: id(1), filter: "progress", action: noop };
  for (const dispatched of [{ vendor: "示範水電", link: "https://example.com/v/x" }, { vendor: "示範水電", link: null }, null]) for (const noteRetry of [null, retry]) {
    const props = { locale: "zh-TW" as const, closeHref: "/m/tickets", dispatched, noteRetry }, v3 = text(<DispatchedDrawer {...props} />), v4 = text(<DispatchedPanelV4 {...props} />);
    assert.deepEqual(fields(v4), fields(v3)); assert.equal(v4.includes("已派給示範水電"), !!dispatched); assert.equal(v4.includes("系統不會代你寄出連結。"), !!dispatched?.link);
  }
  // VEN-33: what became of the LINE message stands in both, in the place of the hint.
  for (const [lineMessage, says] of [["sent", "已用 LINE 通知示範水電。"], ["sentFirst", "請向廠商確認是本人連結。"], ["refused", "LINE 通知未送出，"], ["unknown", "無法確認 LINE 通知是否送出，"]] as const) {
    const props = { locale: "zh-TW" as const, closeHref: "/m/tickets", dispatched: { vendor: "示範水電", link: "https://example.com/v/x", lineMessage }, noteRetry: null };
    for (const panel of [text(<DispatchedDrawer {...props} />), text(<DispatchedPanelV4 {...props} />)]) { assert.ok(panel.includes(says), lineMessage); assert.ok(!panel.includes("系統不會代你寄出連結。")); }
  }
  assert.match(text(<DispatchPanelV4 {...common} params={{}} panel={{ state: "forbidden" }} vendors={null} />), /你沒有查看此頁的權限.*此頁僅限管理員和經理查看。/);
  assert.match(text(<ProgressPanelV4 {...common} params={{ panel: "progress", ticket: id(1) }} panel={{ state: "unavailable" }} />), /資料載入失敗.*panel=progress/);
  // On the repair's own page 再試一次 opens the same panel there, not the list.
  assert.match(text(<ProgressPanelV4 {...common} params={{}} retryHref="/m/tickets/r?sheet=progress" panel={{ state: "unavailable" }} />), /資料載入失敗.*\/m\/tickets\/r\?sheet=progress/);
});

test("route: 4.0 only with the switch on; the turns are read only then, only for who can dispatch, and never cost the list", async () => {
  const file = "src/components/v3/m/tickets/ops-page.tsx", source = ts.transpileModule(readFileSync(file, "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React, esModuleInterop: true } }).outputText;
  const real = createRequire(`${process.cwd()}/${file}`), calls: string[] = [];
  const draw = async (v4: boolean, manages: boolean, read: () => Promise<TodayRepairs>, denied = false) => {
    calls.length = 0;
    const stubs: Record<string, object> = {
      "next/headers": { headers: async () => new Headers() }, "../../../../server/b057-actions": { actionOpsDispatch: noop, actionOpsDispatchNote: noop, actionOpsProgress: noop },
      "../../../../server/errors": { FlowError: class extends Error { key = "errors.forbidden"; }, logServerError: (name: string) => { calls.push(name); } }, "../../../../server/vendor-repair": { loadVendorDispatch: async () => null },
      "../../../../server/brand-v4": { pageBrandV4: async () => v4 }, "../../../../server/b3-today-repairs": { todayRepairRows: () => { calls.push("turns"); return read(); } },
      "./ops": { DispatchDrawer, DispatchedDrawer, ProgressDrawer, RepairsForbidden, RepairsView, repairsHref: () => "/m/tickets" },
      "../../../v4/staff-repairs": { DispatchPanelV4, DispatchedPanelV4, ProgressPanelV4, StaffRepairsForbiddenV4, StaffRepairsV4 },
    };
    const errors = stubs["../../../../server/errors"] as { FlowError: new () => Error };
    stubs["../../../../server/b057-repairs"] = { canManageRepairs: () => manages, brandRepairPanel: async () => ready(), brandRepairList: async () => { calls.push("list"); if (denied) throw new errors.FlowError(); return data([row(1, "冷氣不冷", "open", "dispatch")], { canDispatch: manages }); } };
    const compiled = { exports: {} as { RepairsV3Page: (props: object) => Promise<React.ReactNode> } };
    new Function("require", "exports", "module", source)((name: string) => stubs[name] ?? real(name), compiled.exports, compiled);
    return text(await compiled.exports.RepairsV3Page({ session: { orgId: "o", locale: "zh-TW", role: "manager" }, params: {} }));
  };
  const known = async () => turns([turn(1, "manager", "dispatch", { dayNumber: 5 })]);
  const off = await draw(false, true, known); assert.match(off, /v3-ops/); assert.doesNotMatch(off, /b4/); assert.deepEqual(calls, ["list"]);
  assert.match(await draw(true, true, known), /staff-repairs-v4.*待派工，第 5 天/); assert.deepEqual(calls.sort(), ["list", "turns"]);
  assert.match(await draw(true, true, async () => { throw new Error("down"); }), /冷氣不冷/); assert.deepEqual(calls.sort(), ["b057_repair_turns", "list", "turns"]);
  assert.match(await draw(true, false, known), /冷氣不冷/); assert.deepEqual(calls, ["list"]);
  assert.match(await draw(true, true, known, true), /staff-repairs-v4.*你沒有查看此頁的權限/);
});

test("right after sending with vendor_link: until the sharing is confirmed no link, only the sentence and the step to it", async () => {
  const file = "src/components/v3/m/tickets/ops-page.tsx", source = ts.transpileModule(readFileSync(file, "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React, esModuleInterop: true } }).outputText;
  const real = createRequire(`${process.cwd()}/${file}`), link = "https://example.com/v/x", says = "尚未把連結傳給廠商。請先確認分享內容。";
  const draw = async (v4: boolean, job: object, note?: string) => {
    const stubs: Record<string, object> = {
      "next/headers": { headers: async () => new Headers() }, "../../../../server/b057-actions": { actionOpsDispatch: noop, actionOpsDispatchNote: noop, actionOpsProgress: noop },
      "../../../../server/errors": { FlowError: class extends Error {}, logServerError: noop }, "../../../../server/brand-v4": { pageBrandV4: async () => v4 },
      "../../../../server/vendor-repair": { loadVendorDispatch: async () => ({ job: { vendorName: "示範水電", linkOpen: true, link, ...job }, vendors: [] }) },
      "../../../../server/b3-today-repairs": { todayRepairRows: async () => turns([]) },
      "../../../../server/b057-repairs": { canManageRepairs: () => true, brandRepairPanel: async () => ready(), brandRepairList: async () => data([row(1, "冷氣不冷", "assigned", "progress")], { canDispatch: true }) },
      "./ops": { DispatchDrawer, DispatchedDrawer, ProgressDrawer, RepairsForbidden, RepairsView, repairsHref: () => "/m/tickets" },
      "../../../v4/staff-repairs": { DispatchPanelV4, DispatchedPanelV4, ProgressPanelV4, StaffRepairsForbiddenV4, StaffRepairsV4 },
    };
    const compiled = { exports: {} as { RepairsV3Page: (props: object) => Promise<React.ReactNode> } };
    new Function("require", "exports", "module", source)((name: string) => stubs[name] ?? real(name), compiled.exports, compiled);
    return text(await compiled.exports.RepairsV3Page({ session: { orgId: "o", locale: "zh-TW", role: "manager" }, params: { panel: "dispatched", ticket: id(1), note } }));
  };
  for (const v4 of [false, true]) {
    const at = v4 ? "4.0" : "3.0", waits = await draw(v4, { sharing: { approved: false, photos: [] } });
    assert.ok(waits.includes("已派給示範水電") && waits.includes(says), at);
    assert.ok(!waits.includes(link) && !waits.includes("分享連結") && !waits.includes("複製連結") && !waits.includes("系統不會代你寄出連結。"), `${at}: nothing to copy or share`);
    assert.ok(waits.includes(v4 ? `/m/tickets/${id(1)}?sheet=sharing` : `/m/tickets/${id(1)}#vendor-shared-description`) && waits.includes("確認分享內容"), `${at}: the step`);
    assert.ok(!waits.includes("ops-note-retry"), at);
    // A 備註 that was not saved is offered again here too, for this repair.
    const failed = await draw(v4, { sharing: { approved: false, photos: [] } }, "failed");
    assert.ok(failed.includes(says) && failed.includes("ops-note-retry") && failed.includes("儲存未完成，請再試一次。"), `${at}: the note`);
    assert.match(failed, /name="note"[^>]*required|required[^>]*name="note"/); assert.ok(failed.includes(`name="ticketId" value="${id(1)}"`), at);
    // Confirmed, and with vendor_link off (no sharing at all): the link, as before.
    for (const job of [{ sharing: { approved: true, photos: [] } }, {}]) {
      const open = await draw(v4, job);
      assert.ok(open.includes(link) && open.includes("複製連結") && open.includes("系統不會代你寄出連結。") && !open.includes(says), at);
    }
    // No open link: the sentence about the vendor who can't be reached stays the only one.
    const cut = await draw(v4, { unreachable: true, sharing: { approved: false, photos: [] } });
    assert.ok(!cut.includes(says) && !cut.includes(link) && cut.includes("請直接聯絡"), at);
  }
});
