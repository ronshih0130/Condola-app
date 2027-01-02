/** MGT-178 room page (hub stories.md MGT-178 AC1–AC8, screens.md Round 49, room-1214 frames 1–5). Each assert message
 * carries an MGT178_* token. Rendering is static; DB behaviour lives in src/server/mgt178-room.integration.test.ts. */
import React from "react";
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import ts from "typescript";
import { renderToStaticMarkup } from "react-dom/server";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import * as roomPage from "./room-page";
import { Mgt178RoomView, type Mgt178Model } from "./room-page";
import * as overviewRules from "./overview-rules";
import { roomLine1, roomLine2, validateRoomValues, mgt178RoomHrefs, placeIn, type Mgt178Lease } from "./room-page-rules";
import { missingPropertyItems } from "./overview-rules";
import { propertyRoomState } from "../../../../server/b3-property-rules";
import { mgt178CanEdit, saveMgt178Space } from "../../../../server/mgt178-room";
import { withoutMgt178HostEdits, MGT178_HOST_EDITS } from "../../../../server/mgt178-reviewed-edits";
import type { Mgt172Room, Mgt172Rooms } from "./room-rows";
import type { Session } from "../../../../server/types";

const router = { back() {}, forward() {}, refresh() {}, push() {}, replace() {}, prefetch() {} };
const render = (node: React.ReactElement) => renderToStaticMarkup(<AppRouterContext.Provider value={router}>{node}</AppRouterContext.Provider>);
const today = "2026-12-15";
const own: Mgt172Room = { id: "r3g", label: "3G", place: "信義路公寓 3F 3G", leaseId: "lease-3g", leaseStatus: "active", tenantHref: "/m/tenants/t1",
  personName: "鄭雅婷", rent: { amount: "1100000", currency: "TWD", status: "overdue", dueDate: "2026-12-05" } };
const neighbour: Mgt172Room = { id: "r3h", label: "3H", place: "信義路公寓 3F 3H", leaseId: "lease-3h", leaseStatus: "active", tenantHref: "/m/tenants/t2",
  personName: "Other Tenant 3H", rent: { amount: "990000", currency: "TWD", status: "paid" } };
const lease: Mgt178Lease = { status: "active", startDate: "2025-10-01", endDate: "2027-09-30", tenant: "鄭雅婷" };
function model(over: Partial<Mgt178Model> = {}, space: Partial<Mgt178Model["space"]> = {}, rows: Partial<Mgt172Rooms> = {}): Mgt178Model {
  return {
    space: { kind: "room", id: "r3g", propertyId: "p1", propertyName: "信義路公寓", currency: "TWD", unitId: "u3", unitLabel: "3F", label: "3G",
      floor: "3 樓", roomType: "suite", area: "8.00", rentMinor: "1200000", electricity: "submeter", notes: null, rate: null, rateReason: null, country: "TW", ...space },
    rows: { manage: true, money: true, month: "12", rows: [own, neighbour], ...rows },
    lease, units: 1, today, money: true, editable: true,
    urgency: { kind: "overdue", roomId: "r3g", date: "2026-12-05", href: "/m/leases/lease-3g", label: "3G", tone: "danger" }, ...over,
  };
}
const view = (m: Mgt178Model, props: Partial<React.ComponentProps<typeof Mgt178RoomView>> = {}) =>
  render(<Mgt178RoomView model={m} locale="zh-TW" archiveEntry={<button data-testid="archive">封存</button>} auditHistory={<div data-testid="audit"/>} canAudit {...props} />);

test("MGT178_ROW1: MGT-174-AC1 states for this room, the two room-only states and the fallbacks", () => {
  const line = (l: Mgt178Lease | null, invite?: Mgt172Room["invite"], kind: "room" | "whole_unit" = "room", place = "3G") =>
    roomLine1({ kind, place, lease: l, invite, today, locale: "zh-TW" });
  assert.equal(line(lease), "鄭雅婷住 3G，租約到 2027-09-30。", "MGT178_ROW1_ACTIVE");
  assert.equal(line({ ...lease, status: "pending_signature", startDate: "2027-01-01" }), "鄭雅婷將住 3G，2027-01-01 起租。", "MGT178_ROW1_FUTURE");
  assert.equal(line({ ...lease, status: "active", startDate: "2027-01-01" }), "鄭雅婷將住 3G，2027-01-01 起租。", "MGT178_ROW1_ACTIVE_NOT_STARTED");
  assert.equal(line({ ...lease, status: "draft", startDate: "2027-01-01" }), "鄭雅婷將住 3G，2027-01-01 起租。", "MGT178_ROW1_DRAFT");
  assert.equal(line(null, { state: "joined", contactId: "c", name: "陳怡如" }, "room", "3C"), "陳怡如已加入 3C，尚未建立租約。", "MGT178_ROW1_JOINED");
  assert.equal(line(null, { state: "pending", inviteId: "i", contactId: "c", name: "陳怡如", invitedAt: "", maskedEmail: "" }, "room", "3C"),
    "陳怡如已受邀加入 3C，尚未建立租約。", "MGT178_ROW1_INVITED");
  assert.equal(line(null), "此房間待出租。", "MGT178_ROW1_VACANT_ROOM");
  assert.equal(line(null, undefined, "whole_unit", "5F"), "此單位待出租。", "MGT178_ROW1_VACANT_UNIT");
  assert.equal(line({ ...lease, tenant: null }), "此房間的租約尚未指定租客。", "MGT178_ROW1_NO_TENANT");
  assert.equal(line({ ...lease, tenant: null }, undefined, "whole_unit", "5F"), "此單位的租約尚未指定租客。", "MGT178_ROW1_NO_TENANT_UNIT");
  assert.equal(line({ ...lease, endDate: null }), undefined, "MGT178_ROW1_FALLBACK");
  assert.equal(line(lease, undefined, "room", "雅房一"), "鄭雅婷住雅房一，租約到 2027-09-30。", "MGT178_ROW1_CJK_NO_SPACE");
  assert.equal(placeIn("住", "整戶", "，"), "住整戶，");
});

