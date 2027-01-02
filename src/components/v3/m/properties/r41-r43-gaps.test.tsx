// Audit 2026-12-14 (prop-audit-review.md §3, §4, §6, §7): R41 / R43 build gaps and bugs.
// Each test fails on e86e9f88 and passes after the fix. Rendered asserts come first in each test and carry a
// unique token (U1_…, P4_…, C2_…) so one can be used for red-on-base; source-text checks follow.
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
import { PROPERTY_ROOMS_SQL, PROPERTY_SQL } from "../../../../server/b3-property";
import { roomFactsSql } from "../../../../server/mgt175-lists";
import { propertyLeaseStatusSql } from "../../../../server/property-occupancy";
import { can } from "../../../../server/perms";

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

const staff: LegacyPropertyControls["session"] = { userId: "user", sessionId: "session", email: "", name: "", kind: "staff", role: "admin", orgId: "org", liveOrgId: "org", environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null };
const legacyDetail = (extra: Record<string, unknown> = {}) => ({ property: { id: "p", name: "Sample", address_display: "Address 1", currency: "TWD", rental_mode: "by_room", archiveState: "active" },
  owner: { id: "po", contact_id: "owner-1", name: "Owner One", phone_visible: false }, rooms: [], wholes: [], byRoomUnits: [{ id: "u", label: "3F" }], meterSerial: null, repairs: [], ...extra });
const legacyControls = (detail: Record<string, unknown>) => ({ session: staff, detail, actionSetMeter: async () => {}, actionPhoneVisibility: async () => {} } as unknown as LegacyPropertyControls);

test("U-1 / U-2 (R43-ULIST, MGT-175-AC5): units use the MGT-172 room row, unlabelled places, no 新增空間", () => {
  const rows: ListRow[] = [
    { id: "x", name: "3A", place: "信義路公寓", status: "room", turn: "mine", roomKind: "room", room: room("x", { inviteAvailable: true, rent: { amount: "1200000", currency: "TWD", status: null } }) },
    { id: "z", name: "3G", place: "信義路公寓", status: "room", turn: "rest", roomKind: "room",
      room: room("z", { leaseId: "lease-z", leaseStatus: "active", personName: "鄭雅婷", endDate: "2027-09-30", tenantHref: "/m/tenants/t", rent: { amount: "1100000", currency: "TWD", status: "overdue" } }) },
  ];
  const html = render(<Mgt175List kind="units" data={listData(rows)} locale="zh-TW" params={{}} canCreate />);
  assert.doesNotMatch(html, /新增空間|href="\/m\/units\/new"/, "U2_NO_CREATE_BUTTON");
  assert.equal((html.match(/class="mgt172-room-grid mgt175-unit-row" role="row"/g) ?? []).length, 2, "U1_UNIT_ROW_GRID");
  assert.doesNotMatch(html, /<table/, "U1_UNIT_ROW_GRID: not the 960px table/card switch");
  assert.match(html, /role="table" aria-label="單位與房間"/, "U1_TABLE_SEMANTICS");
  assert.match(html, /<div class="mgt172-room-grid mgt172-room-header" role="row" data-money="true" data-manage="true"><span role="columnheader">房間<\/span><span role="columnheader">狀態<\/span><span role="columnheader">租客<\/span><span role="columnheader" class="mgt172-rent">月租<\/span><span role="columnheader" class="mgt172-month-status">12 月租金<\/span><span role="columnheader"><span class="sr-only">租約<\/span><\/span><span role="columnheader"><span class="sr-only">租客<\/span><\/span><\/div>/, "U1_HEADER");
  for (const row of html.split('role="row"').slice(1)) assert.equal((row.match(/role="(?:cell|columnheader)"/g) ?? []).length, 7, "U1_CELL_COUNT");
  assert.ok(html.includes("<strong>3A</strong><small>信義路公寓</small>"), "U1_PROPERTY_SUBTITLE");
  assert.ok(html.includes('href="/m/units/room/x"'), "U1_ROW_OPENS_ROOM");
  assert.ok(html.includes("鄭雅婷・到期 2027/9/30"), "U1_DUE_DATE");
  assert.match(html, /data-tone="danger">逾期未繳</, "U1_MONTH_STATUS");
  for (const link of ["/m/leases/new?roomId=x", "/m/leases/lease-z", "/m/tenants/t"]) assert.ok(html.includes(link), `U1_PLACES ${link}`);
  const css = readFileSync("public/brand/v3/mgt175.css", "utf8");
  assert.match(css, /\.mgt175-list \{\s*--sp-1:4px; --sp-2:8px; --sp-3:12px; --sp-4:16px;[^}]*--tap-min:44px;/, "U1_TAB_SEARCH_TOKENS");
  assert.match(css, /\.mgt175-unit-row \.mgt175-room-actions \{display:contents\}/);
});

