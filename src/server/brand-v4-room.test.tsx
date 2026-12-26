import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import React, { type ComponentProps, type ReactElement, type ReactNode } from "react";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { RoomErrorV4, RoomLoadingV4, RoomV4 } from "../components/v4/room";
import { Mgt178RoomError, Mgt178RoomLoading, Mgt178RoomView, type Mgt178Model } from "../components/v3/m/properties/room-page";
import type { Mgt172Room, Mgt172Rooms } from "../components/v3/m/properties/room-rows";
import type { Mgt178Lease } from "../components/v3/m/properties/room-page-rules";

(globalThis as { React?: typeof React }).React = React;
const router = { back() {}, forward() {}, refresh() {}, push() {}, replace() {}, prefetch() {} };
const html = (node: ReactNode) => renderToStaticMarkup(<AppRouterContext.Provider value={router}>{node}</AppRouterContext.Provider>).replaceAll("<!-- -->", "");
const text = (out: string) => out.replace(/<dialog[\s\S]*?<\/dialog>/g, "").replace(/<[^>]+>/g, "|").replace(/\|+/g, "|");
const lease: Mgt178Lease = { status: "active", startDate: "2025-10-01", endDate: "2027-09-30", tenant: "示範租客" };
const own: Mgt172Room = { id: "r1", label: "3G", place: "示範公寓 3F 3G", leaseId: "l1", leaseStatus: "active", tenantHref: "/m/tenants/t1", personName: "示範租客", rent: { amount: "1100000", currency: "TWD", status: "paid", dueDate: "2026-12-05" } };
const empty: Partial<Mgt172Room> = { leaseId: null, leaseStatus: null, tenantHref: undefined, personName: undefined, rent: undefined };
type Over = { model?: Partial<Mgt178Model>; space?: Partial<Mgt178Model["space"]>; row?: Partial<Mgt172Room>; rows?: Partial<Mgt172Rooms> };
const model = ({ model: extra, space, row, rows }: Over = {}): Mgt178Model => ({
  space: { kind: "room", id: "r1", propertyId: "p1", propertyName: "示範公寓", currency: "TWD", unitId: "u3", unitLabel: "3F", label: "3G", floor: "3F", roomType: "suite", area: "8.00", rentMinor: "1200000", electricity: "submeter", notes: null, rate: null, rateReason: null, country: "TW", ...space },
  rows: { manage: true, money: true, month: "12", rows: [{ ...own, ...row }], ...rows }, lease, units: 1, today: "2026-12-15", money: true, editable: true, urgency: undefined, repairsHref: "/m/tickets?property=p1&room=r1", ...extra });