test("MGT178_ROW2: MGT-173 items 1, 2, 3 and 5 only; item 3 without a lease opens the tenant page's invite card", () => {
  const failed = { kind: "inviteFailed" as const, roomId: "r3g", label: "3G", tone: "danger" as const };
  assert.equal(roomLine2({ kind: "joined", roomId: "r3g", label: "3G", tone: "warn" }, own), undefined, "MGT178_ROW2_JOINED");
  assert.equal(roomLine2({ kind: "missing", count: 2, href: "#property-missing", tone: "warn" }, own), undefined, "MGT178_ROW2_MISSING");
  assert.equal(roomLine2(failed, { ...own, leaseId: null, leaseStatus: null })?.href, "/m/tenants/t1#tenant-invite", "MGT178_ROW2_INVITE_TENANT");
  assert.equal(roomLine2({ ...failed, href: "/m/leases/lease-3g#tenant-invite" }, own)?.href, "/m/leases/lease-3g#tenant-invite", "MGT178_ROW2_INVITE_LEASE");
  for (const kind of ["overdue", "reported", "renewal"] as const)
    assert.equal(roomLine2({ kind, roomId: "r3g", label: "3G", tone: "warn", href: "/x" }, own)?.kind, kind, `MGT178_ROW2_KEEP ${kind}`);
  const html = view(model());
  assert.match(html, /data-tone="danger"><a href="\/m\/leases\/lease-3g">3G<\/a> 的 12 月租金逾期未繳。/, "MGT178_ROW2_RENDER");
});

test("MGT178_HEADER: title, crumb, property link (with 戶 when ≥2), 更多 outline; 整戶 for a blank 整層 unit", () => {
  const html = view(model());
  assert.match(html, /<h1 data-testid="mgt178-title">3G<\/h1>/, "MGT178_HEADER_TITLE");
  assert.match(html, /<a href="\/m\/properties">物件與租客<\/a> › <a href="\/m\/properties\/p1">信義路公寓<\/a> › <span>3G<\/span>/, "MGT178_HEADER_CRUMB");
  assert.match(html, /data-testid="mgt178-property"><a href="\/m\/properties\/p1">信義路公寓<\/a>/, "MGT178_HEADER_PROPERTY");
  assert.match(view(model({ units: 2 })), /<a href="\/m\/properties\/p1">信義路公寓・3F<\/a>/, "MGT178_HEADER_UNIT");
  assert.match(html, /<summary class="btn">更多<\/summary>/, "MGT178_HEADER_MORE");
  assert.match(html, /鄭雅婷住 3G，租約到 2027-09-30。/, "MGT178_HEADER_ROW1");
  const whole = view(model({ lease: null, urgency: undefined }, { kind: "whole_unit", id: "w5", label: "", unitLabel: "", roomType: null },
    { rows: [{ ...own, id: "w5", label: "", leaseId: null, leaseStatus: null }] }));
  assert.match(whole, /<h1 data-testid="mgt178-title">整戶<\/h1>/, "MGT178_HEADER_WHOLE");
  assert.match(whole, /此單位待出租。/, "MGT178_HEADER_WHOLE_VACANT");
  // No page-level solid button: the only solid one is 「儲存」 inside the dialog.
  assert.doesNotMatch(whole.split("<dialog")[0], /v3k-btn-solid|btn pri/, "MGT178_NO_SOLID_BUTTON");
});

test("MGT178_ROW: only this room's MGT-172 row, no card heading, no row click (privacy: no other tenant on the page)", () => {
  const html = view(model());
  assert.equal(html.match(/data-testid="mgt172-room-row"/g)?.length, 1, "MGT178_ROW_ONE");
  assert.doesNotMatch(html, /Other Tenant 3H|3H|lease-3h|t2/, "MGT178_PRIVACY_NEIGHBOUR");
  assert.doesNotMatch(html, /<h2>房間<\/h2>/, "MGT178_ROW_HEADING");
  assert.doesNotMatch(html, /mgt178-room-link/, "MGT178_ROW_NO_CLICK");
  assert.match(html, /data-testid="mgt172-lease-link" href="\/m\/leases\/lease-3g">租約<\/a>/, "MGT178_ROW_LEASE_LINK");
});

test("MGT178_FACTS: 房間資料 rows, 「—」 for empty, 月租 only without a lease that has not ended, 單位 only with ≥2 戶", () => {
  const let_ = view(model());
  const fact = (html: string, key: string) => html.match(new RegExp(`data-testid="mgt178-fact-${key}"><dt>([^<]*)</dt><dd[^>]*>([^<]*)</dd>`))?.slice(1);
  assert.deepEqual(fact(let_, "roomType"), ["房型", "套房"], "MGT178_FACTS_TYPE");
  assert.deepEqual(fact(let_, "area"), ["坪數", "8 坪"], "MGT178_FACTS_AREA");
  assert.deepEqual(fact(let_, "electricity"), ["電費方式", "各房獨立電表"], "MGT178_FACTS_ELEC");
  assert.deepEqual(fact(let_, "floor"), ["樓層", "3 樓"], "MGT178_FACTS_FLOOR");
  assert.deepEqual(fact(let_, "notes"), ["備註", "—"], "MGT178_FACTS_DASH");
  assert.equal(fact(let_, "rent"), undefined, "MGT178_FACTS_RENT_HIDDEN_WHILE_LET");
  assert.equal(fact(let_, "unit"), undefined, "MGT178_FACTS_UNIT_ONE");
  const vacant = view(model({ lease: null, urgency: undefined, units: 2 }, { area: null, electricity: null }, { rows: [{ ...own, leaseId: null, leaseStatus: null, rent: undefined }] }));
  assert.deepEqual(fact(vacant, "rent"), ["月租", "NT$12,000"], "MGT178_FACTS_RENT");
  assert.deepEqual(fact(vacant, "unit"), ["單位", "3F"], "MGT178_FACTS_UNIT");
  assert.deepEqual(fact(vacant, "area"), ["坪數", "—"], "MGT178_FACTS_AREA_DASH");
  assert.match(vacant, /此房間待出租。/);
  const whole = view(model({ lease: null }, { kind: "whole_unit", roomType: null }));
  assert.equal(fact(whole, "roomType"), undefined, "MGT178_FACTS_WHOLE_NO_TYPE");
});

