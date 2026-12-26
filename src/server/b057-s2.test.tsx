import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { checkProgress, progressOptions, progressValue, repairBucket, targetStatus, TICKET_STATUSES, type ProgressFacts, type TicketStatus } from "./b057-repair-rules";
import { RepairsForbidden, RepairsLoading, RepairsView, DispatchDrawer, DispatchedDrawer, ProgressDrawer, repairAction } from "../components/v3/m/tickets/ops";
import type { RepairListResult, RepairPanel } from "./b057-repairs";
import { REPAIR_LIST_SQL, REPAIR_TICKET_SQL, brandRepairList, brandRepairPanel } from "./b057-repairs";
import type { Client } from "pg";
import type { tx } from "./db";
import type { Session } from "./types";

// B-057 S2 (MGT-116-AC1…AC8, MGT-112-AC1…AC8; Round 10 batch 4 Q58–Q60, Q62; design note D1/D4/D6/D7 = A). Synthetic.
const requireHere = createRequire(import.meta.url);
const read = (p: string) => readFileSync(p, "utf8");
const BASE = "95d23cc9";
const baseline = (p: string) => execFileSync("git", ["show", `${BASE}:${p}`], { encoding: "utf8" });
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const anchors = (html: string) => [...html.matchAll(/<a [^>]*href="([^"]+)"[^>]*>(.*?)<\/a>/g)].map(m => [m[1].replace(/&amp;/g, "&"), m[2]]);
const solid = (html: string) => (html.match(/class="btn pri"/g) ?? []).length;

// ---- D4 guard ----
test("D4 guard G1–G4 over every status × target; options are exactly the accepted targets; on_hold is never rewritten", () => {
  const targets = ["open", "assigned", "in_progress", "done"] as const;
  for (const status of TICKET_STATUSES) for (const hasAssignee of [false, true]) for (const vendorJob of [false, true]) {
    const facts: ProgressFacts = { status, hasAssignee, vendorJob };
    const accepted = targets.filter(target => checkProgress(facts, target).ok);
    assert.deepEqual(progressOptions(facts), accepted);
    for (const target of targets) {
      const r = checkProgress(facts, target);
      const handler = hasAssignee || vendorJob;
      if (["closed", "cancelled", "resolved"].includes(status)) { assert.deepEqual(r, { ok: false, reason: "terminal" }, `${status}`); continue; }
      if (progressValue(status) === target) { assert.deepEqual(r, { ok: true, write: null }, `${status}→${target} no-op`); continue; }
      if (target === "done" && vendorJob) assert.deepEqual(r, { ok: false, reason: "vendor_owns_completion" });
      else if ((target === "assigned" || target === "in_progress") && !handler) assert.deepEqual(r, { ok: false, reason: "no_handler" });
      else if (target === "open" && handler) assert.deepEqual(r, { ok: false, reason: "has_handler" });
      else assert.deepEqual(r, { ok: true, write: targetStatus(target) });
    }
  }
  assert.deepEqual(checkProgress({ status: "on_hold", hasAssignee: true, vendorJob: false }, "in_progress"), { ok: true, write: null });
  assert.equal(targetStatus("done"), "closed", "D4: 已完成 writes closed");
  assert.deepEqual(checkProgress({ status: "open", hasAssignee: false, vendorJob: false }, "closed"), { ok: false, reason: "unknown_target" });
  const buckets = Object.fromEntries(TICKET_STATUSES.map(s => [s, repairBucket(s as TicketStatus)]));
  assert.deepEqual(buckets, { open: "dispatch", triaged: "dispatch", assigned: "progress", in_progress: "progress", on_hold: "progress", resolved: "done", closed: "done", cancelled: "cancelled" });
});

// ---- List ----
const row = (n: number, status: TicketStatus, handler: string | null = null) => ({ id: id(n), number: String(n), title: `Synthetic ${n}`, place: "Unit 3F", status, bucket: repairBucket(status), handler });
const list = (rows: ReturnType<typeof row>[], extra: Partial<Extract<RepairListResult, { state: "ready" }>> = {}): RepairListResult =>
  ({ state: "ready", filter: "default", open: 2, cancelled: 1, rows, notice: false, canDispatch: true, canCreate: true, ...extra });
