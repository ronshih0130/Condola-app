// MGT-179 物件頁「新增房間」 unit and render tests (hub stories.md MGT-179-AC1…AC4; room-1214 frame 6). Each assert names
// a unique MGT179_* failure token. No database: the writer's database behaviour is in mgt179-room-new.integration.test.ts.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import ts from "typescript";
import { can } from "./perms";
import type { Session } from "./types";
import { mgt179Copy } from "../i18n/lanes/brand-v3-mgt179";
import { mgt179InputFrom, mgt179LabelError, mgt179NextRoomLabel, mgt179OpenUnits, mgt179PrefillLabel, mgt179UnitName, type Mgt179AddRoom } from "./mgt179-room-new-rules";
import { Mgt172RoomRows, type Mgt172Rooms } from "../components/v3/m/properties/room-rows";

const requireHere = createRequire(import.meta.url);
const read = (file: string) => readFileSync(file, "utf8");
function compile(file: string, mocks: Record<string, unknown>) {
  const code = ts.transpileModule(read(file), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true } }).outputText;
  const exports: Record<string, unknown> = {};
  new Function("require", "exports", code)((name: string) => name in mocks ? mocks[name]
    : name.startsWith(".") ? requireHere(path.resolve(path.dirname(file), name)) : requireHere(name), exports);
  return exports;
}
const session = { kind: "staff", role: "admin", orgId: "org", userId: "user", locale: "zh-TW" } as Session;
const letters = (n: number) => Array.from({ length: n }, (_, i) => String.fromCharCode(65 + i));
const addRoom = (units: Mgt179AddRoom["units"]): Mgt179AddRoom => ({ propertyId: "p1", propertyName: "永和公寓", units });
const rows = (data: Partial<Mgt172Rooms> = {}): Mgt172Rooms => ({ rows: [], manage: true, money: false, month: "12", ...data });
const router = { back() {}, forward() {}, refresh() {}, push() {}, replace() {}, prefetch() {} } as unknown as React.ContextType<typeof AppRouterContext>;
const renderRows = (data: Mgt172Rooms) => renderToStaticMarkup(<AppRouterContext.Provider value={router}><Mgt172RoomRows data={data} locale="zh-TW" /></AppRouterContext.Provider>);

test("MGT179_PREFILL rules: next letter only when every room name is one letter; 整戶 for a blank 單位號碼; 30 per 戶", () => {
  assert.equal(mgt179NextRoomLabel(["A", "B", "C"]), "D", "MGT179_PREFILL next letter (frame 6: A, B, C → D)");
  assert.equal(mgt179NextRoomLabel(["C", "A"]), "D", "MGT179_PREFILL after the highest letter");
  assert.equal(mgt179NextRoomLabel([" B "]), "C", "MGT179_PREFILL trimmed");
  assert.equal(mgt179NextRoomLabel([]), "A", "MGT179_PREFILL a 戶 with no room starts at A");
  for (const names of [["A", "B", "101"], ["a"], ["AB"], ["Z"]]) assert.equal(mgt179NextRoomLabel(names), "", `MGT179_PREFILL blank for ${names.join(",")}`);
  // CoS tier-2 ruling 12/18 (option A): B-042b's 「房間 {letter}」 series continues; it never mixes with plain letters.
  assert.equal(mgt179NextRoomLabel(["房間 A", "房間 B"]), "房間 C", "MGT179_PREFILL 房間 series (房間 A, 房間 B → 房間 C)");
  assert.equal(mgt179NextRoomLabel(["房間 C", " 房間 A "]), "房間 D", "MGT179_PREFILL 房間 series after the highest letter, trimmed");
  assert.equal(mgt179NextRoomLabel(["房間 A"]), "房間 B", "MGT179_PREFILL 房間 series from one room");
  for (const names of [["A", "房間 B"], ["房間 Z"], ["房間A"], ["房間 a"], ["房間 AB"], ["房間 1"], ["客房 A"]]) assert.equal(mgt179NextRoomLabel(names), "", `MGT179_PREFILL 房間 series blank for ${names.join(",")}`);
  assert.equal(mgt179PrefillLabel({ rooms: ["房間 A", "房間 B"], archived: ["房間 C"] }), "房間 D", "MGT179_PREFILL 房間 series counts archived names");
  assert.equal(mgt179UnitName("", "永和公寓"), "整戶", "MGT179_UNIT_WHOLE blank 單位號碼 reads 整戶");
  assert.equal(mgt179UnitName("永和公寓", "永和公寓"), "整戶", "MGT179_UNIT_WHOLE B-042b's blank (the property name) reads 整戶");
  assert.equal(mgt179UnitName(" 3F ", "永和公寓"), "3F");
  const open = mgt179OpenUnits([{ id: "full", label: "2F", rooms: letters(26).concat(["27", "28", "29", "30"]), archived: [] }, { id: "u", label: "3F", rooms: ["A"], archived: [] }]);
  assert.deepEqual(open.map(u => u.id), ["u"], "MGT179_CAP_30 a 戶 with 30 rooms takes no more");
  assert.equal(mgt179LabelError(" "), "required", "MGT179_ERRORS 請輸入房號");
  assert.equal(mgt179LabelError("B", ["A", "B"]), "taken", "MGT179_ERRORS 此房號已在使用");
  assert.equal(mgt179LabelError("D", ["A", "B"]), null);
  // The writer rebuilds the input from known fields only; nothing names an org, and an unknown 房型 is refused, not coerced.
  const parsed = mgt179InputFrom({ propertyId: "p", unitId: "u", label: "D", roomType: "palace", orgId: "other", submitToken: " t " });
  assert.deepEqual(parsed, { propertyId: "p", unitId: "u", label: "D", roomType: null, submitToken: "t" }, "MGT179_INPUT untrusted input");
  assert.equal(mgt179InputFrom({ roomType: "" }).roomType, "", "MGT179_INPUT blank 房型 is allowed");
  assert.equal(mgt179InputFrom({ roomType: "studio" }).roomType, "studio");
});