test("MGT178_AC4_DIALOG: 房間資料 dialog fields, options, buttons; 月租 only under the boundary", () => {
  const html = view(model({ lease: null }, {}, { rows: [{ ...own, leaseId: null, leaseStatus: null }] }));
  assert.match(html, /<dialog[^>]*data-testid="mgt178-dialog"[^>]*><h2 id="mgt178-dialog-title">房間資料<\/h2>/, "MGT178_AC4_TITLE");
  for (const name of ["label", "roomType", "area", "rent", "electricity", "notes"]) assert.match(html, new RegExp(`name="${name}"`), `MGT178_AC4_FIELD ${name}`);
  assert.match(html, /value="3G"/, "MGT178_AC4_PREFILL_LABEL");
  assert.match(html, /<option value="suite" selected="">套房<\/option><option value="shared_bath">雅房<\/option><option value="studio">獨立套房<\/option><option value="other">其他<\/option>/, "MGT178_AC4_TYPES");
  assert.match(html, /<option value="">未設定<\/option><option value="submeter" selected="">各房獨立電表<\/option><option value="shared">含在租金<\/option><option value="tenant_direct">租客自繳台電<\/option><\/select>/, "MGT178_AC4_ELEC");
  assert.match(html, /value="12000"/, "MGT178_AC4_RENT");
  assert.match(html, /（選填）/, "MGT178_AC4_OPTIONAL");
  assert.match(html, />儲存<\/span><span class="v3k-btn-busy">儲存中…<\/span>/, "MGT178_AC4_SAVING");
  assert.match(html, /v3k-btn-text" data-testid="mgt178-cancel"[^>]*>取消<\/button>/, "MGT178_AC4_CANCEL");
  assert.doesNotMatch(view(model()), /name="rent"/, "MGT178_AC4_RENT_HIDDEN_WHILE_LET");
  const whole = view(model({ lease: null }, { kind: "whole_unit", roomType: null }));
  assert.match(whole, /單位號碼<span class="v3k-field-mark">（選填）<\/span>/, "MGT178_AC4_UNIT_NUMBER");
  assert.doesNotMatch(whole, /name="roomType"/, "MGT178_AC4_WHOLE_NO_TYPE");
});

test("MGT178_ELECTRICITY: each stored way reads as what it does, is offered once and stays as it is stored", () => {
  const seen = (space: Partial<Mgt178Model["space"]>) => {
    const html = view(model({}, space)), select = html.match(/<select[^>]*name="electricity"[^>]*>([\s\S]*?)<\/select>/)![1];
    const options = [...select.matchAll(/<option value="([^"]*)"( selected="")?>([^<]*)</g)].map(([, value, on, label]) => ({ value, label, on: !!on }));
    assert.equal(new Set(options.map(option => option.label)).size, options.length, `two choices with the same words: ${options.map(option => option.label)}`);
    const fact = html.match(/data-testid="mgt178-fact-electricity"><dt>[^<]*<\/dt><dd[^>]*>([^<]*)</)![1], chosen = options.find(option => option.on)!;
    assert.equal(chosen.value, space.electricity ?? "", "a save for another reason sends what is stored");
    assert.equal(fact, chosen.label);
    assert.doesNotMatch(html, /共同電表|分表/);
    assert.equal(/由各房平均分攤整張帳單時，請到「編輯物件」設定。/.test(html), space.kind !== "whole_unit");
    return [fact, options.map(option => option.label).join(" ")];
  };
  const room = "未設定 各房獨立電表 含在租金 租客自繳台電", home = "未設定 依電表度數 含在租金 租客自繳台電", whole = { kind: "whole_unit", roomType: null } as const;
  assert.deepEqual(seen({ electricity: "shared" }), ["含在租金", room], "as 「屋主負擔（含在租金）」 of 編輯物件 stores it");
  assert.deepEqual(seen({ electricity: "by_reading" }), ["各房獨立電表", room]);
  assert.deepEqual(seen({ electricity: "submeter" }), ["各房獨立電表", room]);
  assert.deepEqual(seen({ electricity: "tenant_direct" }), ["租客自繳台電", room]);
  assert.deepEqual(seen({ electricity: null }), ["未設定", room]);
  assert.deepEqual(seen({ electricity: "even" }), ["平均分攤", `${room} 平均分攤`]);
  for (const electricity of ["submeter", "by_reading"]) assert.deepEqual(seen({ ...whole, electricity }), ["依電表度數", home]);
  // Newly chosen, a meter is stored as submeter for a home too: the official lease fills in its electricity terms only for that one.
  for (const electricity of [null, "shared", "tenant_direct"]) assert.match(view(model({}, { ...whole, electricity })), /<option value="submeter">依電表度數</, String(electricity));
  assert.match(view(model({}, { ...whole, electricity: "by_reading" })), /<option value="by_reading" selected="">依電表度數</);
  // Imported as in the rent, without a way of its own: the room is 未設定 and is offered the same four. The mark is a line of its own (below).
  assert.deepEqual(seen({ electricity: null, electricityIncluded: true }), ["未設定", room]);
  for (const unitElectricity of ["submeter", "by_reading", "even", "shared", "tenant_direct"]) assert.deepEqual(seen({ electricity: null, electricityIncluded: true, unitElectricity }), ["未設定", room], unitElectricity);
  assert.deepEqual(seen({ electricity: "submeter", electricityIncluded: true }), ["各房獨立電表", room]);
  assert.deepEqual(seen({ electricity: "shared", electricityIncluded: true }), ["含在租金", room], "chosen, on a room that was imported");
});

test("MGT178_ELECTRICITY_THREE: the room's own way, its home's and the import's mark are three lines; the last two only when there is something to say", () => {
  const lines = (space: Partial<Mgt178Model["space"]>) => {
    const html = view(model({}, space));
    const line = (key: string) => html.match(new RegExp(`data-testid="mgt178-fact-${key}"><dt>([^<]*)</dt><dd[^>]*>([^<]*)</dd>`))?.slice(1).join("：") ?? null;
    const chosen = html.match(/<select[^>]*name="electricity"[^>]*>([\s\S]*?)<\/select>/)![1].match(/<option value="([^"]*)" selected="">/)![1];
    return [line("electricity"), line("electricityHome"), line("electricityImported"), chosen];
  };
  const HOME = "沿用整戶電費方式", MARK = "匯入標記：含在租金";
  // Imported and not imported, the home without a way.
  assert.deepEqual(lines({ electricity: null, electricityIncluded: true }), ["電費方式：未設定", null, MARK, ""]);
  assert.deepEqual(lines({ electricity: null, electricityIncluded: false }), ["電費方式：未設定", null, null, ""]);
  assert.deepEqual(lines({ electricity: null }), ["電費方式：未設定", null, null, ""]);
  // The home has a way: listed as the home's, the room stays 未設定.
  for (const [unitElectricity, words] of [["submeter", "各房獨立電表"], ["by_reading", "各房獨立電表"], ["even", "平均分攤"], ["shared", "含在租金"], ["tenant_direct", "租客自繳台電"]]) {
    assert.deepEqual(lines({ electricity: null, unitElectricity }), ["電費方式：未設定", `${HOME}：${words}`, null, ""], unitElectricity);
    assert.deepEqual(lines({ electricity: null, unitElectricity, electricityIncluded: true }), ["電費方式：未設定", `${HOME}：${words}`, MARK, ""], unitElectricity);
    assert.deepEqual(lines({ electricity: "tenant_direct", unitElectricity }), ["電費方式：租客自繳台電", null, null, "tenant_direct"], "a way of its own: nothing is followed");
  }
  // 租客自繳, then cleared, then opened again: 未設定, and nothing says 自繳.
  assert.deepEqual(lines({ electricity: "tenant_direct", electricityIncluded: true }), ["電費方式：租客自繳台電", null, MARK, "tenant_direct"]);
  for (const electricityIncluded of [true, false]) {
    const cleared = lines({ electricity: null, electricityIncluded });
    assert.deepEqual(cleared, ["電費方式：未設定", null, electricityIncluded ? MARK : null, ""]);
    assert.doesNotMatch(cleared.join(), /自繳/);
  }
  // Chosen 含在租金: the room's own line says it; the mark stays what the import left.
  assert.deepEqual(lines({ electricity: "shared", electricityIncluded: true, unitElectricity: "submeter" }), ["電費方式：含在租金", null, MARK, "shared"]);
  assert.deepEqual(lines({ electricity: "shared" }), ["電費方式：含在租金", null, null, "shared"]);
  // A home let as a whole follows nothing.
  assert.deepEqual(lines({ kind: "whole_unit", roomType: null, electricity: null, electricityIncluded: true }), ["電費方式：未設定", null, MARK, ""]);
});