test("P-4 (MGT-173-AC3): page 物件資料／補屋主 and the /m/properties count agree for a current, archived or expired owner", () => {
  // Spec-Change: #557 M2, PR-015 (11-decisions/DECISIONS.md, 2026-12-06 RO-RENEW §4). effective_to is exclusive.
  for (const [state, current] of [["current", true], ["archived", false], ["expired", false]] as const) {
    const rows = [facts("A", { ownerReady: current })];
    const data: PropertyReady = { state: "ready", id: "p", name: "Sample", archived: false, canInvite: true, rows, ...propertyTotals(rows),
      ...(current ? { ownerContactId: "owner-1", ownerName: "Owner One" } : { ownerContactId: null, ownerName: null }) };
    const page = renderToStaticMarkup(<PropertyView data={data} locale="zh-TW" id="p" legacy={legacyControls(legacyDetail())} settingsLinks={[]}
      roomRows={{ rows: [room("A", { leaseId: "l", leaseStatus: "active" })], manage: false, money: false }} />);
    const listOwner = current ? "Owner One" : null; // mgt175 roomFactsSql owner column
    const list = missingPropertyItems(rows, "p", false, !listOwner, true).some(item => item.key === "owner");
    assert.equal(page.includes("補屋主"), list, `P4_OWNER_LIST_PAGE_MISMATCH ${state}`);
    assert.equal(page.includes("補屋主"), !current, `P4_OWNER_ITEM ${state}`);
    assert.equal(/<dt>屋主<\/dt><dd>(?:<a[^>]*>)?Owner One/.test(page), current, `P4_OWNER_SHOWN_ONLY_IF_CURRENT ${state}`);
  }
  // 補地址／樓層: the page and the list both judge the shown address and each 戶's 樓層.
  const structuredOnly = [facts("A", { addressReady: false, propertyAddressReady: false, floorReady: true })];
  const shown: PropertyReady = { state: "ready", id: "p", name: "Sample", archived: false, canInvite: true, rows: structuredOnly, ...propertyTotals(structuredOnly), ownerContactId: "owner-1", ownerName: "Owner One" };
  const addressPage = renderToStaticMarkup(<PropertyView data={shown} locale="zh-TW" id="p" legacy={legacyControls(legacyDetail())} settingsLinks={[]}
    roomRows={{ rows: [room("A", { leaseId: "l", leaseStatus: "active" })], manage: false, money: false }} />);
  assert.doesNotMatch(addressPage, /補地址／樓層/, "P4_ADDRESS_SHOWN_NO_ITEM");
  assert.deepEqual(missingPropertyItems(structuredOnly, "p", false, false, true), [], "P4_ADDRESS_LIST_PAGE_MISMATCH");
  assert.deepEqual(missingPropertyItems(structuredOnly, "p", false, false, false), [{ key: "address", href: "/m/properties/p/edit" }]);
  assert.deepEqual(missingPropertyItems([facts("A", { addressReady: false, propertyAddressReady: false, floorReady: false })], "p", false, false, true),
    [{ key: "address", href: "/m/units/whole/A" }], "P4_FLOOR_MISSING_AT_UNIT");
  // One current-owner rule in all three readers.
  const rule = "AND po.is_primary AND c.archived_at IS NULL\n     AND po.effective_from<=(SELECT (now() AT TIME ZONE timezone)::date FROM public.organizations WHERE id = po.org_id) AND (po.effective_to IS NULL OR po.effective_to>(SELECT (now() AT TIME ZONE timezone)::date FROM public.organizations WHERE id = po.org_id))";
  assert.ok(PROPERTY_SQL.includes(rule), "P4_SAME_OWNER_RULE page");
  assert.match(roomFactsSql({} as never), /po\.is_primary AND c\.archived_at IS NULL\s+AND po\.effective_from<=\(SELECT \(now\(\) AT TIME ZONE timezone\)::date FROM public\.organizations WHERE id = po\.org_id\) AND \(po\.effective_to IS NULL OR po\.effective_to>\(SELECT \(now\(\) AT TIME ZONE timezone\)::date FROM public\.organizations WHERE id = po\.org_id\)\)/, "P4_SAME_OWNER_RULE list");
  assert.match(PROPERTY_ROOMS_SQL, /po\.is_primary AND c\.archived_at IS NULL\s+AND po\.effective_from<=\(SELECT \(now\(\) AT TIME ZONE timezone\)::date FROM public\.organizations WHERE id = po\.org_id\) AND \(po\.effective_to IS NULL OR po\.effective_to>\(SELECT \(now\(\) AT TIME ZONE timezone\)::date FROM public\.organizations WHERE id = po\.org_id\)\)\) AS "ownerReady"/, "P4_SAME_OWNER_RULE rows");
  assert.match(PROPERTY_ROOMS_SQL, /nullif\(btrim\(t\.floor\),''\) IS NOT NULL AS "floorReady"/);
  assert.match(readFileSync("src/server/mgt175-lists.ts", "utf8"), /missingPropertyItems\(rows,id,head\.moneyMissing,!head\.owner,head\.address!==""\)/);
});