test("MGT179_COPY: only approved strings (MGT-179 card, MGT-178-AC4, GS-02, create-flows toast)", () => {
  assert.deepEqual(mgt179Copy, {
    title: "新增房間・{物件}", labelRequired: "請輸入房號。", labelTaken: "此房號已在使用。", fixFields: "還有欄位要修正。", saving: "儲存中…",
    failed: "沒有存成功，請再試一次。", retry: "再試一次", optional: "（選填）", empty: "—", created: "已建立 {房間}",
  }, "MGT179_COPY");
});

// ---------- AC1: the entry on R41's 房間 card ----------
function readRows(mocks: Record<string, unknown> = {}) {
  return compile("src/server/mgt172-room-rows.ts", {
    "./b017-custom-role-governance": { guardEffectiveSession: async (s: unknown) => s, withEffectiveReadAuthority: async (_c: unknown, _s: unknown, _k: unknown, fn: () => unknown) => fn() },
    "./org-guard": { requireOrgScope: () => ({}) },
    // The archived-name read (MGT-179 prefill) answers with two archived rooms; every other read is empty.
    "./db": { tx: async (_id: unknown, fn: (c: unknown) => unknown) => fn({ query: async (sql: string) => ({ rows: /r\.archived_at IS NOT NULL/.test(sql)
      ? [{ unit_id: "u1", label: "D" }, { unit_id: "u3", label: "Z9" }] : [] }) }) },
    "./property-occupancy": { propertyTargetsSql: () => "", propertyLeaseStatusSql: () => "", formerOwedSql: () => "" },
    "./perms": { can }, "./room-invite": { roomInviteEnabledForOrg: async () => true, readFreeRoomInvites: async (_s: unknown, ids: string[]) => new Map(ids.map(id => [id, []])) },
    "./org-country": { loadOrgCountry: async () => ({ callingCode: "+886" }) }, "./b3-lease-panel": { brandLeasePanels: async () => new Map() },
    "./queries": { rentRoll: async () => [] }, "./b3-money-month": {},
    "./b3-tenant-one": { tenantOverviewEnabledForOrg: async () => false },
    "./money-page": { readMoneyPage: async () => ({ month: "2026-12", reports: { state: "ready" }, bills: { state: "ready", rows: [] } }), moneyBillMatchesTab: () => false },
    ...mocks,
  }).readMgt172RoomRows as typeof import("./mgt172-room-rows").readMgt172RoomRows;
}
const room = (id: string, unitId: string, label: string) => ({ id, unitId, unitLabel: unitId === "u1" ? "永和公寓" : "5F", kind: "room", label, roomType: "suite", leaseStatus: null }) as never;
const property = { state: "ready", id: "p1", name: "永和公寓", archived: false, canInvite: true,
  rows: [room("a", "u1", "A"), room("b", "u1", "B"), room("c", "u2", "101")] } as unknown as Parameters<ReturnType<typeof readRows>>[1];
const detail = { property: { currency: "TWD" }, rooms: [], wholes: [], byRoomUnits: [{ id: "u1", label: "永和公寓" }, { id: "u2", label: "5F" }, { id: "u3", label: "6F" }] } as unknown as Parameters<ReturnType<typeof readRows>>[2];