test("MGT178_ELECTRICITY_THREE_EN: the English page says the same three lines in the same cases as the Chinese one, and promises nothing about billing", () => {
  const lines = (locale: "zh-TW" | "en", space: Partial<Mgt178Model["space"]>) => {
    const html = view(model({}, space), { locale }).replace(/&#x27;/g, "'");
    const line = (key: string) => html.match(new RegExp(`data-testid="mgt178-fact-${key}"><dt>([^<]*)</dt><dd[^>]*>([^<]*)</dd>`))?.slice(1) ?? null;
    const chosen = html.match(/<select[^>]*name="electricity"[^>]*>([\s\S]*?)<\/select>/)![1].match(/<option value="([^"]*)" selected="">/)![1];
    return { head: line("electricity")![0], own: line("electricity")![1], home: line("electricityHome")?.join(": ") ?? null, mark: line("electricityImported")?.join(": ") ?? null, chosen };
  };
  const HOME = "Follows the home's way of charging", MARK = "Mark from the import: Included in the rent";
  const EN = { unset: "Not set", meter: "A meter for each room", included: "Included in the rent", direct: "Tenant pays Taipower", even: "Even split" };
  const cases: [Partial<Mgt178Model["space"]>, string, string | null, boolean][] = [
    [{ electricity: null, electricityIncluded: true }, EN.unset, null, true],
    [{ electricity: null, electricityIncluded: false }, EN.unset, null, false],
    [{ electricity: null }, EN.unset, null, false],
    ...([["submeter", EN.meter], ["by_reading", EN.meter], ["even", EN.even], ["shared", EN.included], ["tenant_direct", EN.direct]] as const).flatMap(([unitElectricity, words]) => [
      [{ electricity: null, unitElectricity }, EN.unset, words, false], [{ electricity: null, unitElectricity, electricityIncluded: true }, EN.unset, words, true],
      [{ electricity: "tenant_direct", unitElectricity }, EN.direct, null, false]] as [Partial<Mgt178Model["space"]>, string, string | null, boolean][]),
    [{ electricity: "tenant_direct", electricityIncluded: true }, EN.direct, null, true],
    [{ electricity: "shared", electricityIncluded: true, unitElectricity: "submeter" }, EN.included, null, true],
    [{ electricity: "shared" }, EN.included, null, false],
    [{ kind: "whole_unit", roomType: null, electricity: null, electricityIncluded: true }, EN.unset, null, true],
  ];
  for (const [space, own, followed, marked] of cases) {
    const en = lines("en", space), zh = lines("zh-TW", space), which = JSON.stringify(space);
    // The main line is told by its heading in each language, not only by the value chosen under it.
    assert.deepEqual([en.head, zh.head], ["Electricity", "電費方式"], which);
    assert.deepEqual(en, { head: "Electricity", own, home: followed && `${HOME}: ${followed}`, mark: marked ? MARK : null, chosen: space.electricity ?? "" }, which);
    assert.deepEqual([en.home === null, en.mark === null, en.chosen], [zh.home === null, zh.mark === null, zh.chosen], `the same lines in both languages: ${which}`);
    assert.doesNotMatch([en.own, en.home, en.mark].join(), /bill|[\u4e00-\u9fff]/i, which);
    assert.doesNotMatch([zh.own, zh.home, zh.mark].join(), /計費|[A-Za-z]/, which);
  }
  // 租客自繳, then cleared: Not set again, and nothing says the tenant pays.
  for (const electricityIncluded of [true, false]) assert.doesNotMatch(Object.values(lines("en", { electricity: null, electricityIncluded })).join(), /Tenant pays/);
});