test("S2 list: lead 「{n} 件報修尚未結案。」, one chip and one outline action per row; rows open the drawer without a page jump", () => {
  const rows = [row(1, "open"), row(2, "in_progress", "Synthetic tech"), row(3, "closed")];
  const html = renderToStaticMarkup(<RepairsView data={list(rows)} locale="zh-TW" params={{}} />);
  for (const text of ["2 件報修尚未結案。", "待派工", "處理中", "已完成", "派工", "更新進度", "查看", "Unit 3F・Synthetic tech", "已取消"]) assert.ok(html.includes(text), text);
  assert.equal(solid(html), 0, "no solid button in rows");
  assert.ok(anchors(html).some(([href, label]) => href === `/m/tickets?panel=dispatch&ticket=${id(1)}` && label === "派工"));
  assert.ok(anchors(html).some(([href, label]) => href === `/m/tickets?panel=progress&ticket=${id(2)}` && label === "更新進度"));
  assert.ok(anchors(html).some(([href, label]) => href === `/m/tickets?panel=progress&ticket=${id(3)}` && label === "查看"));
  assert.ok(anchors(html).some(([href, label]) => href === "/m/tickets?filter=cancelled" && label === "已取消"));
  assert.ok(!html.includes("維修人員只會看到分派給自己單位的工單。"));
  // maintenance: no 派工, the notice only when maint_unit_assign is ON
  assert.deepEqual(repairAction({ bucket: "dispatch" }, false, "zh-TW"), { label: "查看", panel: "progress" });
  const mnt = renderToStaticMarkup(<RepairsView data={list(rows, { canDispatch: false, notice: true })} locale="zh-TW" params={{}} />);
  assert.ok(mnt.includes("維修人員只會看到分派給自己單位的工單。")); assert.ok(!anchors(mnt).some(([, label]) => label === "派工"));
  const cancelled = renderToStaticMarkup(<RepairsView data={list([row(4, "cancelled")], { filter: "cancelled" })} locale="zh-TW" params={{ filter: "cancelled" }} />);
  assert.match(cancelled, /aria-current="page"[^>]*>已取消|已取消<\/a>/); assert.ok(anchors(cancelled).some(([href, label]) => href === "/m/tickets" && label === "已取消"));
});
test("S2 MGT-116-AC7: TIX empty with one primary, skeleton, error in place, P-ACC 403 with the Q60 hint and no button", () => {
  const empty = renderToStaticMarkup(<RepairsView data={list([], { open: 0, cancelled: 0 })} locale="zh-TW" params={{}} />);
  for (const text of ["沒有未結案的報修", "租客送出報修後會出現在這裡，你也可以幫租客新增。", "幫租客新增報修", "0 件報修尚未結案。"]) assert.ok(empty.includes(text), text);
  // 幫租客新增報修 links to the existing full-page create form; there is no create drawer.
  assert.ok(anchors(empty).some(([href, label]) => href === "/m/tickets?new=1#new-ticket" && label === "幫租客新增報修"));
  assert.ok(!anchors(empty).some(([href]) => href.includes("panel=new")));
  assert.equal(solid(empty), 1); assert.ok(empty.includes("<svg"));
  const noCreate = renderToStaticMarkup(<RepairsView data={list([], { canCreate: false })} locale="zh-TW" params={{}} />);
  assert.equal(solid(noCreate), 0);
  assert.doesNotMatch(renderToStaticMarkup(<RepairsLoading locale="zh-TW" />).replace(/<[^>]+>/g, ""), /\d|NT\$/);
  const failed = renderToStaticMarkup(<RepairsView data={{ state: "unavailable" }} locale="zh-TW" params={{ filter: "cancelled" }} />);
  assert.ok(failed.includes("資料載入失敗")); assert.ok(anchors(failed).some(([href, label]) => href === "/m/tickets?filter=cancelled" && label === "再試一次"));
  const forbidden = renderToStaticMarkup(<RepairsForbidden locale="zh-TW" />);
  for (const text of ["你沒有查看此頁的權限", "此頁僅限管理員、經理和維修人員查看。"]) assert.ok(forbidden.includes(text), text);
  assert.doesNotMatch(forbidden, /<a |<button/);
});