test("MGT179_ENTRY_ROLE: R41 offers 「新增房間」 only to admin/manager, only on a property with a 分房 戶, never on the room page", async () => {
  const read = readRows();
  for (const role of ["admin", "manager"] as const) {
    const out = await read({ ...session, role }, property, detail, true);
    assert.deepEqual(out?.addRoom, { propertyId: "p1", propertyName: "永和公寓", units: [
      { id: "u1", label: "永和公寓", rooms: ["A", "B"], archived: ["D"] }, { id: "u2", label: "5F", rooms: ["101"], archived: [] }, { id: "u3", label: "6F", rooms: [], archived: ["Z9"] },
    ] }, `MGT179_ENTRY_ROLE ${role} gets only the 分房 戶 with their active and archived room names`);
  }
  for (const role of ["accountant", "maintenance"] as const) {
    const out = await read({ ...session, role }, property, detail, true);
    assert.equal(out?.addRoom, undefined, `MGT179_ENTRY_ROLE ${role} sees no entry`);
  }
  assert.equal((await read(session, property, detail, false))?.addRoom, undefined, "MGT179_ENTRY_ROLE room page has no entry");
  const whole = { ...detail, byRoomUnits: [] } as typeof detail;
  assert.equal((await read(session, property, whole, true))?.addRoom, undefined, "MGT179_ENTRY_WHOLE 整層出租 property has no entry");
  // The live role after the existing guard decides, not the session snapshot.
  const demoted = readRows({ "./b017-custom-role-governance": { guardEffectiveSession: async (s: Session) => ({ ...s, role: "accountant" }), withEffectiveReadAuthority: async (_c: unknown, _s: unknown, _k: unknown, fn: () => unknown) => fn() } });
  assert.equal((await demoted(session, property, detail, true))?.addRoom, undefined, "MGT179_ENTRY_ROLE live role via the guard");
});

test("MGT179_ENTRY_ARCHIVED: an archived property offers no 「新增房間」 and reads no archived names", async () => {
  let reads = 0;
  const read = readRows({ "./db": { tx: async (_id: unknown, fn: (c: unknown) => unknown) => fn({ query: async (sql: string) => {
    if (/r\.archived_at IS NOT NULL/.test(sql)) reads++; return { rows: [] }; } }) } });
  const archived = { ...property, archived: true } as typeof property;
  assert.equal((await read(session, archived, detail, true))?.addRoom, undefined, "MGT179_ENTRY_ARCHIVED no entry");
  assert.equal(reads, 0, "MGT179_ENTRY_ARCHIVED no read");
  assert.match(readFileSync("src/server/mgt172-room-rows.ts", "utf8"), /includeOverviewFacts && !data\.archived &&/, "MGT179_ENTRY_ARCHIVED explicit gate");
});

test("MGT179_ENTRY_HIDDEN_FULL: the entry is a text button on the 房間 card header and is hidden when every 分房 戶 has 30 rooms", async () => {
  const open = renderRows(rows({ addRoom: addRoom([{ id: "u1", label: "永和公寓", rooms: ["A", "B", "C"], archived: [] }]) }));
  assert.match(open, /<div class="mgt179-card-head"><h2>房間<\/h2>.*data-testid="mgt179-add-room"[^>]*>新增房間<\/button>/, "MGT179_ENTRY_HIDDEN_FULL header entry");
  const full = renderRows(rows({ addRoom: addRoom([{ id: "u1", label: "2F", rooms: letters(26).concat(["27", "28", "29", "30"]), archived: [] }]) }));
  assert.doesNotMatch(full, /mgt179|新增房間/, "MGT179_ENTRY_HIDDEN_FULL all 戶 full: no entry and no empty header wrapper");
  assert.match(full, /<h2>房間<\/h2>/);
  const none = renderRows(rows());
  // The reader omits the entry when every 分房 戶 has 30 rooms (its literal 30 is B042B_MAX_ROOMS), and keeps it at 29.
  const read = readRows();
  const sized = (n: number) => ({ ...property, rows: Array.from({ length: n }, (_, i) => room(`r${i}`, "u1", `R${i}`)) }) as typeof property;
  const oneUnit = { ...detail, byRoomUnits: [{ id: "u1", label: "永和公寓" }] } as typeof detail;
  assert.equal((await read(session, sized(30), oneUnit, true))?.addRoom, undefined, "MGT179_ENTRY_HIDDEN_FULL reader omits a full property");
  assert.ok((await read(session, sized(29), oneUnit, true))?.addRoom, "MGT179_ENTRY_HIDDEN_FULL reader keeps 29");
  assert.doesNotMatch(none, /mgt179|新增房間/, "MGT179_ENTRY_HIDDEN_FULL no data, no entry");
});

