import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { NotificationDeniedV4, NotificationEmptyV4, NotificationErrorV4, NotificationListV4, NotificationLoadingV4, type NotificationPartyV4 } from "../components/v4/notifications";
import { NotificationSettingsBody } from "../components/v4/notification-settings";
import type { Channels } from "../components/v3/notifications/preferences";
import type { CenterRowV3 } from "./notification-center";

(globalThis as { React?: typeof React }).React = React;
// Made-up data only.
const now = new Date("2026-11-21T12:00:00Z"), action = "/api/notification-center/open", next = "00000000-0000-4000-8000-0000000000ff";
const item = (n: number, extra: Partial<CenterRowV3> = {}): CenterRowV3 => ({ recipient_id: `00000000-0000-4000-8000-00000000000${n}`, kind: "vendor_job_assigned", title: `第 ${n} 則`, occurred_at: `2026-11-21 1${n}:00:00+08`,
  read_at: null, place: "示範公寓", unit_label: "4B", org_timezone: "Asia/Taipei", ...extra });
const html = (node: React.ReactNode) => renderToStaticMarkup(<>{node}</>);
const list = (party: NotificationPartyV4, items: CenterRowV3[], extra: { continuation?: string; paged?: boolean; locale?: "zh-TW" | "en" } = {}) => html(<NotificationListV4 page={{ items, continuation: extra.continuation ?? null }}
  paged={extra.paged ?? false} locale={extra.locale ?? "zh-TW"} party={party} action={action} now={now} empty={<p>EMPTY</p>} settings={<p>SETTINGS</p>} />);
const text = (markup: string) => markup.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
const order = (markup: string) => [...markup.matchAll(/第 (\d) 則/g)].map(match => Number(match[1]));
const read = { read_at: "2026-11-21 19:30:00+08" };

test("staff: the headline counts what is unread, and unread and read stand apart, newest first", () => {
  const out = list("m", [item(1, read), item(2), item(3, read), item(4)]);
  assert.match(out, /<h1 class="b4-h1">有 2 則未讀通知。<\/h1>/);
  assert.deepEqual(order(out), [4, 2, 3, 1]);
  assert.match(text(out), /未讀 第 4 則 示範公寓 4B ， \d 小時前 .*已讀 第 3 則/);
  assert.match(list("m", [item(1), item(2)], { locale: "en" }), />2 unread notifications\.</);
  assert.match(list("m", [item(1)], { locale: "en" }), />1 unread notification\.</);
  const all = list("m", [item(1, read), item(2, read)]);
  assert.match(all, /<h1 class="b4-h1">目前沒有新通知<\/h1>/); assert.doesNotMatch(all, /b4-noti-unread/); assert.deepEqual(order(all), [2, 1]);
});

test("one page: the newest stands first whether the database gives the oldest or the newest first", () => {
  const at = (n: number, occurred_at: string, extra: Partial<CenterRowV3> = {}) => item(n, { occurred_at, ...extra });
  // 2 and 3 have the same time, so the id decides; 4 is a few microseconds after them.
  const rows = [at(1, "2026-11-21 03:00:00+00", read), at(2, "2026-11-21 03:00:00.123+00"), at(3, "2026-11-21 03:00:00.123+00"), at(4, "2026-11-21 03:00:00.123456+00"), at(5, "2026-11-21 04:00:00+00", read)];
  for (const given of [rows, [...rows].reverse(), [rows[2], rows[4], rows[0], rows[3], rows[1]]]) {
    assert.deepEqual(order(list("m", given)), [4, 3, 2, 5, 1], "unread, then read");
    for (const party of ["t", "o"] as const) assert.deepEqual(order(list(party, given)), [5, 4, 3, 2, 1], party);
  }
  // With more pages the order is the database's.
  for (const given of [rows, [...rows].reverse()]) assert.deepEqual(order(list("t", given, { continuation: next })), given.map(row => rows.indexOf(row) + 1));
});

test("more than one page: no number, the given order, 「未讀」 on each unread row and 「下一頁」", () => {
  for (const extra of [{ continuation: next }, { paged: true }]) {
    const out = list("m", [item(1, read), item(2), item(3)], extra);
    assert.match(out, /<h1 class="b4-h1">通知<\/h1>/); assert.deepEqual(order(out), [1, 2, 3]);
    assert.equal((out.match(/<b class="b4-st info">未讀<\/b>/g) ?? []).length, 2); assert.doesNotMatch(out, /<h2|則未讀/);
    assert.equal(out.includes(`<input type="hidden" name="cursor" value="${next}"/><button type="submit" class="b4-btn">下一頁</button>`), "continuation" in extra);
  }
  // A page whose rows are all gone still leads on, and is never called empty.
  const gone = list("m", [], { continuation: next });
  assert.doesNotMatch(gone, /EMPTY/); assert.match(gone, /下一頁/);
  // Exactly 100: the last 「下一頁」 opens a page without rows, which says so and leads back.
  for (const party of ["m", "t", "o"] as const) assert.match(list(party, [], { paged: true }), /EMPTY/);
});