// Spec-Change: 07-brand/brand-3.0-1113/screens.md § Round 23 (R23-*).
test("B-125 R23-REPAIR-MNT-EMPTY / MGT-116-AC7, MGT-118-AC3: maintenance empty copy has no button", () => {
  // The reader admits only admin, manager and maintenance; only maintenance cannot dispatch.
  for (const notice of [true, false]) for (const filter of ["default", "cancelled"] as const) {
    const html = renderToStaticMarkup(<RepairsView data={list([], { open: 0, cancelled: 0, canDispatch: false, notice, filter })} locale="zh-TW" params={{ filter }} />);
    assert.ok(html.includes("尚無分派給你的工單。"));
    assert.ok(html.includes("管理員將單位分派給你之後，該單位的報修會出現在此處。"));
    assert.doesNotMatch(html, /<a |<button|幫租客新增報修/);
  }
  const populated = renderToStaticMarkup(<RepairsView data={list([row(1, "in_progress")], { canDispatch: false, notice: true })} locale="zh-TW" params={{}} />);
  assert.ok(!populated.includes("尚無分派給你的工單。"));
  const filtered = renderToStaticMarkup(<RepairsView data={list([], { open: 2, cancelled: 0, canDispatch: false, filter: "cancelled" })} locale="zh-TW" params={{ filter: "cancelled" }} />);
  assert.ok(!filtered.includes("尚無分派給你的工單。"), "an empty filter is not an unassigned maintenance member");
});

// ---- Drawers ----
const noop = async () => {};
const panel = (extra: Partial<Extract<RepairPanel, { state: "ready" }>> = {}): RepairPanel => ({ state: "ready", kind: "progress",
  ticket: { id: id(9), number: "9", title: "Synthetic leak", place: "Unit 2", status: "in_progress" }, handler: "Synthetic tech", value: "in_progress",
  options: ["assigned", "in_progress", "done"], canReassign: true, memberId: id(20), members: [{ id: id(20), name: "Synthetic tech" }, { id: id(21), name: "Synthetic B" }],
  dispatchable: false, ...extra });