// ---------- AC2/AC3: the dialog ----------
test("MGT179_DIALOG_RENDER: title 「新增房間・{物件}」, 房號 prefilled, 房型（選填） with 「—」, solid 新增房間 + text 取消; 單位 only with 2+ 分房 戶", () => {
  const one = renderRows(rows({ addRoom: addRoom([{ id: "u1", label: "永和公寓", rooms: ["A", "B", "C"], archived: [] }]) }));
  assert.match(one, /<h2 id="mgt179-dialog-title">新增房間・永和公寓<\/h2>/, "MGT179_DIALOG_RENDER title");
  assert.match(one, /maxLength="80"|maxlength="80"/, "MGT179_DIALOG_RENDER 房號 max 80, as the server");
  const dollars = renderRows(rows({ addRoom: { ...addRoom([{ id: "u1", label: "3F", rooms: [], archived: [] }]), propertyName: "A$&B$'" } }));
  assert.ok(dollars.includes("新增房間・A$&amp;B$&#x27;</h2>"), "MGT179_DIALOG_RENDER a name with $ patterns is shown as typed");
  assert.match(one, /data-testid="mgt179-label"[^>]*value="D"|value="D"[^>]*data-testid="mgt179-label"/, "MGT179_DIALOG_RENDER 房號 prefilled D");
  assert.ok(one.includes(">房號<"), "MGT179_DIALOG_RENDER 房號 label");
  assert.match(one, />房型<span class="v3k-field-mark">（選填）<\/span>/, "MGT179_DIALOG_RENDER 房型（選填）");
  for (const option of ["—", "套房", "雅房", "獨立套房", "其他"]) assert.ok(one.includes(`>${option}</option>`), `MGT179_DIALOG_RENDER 房型 option ${option}`);
  assert.doesNotMatch(one, /data-testid="mgt179-unit"/, "MGT179_DIALOG_RENDER no 單位 with one 分房 戶");
  assert.equal((one.match(/v3k-btn-solid/g) ?? []).length, 1, "MGT179_DIALOG_RENDER one solid button");
  assert.match(one, /v3k-btn-solid[^>]*data-testid="mgt179-submit"[^>]*>.*新增房間/, "MGT179_DIALOG_RENDER solid 新增房間");
  assert.match(one, /v3k-btn-text[^>]*data-testid="mgt179-cancel"[^>]*>取消/, "MGT179_DIALOG_RENDER text 取消");
  assert.doesNotMatch(one, /月租|坪數|電費|備註/, "MGT179_DIALOG_RENDER asks only 房號 and 房型");
  const two = renderRows(rows({ addRoom: addRoom([
    { id: "u1", label: "永和公寓", rooms: ["A"], archived: [] }, { id: "full", label: "2F", rooms: letters(26).concat(["27", "28", "29", "30"]), archived: [] }, { id: "u2", label: "5F", rooms: ["101"], archived: [] },
  ]) }));
  assert.match(two, />單位</, "MGT179_DIALOG_RENDER 單位 with two or more 分房 戶");
  assert.match(two, /<option value="u1"[^>]*>整戶<\/option><option value="u2"[^>]*>5F<\/option><\/select>/, "MGT179_DIALOG_RENDER 分房 戶 only, 整戶 for blank, full 戶 left out");
  assert.ok(two.indexOf('data-testid="mgt179-unit"') < two.indexOf('data-testid="mgt179-label"'), "MGT179_DIALOG_RENDER 單位 first");
  assert.match(two, /data-testid="mgt179-label"[^>]*value="B"|value="B"[^>]*data-testid="mgt179-label"/, "MGT179_DIALOG_RENDER defaults to the first 戶");
});

/** A minimal hook runtime: renders the dialog as a function, so a 單位 change, a submit and its result can be driven
 * without a browser. The kit Field and Button stay unrendered elements whose props are read directly. */
function dialogHarness(data: Mgt179AddRoom, create: (input: unknown) => Promise<unknown>) {
  const slots: unknown[] = [];
  let index = 0, refreshes = 0;
  const created: string[] = [];
  const react = { ...React, useState: (init: unknown) => { const k = index++; if (!(k in slots)) slots[k] = typeof init === "function" ? (init as () => unknown)() : init;
    return [slots[k], (next: unknown) => { slots[k] = typeof next === "function" ? (next as (v: unknown) => unknown)(slots[k]) : next; }]; },
    useRef: (init: unknown) => { const k = index++; if (!(k in slots)) slots[k] = { current: init }; return slots[k]; } };
  const { Mgt179AddRoomEntry } = compile("src/components/v3/m/properties/room-new.tsx", {
    react, "next/navigation": { useRouter: () => ({ refresh() { refreshes++; } }) },
    "../../../../server/mgt179-actions": { actionCreateRoomV3: () => assert.fail("MGT179 harness uses the injected create") },
  }) as typeof import("../components/v3/m/properties/room-new");
  const render = () => { index = 0; return Mgt179AddRoomEntry({ data, locale: "zh-TW", onCreated: label => created.push(label), create: create as never }); };
  function find(node: React.ReactNode, predicate: (el: React.ReactElement<Record<string, unknown>>) => boolean): React.ReactElement<Record<string, unknown>> | undefined {
    if (Array.isArray(node)) { for (const child of node) { const hit = find(child, predicate); if (hit) return hit; } return; }
    if (!React.isValidElement<Record<string, unknown>>(node)) return;
    if (predicate(node)) return node;
    return find(node.props.children as React.ReactNode, predicate);
  }
  const field = (id: string) => find(render(), el => (el.type as { name?: string }).name === "Field" && el.props.id === id)?.props as { input?: Record<string, unknown>; select?: Record<string, unknown>; error?: unknown } | undefined;
  const byTestId = (id: string) => find(render(), el => el.props["data-testid"] === id);
  return { render, field, byTestId, created, refreshes: () => refreshes };
}
const tick = () => new Promise(resolve => setImmediate(resolve));