test("MGT178_RATE: the price shows only for a meter, its reason only below a price; hidden, both keep what is stored", () => {
  const fields = (space: Partial<Mgt178Model["space"]>) => {
    const html = view(model({}, { rate: "6.5", rateReason: "公用電梯", ...space }));
    return ["rate", "rateReason"].map(name => { const [field] = html.match(new RegExp(`<input[^>]*name="${name}"[^>]*>`))!; return `${/type="hidden"/.test(field) ? "hidden" : "shown"} ${field.match(/ value="([^"]*)"/)![1]}`; });
  };
  for (const space of [{ electricity: "submeter" }, { electricity: "by_reading" }, { electricity: null, unitElectricity: "by_reading" }, { kind: "whole_unit" as const, electricity: "by_reading" }])
    assert.deepEqual(fields(space), ["shown 6.5", "shown 公用電梯"], JSON.stringify(space));
  for (const space of [{ electricity: null }, { electricity: "shared" }, { electricity: "tenant_direct" }, { electricity: "even" }, { electricity: "shared", unitElectricity: "submeter" }, { electricity: null, unitElectricity: "even" }])
    assert.deepEqual(fields(space), ["hidden 6.5", "hidden 公用電梯"], JSON.stringify(space));
  assert.deepEqual(fields({ electricity: "submeter", rate: null }), ["shown ", "hidden 公用電梯"]);
});

test("MGT178_AC5_ABSENT: no 屋主, 總度數, 台電帳單金額, 出租型態, 物件名稱 or 戶別 inputs; no 「編輯空間」 title", () => {
  const html = view(model({ lease: null }, {}, { rows: [{ ...own, leaseId: null, leaseStatus: null }] }));
  for (const name of ["ownerContactId", "taipowerKwh", "taipowerAmount", "propertyId", "floor"]) assert.doesNotMatch(html, new RegExp(`name="${name}"`), `MGT178_AC5_ABSENT ${name}`);
  for (const word of ["屋主", "總度數", "台電帳單", "出租型態", "物件名稱", "戶別", "編輯空間"]) assert.ok(!html.includes(word), `MGT178_AC5_ABSENT ${word}`);
  // Until 金流設定 › 電費規則 exists (MGT-90-AC5), 每度電價 stays on this page (AC5).
  assert.match(html, /name="rate"/, "MGT178_AC5_RATE_STAYS");
});

test("MGT178_ROLES: P-ACC/P-MNT and unknown roles never get 修改 or 封存; 看紀錄 only with the audit reader; repairs only with records", () => {
  const editor = view(model({ repairsHref: "/m/tickets?property=p1&room=r3g" }));
  assert.match(editor, /data-testid="mgt178-edit">修改<\/button>/, "MGT178_ROLES_EDIT");
  assert.match(editor, /data-testid="archive">封存/, "MGT178_ROLES_ARCHIVE");
  assert.match(editor, /<summary>看紀錄<\/summary>/, "MGT178_ROLES_AUDIT");
  assert.match(editor, /<a[^>]*href="\/m\/tickets\?property=p1&amp;room=r3g"[^>]*>修繕紀錄/, "MGT178_ROLES_REPAIRS");
  const readOnly = view(model({ editable: false }), { canAudit: false });
  for (const marker of ["mgt178-edit", "data-testid=\"archive\"", "看紀錄", "mgt178-dialog", "mgt178-repairs", "mgt178-more"])
    assert.ok(!readOnly.includes(marker), `MGT178_ROLES_READ_ONLY ${marker}`);
  const session = (role: string, kind = "staff") => ({ kind, role } as unknown as Session);
  assert.deepEqual(["admin", "manager", "accountant", "maintenance"].map(role => mgt178CanEdit(session(role))), [true, true, false, false], "MGT178_ROLES_SERVER");
  assert.equal(mgt178CanEdit(session("admin", "owner")), false, "MGT178_ROLES_NON_STAFF");
});

test("MGT178_SERVER_ROLE: the writer refuses a role without edit permission before any transaction", async () => {
  for (const role of ["accountant", "maintenance"] as const)
    await assert.rejects(() => saveMgt178Space({ kind: "staff", role, orgId: "o", userId: "u" } as unknown as Session, "room", "r",
      { label: "A", roomType: "suite", area: "", rent: "", electricity: "", notes: "", rate: "", rateReason: "" }), /errors.forbidden/, `MGT178_SERVER_ROLE ${role}`);
});

test("MGT178_VALIDATION: AC4 field errors", () => {
  const base = { label: "A", roomType: "suite", area: "", rent: "", electricity: "", notes: "", rate: "", rateReason: "" };
  assert.deepEqual(validateRoomValues("room", base, true), {}, "MGT178_VALIDATION_OK");
  assert.deepEqual(validateRoomValues("room", { ...base, label: "  " }, true), { label: "required" }, "MGT178_VALIDATION_LABEL");
  assert.deepEqual(validateRoomValues("whole_unit", { ...base, label: "" }, true), {}, "MGT178_VALIDATION_WHOLE_OPTIONAL");
  assert.deepEqual(validateRoomValues("room", { ...base, area: "0", rent: "-1" }, true), { area: "positive", rent: "positive" }, "MGT178_VALIDATION_POSITIVE");
  assert.deepEqual(validateRoomValues("room", { ...base, rent: "12,000" }, true), {}, "MGT178_VALIDATION_COMMA");
  assert.deepEqual(validateRoomValues("room", { ...base, rent: "0" }, false), {}, "MGT178_VALIDATION_RENT_HIDDEN");
});