test("S2 fix-dispatch + R10-DISPATCH-VEN (D1/D6 = A): 指定處理, 內部維修／廠商, 聯絡時段 1–160, 備註 選填, solid 確認派工; no 約定完工日", () => {
  const p = panel({ kind: "dispatch", ticket: { id: id(9), number: "9", title: "Synthetic leak", place: "Unit 2", status: "open" }, value: "open", options: ["open"], canReassign: false, memberId: null, dispatchable: true });
  const html = renderToStaticMarkup(<DispatchDrawer panel={p} locale="zh-TW" params={{}} closeHref="/m/tickets" vendors={[{ id: id(30), name: "Synthetic vendor" }]} action={noop} />);
  for (const text of ["派工", "報修", "指定處理", "內部維修", "廠商", "聯絡時段", "備註", "選填", "確認派工", "關閉", "Synthetic vendor", "Synthetic B"]) assert.ok(html.includes(text), text);
  assert.ok(!html.includes("約定完工日"), "D1 = A");
  assert.match(html, /<input type="text" required="" minLength="1" maxLength="160" name="contactWindow"\/>/);
  assert.match(html, /role="dialog"[^>]*aria-modal="true"/); assert.equal(solid(html), 1);
  const noVendor = renderToStaticMarkup(<DispatchDrawer panel={p} locale="zh-TW" params={{}} closeHref="/m/tickets" vendors={null} action={noop} />);
  assert.ok(!noVendor.includes("聯絡時段")); assert.match(noVendor, /name="handler" value="internal"/);
  const failed = renderToStaticMarkup(<DispatchDrawer panel={p} locale="zh-TW" params={{ failed: "1" }} closeHref="/m/tickets" vendors={null} action={noop} />);
  assert.ok(failed.includes("儲存未完成，請再試一次。"));
  const mnt = renderToStaticMarkup(<DispatchDrawer panel={{ state: "forbidden" }} locale="zh-TW" params={{}} closeHref="/m/tickets" vendors={null} action={noop} />);
  assert.ok(mnt.includes("你沒有查看此頁的權限")); assert.ok(mnt.includes("此頁僅限管理員和經理查看。")); assert.doesNotMatch(mnt, /<form/);
  const err = renderToStaticMarkup(<DispatchDrawer panel={{ state: "unavailable" }} locale="zh-TW" params={{ panel: "dispatch", ticket: id(9) }} closeHref="/m/tickets" vendors={null} action={noop} />);
  assert.ok(err.includes("資料載入失敗")); assert.ok(anchors(err).some(([href, label]) => href === `/m/tickets?panel=dispatch&ticket=${id(9)}` && label === "再試一次"));
});
test("S2 R10-DISPATCH-LINK: 「已派給{廠商}」, the 0-outbound line, the link read only and 複製連結", () => {
  const html = renderToStaticMarkup(<DispatchedDrawer locale="zh-TW" closeHref="/m/tickets" dispatched={{ vendor: "Synthetic vendor", link: "http://localhost/v/abc" }} />);
  // Spec-Change: MGT-116-AC7, R10-DISPATCH-LINK.
  for (const text of ["已派給Synthetic vendor", "系統不會代你寄出連結。請分享或複製後，自行傳給廠商。", "複製連結", "關閉"]) assert.ok(html.includes(text), text);
  assert.doesNotMatch(html, />分享連結</);
  assert.match(html, /class="btn pri" data-testid="ops-copy-link">複製連結</);
  assert.match(html, /readOnly=""|readonly=""/); assert.match(html, /value="http:\/\/localhost\/v\/abc"/);
});
test("MGT-184-AC8: a vendor who can't open the job: one sentence, no link and no button", () => {
  for (const [locale, title, says] of [["zh-TW", "已派給Synthetic vendor", "Synthetic vendor目前無法用連結查看本案，也不會收到通知，請直接聯絡。"],
    ["en", "Assigned to Synthetic vendor", "Synthetic vendor can&#x27;t open this work order with a link right now and won&#x27;t be notified. Please contact them directly."]] as const) {
    const html = renderToStaticMarkup(<DispatchedDrawer locale={locale} closeHref="/m/tickets" dispatched={{ vendor: "Synthetic vendor", link: null }} />);
    assert.ok(html.includes(title) && html.includes(`<p data-testid="ops-vendor-unreachable">${says}</p>`), html);
    assert.doesNotMatch(html, /ops-copy-link|<input|系統不會代你寄出|does not send the link/);
    const open = renderToStaticMarkup(<DispatchedDrawer locale={locale} closeHref="/m/tickets" dispatched={{ vendor: "Synthetic vendor", link: "http://localhost/v/abc" }} />);
    assert.ok(open.includes(title) && open.includes("ops-copy-link") && !open.includes(says));
  }
});
test("MGT-116-AC7: share only on tap, URL only; cancellation and denied copy keep a manual path", async () => {
  const link = "https://example.test/v/synthetic";
  const shares: ShareData[] = [];
  let supported = true, selected = false;
  const device = {
    canShare(data: ShareData) { assert.deepEqual(data, { url: link }); return supported; },
    async share(data: ShareData) { shares.push(data); throw new DOMException("Cancelled", "AbortError"); },
    clipboard: { async writeText(value: string) { assert.equal(value, link); throw new Error("denied"); } },
  };
  const values: unknown[] = [];
  let index = 0;
  const hooks = { ...React, useEffect: (run: () => void) => run(),
    useRef: (initial: unknown) => ({ current: initial === null ? { focus() {}, select() { selected = true; } } : initial }),
    useState: (initial: unknown) => {
      const key = index++;
      return [values[key] ?? initial, (value: unknown) => { values[key] = value; }];
    } };
  const source = 'const navigator = require("device");\n' + read("src/components/v3/m/ops-drawer.tsx");
  const { DispatchLink } = compile(source, { react: hooks, "./list-focus": {}, device }) as typeof import("../components/v3/m/ops-drawer");
  function draw() {
    index = 0;
    return DispatchLink({ link, shareLabel: "Share", copyLabel: "Copy", copied: "Done", failed: "Manual" });
  }
  draw();
  const active = draw();
  assert.match(renderToStaticMarkup(active), /class="btn pri">Share<.*class="btn" data-testid="ops-copy-link">Copy</);
  assert.equal(shares.length, 0);
  const footer = React.Children.toArray(active.props.children).at(-1) as React.ReactElement<{ children: React.ReactNode }>;
  const [share, copy] = React.Children.toArray(footer.props.children) as React.ReactElement<{ onClick(): Promise<void> }>[];
  await share.props.onClick();
  assert.deepEqual(shares, [{ url: link }]);
  assert.doesNotMatch(renderToStaticMarkup(draw()), /Manual|Done/);
  await copy.props.onClick();
  assert.ok(selected);
  assert.match(renderToStaticMarkup(draw()), /role="alert">Manual</);
  supported = false;
  draw();
  assert.doesNotMatch(renderToStaticMarkup(draw()), />Share</);
});
test("S2 fix-progress + R10-PROGRESS-REASSIGN: 目前處理人, 指定處理 for admin / manager only, the guarded options, 儲存進度", () => {
  const html = renderToStaticMarkup(<ProgressDrawer panel={panel()} locale="zh-TW" params={{}} closeHref="/m/tickets" action={noop} />);
  for (const text of ["維修進度", "目前處理人", "Synthetic tech", "指定處理", "單張工單仍可再指定處理人", "進度", "已派工", "處理中", "已完成", "儲存進度"]) assert.ok(html.includes(text), text);
  assert.ok(!/<option value="open"/.test(html), "only the guarded options");
  const mnt = renderToStaticMarkup(<ProgressDrawer panel={panel({ canReassign: false, members: [] })} locale="zh-TW" params={{}} closeHref="/m/tickets" action={noop} />);
  assert.ok(!mnt.includes("指定處理")); assert.ok(mnt.includes("目前處理人"));
  const closed = renderToStaticMarkup(<ProgressDrawer panel={panel({ value: "done", options: [], canReassign: false })} locale="zh-TW" params={{}} closeHref="/m/tickets" action={noop} />);
  assert.doesNotMatch(closed, /<form/); assert.ok(closed.includes("已完成"));
});