test("MGT179_PREFILL_RECOMPUTE: 房號 is recomputed when 單位 changes, and blank when that 戶's names are not all single letters", () => {
  const h = dialogHarness(addRoom([{ id: "u1", label: "永和公寓", rooms: ["A", "B", "C"], archived: [] }, { id: "u2", label: "5F", rooms: ["A"], archived: [] }, { id: "u3", label: "6F", rooms: ["101", "102"], archived: [] }]), async () => ({ state: "failed" }));
  (h.byTestId("mgt179-add-room")!.props.onClick as () => void)();
  assert.equal(h.field("mgt179-label")?.input?.value, "D", "MGT179_PREFILL_RECOMPUTE first 戶");
  const change = (value: string) => (h.field("mgt179-unit")!.select!.onChange as (e: unknown) => void)({ currentTarget: { value } });
  change("u2");
  assert.equal(h.field("mgt179-unit")?.select?.value, "u2");
  assert.equal(h.field("mgt179-label")?.input?.value, "B", "MGT179_PREFILL_RECOMPUTE 5F → B");
  change("u3");
  assert.equal(h.field("mgt179-label")?.input?.value, "", "MGT179_PREFILL_RECOMPUTE numbered rooms → blank");
});

test("MGT179_PREFILL_SKIPS_ARCHIVED: the prefill and the dialog's check use every taken name of the 戶, archived rooms included", async () => {
  // Rules: the same name set as the writer's unique (unit_id, label) check.
  assert.equal(mgt179PrefillLabel({ rooms: ["A", "B", "C"], archived: ["D"] }), "E", "MGT179_PREFILL_SKIPS_ARCHIVED archived D → E");
  assert.equal(mgt179PrefillLabel({ rooms: [], archived: ["A"] }), "B", "MGT179_PREFILL_SKIPS_ARCHIVED only archived rooms left");
  assert.equal(mgt179PrefillLabel({ rooms: ["A"], archived: ["101"] }), "", "MGT179_PREFILL_SKIPS_ARCHIVED an archived non-letter name blanks the prefill");
  // Reader: each 戶 carries its own archived names, and a failed archived-name read leaves the entry out.
  const out = await readRows()(session, property, detail, true);
  assert.deepEqual(out?.addRoom?.units.map(u => [u.id, u.archived]), [["u1", ["D"]], ["u2", []], ["u3", ["Z9"]]], "MGT179_PREFILL_SKIPS_ARCHIVED reader");
  let reads = 0;
  const failing = readRows({ "./db": { tx: async (_id: unknown, fn: (c: unknown) => unknown) => fn({ query: async (sql: string) => {
    if (/r\.archived_at IS NOT NULL/.test(sql)) { reads++; throw new Error("read failed"); } return { rows: [] }; } }) } });
  assert.equal((await failing(session, property, detail, true))?.addRoom, undefined, "MGT179_PREFILL_SKIPS_ARCHIVED failed read hides the entry");
  assert.equal(reads, 1);
  // Dialog: prefill E, and an archived name is refused before any request.
  const sent: unknown[] = [];
  const h = dialogHarness(addRoom([{ id: "u1", label: "3F", rooms: ["A", "B", "C"], archived: ["D"] }]), async input => { sent.push(input); return { state: "failed" }; });
  (h.byTestId("mgt179-add-room")!.props.onClick as () => void)();
  assert.equal(h.field("mgt179-label")?.input?.value, "E", "MGT179_PREFILL_SKIPS_ARCHIVED dialog prefill");
  (h.field("mgt179-label")!.input!.onChange as (e: unknown) => void)({ currentTarget: { value: "D" } });
  (h.byTestId("mgt179-form")!.props.onSubmit as (e: unknown) => void)({ preventDefault() {} });
  await tick();
  assert.equal(h.field("mgt179-label")?.error, "此房號已在使用。", "MGT179_PREFILL_SKIPS_ARCHIVED archived name refused in the dialog");
  assert.equal(sent.length, 0, "MGT179_PREFILL_SKIPS_ARCHIVED no request");
});