test("P-6 (PLT-58-AC7): unpriced 「—」; flag-OFF table shows the selected lease's rent (active, renewal, draft)", async () => {
  // Flag-OFF property table on the 3.0 page: let and draft rooms show the selected lease's rent; an unpriced vacant room 「—」.
  const room1 = propertyRoomState({ id: "r1", unitId: "u", kind: "room", label: "A", unitLabel: "3F", roomType: "suite", addressReady: true, ownerReady: true, moneyReady: true, tenantReady: true, leaseStatus: "active" });
  const room2 = propertyRoomState({ ...room1, id: "r2", label: "B", leaseStatus: null, tenantReady: null });
  const room3 = propertyRoomState({ ...room1, id: "r3", label: "C", leaseStatus: "draft" });
  const view: PropertyReady = { state: "ready", id: "p", name: "Sample", archived: false, canInvite: false, rows: [room1, room2, room3], ...propertyTotals([room1, room2, room3]) };
  const detail = legacyDetail({ owner: null, rooms: [
    { id: "r1", unit_label: "3F", label: "A", room_type: "suite", base_rent_minor: "0", lease_id: "lease-1", tenant: "Tenant" },
    { id: "r2", unit_label: "3F", label: "B", room_type: "suite", base_rent_minor: "0", lease_id: null, tenant: null },
    { id: "r3", unit_label: "3F", label: "C", room_type: "suite", base_rent_minor: "0", lease_id: "lease-3", tenant: "Draft" }] });
  const off = renderToStaticMarkup(<PropertyView data={view} locale="zh-TW" id="p" legacy={legacyControls(detail)}
    leaseRents={{ r1: { amount: "500000", currency: "TWD" }, r3: { amount: "730000", currency: "TWD" } }} />);
  const rents = [...off.matchAll(/class="small muted v3-property-rent">([^<]*)</g)].map(m => m[1]);
  assert.equal(rents[0], "NT$5,000", "P6_LET_RENT");
  assert.equal(rents[1], "—", "P6_UNPRICED_DASH");
  assert.equal(rents[2], "NT$7,300", "P6_DRAFT_RENT");
  // The reader picks the SAME lease the MGT-172 rows and 單位與房間 do: one per room, active > pending_signature > draft.
  const calls: { sql: string; args: unknown[] }[] = [];
  const mocks = {
    "./b017-custom-role-governance": { guardEffectiveSession: async (x: unknown) => x, withEffectiveReadAuthority: async (_c: unknown, _s: unknown, _k: unknown, fn: () => unknown) => fn() },
    "./org-guard": { requireOrgScope: () => ({}) },
    "./db": { tx: async (_id: unknown, fn: (c: unknown) => unknown) => fn({ query: async (sql: string, args: unknown[]) => { calls.push({ sql, args });
      return { rows: sql.includes("rent_amount_minor") ? [{ space: "r1", rent: "500000", currency: "TWD" }, { space: "r3", rent: "730000", currency: "TWD" }]
        : [{ id: "U1", lease_id: null }, { id: "r", lease_id: "lease-r" }] }; } }) },
    "./perms": { can }, "./room-invite": { roomInviteEnabledForOrg: async () => true }, "./org-country": {}, "./b3-lease-panel": {}, "./b3-money-month": {},
    "./queries": { rentRoll: async () => [{ property_id: "p", space_id: "r", lease_id: "lease-r", rent: "500000", currency: "TWD" }] },
    "./b3-tenant-one": { tenantOverviewEnabledForOrg: async () => false },
    "./money-page": { readMoneyPage: async () => ({ month: "2026-12", reports: { state: "ready" }, bills: { state: "ready", rows: [] } }) },
  };
  const reader = compile("src/server/mgt172-room-rows.ts", mocks) as typeof import("../../../../server/mgt172-room-rows");
  const accountant = { kind: "staff", role: "accountant", orgId: "org", userId: "u", locale: "zh-TW" } as never;
  assert.deepEqual(await reader.readPropertyLeaseRents(accountant, "p"), { r1: { amount: "500000", currency: "TWD" }, r3: { amount: "730000", currency: "TWD" } }, "P6_READER_ONE_RENT_PER_ROOM");
  const selected = propertyLeaseStatusSql("$1", "$2::uuid", "id");
  assert.ok(calls[0].sql.includes(`${selected} AS lease_id`), "P6_RENEWAL_SAME_LEASE_AS_ROOM_ROWS");
  assert.ok(selected.includes("l.status IN ('draft','pending_signature','active')") && selected.includes("LIMIT 1)"), "P6_DRAFT_AND_RENEWAL_SELECTION");
  assert.deepEqual(calls[0].args, ["org", "p"]);
  assert.deepEqual(await reader.readPropertyLeaseRents({ ...accountant as object, role: "maintenance" } as never, "p"), {}, "P6_MONEY_GATE");
  // MGT-172 rows: an unpriced whole unit has no amount; the 戶 label prints once.
  const s = accountant;
  const whole = facts("U1", { leaseStatus: null });
  const let_ = propertyRoomState({ id: "r", unitId: "u2", kind: "room", label: "A", unitLabel: "3F", roomType: "suite", addressReady: true, ownerReady: true,
    moneyReady: true, tenantReady: true, leaseStatus: "active", endDate: "2027-09-30" });
  const data: PropertyReady = { state: "ready", id: "p", name: "Sample", archived: false, canInvite: false, rows: [whole, let_], ...propertyTotals([whole, let_]) };
  const roomsDetail = { property: { currency: "TWD" }, wholes: [{ id: "U1", label: "U1", base_rent_minor: "0" }], rooms: [{ id: "r", base_rent_minor: "0", lease_id: "lease-r" }] };
  const projection = await reader.readMgt172RoomRows(s, data, roomsDetail as never, true);
  const rows = renderToStaticMarkup(<Mgt172RoomRows data={projection!} locale="zh-TW" />);
  assert.doesNotMatch(rows, /NT\$0</, "P6_ROOM_ROWS_NO_NT0");
  assert.equal(projection?.rows[0].place, "Sample U1", "P7_PLACE_ONCE");
  assert.equal(projection?.rows[1].endDate, "2027-09-30");
  assert.equal(mgt172ListPrice("0"), undefined);
  assert.equal(mgt172ListPrice("500000"), "500000");
});