// ---- 0 outbound and writer shape ----
test("S2 D6/D7: no send path, no TWILIO, internal notes, the legacy updateTicket untouched", () => {
  const files = ["src/server/b057-repairs.ts", "src/server/b057-actions.ts", "src/server/b057-repair-rules.ts", "src/components/v3/m/tickets/ops.tsx", "src/components/v3/m/tickets/ops-page.tsx", "src/components/v3/m/ops-drawer.tsx"];
  for (const file of files) assert.doesNotMatch(read(file), /TWILIO|sendSms|sendEmail|queueDemoNotice|line_push|pushMessage|notification_outbox/i, file);
  const repairs = read("src/server/b057-repairs.ts");
  assert.match(repairs, /INSERT INTO ticket_comments \(org_id, ticket_id, author_user_id, body, is_internal\) VALUES \(\$1,\$2,\$3,\$4,true\)/);
  assert.match(repairs, /FOR UPDATE/);
  const domain = read("src/server/domain.ts"), baseDomain = baseline("src/server/domain.ts");
  const slice = (s: string) => s.slice(s.indexOf("export async function updateTicket"), s.indexOf("export async function postMessage"));
  // Spec-Change: MGT-134 offboarding requires the same transaction fence and
  // active-member recheck in the legacy writer; all other legacy logic stays byte-identical.
  const assignmentFence = `    if (patch.assigneeMemberId) {
      await lockRepairAssignment(client, session.orgId, patch.assigneeMemberId);
      const member = await maybe<{ id: string }>(client, "SELECT id::text FROM org_members WHERE org_id=$1 AND id=$2 AND status='active'", [session.orgId, patch.assigneeMemberId]);
      if (!member) throw new FlowError("errors.notFound");
    }
`;
  assert.ok(slice(domain).includes(assignmentFence));
  assert.equal(slice(domain).replace(assignmentFence, ""), slice(baseDomain), "D4 = A: only MGT-134 assignment fence added");
});

// ---- Page: flag OFF parity ----
function compile(source: string, mocks: Record<string, unknown>) {
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;
  const exports: Record<string, unknown> = {};
  new Function("require", "exports", code)((name: string) => {
    if (name === "next/link") name = "@/components/link"; // Historical source uses the original module.
    if (name in mocks) return mocks[name];
    if (["react", "react/jsx-runtime"].includes(name)) return requireHere(name);
    throw new Error(`Unmocked dependency: ${name}`);
  }, exports);
  return exports;
}
const session: Session = { userId: id(1), sessionId: id(2), orgId: id(3), liveOrgId: id(3), environment: "live", kind: "staff", role: "manager",
  locale: "zh-TW", calendar: "gregorian", leaseId: null, name: "Synthetic", email: "" };