test("MGT179_SUBMIT: sends the chosen 戶, 房號, 房型 and one token; success closes with 「已建立 {房間}」 and a refresh; errors as MGT-178-AC4", async () => {
  const sent: Record<string, unknown>[] = [];
  let next: unknown = { state: "invalid", errors: { label: "taken" } };
  const h = dialogHarness(addRoom([{ id: "u1", label: "永和公寓", rooms: ["A", "B", "C"], archived: [] }]), async input => { sent.push(input as Record<string, unknown>); return next; });
  (h.byTestId("mgt179-add-room")!.props.onClick as () => void)();
  const submit = async () => { (h.byTestId("mgt179-form")!.props.onSubmit as (e: unknown) => void)({ preventDefault() {} }); await tick(); };
  // 房號 empty: 「請輸入房號。」 and 「還有欄位要修正。」, no request.
  (h.field("mgt179-label")!.input!.onChange as (e: unknown) => void)({ currentTarget: { value: " " } });
  await submit();
  assert.equal(sent.length, 0, "MGT179_SUBMIT empty 房號 sends nothing");
  assert.equal(h.field("mgt179-label")?.error, "請輸入房號。", "MGT179_SUBMIT 請輸入房號");
  assert.equal(h.byTestId("mgt179-fix")?.props.children, "還有欄位要修正。", "MGT179_SUBMIT 還有欄位要修正");
  // A name already used (an archived room the dialog cannot see): the server's 「此房號已在使用。」.
  (h.field("mgt179-label")!.input!.onChange as (e: unknown) => void)({ currentTarget: { value: "Z" } });
  (h.field("mgt179-roomType")!.select!.onChange as (e: unknown) => void)({ currentTarget: { value: "studio" } });
  await submit();
  assert.equal(h.field("mgt179-label")?.error, "此房號已在使用。", "MGT179_SUBMIT 此房號已在使用");
  assert.deepEqual({ ...sent[0], submitToken: typeof sent[0].submitToken }, { propertyId: "p1", unitId: "u1", label: "Z", roomType: "studio", submitToken: "string" }, "MGT179_SUBMIT payload");
  // GS-02 keeps the inputs; 「再試一次」 resends the same token (replay-safe).
  next = { state: "failed" };
  await submit();
  assert.match(html(h.byTestId("mgt179-failed")), /沒有存成功，請再試一次。/, "MGT179_SUBMIT GS-02");
  assert.equal(h.field("mgt179-label")?.input?.value, "Z", "MGT179_SUBMIT inputs kept");
  next = { state: "created", label: "Z" };
  (h.byTestId("mgt179-retry")!.props.onClick as () => void)();
  await tick();
  assert.equal(new Set(sent.map(s => s.submitToken)).size, 1, "MGT179_SUBMIT one token across retries");
  assert.deepEqual(h.created, ["Z"], "MGT179_SUBMIT onCreated with the room name");
  assert.equal(h.refreshes(), 1, "MGT179_SUBMIT refreshes the page rows");
  // The next opening starts a new submit.
  (h.byTestId("mgt179-add-room")!.props.onClick as () => void)();
  next = { state: "created", label: "D" };
  await submit();
  assert.notEqual(sent.at(-1)!.submitToken, sent[0].submitToken, "MGT179_SUBMIT a new dialog is a new token");
  function html(el: React.ReactElement<Record<string, unknown>> | undefined) { return el ? renderToStaticMarkup(el) : ""; }
});

test("MGT179_TOAST: R41's toast reads 「已建立 {房間}」 after a create", () => {
  let toast: unknown = null;
  const Entry = () => null;
  const { Mgt172RoomRows: Rows } = compile("src/components/v3/m/properties/room-rows.tsx", {
    react: { ...React, useState: () => [toast, (value: unknown) => { toast = value; }] },
    "./room-new": { Mgt179AddRoomEntry: Entry }, "./room-invite-panel": { RoomInvitePanel: () => null },
  }) as typeof import("../components/v3/m/properties/room-rows");
  const tree = Rows({ data: rows({ addRoom: addRoom([{ id: "u1", label: "3F", rooms: [], archived: [] }]) }), locale: "zh-TW" });
  const entry = (function find(node: React.ReactNode): React.ReactElement<Record<string, unknown>> | undefined {
    if (Array.isArray(node)) { for (const child of node) { const hit = find(child); if (hit) return hit; } return; }
    if (!React.isValidElement<Record<string, unknown>>(node)) return;
    return node.type === Entry ? node : find(node.props.children as React.ReactNode);
  })(tree);
  (entry!.props.onCreated as (label: string) => void)("D");
  assert.equal((toast as { text: string }).text, "已建立 D", "MGT179_TOAST");
  (entry!.props.onCreated as (label: string) => void)("$&");
  assert.equal((toast as { text: string }).text, "已建立 $&", "MGT179_TOAST a $ pattern stays literal");
});

// ---------- the action and the writer's refusals ----------
class FakeFlowError extends Error { constructor(public key: string) { super(key); } }
function action(v3: boolean | "throw", create: (...args: unknown[]) => unknown, calls: string[], kind = "staff") {
  return compile("src/server/mgt179-actions.ts", {
    "next/cache": { revalidatePath: (p: string) => calls.push(`revalidate:${p}`) },
    "next/navigation": { notFound: () => { calls.push("notFound"); throw new Error("NEXT_NOT_FOUND"); } },
    "./consent-gate": { requireCurrentConsent: async () => { calls.push("consent"); } },
    "./session": { getSession: async () => { calls.push("session"); return { ...session, kind }; } },
    "./brand-v3": { brandV3EnabledForOrg: async () => { calls.push("v3"); if (v3 === "throw") throw new Error("lookup"); return v3; } },
    "./errors": { FlowError: FakeFlowError, logServerError: () => calls.push("logged") },
    "./mgt179-room-new": { createRoomV3: create },
  }).actionCreateRoomV3 as (raw: unknown) => Promise<unknown>;
}