const props = (over?: Over, extra: Partial<ComponentProps<typeof RoomV4>> = {}): ComponentProps<typeof RoomV4> => ({ model: model(over), locale: "zh-TW", archiveEntry: <button data-testid="archive">封存</button>, auditHistory: <div data-testid="audit" />, canAudit: true, ...extra });
const v4 = (over?: Over, extra?: Partial<ComponentProps<typeof RoomV4>>) => html(<RoomV4 {...props(over, extra)} />);
const v3 = (over?: Over, extra?: Partial<ComponentProps<typeof RoomV4>>) => html(<Mgt178RoomView {...props(over, extra)} />);
const late = (kind: "overdue" | "reported" | "renewal" | "inviteFailed", href = "/m/leases/l1"): Partial<Mgt178Model> => ({ urgency: { kind, roomId: "r1", label: "3G", href, date: "2027-09-30", tone: kind === "overdue" || kind === "inviteFailed" ? "danger" : "warn" } });
const invite = (state: "pending" | "joined"): Mgt172Room["invite"] => state === "joined" ? { state, contactId: "c1", name: "示範訪客" } : { state, inviteId: "i1", contactId: "c1", name: "示範訪客", invitedAt: "", maskedEmail: "" };
/** What is under the month: [the one button, blue or outline] and the plain links. */
const go = (out: string) => {
  const part = /data-testid="b4-room-go">([\s\S]*?)<\/div><\/div><section/.exec(out)?.[1].replace(/<dialog[\s\S]*?<\/dialog>/g, "") ?? "";
  return { main: [...part.matchAll(/<(?:a|button)[^>]*class="(b4-btn pri|b4-btn|btn o)"[^>]*>([^<]*)</g)].map(m => [m[1] === "b4-btn" ? "outline" : "blue", m[2]]), links: [...part.matchAll(/class="b4-lk"[^>]*>([^<]*)</g)].map(m => m[1]) };
};
const cases: [string, Over, { main: string[][]; links: string[] }, RegExp][] = [
  ["paid", {}, { main: [], links: ["查看租約", "租客"] }, /示範租客住 3G，租約到 2027\/9\/30。.*月租\|NT\$11,000\|12 月租金\|已繳/],
  ["late", { row: { rent: { ...own.rent!, status: "overdue" } }, model: late("overdue") }, { main: [["outline", "查看租約"]], links: ["租客"] }, /3G 的 12 月租金逾期未繳。.*12 月租金\|逾期未繳/],
  ["reported", { row: { rent: { ...own.rent!, status: "reported" } }, model: late("reported") }, { main: [["blue", "去確認"]], links: ["查看租約", "租客"] }, /待你確認。/],
  ["ending", { model: late("renewal", "/m/leases/l1#renewal") }, { main: [["blue", "記下意向"]], links: ["查看租約", "租客"] }, /3G/],
  ["empty", { row: { ...empty, inviteAvailable: true }, model: { lease: null } }, { main: [["blue", "邀請租客"]], links: ["建立租約"] }, /此房間待出租。/],
  ["invited", { row: { ...empty, invite: invite("pending") }, model: { lease: null } }, { main: [["outline", "建立租約"]], links: [] }, /示範訪客已受邀加入 3G，尚未建立租約。.*狀態/],
  ["joined", { row: { ...empty, invite: invite("joined"), tenantHref: "/m/tenants/c1" }, model: { lease: null } }, { main: [["blue", "建立租約"]], links: ["租客"] }, /示範訪客已加入 3G，尚未建立租約。/],
  ["invitation not sent", { row: { ...empty, invite: invite("pending"), tenantHref: "/m/tenants/c1" }, model: { lease: null, ...late("inviteFailed", "/m/tenants/c1#tenant-invite") } }, { main: [["outline", "租客"]], links: ["建立租約"] }, /邀請寄送失敗/],
  ["signing", { row: { leaseStatus: "pending_signature" }, model: { lease: { ...lease, status: "pending_signature", startDate: "2027-01-01" } } }, { main: [["outline", "查看租約"]], links: ["租客"] }, /示範租客將住 3G，2027\/1\/1 起租。.*狀態\|待簽署\|月租\|NT\$11,000/],
  ["draft", { row: { leaseStatus: "draft" }, model: { lease: { ...lease, status: "draft", startDate: "2027-01-01" } } }, { main: [["outline", "查看租約"]], links: ["租客"] }, /狀態/],
  ["no tenant", { row: { tenantHref: undefined, personName: undefined }, model: { lease: { ...lease, tenant: null } } }, { main: [["outline", "查看租約"]], links: [] }, /此房間的租約尚未指定租客。/],
];

test("each state: one button at most, the drawing's words, and only addresses the 3.0 page has", () => {
  for (const [name, over, want, words] of cases) {
    const out = v4(over), old = v3(over), hrefs = (value: string) => [...value.matchAll(/href="([^"]+)"/g)].map(m => m[1]);
    assert.deepEqual(go(out), want, name);
    assert.match(text(out), words, name);
    for (const href of hrefs(out)) assert.ok(href === "#room-history" || hrefs(old).includes(href), `${name}: ${href}`);
    assert.doesNotMatch(text(out), /提醒|\d{4}-\d{2}-\d{2}/, name);
  }
});

test("the room's facts: 月租 only without a lease, a whole unit has no 房型, and two units name the unit", () => {
  const facts = (out: string) => [...out.matchAll(/data-testid="mgt178-fact-([^"]+)"/g)].map(m => m[1]);
  for (const over of [{}, { row: empty, model: { lease: null } }, { space: { kind: "whole_unit" as const, label: "", roomType: null } }, { model: { units: 2 } }])
    assert.deepEqual(facts(v4(over)), facts(v3(over)));
  assert.match(v4({ space: { kind: "whole_unit", label: "", roomType: null } }), /data-testid="mgt178-title">整戶</);
  assert.match(v4({ model: { units: 2 } }), /data-testid="mgt178-property">示範公寓・3F</);
  assert.doesNotMatch(v4(), /mgt178-property/);
});

test("who may see and do what stays as in 3.0", () => {
  const reader = v4({ rows: { manage: false }, model: { editable: false, repairsHref: undefined, ...late("overdue") } }, { canAudit: false });
  assert.doesNotMatch(reader, /mgt178-edit|mgt178-dialog|data-testid="archive"|<summary|room-history|b4-room-go/);
  assert.match(reader, /<a href="\/m\/leases\/l1">3G<\/a>/, "the 3.0 link on the room's name stays for whoever has no buttons");
  const blind = v4({ rows: { money: false }, row: { rent: undefined }, model: { money: false } });
  assert.doesNotMatch(blind, /月租|NT\$|已繳/);
  const admin = v4(); assert.match(admin, /修繕紀錄[\s\S]*看紀錄[\s\S]*<hr\/>[\s\S]*封存/);
  assert.doesNotMatch(v4({}, { canAudit: false }), /看紀錄/);
  assert.match(v4({}, { query: { audit: "x" } }), /<details class="b4-fold" id="room-history" open="">/);
});