test("MGT178_AC8_ENTRIES: 「補房型」 opens the room with the dialog on 房型; property rows open the room page", () => {
  const row = propertyRoomState({ id: "A", unitId: "u", kind: "room", label: "A", unitLabel: "3F", roomType: null, addressReady: true, ownerReady: true,
    moneyReady: true, tenantReady: true, leaseStatus: null });
  assert.deepEqual(missingPropertyItems([row], "p", false, false, true)[0], { key: "roomType", href: "/m/units/room/A?edit=roomType" }, "MGT178_AC8_FILL_TYPE");
  assert.deepEqual(mgt178RoomHrefs([{ id: "A", kind: "room" }, { id: "W", kind: "whole_unit" }]), { A: "/m/units/room/A", W: "/m/units/whole/W" }, "MGT178_AC8_ROWS");
  assert.match(readFileSync("src/components/v3/m/properties/property.tsx", "utf8"), /roomHref=\{legacy && !data\.archived && can\(legacy\.session,"props\.edit"\) \? mgt178RoomHrefs\(data\.rows\)/, "MGT178_AC8_PROPERTY_WIRED");
});

// Flag OFF parity: compile the live host page and the same page with only the MGT-178 edits reversed; with brand_v3 OFF
// (and with brand_v3 ON but the room row unavailable) both render the same bytes, and the new branch is never asked.
const requireHere = createRequire(import.meta.url);
function compile<T>(source: string, mocks: Record<string, unknown>): T {
  const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } });
  const exports = {};
  new Function("require", "exports", outputText)((name: string) => {
    if (name === "react/jsx-runtime") return requireHere(name);
    assert.ok(name in mocks, `Missing mock for ${name}`);
    return mocks[name];
  }, exports);
  return exports as T;
}
test("MGT178_FLAG_OFF_PARITY: OFF renders today's page byte for byte; the owner select keeps the property's owner", async () => {
  for (const [kind, file] of [["room", "src/app/m/units/room/[id]/page.tsx"], ["whole_unit", "src/app/m/units/whole/[id]/page.tsx"]] as const) {
    const live = readFileSync(file, "utf8");
    assert.equal(MGT178_HOST_EDITS[file].length, 2);
    for (const [v3, branch] of [[false, "never"], [true, "null"], [true, "page"]] as const) {
      const calls: string[] = [];
      const props = (name: string) => {
        const Mock = (p: Record<string, unknown>) => <pre data-mock={name}>{JSON.stringify(p, (_k, v) => typeof v === "function" ? "fn" : React.isValidElement(v) ? "el" : v)}</pre>;
        Mock.displayName = name;
        return Mock;
      };
      const mocks: Record<string, unknown> = {
        "@/components/v3/m/properties/room-host": { mgt178RoomPage: async (_s: Session, k: string) => {
          if (branch === "never") assert.fail("MGT178_FLAG_OFF_PARITY: OFF asked the MGT-178 branch");
          calls.push(`mgt178:${k}`); return branch === "page" ? <main data-testid="mgt178-host">MGT-178</main> : null; } },
        "@/server/room-invite": { roomInviteEnabledForOrg: async () => false },
        "@/server/b3-property": {}, "@/server/mgt172-room-rows": {}, "@/components/v3/m/properties/room-rows": {},
        "@/server/brand-v3": { brandV3EnabledForOrg: async () => v3 },
        "@/components/v3/m/archive/controls": { ArchiveEntryV3: props("ArchiveEntryV3") },
        "@/server/record-archive": { archiveScope: () => ({}), archiveView: async () => ({ state: "ready", observed: { inherited: [] } }) },
        "@/server/consent-gate": { requireCurrentConsent: async () => {} },
        "next/navigation": { notFound: () => assert.fail("not found"), redirect: () => assert.fail("redirect") },
        "@/components/record-archive-entry": { ArchiveEntry: props("ArchiveEntry") },
        "@/i18n": { makeT: () => (key: string) => key },
        "@/components/space-form": { SpaceForm: props("SpaceForm") }, "@/components/space-repairs": { SpaceRepairs: props("SpaceRepairs") },
        "@/components/ui": { ErrorBanner: props("ErrorBanner"), PageHeader: props("PageHeader") }, "@/server/actions": { actionUpdateSpace: () => {} },
        "@/server/portfolio": { majorField: (minor: string) => minor },
        "@/server/session": { getSession: async () => ({ orgId: "o", locale: "zh-TW", role: "admin" }) },
        "@/server/queries": {
          spaceEditor: async () => ({ id: "s", propertyId: "p1", ownerContactId: "owner-archived", floor: "3F", roomLabel: "A", roomType: "suite",
            area: "8", rentMinor: "100", currency: "TWD", electricityMethod: "submeter", ratePerKwh: "", rateCapReason: "", taipowerKwh: "1", taipowerAmountMinor: "2", notes: "" }),
          listOwners: async (_s: Session, propertyId?: string) => { calls.push(`owners:${propertyId}`); return [{ id: "owner-archived", name: "Archived owner" }]; },
          listProperties: async () => [{ id: "p1", name: "信義路公寓" }], spaceRepairs: async () => [], propertyDetail: async () => null,
        },
      };
      const page = async (source: string) => renderToStaticMarkup(await compile<{ default: (a: unknown) => Promise<React.ReactElement> }>(source, mocks)
        .default({ params: Promise.resolve({ id: "s" }), searchParams: Promise.resolve({}) }));
      const now = await page(live);
      if (branch === "page") { assert.match(now, /data-testid="mgt178-host"/, `MGT178_FLAG_ON_BRANCH ${kind}`); continue; }
      calls.length = 0;
      assert.equal(now, await page(withoutMgt178HostEdits(file, live)), `MGT178_FLAG_OFF_PARITY ${kind} v3=${v3}`);
      assert.ok(calls.includes("owners:p1"), `MGT178_OWNER_PRESELECT ${kind}: the legacy select loads the property's owners`);
      assert.match(now, /&quot;ownerContactId&quot;:&quot;owner-archived&quot;/, `MGT178_OWNER_PRESELECT ${kind}`);
    }
  }
});