test("MGT179_ACTION_FLAG_OFF: actionCreateRoomV3 is a 404 with brand_v3 OFF or failing, before any input or write", async () => {
  for (const v3 of [false, "throw"] as const) {
    const calls: string[] = [];
    const input = new Proxy({}, { get() { assert.fail("MGT179_ACTION_FLAG_OFF input read"); } });
    await assert.rejects(action(v3, () => assert.fail("MGT179_ACTION_FLAG_OFF writer reached"), calls)(input), /NEXT_NOT_FOUND/, "MGT179_ACTION_FLAG_OFF");
    assert.deepEqual(calls, ["consent", "session", "v3", "notFound"], "MGT179_ACTION_FLAG_OFF order");
  }
  const calls: string[] = [];
  await assert.rejects(action(true, () => assert.fail("MGT179_ACTION_FLAG_OFF portal writer"), calls, "tenant")({}), /NEXT_NOT_FOUND/, "MGT179_ACTION_FLAG_OFF portal session");
  assert.equal(read("src/server/b017-entry-permissions.json").includes('"src/server/mgt179-actions.ts#actionCreateRoomV3": "props.edit"'), true, "MGT179_ACTION_PERMISSION");
});

test("MGT179_ACTION_RESULTS: created revalidates the property page; field errors pass through; FlowError and crashes are GS-02", async () => {
  const calls: string[] = [];
  const created = action(true, async () => ({ state: "created", propertyId: "p1", roomId: "r", label: "D", replay: false }), calls);
  assert.deepEqual(await created({ label: "D" }), { state: "created", label: "D" }, "MGT179_ACTION_RESULTS created");
  assert.ok(calls.includes("revalidate:/m/properties/p1"), "MGT179_ACTION_RESULTS revalidate");
  const invalid = { state: "invalid", errors: { label: "taken" } };
  assert.deepEqual(await action(true, async () => invalid, [])({}), invalid, "MGT179_ACTION_RESULTS invalid");
  const flow: string[] = [];
  assert.deepEqual(await action(true, async () => { throw new FakeFlowError("errors.forbidden"); }, flow)({}), { state: "failed" }, "MGT179_ACTION_RESULTS refused");
  assert.ok(!flow.includes("logged") && !flow.some(c => c.startsWith("revalidate")), "MGT179_ACTION_RESULTS FlowError not logged");
  const crash: string[] = [];
  assert.deepEqual(await action(true, async () => { throw new Error("db"); }, crash)({}), { state: "failed" }, "MGT179_ACTION_RESULTS crash");
  assert.ok(crash.includes("logged"), "MGT179_ACTION_RESULTS crash logged");
});

function writer(guard: (s: Session) => Session = s => s) {
  return compile("src/server/mgt179-room-new.ts", {
    "./b017-custom-role-governance": { guardEffectiveSession: async (s: Session, key: string) => { assert.equal(key, "props.edit"); return guard(s); },
      assertCustomAuthorityOn: async () => {}, withEffectiveAuthority: async () => assert.fail("MGT179 writer reached the transaction") },
    "./db": { tx: async () => assert.fail("MGT179 writer opened a transaction"), maybe: async () => null, one: async () => ({}) },
    "./b042b-property-new": { derivedId: () => "id", insertB042bRoom: async () => assert.fail("MGT179 writer inserted") },
    "@/idempotency": requireHere("../idempotency"),
    "./org-guard": { requireOrgScope: () => ({}) },
    "./record-archive-admission": {}, "./record-archive-caller": {},
  }).createRoomV3 as typeof import("./mgt179-room-new").createRoomV3;
}
const body = { propertyId: "10000000-0000-4000-8000-0000000000aa", unitId: "10000000-0000-4000-8000-0000000000bb", label: "D", roomType: "", submitToken: "t" };

test("MGT179_WRITER_ROLE: P-ACC and P-MNT (and a role demoted since login) are refused before any read or write", async () => {
  for (const role of ["accountant", "maintenance"] as const)
    await assert.rejects(writer()({ ...session, role }, body), /errors\.forbidden/, `MGT179_WRITER_ROLE ${role}`);
  await assert.rejects(writer(s => ({ ...s, role: "accountant" }))(session, body), /errors\.forbidden/, "MGT179_WRITER_ROLE live role via the guard");
  await assert.rejects(writer()({ ...session, kind: "tenant" } as Session, body), /errors\.forbidden/, "MGT179_WRITER_ROLE portal");
});

test("MGT179_WRITER_INPUT: blank 房號, a bad 戶 id or an unknown 房型 never reach the database", async () => {
  assert.deepEqual(await writer()(session, { ...body, label: "  " }), { state: "invalid", errors: { label: "required" } }, "MGT179_WRITER_INPUT 請輸入房號");
  await assert.rejects(writer()(session, { ...body, unitId: "u1" }), /errors\.notFound/, "MGT179_WRITER_INPUT 戶 id");
  await assert.rejects(writer()(session, { ...body, propertyId: "../x" }), /errors\.notFound/, "MGT179_WRITER_INPUT property id");
  await assert.rejects(writer()(session, { ...body, roomType: "whole_home" }), /errors\.required/, "MGT179_WRITER_INPUT 房型 option");
  await assert.rejects(writer()(session, { ...body, submitToken: "" }), /errors\.generic/, "MGT179_WRITER_INPUT token");
});