test("the edit form sends the same fields; ?edit=roomType is passed on", () => {
  const fields = (out: string) => [...out.matchAll(/<(?:input|select|textarea|option)[^>]*>/g)].map(m => m[0]);
  for (const over of [{}, { row: empty, model: { lease: null } }, { space: { roomType: "old_kind", electricity: "old_way" } }]) assert.deepEqual(fields(v4(over)), fields(v3(over)));
  assert.match(v4({ space: { roomType: "old_kind" } }), /<option value="old_kind" selected="">/);
});

test("loading keeps the way back; a failed read offers the same page again", () => {
  const loading = html(<RoomLoadingV4 locale="zh-TW" space={model().space} />);
  assert.match(loading, /href="\/m\/properties\/p1"[\s\S]*示範公寓[\s\S]*aria-busy="true"/);
  assert.match(html(<RoomErrorV4 locale="zh-TW" href="/m/units/room/r1" />), /資料載入失敗[\s\S]*href="\/m\/units\/room\/r1">再試一次</);
});

test("host: 4.0 only with the switch on, for loading, the page and both kinds of failed read", async () => {
  const file = "src/components/v3/m/properties/room-host.tsx", source = ts.transpileModule(readFileSync(file, "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React, esModuleInterop: true } }).outputText;
  const real = createRequire(`${process.cwd()}/${file}`), live = { orgId: "o", userId: "u", kind: "staff", role: "admin", locale: "zh-TW", environment: "live" };
  type Page = ReactElement<{ children: ReactElement<{ fallback?: ReactElement; children?: ReactElement<object, (props: object) => Promise<ReactElement>> }> }>;
  const draw = async (on: boolean, fail?: "space" | "body") => {
    const asked: unknown[] = [], own = model(), rows = own.rows;
    const stubs: Record<string, object> = {
      "server/brand-v4": { pageBrandV4: async (org: unknown) => { asked.push(org); return on; } },
      "server/b017-custom-role-governance": { guardEffectiveSession: async () => live },
      "server/mgt178-room": { mgt178CanEdit: () => true, readMgt178Leases: async () => ({ lease, next: null, former: null }), readMgt178Space: async () => { if (fail === "space") throw new Error("down"); return own.space; } },
      "server/b3-property": { brandProperty: async () => { if (fail === "body") throw new Error("down"); return { state: "ready", rows: [{ id: "r1", unitId: "u3", label: "3G", unitLabel: "3F" }] }; } },
      "server/queries": { propertyDetail: async () => ({ byRoomUnits: [] }), spaceRepairs: async () => [] },
      "server/mgt172-room-rows": { mgt172MoneyAllowed: () => true, readMgt172RoomRows: async () => rows }, "server/b057-daily-ops-flags": { dailyOpsPanelEnabledForOrg: async () => false },
      "server/perms": { can: () => true, noPermHref: () => null }, "server/errors": { FlowError: class extends Error {}, logServerError: () => {} }, "server/record-archive": { archiveScope: () => ({}) },
      "server/next-tenant": { readNextTenant: async () => null }, "overview-data": { readPropertyOverview: async () => ({ urgencyFacts: [] }) }, "audit-log": { AuditHistory: () => null }, "archive/controls": { ArchiveEntryV3: () => null },
    };
    const compiled = { exports: {} as { mgt178RoomPage: (...args: unknown[]) => Promise<Page> } };
    new Function("require", "exports", "module", source)((name: string) => stubs[Object.keys(stubs).find(key => name.endsWith(key)) ?? ""] ?? real(name), compiled.exports, compiled);
    const inside = (await compiled.exports.mgt178RoomPage(live, "room", "r1", {})).props.children, body = inside.props.children;
    assert.deepEqual(asked, ["o"]);
    return body ? [inside.props.fallback!.type, (await body.type(body.props)).type] : [inside.type];
  };
  assert.deepEqual(await draw(false), [Mgt178RoomLoading, Mgt178RoomView]); assert.deepEqual(await draw(true), [RoomLoadingV4, RoomV4]);
  assert.deepEqual(await draw(false, "body"), [Mgt178RoomLoading, Mgt178RoomError]); assert.deepEqual(await draw(true, "body"), [RoomLoadingV4, RoomErrorV4]);
  assert.deepEqual(await draw(false, "space"), [Mgt178RoomError]); assert.deepEqual(await draw(true, "space"), [RoomErrorV4]);
});

test("the next tenant, while the present one has a recorded move-out day: invite, and who was invited or joined with 「建立租約」, in both looks", () => {
  const people = (state?: "pending" | "joined") => ({ model: { next: { callingCode: "+886", people: state ? [{ contactId: "c1", name: "下一位", state, tenantPage: true }] : [] } } });
  for (const look of [v3, v4]) {
    const part = (over: Over) => { const out = look(over), at = out.indexOf('data-testid="next-tenant"'); return at < 0 ? null : out.slice(at, out.indexOf("</section>", at)); };
    assert.equal(part({}), null, "without a recorded day the page is as it was");
    const invited = part(people())!; assert.match(invited, /可以先為下一位租客建立租約，起租日最早為搬離日的隔天。/);
    assert.match(invited, /邀請租客/); assert.match(invited, /<a[^>]*href="\/m\/leases\/new\?roomId=r1"[^>]*>建立租約</, "also without anybody invited, for a paper lease"); assert.doesNotMatch(invited, /tenantId|為其他租客/);
    for (const [state, words] of [["pending", "已邀請・尚未加入"], ["joined", "已加入・尚未建立租約"]] as const) {
      const out = part(people(state))!;
      assert.ok(out.includes(`下一位・${words}`)); assert.match(out, /<a[^>]*aria-label="為下一位建立租約"[^>]*href="\/m\/leases\/new\?roomId=r1&amp;tenantId=c1"[^>]*>建立租約</); assert.match(out, /href="\/m\/tenants\/c1"/);
      // Whoever is listed need not be the next tenant: a housemate who joined through the room's link, or an old invitation.
      assert.match(out, /邀請租客/); assert.match(out, /href="\/m\/leases\/new\?roomId=r1"[^>]*>為其他租客建立租約</);
    }
    const en = look(people("joined"), { locale: "en" });
    assert.match(en, /aria-label="Create a lease for 下一位"/); assert.match(en, /href="\/m\/leases\/new\?roomId=r1"[^>]*>Create a lease for another tenant</);
  }
});

test("4.0: 「建立租約」 is filled for whoever has joined, unless the present tenant's part has a filled button; never two", () => {
  const person = (contactId: string, state: "pending" | "joined") => ({ contactId, name: "下一位", state, tenantPage: true });
  const page = (people: ReturnType<typeof person>[], over: Partial<Mgt178Model> = {}) => v4({ model: { next: { callingCode: "+886", people }, ...over } }).replace(/<dialog[\s\S]*?<\/dialog>/g, "");
  const filled = (out: string) => [...out.matchAll(/<(?:a|button)[^>]*class="[^"]*\bpri\b[^"]*"[^>]*>([^<]*)/g)].map(m => m[1]);
  assert.deepEqual(filled(page([])), [], "「邀請租客」 is outlined");
  assert.deepEqual(filled(page([person("c1", "pending")])), [], "nobody has joined");
  assert.deepEqual(filled(page([person("c1", "joined")])), ["建立租約"]);
  assert.deepEqual(filled(page([person("c0", "pending"), person("c1", "joined"), person("c2", "joined")])), ["建立租約"], "one, for the first who joined");
  for (const kind of ["reported", "renewal"] as const) for (const people of [[], [person("c1", "joined")]]) assert.equal(filled(page(people, late(kind))).length, 1, kind);
  assert.deepEqual(filled(page([person("c1", "joined")], late("reported"))), ["去確認"]);
  assert.doesNotMatch(v3({ model: { next: { callingCode: "+886", people: [person("c1", "joined")] } } }).replace(/<dialog[\s\S]*?<\/dialog>/g, ""), /class="[^"]*\bpri\b/, "3.0 stays outlined");
});

test("MGT-202-AC5b: a recorded move-out day stands under the contract's last day, as in the 3.0 row", () => {
  const over: Over = { row: { leavesOn: "2027-01-10" } };
  assert.match(text(v4(over)), /租約到 2027\/9\/30。\|2027\/1\/10 搬離\|/); assert.match(text(v3(over)), /2027\/1\/10 搬離/);
  assert.doesNotMatch(v4(), /b4-room-leaves/);
  assert.doesNotMatch(v4({ row: { startsOn: "2027-01-01", leavesOn: "2027-01-10" } }), /b4-room-leaves/, "it hasn't started: 將住 says when");
});