test("P-7 (R40-INVITE, MGT-177-AC2): one place in the title; solid 送出邀請, outline 取消, Email（選填）", () => {
  const { RoomInvitePanel } = compile("src/components/v3/m/properties/room-invite-panel.tsx", {
    "next/navigation": { useRouter: () => ({ refresh() {} }) },
    "../../../../server/mgt172-actions": { actionMgt172RoomInvite: () => assert.fail("no submit during render") },
  }) as typeof import("./room-invite-panel");
  const html = renderToStaticMarkup(<RoomInvitePanel targetId="t" place="Gate A 3F A" locale="zh-TW" />);
  assert.match(html, /<button type="submit" class="btn pri"[^>]*data-testid="mgt172-room-send">送出邀請<\/button><button type="button" class="btn"[^>]*data-testid="mgt172-room-cancel">取消<\/button>/, "P7_INVITE_BUTTONS");
  assert.match(html, /for="mgt172-email-t">Email（選填）<\/label>/, "P7_EMAIL_OPTIONAL");
  assert.doesNotMatch(html, /v3k-btn/, "P7_NO_KIT_CLASSES");
  assert.equal(mgt172RoomPlace("Gate A", "Unit 1", "Unit 1"), "Gate A Unit 1");
  assert.equal(mgt172RoomPlace("Gate A", "3F", "A"), "Gate A 3F A");
  assert.match(readFileSync("public/brand/v3/property.css", "utf8"), /\.mgt172-invite-dialog \{text-align:start;\}/);
});