test("MGT178_RENT_MONEY_GATE: 月租 needs the rows' money gate too; hidden means no fact, no field and no prefill", () => {
  const vacant = (money: boolean, rows?: Partial<Mgt172Rooms>) => view(model({ lease: null, urgency: undefined, money }, {},
    { rows: [{ ...own, leaseId: null, leaseStatus: null, rent: undefined }], ...rows }));
  assert.match(vacant(true), /data-testid="mgt178-fact-rent"/, "MGT178_RENT_MONEY_GATE shown");
  const hidden = vacant(false, { money: false });
  for (const marker of ["mgt178-fact-rent", 'name="rent"', "12000", "12,000"]) assert.ok(!hidden.includes(marker), `MGT178_RENT_MONEY_GATE ${marker}`);
});

// The host, compiled with its imports mocked: the live role, the forbidden path, room_invite and 看紀錄.
const S = (over: Partial<Session> = {}) => ({ kind: "staff", role: "manager", orgId: "o", userId: "u", locale: "zh-TW", ...over } as unknown as Session);
const space = model().space;
class FlowError extends Error { constructor(public key: string) { super(key); } }
function host(over: Record<string, Record<string, unknown>> = {}) {
  const calls: string[] = [];
  const mocks: Record<string, unknown> = {
    react: React, "next/navigation": { notFound: () => { throw new Error("NEXT_NOT_FOUND"); }, redirect: (url: string) => { throw new Error(`NEXT_REDIRECT ${url}`); } },
    "../../../../server/b3-property": { brandProperty: async () => ({ state: "ready", id: "p1", name: "信義路公寓", archived: false, canInvite: true,
      rows: [{ id: "r3g", unitId: "u3", kind: "room", label: "3G", unitLabel: "3F", leaseId: "lease-3g" }, { id: "r3h", unitId: "u3", kind: "room", label: "3H", unitLabel: "3F" }] }) },
    "../../../../server/queries": { propertyDetail: async () => ({ byRoomUnits: [{ id: "u3" }] }), spaceRepairs: async () => [] },
    "../../../../server/mgt172-room-rows": { mgt172MoneyAllowed: (s: Session) => s.role !== "maintenance", readMgt172RoomRows: async () => undefined },
    "../../../../server/b017-custom-role-governance": { guardEffectiveSession: async (s: Session) => { calls.push("live"); return { ...s, role: "admin" }; } },
    "../../../../server/b057-daily-ops-flags": { dailyOpsPanelEnabledForOrg: async () => false },
    "../../../../server/perms": { can: () => true, noPermHref: () => null },
    "../../../../server/errors": { FlowError, logServerError: () => calls.push("logged") },
    "../../../../server/record-archive": { archiveScope: () => ({}) },
    "../../../../server/mgt178-room": { mgt178CanEdit: () => true, readMgt178Leases: async () => ({ lease, next: null, former: null }),
      readMgt178Space: async (s: Session) => { calls.push(`space:${s.role}`); return space; } },
    "../../../audit-log": { AuditHistory: () => <div data-testid="audit" /> },
    "../archive/controls": { ArchiveEntryV3: () => <button data-testid="archive">封存</button> },
    "../../../../server/next-tenant": { readNextTenant: async () => null },
    "../utilities/property-electricity": { propertyElectricity: async () => undefined },
    "./overview-data": { readPropertyOverview: async () => ({ urgencyFacts: [], moneyMissing: false }) },
    "./overview-rules": overviewRules, "./room-page": roomPage,
    // Brand 4.0 is off here; src/server/brand-v4-room.test.tsx tests the switch.
    "../../../../server/brand-v4": { pageBrandV4: async () => false }, "../../../v4/room": {},
  };
  for (const [name, value] of Object.entries(over)) mocks[name] = { ...(mocks[name] as object), ...value };
  return { calls, mod: compile<typeof import("./room-host")>(readFileSync("src/components/v3/m/properties/room-host.tsx", "utf8"), mocks) };
}
/** The streamed body: find the async RoomBody element under the Suspense boundary and run it. */
async function body(element: React.ReactNode): Promise<string> {
  const find = (node: React.ReactNode): React.ReactElement | undefined => {
    if (!React.isValidElement(node)) return Array.isArray(node) ? node.map(find).find(Boolean) : undefined;
    const props = node.props as { live?: unknown; children?: React.ReactNode };
    return props.live ? node : find(props.children);
  };
  const room = find(element);
  assert.ok(room, "RoomBody element");
  return render(await (room.type as (p: unknown) => Promise<React.ReactElement>)(room.props));
}