test("tenant and owner: the same sentence, one list, newest first, the settings below it; the owner's shell draws the h1", () => {
  const tenant = list("t", [item(1, read), item(2, { lines: ["甲公司已登記你的搬離日。"] })]);
  assert.match(tenant, /<h1 class="b4-h1">有 1 則未讀通知。<\/h1>/); assert.deepEqual(order(tenant), [2, 1]); assert.doesNotMatch(tenant, /<h2/);
  assert.match(text(tenant), /第 2 則 甲公司已登記你的搬離日。 未讀 ，/); assert.doesNotMatch(tenant, /4B/, "as in 3.0, the unit is shown to staff only");
  assert.ok(tenant.indexOf("SETTINGS") > tenant.lastIndexOf("</form>"));
  assert.match(list("t", [item(1, read)]), /<h1 class="b4-h1">目前沒有新通知<\/h1>/); assert.match(list("t", [item(1)], { continuation: next }), /<h1 class="b4-h1">通知<\/h1>/);
  assert.match(list("o", [item(1), item(2)]), /<h2 class="b4-say">有 2 則未讀通知。<\/h2>/); assert.match(list("o", [item(1, read)]), /<h2 class="b4-say">目前沒有新通知<\/h2>/);
  assert.doesNotMatch(list("o", [item(1)], { continuation: next }), /<h[12]/);
  for (const out of [list("o", [item(1)]), list("o", []), html(<NotificationEmptyV4 locale="zh-TW" party="o" homeHref="/o" today={false} />), html(<NotificationDeniedV4 locale="zh-TW" party="o" company="安居物業" homeHref="/o" />)]) assert.doesNotMatch(out, /<h1/);
  assert.match(list("t", []), /EMPTY<\/p><p>SETTINGS/);
});

