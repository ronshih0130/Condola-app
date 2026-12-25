import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { LEASE_GAP_COUNT_SQL, LEASE_GAP_IDS_SQL, LEASE_PARTIES_SQL, type LeasePanel } from "./b3-lease-panel";
import { LeasesView } from "../components/v3/m/leases/leases";
import { LeasePanelDrawer } from "../components/v3/m/leases/lease-panel";
import { nextLeaseGapRequestId } from "../components/v3/m/leases/lease-gap-request";
import type { LeasesResult } from "./b3-leases";
import type { Session } from "./types";
import { emptyActionAllowed, emptyPageAction } from "../lib/empty-cta";
import type { PermKey } from "./perms";

// B-057 S3 (MGT-113-AC1…AC7, MGT-112-AC1/AC3/AC4; Round 10 Q15/Q17/Q61; design note §5). Synthetic data only.
const requireHere = createRequire(import.meta.url);
const read = (p: string) => readFileSync(p, "utf8");
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const anchors = (html: string) => [...html.matchAll(/<a [^>]*href="([^"]+)"[^>]*>(.*?)<\/a>/g)].map(m => [m[1].replace(/&amp;/g, "&"), m[2]]);
const solid = (html: string) => (html.match(/class="btn pri"/g) ?? []).length;

test("Q15 §5: 待補資料 counts only contacts.email of tenant parties on active / pending leases; never phone, ID, address or a new field", () => {
  for (const sql of [LEASE_GAP_COUNT_SQL, LEASE_GAP_IDS_SQL]) {
    assert.match(sql, /gc\.email/); assert.match(sql, /l\.status IN \('active','pending_signature'\)/);
    assert.doesNotMatch(sql, /phone|id_number|address|emergency|緊急/i);
  }
  assert.doesNotMatch(LEASE_PARTIES_SQL, /phone|id_number|c\.email AS|address/i, "the panel never selects an email value");
  assert.match(LEASE_PARTIES_SQL, /IS NULL AS "missingEmail"/);
  const save = read("src/server/b3-lease-panel.ts");
  assert.match(save, /name: view\.name, email, phone: view\.phone \?\? ""/, "name and phone are passed back exactly as stored");
});

const list: Extract<LeasesResult, { state: "ready" }> = { state: "ready", q: "a", page: 2, total: 12, filteredCount: 60, lastPage: 2, hasNext: false, rows: [
  { id: id(1), tenant: "Synthetic A", place: "Unit 1", status: "active", endDate: "2027-01-01", endingSoon: false },
  { id: id(2), tenant: "Synthetic B", place: "Unit 2", status: "active", endDate: "2026-12-01", endingSoon: true },
] };
test("MGT-175 R3-LIST: summary, one status, no 查看 or 補資料 row buttons, drawer keeps tab and search; OFF unchanged", () => {
  const html = renderToStaticMarkup(<LeasesView data={{state:"mgt175",list:{state:"ready",accountant:false,phone:false,money:true,manage:true,clickable:true,canConfirm:false,month:"2026-12",rows:[
    {id:id(1),name:"Synthetic A",place:"Unit 1",turn:"mine",status:"gap",endDate:"2027-01-01"},
    {id:id(2),name:"Synthetic B",place:"Unit 2",turn:"rest",status:"active",endDate:"2027-12-01"},
  ]}}} locale="zh-TW" params={{q:"a",tab:"mine"}} ops />);
  // Spec-Change: MGT-175-AC3 replaces the gap lead.
  assert.ok(html.includes("有 2 份租約，1 份待你處理。"));
  // Spec-Change: MGT-175-AC1/AC3 — row link opens R3-PANEL, no old buttons.
  assert.ok(html.includes(`href="/m/leases?q=a&amp;tab=mine&amp;lease=${id(1)}"`));
  assert.doesNotMatch(html,/>查看<|>補資料</);
  // Spec-Change: MGT-175-AC1 one pill per projection.
  assert.equal((html.match(/data-testid="mgt175-status"/g)??[]).length,2);
  assert.ok(html.includes("待補資料")); assert.equal(solid(html),0);
  const off = renderToStaticMarkup(<LeasesView data={list} locale="zh-TW" params={{}} />);
  assert.ok(!off.includes("待補資料") && !off.includes("份還要補資料")); assert.ok(anchors(off).some(([href]) => href === `/m/leases/${id(1)}`));
});

