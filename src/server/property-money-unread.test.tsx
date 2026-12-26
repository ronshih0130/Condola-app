import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import React, { type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { PropertyV4 } from "../components/v4/property";
import { RoomV4 } from "../components/v4/room";
import { PropertyView } from "../components/v3/m/properties/property";
import { Mgt178RoomView, type Mgt178Model } from "../components/v3/m/properties/room-page";
import { rowUrgencies, propertyUrgency } from "../components/v3/m/properties/overview-rules";
import type { LegacyPropertyControls } from "../components/v3/m/properties/legacy-controls";
import type { Mgt172Rooms } from "../components/v3/m/properties/room-rows";
import { centerCopy } from "../i18n/lanes/notification-center";
import type { PropertyReady } from "./b3-property";
import { propertyRoomState, propertyTotals } from "./b3-property-rules";
import { FlowError } from "./errors";
import { readMoneyPage } from "./money-page";
import { can } from "./perms";

// 12/24: when the month's bills or payment reports cannot be read, the property and room pages say so where the rent and
// the task would stand. Before, a reported payment vanished and 「還有 1 件待補資料。」 stood alone, as if that were all.
(globalThis as { React?: typeof React }).React = React;
type Session = LegacyPropertyControls["session"];
const say = centerCopy("zh-TW").unknown, task = { v3: "A 的租客已回報 12 月租金，待你確認。", v4: "A 的租客已回報 12 月帳單，待你確認。" }, gap = "還有 1 件待補資料。";
const session: Session = { userId: "user", sessionId: "session", email: "", name: "", kind: "staff", role: "admin", orgId: "org", liveOrgId: "org", environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null };
const facts = { unitId: "u", kind: "room" as const, unitLabel: "3F", floor: "3", roomType: "suite" as const, addressReady: true, ownerReady: true, moneyReady: true, tenantReady: true, leaseStatus: "active" as const, endDate: "2028-10-01" };
const rows = ["A", "B"].map(id => propertyRoomState({ ...facts, id, label: id }));
const data: PropertyReady = { state: "ready", id: "p", name: "示範公寓", archived: false, canInvite: true, rows, ...propertyTotals(rows), ownerContactId: "owner", ownerName: "示範屋主" };
const detail: LegacyPropertyControls["detail"] = { property: { id: "p", name: "示範公寓", address_display: "示範路 1 號", currency: "TWD", rental_mode: "by_room", archiveState: "active" },
  owner: null, rooms: [], wholes: [], byRoomUnits: [], meterSerial: null, repairs: [] };

type Broken = "ok" | "more reports" | "bills" | "reports" | "reports, none waiting" | "both" | "rentRoll" | "refused";
/** The real room reader over the real money page; only the database reads are replaced. */
async function read(broken: Broken, who: Session = session, of = data): Promise<Mgt172Rooms> {
  const bill = (id: string, status: string) => ({ leaseId: `lease-${id}`, status, dueDate: "2026-12-05", propertyToday: "2026-12-24", remainingMinor: "690000", currency: "TWD" });
  const fail = () => { throw Object.assign(new Error("canceling statement due to statement timeout"), { code: "57014" }); };
  const bills = async () => broken === "bills" || broken === "both" ? fail()
    : { state: "ready", today: "2026-12-24", nextCursor: null, rows: [bill("A", broken === "reports, none waiting" ? "overdue" : "reported"), bill("B", "paid")] };
  const reports = async () => broken.startsWith("reports") || broken === "both" ? fail()
    : { state: "ready", today: "2026-12-24", nextCursor: broken === "more reports" ? "next" : null, attached: [{ id: "r", amountMinor: "400000", currency: "TWD", billRows: [{ month: "2026-12", leaseId: "lease-A" }] }], other: [] };
  const mocks: Record<string, unknown> = {
    "./b017-custom-role-governance": { guardEffectiveSession: async (s: unknown) => s, withEffectiveReadAuthority: async (_c: unknown, _s: unknown, _k: unknown, run: () => unknown) => run() },
    "./org-guard": { requireOrgScope: () => ({}) },
    "./db": { tx: async (_id: unknown, run: (c: unknown) => unknown) => run({ query: async () => ({ rows: rows.map(row => ({ id: row.id, lease_id: `lease-${row.id}` })) }) }) },
    "./property-occupancy": { propertyTargetsSql: () => "", propertyLeaseStatusSql: () => "" },
    "./perms": { can }, "./room-invite": { roomInviteEnabledForOrg: async () => true, readFreeRoomInvites: async (_s: unknown, ids: string[]) => new Map(ids.map(id => [id, []])) }, "./org-country": { loadOrgCountry: async () => undefined },
    "./b3-lease-panel": { brandLeasePanels: async () => new Map() }, "./b3-tenant-one": { tenantOverviewEnabledForOrg: async () => false },
    "./queries": { rentRoll: async () => {
      if (broken === "rentRoll") fail();
      if (broken === "refused") throw new FlowError("errors.forbidden");
      return rows.map(row => ({ property_id: "p", space_id: row.id, lease_id: `lease-${row.id}`, rent: "1200000", currency: "TWD" }));
    } },
    "./b3-money-month": { moneyMonthBills: bills, moneyMonthReports: reports },
    "./money-page": { ...createRequire(`${process.cwd()}/src/server/x.ts`)("./money-page") as object,
      readMoneyPage: (s: Session, params: object, given: object) => readMoneyPage(s, params, { reports, now: () => new Date("2026-12-24T04:00:00Z"), ...given } as never) },
  };
  const file = "src/server/mgt172-room-rows.ts", loaded = { exports: {} as { readMgt172RoomRows: (...args: unknown[]) => Promise<Mgt172Rooms> } };
  const source = ts.transpileModule(readFileSync(file, "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  new Function("require", "exports", "module", source)((name: string) => { if (!(name in mocks)) throw new Error(`not expected: ${name}`); return mocks[name]; }, loaded.exports, loaded);
  return loaded.exports.readMgt172RoomRows(who, of, detail, true);
}
const quiet = async <T,>(run: () => Promise<T>) => { const error = console.error; console.error = () => {}; try { return await run(); } finally { console.error = error; } };

const plain = (node: React.ReactElement) => renderToStaticMarkup(<AppRouterContext.Provider value={{ refresh() {}, push() {} } as never}>{node}</AppRouterContext.Provider>).replaceAll("<!-- -->", "");
const legacy = (who: Session) => ({ session: who, detail, actionSetMeter: async () => {}, actionPhoneVisibility: async () => {} });
/** Both property pages with one thing missing, so that the 「待補資料」 line has something to say. */
const pages = (roomRows: Mgt172Rooms, who: Session = session) => {
  const shared = { data, locale: "zh-TW" as const, id: "p", legacy: legacy(who), roomRows, moneyMissing: true, urgencyFacts: [], settingsLinks: [] };
  return { v3: plain(<PropertyView {...shared} />), v4: plain(<PropertyV4 {...shared} todos={rowUrgencies(roomRows)} now={new Date("2026-12-24T04:00:00Z")} />) };
};
const roomPages = (roomRows: Mgt172Rooms) => {
  const own = { ...roomRows, rows: roomRows.rows.filter(row => row.id === "A") };
  const model = { space: { kind: "room", id: "A", label: "A", unitLabel: "3F", propertyId: "p", propertyName: "示範公寓", currency: "TWD" }, rows: own, lease: null,
    urgency: propertyUrgency(rows.slice(0, 1), own, [], 0), units: 1, today: "2026-12-24", money: own.money, editable: false } as unknown as Mgt178Model;
  const shared: ComponentProps<typeof Mgt178RoomView> = { model, locale: "zh-TW" };
  return { v3: plain(<Mgt178RoomView {...shared} />), v4: plain(<RoomV4 {...shared} />) };
};
const times = (text: string, part: string) => text.split(part).length - 1;

test("everything read: the reported payment stands there and the sentence does not", async () => {
  const all = await read("ok"), page = pages(all), room = roomPages(all);
  assert.equal("moneyUnread" in all, false);
  assert.match(page.v4, /(?:，|>)NT\$4,000</, "what the tenant reported, not the rent of NT$12,000");
  for (const out of [...Object.values(page), ...Object.values(room)]) assert.doesNotMatch(out, new RegExp(say));
  for (const look of ["v3", "v4"] as const) { const out = page[look]; assert.match(out.replace(/<[^>]+>/g, ""), new RegExp(task[look])); assert.doesNotMatch(out, new RegExp(gap)); }
});

for (const [name, broken] of [["the bills fail", "bills"], ["only the reports fail", "reports"], ["both fail", "both"], ["the rent list fails", "rentRoll"]] as const)
  test(`${name}: both looks say so at the task and at the rent, and the missing data does not stand alone`, async () => {
    const all = await quiet(() => read(broken));
    assert.equal(all.moneyUnread, true);
    assert.equal(all.money, broken === "reports", "with only the reports missing the rents stay");
    assert.equal(all.rows[0].rent?.status ?? null, null, "a reported bill is never shown from half a read");
    for (const [look, out] of Object.entries(pages(all))) {
      assert.equal(times(out, 'data-testid="money-unread-task"'), 1, look);
      assert.equal(times(out, 'data-testid="money-unread"'), 1, look);
      assert.ok(times(out, say) >= 2, look);
      assert.ok(out.indexOf(say) < out.indexOf(gap), `${look}: the sentence comes before the missing data`);
      assert.doesNotMatch(out, /待你確認/, look);
    }
    for (const [look, out] of Object.entries(roomPages(all))) assert.equal(times(out, 'data-testid="money-unread-task"'), 1, `room page ${look}`);
  });

test("more payments wait than one read holds: the task stands there without an amount, for a second one could be missing", async () => {
  const all = await read("more reports"), out = pages(all).v4; assert.equal(all.rows[0].rent?.waits, undefined);
  assert.match(out.replace(/<[^>]+>/g, ""), new RegExp(task.v4)); assert.doesNotMatch(out, /NT\$4,000/);
});

test("only the reports fail: a page where no payment is reported has everything and says nothing", async () => {
  const none = await quiet(() => read("reports, none waiting"));
  assert.equal("moneyUnread" in none, false);
  assert.deepEqual(none.rows.map(row => row.rent?.status), ["overdue", "paid"]);
  assert.match(pages(none).v4, /(?:，|>)NT\$6,900</, "what is still open of the bill, not the rent");
  // The page of a room reads its own room only: B is paid, A's report is A's.
  for (const [id, unread] of [["A", true], ["B", undefined]] as const) assert.equal((await quiet(() => read("reports", session, { ...data, rows: rows.filter(row => row.id === id) }))).moneyUnread, unread, id);
});

test("someone who may not see money, and a refusal, get the same page as before", async () => {
  const maintenance: Session = { ...session, role: "maintenance" };
  assert.equal(can(maintenance, "stmt.view"), false);
  for (const all of [await read("bills", maintenance), await read("both", maintenance), await quiet(() => read("refused"))]) {
    assert.equal("moneyUnread" in all, false);
    assert.equal(all.money, false);
    for (const out of [...Object.values(pages(all, maintenance)), ...Object.values(roomPages(all))]) assert.doesNotMatch(out, new RegExp(say));
  }
});

test("someone who may see bills but not payment reports is not told that a read failed", async () => {
  const viewer: Session = { ...session, customRole: { orgId: "org", userId: "user", sessionId: "session", nativeRole: "admin", keys: ["props.view", "stmt.view"], photos: false, audit: false } };
  assert.deepEqual([can(viewer, "stmt.view"), can(viewer, "pay.record")], [true, false]);
  const all = await read("reports", viewer);
  assert.equal("moneyUnread" in all, false);
  assert.equal(all.rows[1].rent?.status, "paid");
});