test("a row is one button to the open route, and nothing on the list is a link that could mark it", () => {
  for (const party of ["m", "t", "o"] as const) {
    const out = list(party, [item(1), item(2, { ...read, place: null, unit_label: null })]);
    assert.equal((out.match(/<form action="\/api\/notification-center\/open" method="post"><input type="hidden" name="recipientId" value="[^"]+"\/><button type="submit"/g) ?? []).length, 2);
    assert.doesNotMatch(out, /href=/); assert.doesNotMatch(text(out), /，\s*$|，\s*，/);
  }
});

test("loading, failed, no right and empty", () => {
  const loading = html(<NotificationLoadingV4 locale="zh-TW" party="t" />);
  assert.match(loading, /aria-busy="true"/); assert.doesNotMatch(loading, /\d+ 則/);
  assert.match(html(<NotificationErrorV4 locale="zh-TW" party="o" retryHref="/o/notifications" />), /role="alert".*目前無法載入，請再試一次。.*href="\/o\/notifications">再試一次/);
  assert.match(text(html(<NotificationDeniedV4 locale="zh-TW" party="t" company="安居物業" homeHref="/t" />)), /你無法查看此頁 你目前無法查看此頁。如有需要，請聯絡安居物業。 回到首頁/);
  assert.match(text(html(<NotificationDeniedV4 locale="zh-TW" party="m" company="" homeHref="/m" />)), /你目前的角色無法查看此頁。如有需要，請公司管理員為你開啟權限。/);
  assert.equal(text(html(<NotificationEmptyV4 locale="zh-TW" party="m" homeHref="/m" today />)),
    "目前沒有新通知 有租客或屋主加入、租客修改或撤回繳款回報，或有簽署待你處理時，會在此處通知你。新的繳款回報和報修，請看「今天」。 回到今天");
  assert.match(html(<NotificationEmptyV4 locale="zh-TW" party="m" homeHref="/m/tickets" today={false} />), /<p class="b4-m">有新事項時會在此處通知你。<\/p><a[^>]*href="\/m\/tickets">回到首頁</, "without 今天 the text doesn't send them there");
  assert.equal(text(html(<NotificationEmptyV4 locale="zh-TW" party="t" homeHref="/t" today={false} />)), "目前沒有新通知 有新事項時會在此處通知你。 回到首頁");
});

test("the settings panel: 3.0's choices, words and links", () => {
  const channels: Channels = { email: null, phone: null, company: "測試公司", line: "unlinked", friendId: "@synthetic" }, prefs = { handoffAction: true, handoffResult: false };
  const body = (extra: object = {}) => html(<NotificationSettingsBody locale="zh-TW" persona="tenant" lineHref="/t/liff" prefs={prefs} channels={channels} busy={false} failed={false} toggle={async () => {}} retry={() => {}} {...extra} />);
  const tenant = body();
  assert.deepEqual([...tenant.matchAll(/<input type="checkbox"[^>]*>/g)].map(match => match[0].includes("checked")), [true, false]);
  assert.match(tenant, /href="\/t\/liff">綁定/); assert.equal((tenant.match(/href="\/t\/account">設定/g) ?? []).length, 2);
  assert.doesNotMatch(body({ persona: "owner" }), /account/); assert.doesNotMatch(body({ lineHref: undefined }), /綁定<\/a>/);
  assert.match(body({ channels: { ...channels, line: "notFriend" } }), /href="https:\/\/line\.me\/R\/ti\/p\/%40synthetic">加入好友/);
  assert.match(body({ failed: true }), /role="alert" class="b4-err">沒有存成功，請再試一次。/);
  assert.doesNotMatch(body({ prefs: null }), /checkbox/); assert.match(body({ channels: null }), /checkbox.*再試一次/); assert.match(body({ prefs: undefined }), /aria-busy="true"/);
});

test("the switch: brand_v4 off is 3.0 in every state, on is 4.0, with the same reads in the same order", async () => {
  const file = "src/components/v3/notifications/route.tsx", source = ts.transpileModule(readFileSync(file, "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React, esModuleInterop: true } }).outputText;
  const real = createRequire(`${process.cwd()}/${file}`), missing = new Error("404");
  class Busy extends Error {} class Denied extends Error {}
  const run = async (v4: boolean, party: NotificationPartyV4, query: object = {}, { admission = "enabled", page = { items: [item(1)], continuation: null } as object | Error, role = "manager" } = {}) => {
    let waiting = ""; const calls: string[] = [], note = <T,>(name: string, value: T) => async () => { calls.push(name); if (value instanceof Error) throw value; return value; };
    const stubs: Record<string, unknown> = {
      "next/navigation": { notFound: () => { throw missing; } }, "../../../server/auth": { ownerPrivacy: note("company", { name: "安居物業" }) }, "../../../server/brand-v4": { brandV4EnabledForOrg: async () => v4 },
      "../../../server/notification-center": { CenterBusyError: Busy, CenterDeniedError: Denied, centerSessionAdmission: note("admission", admission), centerSessionPage: note("page", page) },
      "../../../server/line/tenant-entry": { notificationLineHref: note("line", "/line") },
      "./preferences": { NotificationPreferencesPanel: () => <p>SETTINGS3</p> }, "../../v4/notification-settings": { NotificationSettingsV4: () => <p>SETTINGS4</p> } };
    const compiled = { exports: {} as { NotificationsV3Route: (props: object) => Promise<React.ReactNode> } };
    new Function("require", "exports", "module", source)((name: string) => stubs[name] ?? real(name), compiled.exports, compiled);
    // The list stands in a Suspense boundary: draw what it waits for.
    const settle = async (node: React.ReactNode): Promise<React.ReactNode> => {
      if (Array.isArray(node)) return React.Children.toArray(await Promise.all(node.map(settle)));
      if (!React.isValidElement<{ children?: React.ReactNode }>(node)) return node;
      if (node.type === React.Suspense) { waiting = html((node.props as { fallback?: React.ReactNode }).fallback); const child = node.props.children as React.ReactElement<object>; return settle(await (child.type as (props: object) => Promise<React.ReactNode>)(child.props)); }
      return node.type === React.Fragment ? settle(node.props.children) : node;
    };
    const kind = party === "m" ? "staff" : party === "t" ? "tenant" : "owner";
    try { return { out: html(await settle(await compiled.exports.NotificationsV3Route({ party, query, session: { kind, role: kind === "staff" ? role : null, orgId: "o", userId: "u", locale: "zh-TW" }, empty: <p>EMPTY3</p> }))), calls, waiting }; }
    catch (error) { if (error !== missing) throw error; return { out: "404", calls, waiting }; }
  };
  const states: [string, object, Parameters<typeof run>[3]?][] = [["list", {}], ["empty", {}, { page: { items: [], continuation: null } }], ["denied", { denied: "1" }], ["busy", { busy: "1" }], ["busy admission", {}, { admission: "busy" }],
    ["failed", {}, { page: new Error("read") }], ["gone", {}, { page: new Denied() }], ["off", {}, { admission: "disabled" }], ["not admitted", {}, { admission: "denied" }], ["bad cursor", { cursor: "x" }]];
  for (const party of ["m", "t", "o"] as const) for (const [name, query, given] of states) {
    const old = await run(false, party, query, given), now4 = await run(true, party, query, given), at = `${party} ${name}`;
    // `gone` throws this run's own Denied class, which only the route's own read can raise.
    assert.deepEqual(now4.calls, old.calls, at); assert.equal(now4.out === "404", old.out === "404", at);
    if (old.out === "404") continue;
    assert.doesNotMatch(old.out, /b4-|SETTINGS4/, at); assert.match(now4.out, /class="b4"/, at); assert.doesNotMatch(now4.out, /v3-notifications|noti-row|SETTINGS3|EMPTY3|notifications\.css/, at);
    if (name === "list") { assert.match(now4.waiting, /class="b4".*aria-busy="true"/, at); assert.doesNotMatch(old.waiting, /b4-/, at); }
    if (name === "list" || name === "failed") assert.equal(now4.out.includes("SETTINGS4"), party !== "m", at);
  }
  const empty = { page: { items: [], continuation: null } };
  assert.match((await run(true, "m", {}, empty)).out, /href="\/m">回到今天</); assert.match((await run(true, "m", {}, { ...empty, role: "maintenance" })).out, /href="\/m\/tickets">回到首頁</);
});