const ready = (extra: Partial<Extract<LeasePanel, { state: "ready" }>> = {}): LeasePanel => ({ state: "ready", id: id(1), tenant: "Synthetic A",
  startDate: "2026-05-01", endDate: "2027-04-30", place: "Road 1 3F", counted: true,
  parties: [{ contactId: id(11), name: "Synthetic A", primary: true, missingEmail: true }],
  gaps: [{ contactId: id(11), name: "Synthetic A", primary: true, missingEmail: true }], canFill: true, ...extra });
const panel = (p: LeasePanel) => renderToStaticMarkup(<LeasePanelDrawer panel={p} locale="zh-TW" closeHref="/m/leases?q=a" retryHref={`/m/leases?q=a&lease=${id(1)}`} />);
// Spec-Change: hub tone-formal-r16.md § 第 16b 輪 (Ron 2026-11-30 「A 全部照建議改 (Recommended)」): pre-r16 3.0 strings, built pages too.
test("S3 R3-PANEL / R10-LEASE-GAP: title, rows, 還要補的資料 + hint, 租客 Email (name@example.com), solid 補此筆資料, 查看租約條件, 關閉", () => {
  const html = panel(ready());
  for (const text of ["租約．Synthetic A", "租客", "租期", "2026-05-01～2027-04-30", "單位", "Road 1 3F", "還要補的資料", "這些項目不影響日常作業", "租客 Email", "補此筆資料", "查看租約條件", "關閉"]) assert.ok(html.includes(text), text);
  assert.match(html, /placeholder="name@example.com"/); assert.match(html, /role="dialog"[^>]*aria-modal="true"/);
  assert.equal(solid(html), 1);
  assert.ok(anchors(html).some(([href, label]) => href === `/m/leases/${id(1)}` && label === "查看租約條件"));
  assert.ok(anchors(html).some(([href, label]) => href === "/m/leases?q=a" && label === "關閉"), "closing keeps the search (AC6)");
  for (const word of ["緊急聯絡人", "手機", "身分證"]) assert.ok(!html.includes(word), word);
});
test("S3 states: P-ACC read only (field names, no input or button), no gaps, forbidden and read error inside the drawer", () => {
  const acc = panel(ready({ canFill: false }));
  assert.ok(acc.includes("租客 Email")); assert.doesNotMatch(acc, /<input|<form|btn pri/);
  const done = panel(ready({ gaps: [], parties: [{ contactId: id(11), name: "Synthetic A", primary: true, missingEmail: false }] }));
  assert.ok(done.includes("沒有要補的資料。")); assert.equal(solid(done), 0);
  const two = panel(ready({ parties: [{ contactId: id(11), name: "Synthetic A", primary: true, missingEmail: true }, { contactId: id(12), name: "Synthetic B", primary: false, missingEmail: true }],
    gaps: [{ contactId: id(11), name: "Synthetic A", primary: true, missingEmail: true }, { contactId: id(12), name: "Synthetic B", primary: false, missingEmail: true }] }));
  assert.ok(two.includes("租客 Email・Synthetic B")); assert.ok(two.includes("Synthetic A、Synthetic B"));
  const forbidden = panel({ state: "forbidden" });
  for (const text of ["你沒有查看此頁的權限", "此頁僅限管理員和經理查看。"]) assert.ok(forbidden.includes(text));
  const failed = panel({ state: "unavailable" });
  assert.ok(failed.includes("資料載入失敗")); assert.ok(anchors(failed).some(([href, label]) => href === `/m/leases?q=a&lease=${id(1)}` && label === "再試一次"));
});

function compile(source: string, mocks: Record<string, unknown>) {
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;
  const exports: Record<string, unknown> = {};
  new Function("require", "exports", code)((name: string) => {
    if (name in mocks) return mocks[name];
    if (["react", "react/jsx-runtime"].includes(name)) return requireHere(name);
    throw new Error(`Unmocked dependency: ${name}`);
  }, exports);
  return exports;
}
const session: Session = { userId: id(1), sessionId: id(2), orgId: id(3), liveOrgId: id(3), environment: "live", kind: "staff", role: "manager",
  locale: "zh-TW", calendar: "gregorian", leaseId: null, name: "Synthetic", email: "" };
