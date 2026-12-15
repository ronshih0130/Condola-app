// Audit 2026-12-14 (prop-audit-review.md §3, §4, §6, §7): R41 / R43 build gaps and bugs.
// Each test fails on e86e9f88 and passes after the fix.
import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import ts from "typescript";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { Mgt175List } from "../lists/list";
import type { ListData, ListRow } from "../../../../server/mgt175-lists";
import { Mgt172RoomRows, type Mgt172Room } from "./room-rows";
import { mgt172ListPrice, mgt172RoomPerson, mgt172RoomPlace } from "./room-row-rules";
import { missingPropertyItems } from "./overview-rules";
import { PropertyView } from "./property";
import type { LegacyPropertyControls } from "./legacy-controls";
import { propertyRoomState, propertyTotals, type PropertyRoomFacts } from "../../../../server/b3-property-rules";
import type { PropertyReady } from "../../../../server/b3-property";
import { PROPERTY_ROOMS_SQL } from "../../../../server/b3-property";
import { can } from "../../../../server/perms";
import { withoutR41R43GapEdits } from "../../../../server/r41-r43-gaps-reviewed-edits";

(globalThis as typeof globalThis & { React?: typeof React }).React = React;
const requireHere = createRequire(import.meta.url);
function compile(file: string, mocks: Record<string, unknown>) {
  const code = ts.transpileModule(readFileSync(file, "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true } }).outputText;
  const exports: Record<string, unknown> = {};
  new Function("require", "exports", code)((name: string) => name in mocks ? mocks[name]
    : name.startsWith("@/") ? requireHere(path.resolve("src", name.slice(2)))
    : name.startsWith(".") ? requireHere(path.resolve(path.dirname(file), name)) : requireHere(name), exports);
  return exports;
}
const render = (node: React.ReactElement) => renderToStaticMarkup(
  <AppRouterContext.Provider value={{ refresh() {} } as NonNullable<React.ContextType<typeof AppRouterContext>>}>{node}</AppRouterContext.Provider>);
const room = (id: string, extra: Partial<Mgt172Room> = {}): Mgt172Room => ({ id, label: id, place: "Road " + id, leaseId: null, leaseStatus: null, ...extra });
const listData = (rows: ListRow[]): Extract<ListData, { state: "ready" }> =>
  ({ state: "ready", rows, accountant: false, phone: true, money: true, manage: true, clickable: true, canConfirm: true, month: "2026-12" });
const facts = (id: string, extra: Partial<PropertyRoomFacts> = {}) => propertyRoomState({ id, unitId: "u", kind: "whole_unit", label: id, unitLabel: id,
  roomType: null, addressReady: true, ownerReady: true, moneyReady: true, tenantReady: true, leaseStatus: "active", ...extra });

test("U-1 / U-2 (R43-ULIST, MGT-175-AC5): units use the MGT-172 room row, unlabelled places, no 新增空間", () => {
  const rows: ListRow[] = [
    { id: "x", name: "3A", place: "信義路公寓", status: "room", turn: "mine", roomKind: "room", room: room("x", { inviteAvailable: true, rent: { amount: "1200000", currency: "TWD", status: null } }) },
    { id: "z", name: "3G", place: "信義路公寓", status: "room", turn: "rest", roomKind: "room",
      room: room("z", { leaseId: "lease-z", leaseStatus: "active", personName: "鄭雅婷", endDate: "2027-09-30", tenantHref: "/m/tenants/t", rent: { amount: "1100000", currency: "TWD", status: "overdue" } }) },
  ];
  const html = render(<Mgt175List kind="units" data={listData(rows)} locale="zh-TW" params={{}} canCreate />);
  assert.doesNotMatch(html, /新增空間|href="\/m\/units\/new"/, "U-2: no create button");
  assert.doesNotMatch(html, /<table/, "U-1: not the 960px ResponsiveList table/card switch");
  assert.equal((html.match(/class="mgt172-room-grid mgt175-unit-row"/g) ?? []).length, 2);
  assert.match(html, /<div class="mgt172-room-grid mgt172-room-header" aria-hidden="true" data-money="true" data-manage="true"><span>房間<\/span><span>狀態<\/span><span>租客<\/span><span class="mgt172-rent">月租<\/span><span class="mgt172-month-status">12 月租金<\/span><span><\/span><span><\/span><\/div>/);
  assert.ok(html.includes("<strong>3A</strong><small>信義路公寓</small>"), "property as the second line");
  assert.ok(html.includes('href="/m/units/room/x"'), "the row opens the room page");
  assert.ok(html.includes("鄭雅婷・到期 2027/9/30"));
  assert.match(html, /data-tone="danger">逾期未繳</);
  for (const link of ["/m/leases/new?roomId=x", "/m/leases/lease-z", "/m/tenants/t"]) assert.ok(html.includes(link), link);
  assert.ok(html.includes("邀請租客"));
  const css = readFileSync("public/brand/v3/mgt175.css", "utf8");
  assert.match(css, /\.mgt175-list \{\s*--sp-1:4px; --sp-2:8px; --sp-3:12px; --sp-4:16px;[^}]*--tap-min:44px;/, "U-1: tab/search tokens resolve on the list");
  assert.match(css, /\.mgt175-unit-row \.mgt175-room-actions \{display:contents\}/);
});

test("P-4 (MGT-173-AC3): 補屋主 and 補地址／樓層 only when the page shows them missing", () => {
  const ownerRowMissing = facts("A", { ownerReady: false });
  assert.deepEqual(missingPropertyItems([ownerRowMissing], "p", false, false, true), [], "owner shown in 物件資料: no 補屋主");
  assert.deepEqual(missingPropertyItems([ownerRowMissing], "p", false, true, true), [{ key: "owner", href: "/m/properties/p/edit" }]);
  const structuredOnly = facts("A", { addressReady: false, propertyAddressReady: false, floorReady: true });
  assert.deepEqual(missingPropertyItems([structuredOnly], "p", false, false, true), [], "shown address and 樓層 present: no 補地址／樓層");
  assert.deepEqual(missingPropertyItems([structuredOnly], "p", false, false, false), [{ key: "address", href: "/m/properties/p/edit" }]);
  assert.deepEqual(missingPropertyItems([facts("A", { addressReady: false, propertyAddressReady: false, floorReady: false })], "p", false, false, true),
    [{ key: "address", href: "/m/units/whole/A" }], "a missing 樓層 still lists the item, at the 戶");
  assert.match(PROPERTY_ROOMS_SQL, /nullif\(btrim\(t\.floor\),''\) IS NOT NULL AS "floorReady"/);
  assert.match(readFileSync("src/server/mgt175-lists.ts", "utf8"), /missingPropertyItems\(rows,id,head\.moneyMissing,!head\.owner,head\.address!==""\)/);
});

test("P-6 (PLT-58-AC7): an unpriced room reads 「—」; a let room shows its lease rent", async () => {
  assert.equal(mgt172ListPrice("0"), undefined);
  assert.equal(mgt172ListPrice(null), undefined);
  assert.equal(mgt172ListPrice("500000"), "500000");
  const s = { kind: "staff", role: "accountant", orgId: "org", userId: "u", locale: "zh-TW" } as never;
  const whole = facts("U1", { leaseStatus: null });
  const let_ = propertyRoomState({ id: "r", unitId: "u2", kind: "room", label: "A", unitLabel: "3F", roomType: "suite", addressReady: true, ownerReady: true,
    moneyReady: true, tenantReady: true, leaseStatus: "active", endDate: "2027-09-30" });
  const data: PropertyReady = { state: "ready", id: "p", name: "Sample", archived: false, canInvite: false, rows: [whole, let_], ...propertyTotals([whole, let_]) };
  const detail = { property: { currency: "TWD" }, wholes: [{ id: "U1", label: "U1", base_rent_minor: "0" }], rooms: [{ id: "r", base_rent_minor: "0", lease_id: "lease-r" }] };
  const { readMgt172RoomRows } = compile("src/server/mgt172-room-rows.ts", {
    "./b017-custom-role-governance": { guardEffectiveSession: async (x: unknown) => x, withEffectiveReadAuthority: async (_c: unknown, _s: unknown, _k: unknown, fn: () => unknown) => fn() },
    "./org-guard": { requireOrgScope: () => ({}) },
    "./db": { tx: async (_id: unknown, fn: (c: unknown) => unknown) => fn({ query: async () => ({ rows: [{ id: "U1", lease_id: null }, { id: "r", lease_id: "lease-r" }] }) }) },
    "./property-occupancy": { propertyTargetsSql: () => "", propertyLeaseStatusSql: () => "" },
    "./perms": { can }, "./room-invite": { roomInviteEnabledForOrg: async () => true }, "./org-country": {}, "./b3-lease-panel": {}, "./b3-money-month": {},
    "./queries": { rentRoll: async () => [{ property_id: "p", space_id: "r", lease_id: "lease-r", rent: "500000", currency: "TWD" }] },
    "./b3-tenant-one": { tenantOverviewEnabledForOrg: async () => false },
    "./money-page": { readMoneyPage: async () => ({ month: "2026-12", reports: { state: "ready" }, bills: { state: "ready", rows: [] } }) },
  }) as typeof import("../../../../server/mgt172-room-rows");
  const projection = await readMgt172RoomRows(s, data, detail as never, true);
  assert.equal(projection?.rows[0].rent, undefined, "unpriced whole unit: no NT$0");
  assert.equal(projection?.rows[0].place, "Sample U1", "P-7: the 戶 label is printed once");
  assert.equal(projection?.rows[1].rent?.amount, "500000");
  assert.equal(projection?.rows[1].endDate, "2027-09-30");
  const rows = renderToStaticMarkup(<Mgt172RoomRows data={projection!} locale="zh-TW" />);
  assert.doesNotMatch(rows, /NT\$0</);
  // Flag-OFF property table on the 3.0 page: the supplied lease rents replace the saved list price.
  const session: LegacyPropertyControls["session"] = { userId: "user", sessionId: "session", email: "", name: "", kind: "staff", role: "manager", orgId: "org", liveOrgId: "org", environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null };
  const room1 = propertyRoomState({ id: "r1", unitId: "u", kind: "room", label: "A", unitLabel: "3F", roomType: "suite", addressReady: true, ownerReady: true, moneyReady: true, tenantReady: true, leaseStatus: "active" });
  const room2 = propertyRoomState({ ...room1, id: "r2", label: "B", leaseStatus: null, tenantReady: null });
  const legacy = { session, detail: { property: { id: "p", name: "Sample", address_display: "Address", currency: "TWD", rental_mode: "by_room", archiveState: "active" }, owner: null,
    rooms: [{ id: "r1", unit_label: "3F", label: "A", room_type: "suite", base_rent_minor: "0", lease_id: "lease-1", tenant: "Tenant" }, { id: "r2", unit_label: "3F", label: "B", room_type: "suite", base_rent_minor: "0", lease_id: null, tenant: null }],
    wholes: [], byRoomUnits: [{ id: "u", label: "3F" }], meterSerial: null, repairs: [] }, actionSetMeter: async () => {}, actionPhoneVisibility: async () => {} } as unknown as LegacyPropertyControls;
  const view = { ...data, rows: [room1, room2], ...propertyTotals([room1, room2]) };
  const off = renderToStaticMarkup(<PropertyView data={view} locale="zh-TW" id="p" legacy={legacy} leaseRents={{ r1: { amount: "500000", currency: "TWD" } }} />);
  const rents = [...off.matchAll(/class="small muted v3-property-rent">([^<]*)</g)].map(m => m[1]);
  assert.deepEqual(rents, ["NT$5,000", "—"]);
  const page = readFileSync("src/components/v3/m/properties/page.tsx", "utf8");
  assert.match(page, /if\(!roomRows && data\.state==="ready" && !data\.archived\) leaseRents=await readPropertyLeaseRents\(session,id\)/);
});

test("P-7 (R40-INVITE): one place in the title; 送出邀請 solid and 取消 outline, left-aligned form", () => {
  assert.equal(mgt172RoomPlace("Gate A", "Unit 1", "Unit 1"), "Gate A Unit 1");
  assert.equal(mgt172RoomPlace("Gate A", "3F", "A"), "Gate A 3F A");
  const { RoomInvitePanel } = compile("src/components/v3/m/properties/room-invite-panel.tsx", {
    "next/navigation": { useRouter: () => ({ refresh() {} }) },
    "../../../../server/mgt172-actions": { actionMgt172RoomInvite: () => assert.fail("no submit during render") },
  }) as typeof import("./room-invite-panel");
  const html = renderToStaticMarkup(<RoomInvitePanel targetId="t" place={mgt172RoomPlace("Gate A", "Unit 1", "Unit 1")} locale="zh-TW" />);
  assert.equal((html.match(/Unit 1/g) ?? []).length, 2, "dialog label and heading, each once");
  assert.match(html, /<button type="button" class="btn"[^>]*data-testid="mgt172-room-cancel">取消<\/button><button type="submit" class="btn pri"[^>]*data-testid="mgt172-room-send">送出邀請<\/button>/);
  assert.doesNotMatch(html, /v3k-btn/, "no kit classes whose stylesheet the page does not load");
  assert.match(readFileSync("public/brand/v3/property.css", "utf8"), /\.mgt172-invite-dialog \{text-align:start;\}/);
});

test("P-8 / P-9 (MGT-173-AC2, MGT-172-AC1): 租客・到期, unlabelled places, phone keeps the status word", () => {
  assert.equal(mgt172RoomPerson(room("a", { leaseId: "l", personName: "林志豪", endDate: "2027-12-15" }), "zh-TW"), "林志豪・到期 2027/12/15");
  assert.equal(mgt172RoomPerson(room("a"), "zh-TW"), "—");
  const html = renderToStaticMarkup(<Mgt172RoomRows locale="zh-TW" data={{ manage: true, money: true, month: "12",
    rows: [room("3G", { leaseId: "lease", leaseStatus: "active", personName: "鄭雅婷", endDate: "2027-09-30", tenantHref: "/m/tenants/t", rent: { amount: "1100000", currency: "TWD", status: "overdue" } })] }} />);
  assert.match(html, /data-testid="mgt172-room-header"><span>房間<\/span><span>狀態<\/span><span>租客<\/span><span class="mgt172-rent">月租<\/span><span class="mgt172-month-status">12 月租金<\/span><span><\/span><span><\/span><\/div>/);
  assert.ok(html.includes("鄭雅婷・到期 2027/9/30"));
  const css = readFileSync("public/brand/v3/property.css", "utf8");
  const phone = css.slice(css.indexOf("@media(max-width:760px)"));
  assert.match(phone, /\.mgt172-room-header,html\[data-brand="v2"\]\[data-brand-v3\] \.mgt172-month-status:not\(\[data-tone\]\) \{display:none;\}/);
  assert.match(phone, /\.mgt172-month-status\[data-tone\] \{order:1;grid-column:1\/-1;text-align:right;\}/);
});

test("LP-4: a signed or active lease drops 「上傳前無法簽署租約」; PLT-58-AC7: an absent phone is 「—」 on 3.0", () => {
  const { IdvCard } = compile("src/components/idv-card.tsx", {
    "next/navigation": { useRouter: () => ({ refresh() {} }) },
    "@/server/actions": { actionMarkIdChecked: async () => ({}), actionReturnId: async () => ({}), actionViewIdPhotos: async () => ({}) },
  }) as typeof import("../../../idv-card");
  const check = { documentId: null, status: "missing", docType: null, numberMasked: null, uploadedAt: null, returnReason: null, isSample: false, ready: false,
    retentionDays: 30, tenantName: "T", firmName: "F", leaseId: "l", contactId: "c", slots: [] } as const;
  assert.ok(renderToStaticMarkup(<IdvCard check={{ ...check, slots: [] }} />).includes("上傳前無法簽署租約"));
  const closed = renderToStaticMarkup(<IdvCard check={{ ...check, slots: [] }} signingClosed />);
  assert.doesNotMatch(closed, /上傳前無法簽署租約/);
  assert.ok(closed.includes("未上傳") || closed.includes("idv-status"), "the status chip stays");
  const page = readFileSync("src/app/m/leases/[id]/page.tsx", "utf8");
  assert.ok(page.includes('signingClosed={v3Gaps && lease.status !== "draft" && lease.status !== "pending_signature"}'));
  assert.ok(page.includes('{lease.phone || (v3Gaps ? "—" : "•••")}'));
  assert.ok(page.includes("const v3Gaps = await brandV3EnabledForOrg(session.orgId).catch(() => false);"));
  // Flag OFF keeps today's page: the reviewed reversal restores the exact previous lines.
  assert.ok(withoutR41R43GapEdits("src/app/m/leases/[id]/page.tsx", page).includes('<p data-testid="tenant-phone">{lease.phone || "•••"}</p>'));
});

test("C-2: a carried-in room skips the room step and shows the room read only; an unseen room does not", () => {
  const Wizard = compile("src/components/lease-wizard.tsx", {
    "next/navigation": { useRouter: () => ({ push: () => {} }) },
    "next/link": { __esModule: true, default: ({ href, children }: { href: string; children: React.ReactNode }) => <a href={href}>{children}</a> },
    "@/server/actions": { actionCreateLease: async () => ({ error: "" }) },
    "@/server/deposit-rules-actions": { actionDepositPolicy: async () => null },
  }).LeaseWizard as React.FC<Record<string, unknown>>;
  // Is the step wrapper holding the room picker hidden? (the nearest step wrapper before it decides)
  const roomStepHidden = (out: string) => {
    const before = out.slice(0, out.indexOf('data-testid="lease-room"'));
    return before.lastIndexOf('<div hidden=""><div class="card pad"') > before.lastIndexOf('<div><div class="card pad"');
  };
  const rooms = [{ id: "room-1", label: "A", unitLabel: "2F", propertyName: "Synthetic", currency: "TWD", baseRentMinor: 1200000, unitRooms: [], leases: [] }];
  const fixed = renderToStaticMarkup(<Wizard rooms={rooms} tenants={[]} firmLocale="zh-TW" initialRoomId="room-1" roomFixed />);
  assert.match(fixed, /<p data-testid="lease-room-fixed"><span class="muted">房間<\/span> Synthetic · 2F A<\/p>/);
  assert.equal(roomStepHidden(fixed), true, "step 1 hidden");
  assert.doesNotMatch(fixed, /← 上一步/, "no way back to the room step");
  assert.match(fixed, /name="roomId" value="room-1"/);
  for (const props of [{ initialRoomId: "not-in-org", roomFixed: true }, { initialRoomId: "room-1" }]) {
    const out = renderToStaticMarkup(<Wizard rooms={rooms} tenants={[]} firmLocale="zh-TW" {...props} />);
    assert.doesNotMatch(out, /lease-room-fixed/);
    assert.equal(roomStepHidden(out), false, "step 1 shown");
  }
  const host = readFileSync("src/app/m/leases/new/page.tsx", "utf8");
  assert.ok(host.includes("roomFixed={Boolean(params.roomId) && await brandV3EnabledForOrg(session.orgId)}"));
});