test("/m/tickets v2 flag OFF matches the base page; v3 uses the assigned contact in both list paths", async () => {
  const run = async (source: string, brandV3: boolean, ops: boolean, assigned: string | null, query: Record<string, string> = {}) => {
    const trace: string[] = [];
    const Stub = (name: string) => { const C = (props: { children?: React.ReactNode }) => <div data-stub={name}>{props.children}</div>; C.displayName = name; return C; };
    const page = compile(source, {
      "@/components/management-empty-state": { ManagementEmptyState: Stub("es") },
      "@/server/consent-gate": { requireCurrentConsent: async () => { trace.push("consent"); } },
      "@/components/link": { __esModule: true, default: ({ href, children }: { href: string; children: React.ReactNode }) => <a href={href}>{children}</a> },
      "@/i18n": { makeT: () => (key: string) => key },
      "@/components/ui": { ErrorBanner: () => null, PageHeader: ({ title }: { title: string }) => <h1>{title}</h1>, statusClass: (s: string) => s, statusKey: (s: string) => s },
      "@/lib/repair-labels": { REPAIR_CATS: ["plumbing"], REPAIR_CAT_KEY: { plumbing: "cat" } },
      "@/server/actions": { actionTicket: "/ticket", actionUpdateTicket: "/update" },
      "@/server/format": { moneyLabel: () => "money" },
      "@/server/perms": { can: () => true },
      "@/server/repair-rules": { isUuid: () => false },
      "@/server/queries": { listLeases: async () => { trace.push("leases"); return []; }, listTicketProperties: async () => { trace.push("props"); return []; },
        listTicketFilters: async () => { trace.push("filters"); return { units: [], rooms: [] }; },
        listTickets: async (_session: Session, _filters: unknown, useAssignedVendor = false) => {
          trace.push("tickets");
          return [{ id: id(5), number: "5", title: "T", status: "open", category: "plumbing", place: "P",
            vendor_name: useAssignedVendor ? assigned : "Stale ticket name", scheduled_on: null, final_cost: null, currency: null }];
        } },
      "@/server/sandbox-data": { displaySampleName: (v: string) => v },
      "@/server/session": { getSession: async () => { trace.push("session"); return session; } },
      "@/server/brand-v3": { brandV3EnabledForOrg: async () => { trace.push("brand"); return brandV3; } },
      "@/server/b057-daily-ops-flags": { dailyOpsPanelEnabledForOrg: async () => { trace.push("flag"); return ops; } },
      "@/components/v3/m/tickets/ops-page": { RepairsV3Page: () => { trace.push("v3"); return <div data-v3 />; } },
      "@/components/v3/m/tickets/ops": { RepairsLoading: () => <div data-loading /> },
      // MGT-205: with tenant_visit OFF the form is the one above; its ON path is in staff-visit-answer.test.tsx.
      "@/components/v3/m/tickets/new-repair-form": { StaffRepairForm: () => assert.fail("tenant_visit is OFF") },
      // Brand 4.0's page is in brand-v4-repair-new.test.tsx.
      "@/server/brand-v4": { pageBrandV4: async () => false }, "@/components/v4/staff-repair-new": {},
      "@/server/staff-visit-actions": { actionStaffRepair: "/staff-repair" },
      "@/server/staff-visit-answer": { staffAnswerFormOn: async () => false, leaseTenants: async () => assert.fail("tenant_visit is OFF") },
    }).default as (p: unknown) => Promise<React.ReactElement>;
    return { html: renderToStaticMarkup(await page({ searchParams: Promise.resolve(query) })), trace };
  };
  const source = read("src/app/m/tickets/page.tsx");
  const base = await run(baseline("src/app/m/tickets/page.tsx"), false, false, null);
  const off = await run(source, false, false, "Assigned contact");
  assert.equal(off.html, base.html);
  assert.match(off.html, /P · cat · Stale ticket name/);
  assert.deepEqual(off.trace, ["consent", "session", "brand", ...base.trace.slice(2)]);
  const on = await run(source, true, true, null);
  assert.deepEqual(on.trace, ["consent", "session", "brand", "flag", "v3"]);
  assert.match(on.html, /ops-list\.css/); assert.match(on.html, /ops-drawer\.css/);
  for (const [ops, query] of [[false, {}], [true, { new: "1" }]] as const) {
    for (const assigned of ["Assigned contact", null]) {
      const fallback = await run(source, true, ops, assigned, query);
      assert.equal(fallback.html, base.html.replace("Stale ticket name", assigned ?? "—"));
      assert.match(fallback.html, /id="new-ticket"/);
      assert.deepEqual(fallback.trace, ["consent", "session", "brand", "flag", ...base.trace.slice(2)]);
    }
  }
});