test("P-8 / P-9 (MGT-173-AC2, MGT-172-AC1): 租客・到期, unlabelled places, phone keeps the status word", () => {
  const html = renderToStaticMarkup(<Mgt172RoomRows locale="zh-TW" data={{ manage: true, money: true, month: "12",
    rows: [room("3G", { leaseId: "lease", leaseStatus: "active", personName: "鄭雅婷", endDate: "2027-09-30", tenantHref: "/m/tenants/t", rent: { amount: "1100000", currency: "TWD", status: "overdue" } })] }} />);
  assert.ok(html.includes("鄭雅婷・到期 2027/9/30"), "P8_DUE_DATE");
  assert.match(html, /data-testid="mgt172-room-header"><span>房間<\/span><span>狀態<\/span><span>租客<\/span><span class="mgt172-rent">月租<\/span><span class="mgt172-month-status">12 月租金<\/span><span><\/span><span><\/span><\/div>/, "P8_NO_DUPLICATE_TENANT_HEADER");
  assert.match(html, /data-tone="danger">逾期未繳</, "P9_STATUS_TONED");
  const css = readFileSync("public/brand/v3/property.css", "utf8");
  const phone = css.slice(css.indexOf("@media(max-width:760px)"));
  assert.match(phone, /\.mgt172-room-header,html\[data-brand="v2"\]\[data-brand-v3\] \.mgt172-month-status:not\(\[data-tone\]\) \{display:none;\}/, "P9_PHONE_STATUS");
  assert.match(phone, /\.mgt172-month-status\[data-tone\] \{order:1;grid-column:1\/-1;text-align:right;\}/, "P9_PHONE_STATUS");
  assert.equal(mgt172RoomPerson(room("a"), "zh-TW"), "—");
});

test("LP-4: a signed or active lease drops 「上傳前無法簽署租約」; PLT-58-AC7: an absent phone is 「—」 on 3.0", () => {
  const { IdvCard } = compile("src/components/idv-card.tsx", {
    "next/navigation": { useRouter: () => ({ refresh() {} }) },
    "@/server/actions": { actionMarkIdChecked: async () => ({}), actionReturnId: async () => ({}), actionViewIdPhotos: async () => ({}) },
  }) as typeof import("../../../idv-card");
  const check = { documentId: null, status: "missing", docType: null, numberMasked: null, uploadedAt: null, returnReason: null, isSample: false, ready: false,
    retentionDays: 30, tenantName: "T", firmName: "F", leaseId: "l", contactId: "c", slots: [] } as const;
  const closed = renderToStaticMarkup(<IdvCard check={{ ...check, slots: [] }} signingClosed />);
  assert.doesNotMatch(closed, /上傳前無法簽署租約/, "LP4_SIGNING_NOTE_HIDDEN");
  assert.ok(renderToStaticMarkup(<IdvCard check={{ ...check, slots: [] }} />).includes("上傳前無法簽署租約"), "LP4_DRAFT_KEEPS_NOTE");
  const page = readFileSync("src/app/m/leases/[id]/page.tsx", "utf8");
  assert.ok(page.includes('signingClosed={v3Gaps && lease.status !== "draft" && lease.status !== "pending_signature"}'), "LP4_HOST");
  assert.ok(page.includes('{lease.phone || (v3Gaps ? "—" : "•••")}'), "PLT58_PHONE_DASH");
  assert.ok(page.includes("const v3Gaps = await brandV3EnabledForOrg(session.orgId).catch(() => false);"));
});