test("S3 action flag OFF: consent, session, flag, then notFound before the input is read or anything is saved", async () => {
  for (const flag of [false, true]) {
    const trace: string[] = [];
    const mod = compile(read("src/server/b057-lease-actions.ts"), {
      "next/cache": { revalidatePath: (p: string) => { trace.push(`revalidate:${p}`); } },
      "next/navigation": { notFound: () => { trace.push("404"); throw new Error("NEXT_NOT_FOUND"); } },
      "./consent-gate": { requireCurrentConsent: async () => { trace.push("consent"); } },
      "./b057-daily-ops-flags": { dailyOpsPanelEnabledForOrg: async () => { trace.push("flag"); return flag; } },
      "./b3-lease-panel": { saveLeaseGapEmail: async (_s: Session, input: unknown) => { trace.push(`save:${JSON.stringify(input)}`); return { ok: true }; } },
      "./errors": { logServerError: () => { trace.push("log"); } },
      "./session": { getSession: async () => { trace.push("session"); return session; } },
    });
    const input = new Proxy({ leaseId: id(1), contactId: id(11), email: "a@example.test", requestId: id(9) }, {
      get: (target, key) => { trace.push(`read:${String(key)}`); return target[key as keyof typeof target]; } });
    const run = (mod.actionOpsLeaseGap as (i: unknown) => Promise<unknown>)(input);
    if (!flag) { await assert.rejects(run, /NEXT_NOT_FOUND/); assert.deepEqual(trace, ["consent", "session", "flag", "404"]); continue; }
    assert.deepEqual(await run, { ok: true });
    assert.equal(trace.at(-1), "revalidate:/m/leases");
  }
});

test("S3 page: with the flag ON ?lease= opens the drawer (read-only reader), keeping the list's search and page; OFF never reads gaps", async () => {
  const { FlowError } = await import("./errors");
  for (const flag of [false, true]) {
    const seen: unknown[] = [];
    const mod = compile(read("src/components/v3/m/leases/page.tsx"), {
      // Brand 4.0 is off here; src/server/brand-v4-leases.test.tsx tests the switch.
      "../../../../server/brand-v4": { pageBrandV4: async () => false }, "../../../v4/leases-list": { leaseRows: (rows: unknown) => rows }, "../../../v4/lease-turns": { readLeaseTurns: async () => ({ signings: [], steps: [] }) },
      "../../../../server/mgt175-lists": {readMgt175List:async()=>{seen.push(["mgt175"]);return {state:"ready",rows:[]};}},
      "../lists/list": {mgt175Href:(kind:string,p:unknown)=>`list:${JSON.stringify(p)}`},
      "../../../../server/b3-leases": { brandLeases: async () => ({ state: "ready", q: "a", page: 2, total: 3, filteredCount: 3, lastPage: 2, hasNext: false, rows: [{ id: id(1) }] }), brandLeasesReadOnly: async () => assert.fail(), nativeStaffRole: (s: Session) => s.role },
      "../../../../server/errors": { FlowError, logServerError: () => {} },
      "../../../../server/onboarding-progress": { readSetupStep: async () => ({ permissions: [], unmappedEntryOk: true, customAuthority: false }) },
      "../../../../lib/empty-cta": { emptyActionAllowed: () => false, emptyPageAction: () => null },
      "./leases": { LeasesView: ({ panel, gaps }: { panel: React.ReactNode; gaps: unknown }) => { seen.push(["view", gaps]); return <div>{panel}</div>; },
        leasesHref: (i: unknown) => `list:${JSON.stringify(i)}`, leasePanelHref: (i: unknown, l: string) => `panel:${JSON.stringify(i)}:${l}` },
      "../../../../server/b057-daily-ops-flags": { dailyOpsPanelEnabledForOrg: async () => flag },
      "./lease-panel": { LeasePanelDrawer: ({ closeHref, retryHref }: { closeHref: string; retryHref: string }) => <i data-close={closeHref} data-retry={retryHref} /> },
      "../../../../server/b3-lease-panel": { brandLeaseGaps: async (_s: Session, ids: string[]) => { seen.push(["gaps", ids]); return { k: 1, ids }; },
        brandLeasePanel: async (_s: Session, lease: string) => { seen.push(["panel", lease]); throw new FlowError("errors.forbidden"); } },
      "../../../../server/repair-rules": { isUuid: () => true },
    });
    const html = renderToStaticMarkup(await (mod.LeasesV3Page as (p: unknown) => Promise<React.ReactElement>)({ session, params: { q: "a", page: "2", lease: id(1) } }));
    if (!flag) { assert.deepEqual(seen, [["view", null]]); assert.ok(!html.includes("data-close")); continue; }
    // Spec-Change: MGT-175-AC3 — list facts replace the separate gap read.
    assert.deepEqual(seen, [["mgt175"], ["panel", id(1)], ["view", undefined]]);
    // Spec-Change: MGT-175-AC1/AC3 — closing retains selected tab.
    assert.ok(html.includes(`data-close="list:{&quot;q&quot;:&quot;a&quot;,&quot;tab&quot;:&quot;all&quot;,&quot;page&quot;:&quot;2&quot;}"`), "closing keeps search and page");
  }
});