test("MGT-116: v3 ops list and progress drawer use the assigned contact even when a job has stale text", async () => {
  for (const sql of [REPAIR_LIST_SQL, REPAIR_TICKET_SQL]) {
    assert.match(sql, /vc\.display_name[^\n]* AS handler/);
    assert.match(sql, /LEFT JOIN contacts vc ON vc\.org_id = t\.org_id AND vc\.id = t\.assigned_vendor_contact_id/);
    assert.doesNotMatch(sql, /\bvendor_name\b/);
  }
  for (const handler of ["Assigned contact", null]) {
    const transaction: typeof tx = async (_user, fn) => fn({ query: async (sql: string) => ({
      rows: sql === REPAIR_LIST_SQL || sql === REPAIR_TICKET_SQL
        ? [{ ...row(9, "assigned", handler), memberId: null, vendorJob: true, vendor_name: "Stale job name" }]
        : [],
    }) } as unknown as Client);
    const data = await brandRepairList(session, {}, { transaction, approvalPolicy: async () => ({ estimates: false, approvals: false }) });
    const progress = await brandRepairPanel(session, id(9), "progress", { transaction, estimate: async () => false });
    const page = renderToStaticMarkup(<RepairsView data={data} locale="zh-TW" params={{}} />);
    const drawer = renderToStaticMarkup(<ProgressDrawer panel={progress} locale="zh-TW" params={{}} closeHref="/m/tickets" action={noop} />);
    assert.doesNotMatch(page + drawer, /Stale job name/);
    assert.ok(page.includes(`Unit 3F・${handler ?? "—"}`));
    assert.ok(drawer.includes(`data-testid="ops-handler">${handler ?? "—"}</dd>`));
  }
});

// ---- Server actions: flag OFF → 404 before any input is read ----
test("S2 actions flag OFF: consent, session, flag, then notFound before any form field is read or written", async () => {
  for (const name of ["actionOpsDispatch", "actionOpsProgress", "actionOpsDispatchNote"] as const) for (const flag of [false, "throw"] as const) {
    const trace: string[] = [];
    const mod = compile(read("src/server/b057-actions.ts"), {
      "next/headers": { headers: async () => { trace.push("headers"); return new Map(); } },
      "next/navigation": { notFound: () => { trace.push("404"); throw Object.assign(new Error("NEXT_NOT_FOUND"), { digest: "NEXT_HTTP_ERROR_FALLBACK;404" }); },
        redirect: () => { trace.push("redirect"); throw Object.assign(new Error("NEXT_REDIRECT"), { digest: "NEXT_REDIRECT" }); } },
      "./consent-gate": { requireCurrentConsent: async () => { trace.push("consent"); } },
      "./b057-daily-ops-flags": { dailyOpsPanelEnabledForOrg: async () => { trace.push("flag"); return flag === "throw" ? false : flag; } },
      "./b057-repairs": { canManageRepairs: () => assert.fail("no admission"), opsInternalNote: () => assert.fail("no write"), opsRepairWrite: () => assert.fail("no write") },
      "./b017-custom-role-governance": { guardEffectiveSession: async () => assert.fail("no guard") },
      "./errors": { logServerError: () => { trace.push("log"); } },
      "./repair-rules": { isUuid: () => true },
      "./session": { getSession: async () => { trace.push("session"); return session; } },
      "./vendor-repair": { dispatchVendor: () => assert.fail("no dispatch") },
    });
    const form = new Proxy({}, { get: () => () => assert.fail("form read") }) as unknown as FormData;
    await assert.rejects((mod[name] as (f: FormData) => Promise<void>)(form), /NEXT_NOT_FOUND/);
    assert.deepEqual(trace, ["consent", "session", "flag", "404"], `${name} ${flag}`);
  }
});