test("MGT179_UNIQUE_FALLBACK: a 23505 on rooms (unit_id, label) reads 「此房號已在使用。」; any other database error stays a failure", async () => {
  const failing = (error: unknown) => compile("src/server/mgt179-room-new.ts", {
    "./b017-custom-role-governance": { guardEffectiveSession: async (s: Session) => s, assertCustomAuthorityOn: async () => {}, withEffectiveAuthority: async () => {} },
    "./db": { tx: async () => { throw error; } },
    "./b042b-property-new": { derivedId: () => "id", insertB042bRoom: async () => {} },
    "@/idempotency": requireHere("../idempotency"), "./org-guard": { requireOrgScope: () => ({}) },
    "./record-archive-admission": {}, "./record-archive-caller": {},
  }).createRoomV3 as typeof import("./mgt179-room-new").createRoomV3;
  assert.deepEqual(await failing({ code: "23505", constraint: "rooms_unit_id_label_key" })(session, body), { state: "invalid", errors: { label: "taken" } }, "MGT179_UNIQUE_FALLBACK");
  await assert.rejects(failing(Object.assign(new Error("pk"), { code: "23505", constraint: "rooms_pkey" }))(session, body), /pk/, "MGT179_UNIQUE_FALLBACK other key");
  await assert.rejects(failing(new Error("db down"))(session, body), /db down/, "MGT179_UNIQUE_FALLBACK other error");
});

test("MGT179_SAME_RECORD: the writer creates through B-042b's room insert, which stores a blank 房型 as 'unspecified'", () => {
  const source = read("src/server/mgt179-room-new.ts");
  assert.match(source, /await insertB042bRoom\(client, \{ id: roomId, orgId: session\.orgId, unitId: unit\.id, label, roomType, areaUnit \}\)/, "MGT179_SAME_RECORD writer");
  assert.doesNotMatch(source, /INSERT INTO rooms/, "MGT179_SAME_RECORD no second insert path");
  const b042b = read("src/server/b042b-property-new.ts");
  assert.match(b042b, /COALESCE\(\$5::room_type,'unspecified'::room_type\)/, "MGT179_SAME_RECORD unspecified");
  assert.match(b042b, /for \(const room of input\.rooms\) await insertB042bRoom\(/, "MGT179_SAME_RECORD create uses it too");
});

test("MGT179_ENTRY_EMPTY_UNIT: a 分房 戶 whose rooms are all archived keeps R41's card with the empty state and 「新增房間」 (prefill skips archived)", async () => {
  // property.tsx pulls the legacy ui module, which uses classic JSX; supply React for this render only.
  const previous = Object.getOwnPropertyDescriptor(globalThis, "React");
  Object.defineProperty(globalThis, "React", { value: React, configurable: true });
  try {
    const { PropertyView } = await import("../components/v3/m/properties/property");
    const { propertyTotals } = await import("./b3-property-rules");
    const empty = { state: "ready" as const, id: "p1", name: "永和公寓", archived: false, canInvite: true, rows: [], ...propertyTotals([]) };
    const page = (roomRows: Mgt172Rooms) => renderToStaticMarkup(<AppRouterContext.Provider value={router}>
      <PropertyView data={empty} locale="zh-TW" id="p1" roomRows={roomRows} /></AppRouterContext.Provider>);
    const open = page(rows({ addRoom: addRoom([{ id: "u1", label: "2F", rooms: [], archived: ["A", "B"] }]) }));
    assert.match(open, /data-testid="mgt172-room-rows"/, "MGT179_ENTRY_EMPTY_UNIT R41 card stays");
    assert.match(open, /data-testid="mgt179-add-room"[^>]*>新增房間<\/button>/, "MGT179_ENTRY_EMPTY_UNIT entry offered");
    assert.match(open, /data-testid="empty-UNIT"/, "MGT179_ENTRY_EMPTY_UNIT empty state inside the card");
    assert.doesNotMatch(open, /data-testid="mgt172-room-header"/, "MGT179_ENTRY_EMPTY_UNIT no column header without rows");
    assert.match(open, /value="C"/, "MGT179_ENTRY_EMPTY_UNIT prefill skips archived A and B");
    // Without an entry (no 分房 戶, a full one, or a role without it) the page keeps the plain empty state, as before.
    for (const roomRows of [rows(), rows({ addRoom: addRoom([{ id: "u1", label: "2F", rooms: letters(26).concat(["27", "28", "29", "30"]), archived: [] }]) })]) {
      const html = page(roomRows);
      assert.doesNotMatch(html, /mgt172-room-rows|mgt179|新增房間/, "MGT179_ENTRY_EMPTY_UNIT no entry, no card");
      assert.match(html, /v3-property-empty[^>]*>.*data-testid="empty-UNIT"/, "MGT179_ENTRY_EMPTY_UNIT plain empty state");
    }
  } finally {
    if (previous) Object.defineProperty(globalThis, "React", previous); else Reflect.deleteProperty(globalThis, "React");
  }
});