// Spec-Change: hub f02548fa (R3-LIST amended).
test("R3-LIST page applies the same destination admission to populated and empty lists", async () => {
  for (const flag of [false, true]) for (const populated of [true, false]) {
    for (const [permissions, unmappedEntryOk] of [
      [["leases.edit", "props.view"], true], [["props.view"], true], [["leases.edit"], true], [["leases.edit", "props.view"], false],
    ] as [PermKey[], boolean][]) {
      const data = populated ? list : { ...list, rows: [], q: "", page: 1, total: 0, filteredCount: 0, lastPage: 1 };
      const mod = compile(read("src/components/v3/m/leases/page.tsx"), {
        // Brand 4.0 is off here; src/server/brand-v4-leases.test.tsx tests the switch.
        "../../../../server/brand-v4": { pageBrandV4: async () => false }, "../../../v4/leases-list": { leaseRows: (rows: unknown) => rows }, "../../../v4/lease-turns": { readLeaseTurns: async () => ({ signings: [], steps: [] }) },
        "../../../../server/mgt175-lists": { readMgt175List:async()=>({state:"ready",accountant:false,phone:false,money:false,manage:true,clickable:true,canConfirm:false,month:"2026-12",rows:data.rows.map(r=>({id:r.id,name:r.tenant,place:r.place,status:r.status,turn:"rest"}))}) },
        "../lists/list": {mgt175Href:()=>"/m/leases"},
        "../../../../server/b3-leases": { brandLeases: async () => data, brandLeasesReadOnly: async () => data, nativeStaffRole: (s: Session) => s.role },
        "../../../../server/errors": { logServerError: () => {}, FlowError: class extends Error {} },
        "../../../../server/onboarding-progress": { readSetupStep: async () => ({ permissions, unmappedEntryOk, customAuthority: !unmappedEntryOk }) },
        "../../../../lib/empty-cta": { emptyActionAllowed, emptyPageAction },
        "./leases": { LeasesView },
        "../../../../server/b057-daily-ops-flags": { dailyOpsPanelEnabledForOrg: async () => flag },
        "./lease-panel": { LeasePanelDrawer: () => null },
        "../../../../server/b3-lease-panel": { brandLeaseGaps: async () => null },
        "../../../../server/repair-rules": { isUuid: () => false },
      });
      const html = renderToStaticMarkup(await (mod.LeasesV3Page as (p: unknown) => Promise<React.ReactElement>)({ session, params: {} }));
      const allowed = permissions.length === 2 && unmappedEntryOk;
      // Spec-Change: MGT-175-AC3 — populated v3 create button is outline.
      const cta = new RegExp(`<a class="btn${populated ? (flag?" o":"") : " pri"}" href="/m/leases/new">建立租約</a>`);
      if (allowed) assert.match(html, cta, "Lease list create admission not applied");
      else assert.doesNotMatch(html, /href="\/m\/leases\/new"/);
      assert.ok(html.includes(populated ? "Synthetic A" : "尚無租約"));
    }
  }
});
test("Codex S3 r1: gap detection and the editable list are tenant parties only (primary / co_tenant), never occupant or guarantor", () => {
  for (const sql of [LEASE_GAP_COUNT_SQL, LEASE_GAP_IDS_SQL]) assert.match(sql, /gp\.role IN \('primary','co_tenant'\)/);
  assert.match(LEASE_PARTIES_SQL, /lp\.role IN \('primary','co_tenant'\)/);
});
test("Codex S3 r1: the request id rotates only after a confirmed terminal rejection; uncertain outcomes keep it", () => {
  let n = 0; const fresh = () => `fresh-${++n}`;
  assert.equal(nextLeaseGapRequestId("A", { ok: false, reason: "exists" }, fresh), "fresh-1");
  assert.equal(nextLeaseGapRequestId("A", { ok: false, reason: "invalid" }, fresh), "fresh-2");
  for (const outcome of [{ ok: false, reason: "failed" }, { ok: false, reason: "busy" }, { ok: false, reason: "forbidden" }, { ok: true }, "thrown"] as const)
    assert.equal(nextLeaseGapRequestId("A", outcome as never, fresh), "A", JSON.stringify(outcome));
  assert.match(read("src/components/v3/m/leases/lease-gap-form.tsx"), /nextLeaseGapRequestId\(request\[g\.contactId\], result/);
});