test("Codex S2 r1 G5 rule: 處理中 / 已完成 are refused and never offered while the estimate is pending; other moves unaffected", () => {
  const facts = { status: "assigned" as const, hasAssignee: false, vendorJob: true, estimatePending: true };
  assert.deepEqual(progressOptions(facts), ["assigned"]);
  assert.deepEqual(checkProgress(facts, "in_progress"), { ok: false, reason: "estimate_pending" });
  assert.deepEqual(checkProgress({ ...facts, vendorJob: false, hasAssignee: true }, "done"), { ok: false, reason: "estimate_pending" });
  assert.deepEqual(checkProgress({ status: "in_progress", hasAssignee: true, vendorJob: false, estimatePending: true }, "in_progress"), { ok: true, write: null }, "staying is a no-op");
  assert.deepEqual(progressOptions({ status: "assigned", hasAssignee: false, vendorJob: true }), ["assigned", "in_progress"], "Codex repro without approval facts");
  // The writer and the readers never treat link expiry as the end of a vendor job (G2).
  assert.doesNotMatch(read("src/server/b057-repairs.ts"), /expires_at > now\(\)/);
});

test("Codex S2 r1: a committed vendor dispatch whose 備註 fails reports it, and the note can be saved again without a second dispatch", async () => {
  const trace: string[] = [];
  let noteOk = false;
  const mod = compile(read("src/server/b057-actions.ts"), {
    "next/headers": { headers: async () => new Map([["host", "localhost:3000"]]) },
    "next/navigation": { notFound: () => { throw new Error("404"); }, redirect: (url: string) => { trace.push(`redirect:${url}`); throw Object.assign(new Error("NEXT_REDIRECT"), { digest: "NEXT_REDIRECT" }); } },
    "./consent-gate": { requireCurrentConsent: async () => {} },
    "./b057-daily-ops-flags": { dailyOpsPanelEnabledForOrg: async () => true },
    "./b057-repairs": { canManageRepairs: () => true, opsRepairWrite: () => assert.fail("internal path"),
      opsInternalNote: async (_s: Session, _t: string, note: string) => { trace.push(`note:${note}`); if (!noteOk) throw new Error("synthetic"); } },
    "./b017-custom-role-governance": { guardEffectiveSession: async (s: Session) => s },
    "./errors": { logServerError: () => { trace.push("log"); } },
    "./repair-rules": { isUuid: () => true },
    "./session": { getSession: async () => session },
    "./vendor-repair": { dispatchVendor: async () => { trace.push("dispatch"); return { jobId: "j", url: "u" }; } },
  });
  const form = (entries: Record<string, string>) => ({ get: (k: string) => entries[k] ?? null }) as unknown as FormData;
  await assert.rejects((mod.actionOpsDispatch as (f: FormData) => Promise<void>)(form({ ticketId: id(9), handler: "vendor", vendorId: id(30), contactWindow: "Mon", note: "gate 1234" })), /NEXT_REDIRECT/);
  assert.deepEqual(trace, ["dispatch", "note:gate 1234", "log", `redirect:/m/tickets?panel=dispatched&ticket=${id(9)}&note=failed`]);
  trace.length = 0; noteOk = true;
  await assert.rejects((mod.actionOpsDispatchNote as (f: FormData) => Promise<void>)(form({ ticketId: id(9), note: "gate 1234" })), /NEXT_REDIRECT/);
  assert.deepEqual(trace, ["note:gate 1234", `redirect:/m/tickets?panel=dispatched&ticket=${id(9)}`], "no second dispatch");
  const html = renderToStaticMarkup(<DispatchedDrawer locale="zh-TW" closeHref="/m/tickets" dispatched={{ vendor: "V", link: "http://localhost/v/abc" }}
    noteRetry={{ ticketId: id(9), filter: "", action: async () => {} }} />);
  for (const text of ["儲存未完成，請再試一次。", "備註", "再試一次", "複製連結"]) assert.ok(html.includes(text), text);
  assert.match(html, /name="note"/);
});