test("MGT178_LIVE_ROLE_FORBIDDEN: a live role that lost access goes to the route's noperm page, never a 200 error card", async () => {
  const lost = { guardEffectiveSession: async () => { throw new FlowError("errors.forbidden"); } };
  const denied = host({ "../../../../server/b017-custom-role-governance": lost });
  await assert.rejects(() => denied.mod.mgt178RoomPage(S({ role: "admin" }), "room", "r3g"), /NEXT_REDIRECT \/m\/noperm\?need=props\.edit/, "MGT178_LIVE_ROLE_FORBIDDEN guard");
  assert.ok(!denied.calls.includes("logged"), "MGT178_LIVE_ROLE_FORBIDDEN logged");
  const read = host({ "../../../../server/mgt178-room": { readMgt178Space: async () => { throw new FlowError("errors.forbidden"); } } });
  await assert.rejects(() => read.mod.mgt178RoomPage(S(), "room", "r3g"), /NEXT_REDIRECT \/m\/noperm/, "MGT178_LIVE_ROLE_FORBIDDEN read");
  // In the streamed body too (a role changed between the two reads).
  const late = host({ "../../../../server/b3-property": { brandProperty: async () => { throw new FlowError("errors.forbidden"); } } });
  await assert.rejects(async () => body(await late.mod.mgt178RoomPage(S(), "room", "r3g")), /NEXT_REDIRECT \/m\/noperm/, "MGT178_LIVE_ROLE_FORBIDDEN body");
  // Anything else is the G-ERR card, logged.
  const broken = host({ "../../../../server/mgt178-room": { readMgt178Space: async () => { throw new Error("db"); } } });
  assert.match(render(await broken.mod.mgt178RoomPage(S(), "room", "r3g") as React.ReactElement), /再試一次/, "MGT178_ERROR_CARD");
  assert.ok(broken.calls.includes("logged"));
  // The space is read once, with the live session (the snapshot said manager, the live role is admin).
  const once = host();
  await body(await once.mod.mgt178RoomPage(S(), "room", "r3g"));
  assert.deepEqual(once.calls.filter(call => call.startsWith("space") || call === "live"), ["live", "space:admin"], "MGT178_SINGLE_READ");
});

test("MGT178_RENDERS_WITHOUT_ROOM_INVITE: brand_v3 alone shows the page; room_invite_v1 is never read by the page or its save", async () => {
  // compile() fails on any import without a mock, and no room-invite mock is given.
  const { mod } = host();
  const html = await body(await mod.mgt178RoomPage(S(), "room", "r3g"));
  assert.match(html, /<h1 data-testid="mgt178-title">3G<\/h1>/, "MGT178_RENDERS_WITHOUT_ROOM_INVITE page");
  assert.match(html, /鄭雅婷住 3G，租約到 2027-09-30。/, "MGT178_RENDERS_WITHOUT_ROOM_INVITE line 1");
  assert.match(html, /data-testid="mgt178-fact-rent"|data-testid="mgt178-facts"/, "MGT178_RENDERS_WITHOUT_ROOM_INVITE facts");
  assert.doesNotMatch(html, /mgt172-room-row/, "MGT178_RENDERS_WITHOUT_ROOM_INVITE no rows until R41");
  // With the R41 rows (B-040 link instead of the room invite) the room's own row is shown.
  // A vacant row, so only the money gate can hide 月租 (an active lease would hide it anyway).
  const vacantRows = (money: boolean): Mgt172Rooms => ({ manage: true, money, rows: [{ ...own, leaseId: null, leaseStatus: null, rent: undefined }] });
  const withRows = async (money: boolean) => body(await host({ "../../../../server/mgt172-room-rows": { readMgt172RoomRows: async () => vacantRows(money) },
    "../../../../server/mgt178-room": { readMgt178Leases: async () => ({ lease: null, next: null, former: null }) } }).mod.mgt178RoomPage(S(), "room", "r3g"));
  const hidden = await withRows(false);
  assert.equal(hidden.match(/data-testid="mgt172-room-row"/g)?.length, 1, "MGT178_RENDERS_WITHOUT_ROOM_INVITE row");
  assert.doesNotMatch(hidden, /mgt178-fact-rent|name="rent"/, "MGT178_RENT_MONEY_GATE rows.money");
  assert.match(await withRows(true), /data-testid="mgt178-fact-rent"[\s\S]*name="rent"/, "MGT178_RENT_MONEY_GATE rows.money control");
  for (const file of ["src/components/v3/m/properties/room-host.tsx", "src/server/mgt178-actions.ts"])
    assert.doesNotMatch(readFileSync(file, "utf8"), /room-invite|roomInviteEnabledForOrg/, `MGT178_RENDERS_WITHOUT_ROOM_INVITE ${file}`);
  // Without rows the money gate is the rows' own rule with the live role.
  const noMoney = await body(await host({ "../../../../server/b017-custom-role-governance": { guardEffectiveSession: async (s: Session) => ({ ...s, role: "maintenance" }) },
    "../../../../server/mgt178-room": { readMgt178Leases: async () => ({ lease: null, next: null, former: null }) } }).mod.mgt178RoomPage(S(), "room", "r3g"));
  assert.doesNotMatch(noMoney, /mgt178-fact-rent/, "MGT178_RENT_MONEY_GATE live role");
});

test("MGT178_AUDIT_READER: 看紀錄 follows loadAuditHistory (audit-read.ts:773): admin, custom roles only with the audit grant", async () => {
  const { mod } = host();
  assert.deepEqual(["admin", "manager", "accountant"].map(role => mod.mgt178CanAudit(S({ role } as Partial<Session>))), [true, false, false], "MGT178_AUDIT_READER roles");
  assert.equal(mod.mgt178CanAudit(S({ role: "admin", customRole: { audit: false } } as unknown as Partial<Session>)), false, "MGT178_AUDIT_READER custom");
  assert.match(readFileSync("src/server/audit-read.ts", "utf8"), /if \(session\.role !== "admin" \|\| \(session\.customRole && !session\.customRole\.audit\)/, "MGT178_AUDIT_READER source");
  assert.match(await body(await mod.mgt178RoomPage(S(), "room", "r3g")), /<summary>看紀錄<\/summary>/, "MGT178_AUDIT_READER admin page");
  // A live custom role without the audit grant: the rendered page has no 看紀錄.
  const custom = host({ "../../../../server/b017-custom-role-governance": { guardEffectiveSession: async (s: Session) => ({ ...s, role: "admin", customRole: { audit: false } }) } });
  assert.doesNotMatch(await body(await custom.mod.mgt178RoomPage(S(), "room", "r3g")), /看紀錄/, "MGT178_AUDIT_READER custom page");
});