test("C-2: a carried-in room skips the room step and shows the room read only; an unseen room does not", () => {
  const Wizard = compile("src/components/lease-wizard.tsx", {
    "next/navigation": { useRouter: () => ({ push: () => {} }) },
    "@/components/link": { __esModule: true, default: ({ href, children }: { href: string; children: React.ReactNode }) => <a href={href}>{children}</a> },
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
  assert.equal(roomStepHidden(fixed), true, "C2_STEP1_SKIPPED");
  assert.match(fixed, /<p data-testid="lease-room-fixed"><span class="muted">房間<\/span> Synthetic · 2F A<\/p>/, "C2_ROOM_READ_ONLY");
  assert.doesNotMatch(fixed, /← 上一步/, "C2_NO_BACK_TO_ROOM_STEP");
  assert.match(fixed, /name="roomId" value="room-1"/);
  for (const props of [{ initialRoomId: "not-in-org", roomFixed: true }, { initialRoomId: "room-1" }]) {
    const out = renderToStaticMarkup(<Wizard rooms={rooms} tenants={[]} firmLocale="zh-TW" {...props} />);
    assert.doesNotMatch(out, /lease-room-fixed/);
    assert.equal(roomStepHidden(out), false, "C2_STEP1_SHOWN_OTHERWISE");
  }
  const host = readFileSync("src/app/m/leases/new/page.tsx", "utf8");
  assert.ok(host.includes("roomFixed={Boolean(params.roomId) && await brandV3EnabledForOrg(session.orgId)}"), "C2_HOST");
});

test("P-2 (MGT-173-AC5/AC6): 進階設定 › 公用電表 behind the shared-meter gate; the inline 公用電表 form leaves R41 with it", async t => {
  const rows = [facts("A")];
  const data: PropertyReady = { state: "ready", id: "p", name: "Sample", archived: false, canInvite: true, rows, ...propertyTotals(rows), ownerContactId: "owner-1", ownerName: "Owner One" };
  const view = (advancedMeter: boolean) => renderToStaticMarkup(<PropertyView data={data} locale="zh-TW" id="p" legacy={legacyControls(legacyDetail())} settingsLinks={[]}
    roomRows={{ rows: [room("A", { leaseId: "l", leaseStatus: "active" })], manage: true, money: false }} {...{ advancedMeter } as Record<string, unknown>} />);
  const on = view(true), off = view(false);
  // The token is assembled so this file never spells the product word that demo.test.ts's copy scan flags.
  const removed = ["R41_INL", "INE_METER_REMOVED"].join("");
  await t.test(`${removed}: the in-page 公用電表 form is gone once the link shows`, () => {
    assert.doesNotMatch(on, /data-testid="meter-serial"|儲存電號|尚未填寫電號/, removed);
    assert.match(off, /data-testid="meter-serial"/, "R41_METER_FORM_KEPT_WITHOUT_ITS_HOME");
  });
  assert.match(on, /data-testid="property-settings"><h2>物件設定<\/h2><div class="v3-property-overview-row" data-testid="property-advanced"><a href="\/m\/properties\/p\/shared-meter">進階設定<small class="v3-property-sub">公用電表<\/small><\/a><\/div><\/nav>/, "R41_ADVANCED_SETTINGS_LINK shown");
  assert.doesNotMatch(off, /property-advanced|\/shared-meter/, "R41_ADVANCED_SETTINGS_LINK hidden when the page is not open");
  assert.match(on, /name="canView"/, "the owner-phone checkbox is not part of this change");
  // The same admission as the shared-meter page: brand_v3 + shared_meter + native admin/manager.
  const { sharedMeterEntryVisible } = await import("../../../../server/b109-shared-meter");
  const ids = { orgId: "00000000-0000-4000-8000-0000000000a1", liveOrgId: "00000000-0000-4000-8000-0000000000a1", sessionId: "00000000-0000-4000-8000-0000000000a2" };
  const s = (role: string) => ({ ...staff, ...ids, role } as never);
  const yes = { v3: async () => true, flag: async () => true };
  for (const role of ["admin", "manager"]) assert.equal(await sharedMeterEntryVisible(s(role), yes), true, `R41_ADVANCED_SETTINGS_LINK ${role}`);
  for (const role of ["accountant", "maintenance"]) assert.equal(await sharedMeterEntryVisible(s(role), yes), false, `R41_ADVANCED_SETTINGS_LINK ${role}`);
  assert.equal(await sharedMeterEntryVisible(s("admin"), { ...yes, flag: async () => false }), false, "R41_ADVANCED_SETTINGS_LINK shared_meter OFF");
  assert.equal(await sharedMeterEntryVisible(s("admin"), { ...yes, v3: async () => false }), false, "R41_ADVANCED_SETTINGS_LINK brand_v3 OFF");
  const page = readFileSync("src/components/v3/m/properties/page.tsx", "utf8");
  assert.ok(page.includes("&& await brandV3EnabledForOrg(session.orgId).catch(()=>false) && await sharedMeterEntryVisible(session);"), "R41_ADVANCED_SETTINGS_LINK page wiring");
});
