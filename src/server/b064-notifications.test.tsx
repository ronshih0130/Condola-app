import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { notificationAgo } from "../lib/notification-ago";
import { contextInstant, contextParams, readNotificationContext } from "../lib/notification-context";
import { brandV3NotificationsCopy } from "../i18n/lanes/brand-v3-notifications";
import { brandV3OwnerDecidedCopy } from "../i18n/lanes/brand-v3-owner-decided";
import { brandV3AcctCopy } from "../i18n/lanes/brand-v3-r5-acct";
import { centerCopy } from "../i18n/lanes/notification-center";
import {
  LeaseSwitchedToast, NotificationContextLine, NotificationDeniedV3, NotificationEmptyV3, NotificationErrorV3, NotificationListV3, NotificationLoadingV3,
} from "../components/v3/notifications/notifications";
import { Illustration } from "../components/v3/illustrations";
import { BellIllustration } from "../components/v3/notifications/bell-illustration";
import { landingResponse, readOpenForm, sessionLanding, vendorLanding, type Landing } from "./b064-notification-landing";
import { vendorNotificationAccess, type VendorNotificationDeps } from "./vendor-notification-access";
import type { CenterOpened } from "./notification-center";
import type { Session } from "./types";

// B-064 (WB-4): PLT-43-AC2, AC6, AC7, AC8; OWN-29-AC2, AC4, AC5, AC6; TEN-50-AC2, AC4, AC5, AC6; VEN-16-AC1, AC3, AC4, AC6.
const read = (p: string) => readFileSync(new URL(`../../${p}`, import.meta.url), "utf8");
const html = (node: React.ReactNode) => renderToStaticMarkup(<>{node}</>);
const ID = "00000000-0000-4000-8000-0000000000a1", LEASE = "00000000-0000-4000-8000-0000000000b2", OTHER = "00000000-0000-4000-8000-0000000000c3";
const PROPERTY = "00000000-0000-4000-8000-0000000000d4", UNIT = "00000000-0000-4000-8000-0000000000e5";

test("PLT-43-AC6: relative time in the AC's order, org calendar days, boundaries", () => {
  const now = new Date("2026-11-21T12:00:00Z"); // 20:00 in Asia/Taipei
  const at = (iso: string) => notificationAgo(iso, now, "Asia/Taipei", "zh-TW");
  assert.equal(at("2026-11-21T11:59:00.001Z"), "剛剛");
  assert.equal(at("2026-11-21T12:00:30Z"), "剛剛", "a future instant (clock skew) is 剛剛");
  assert.equal(at("2026-11-21T11:59:00Z"), "1 分鐘前");
  assert.equal(at("2026-11-21T11:00:01Z"), "59 分鐘前");
  assert.equal(at("2026-11-21T11:00:00Z"), "1 小時前");
  assert.equal(at("2026-11-20T12:00:01Z"), "23 小時前");
  assert.equal(at("2026-11-20T15:00:00Z"), "21 小時前", "under 24 hours wins even when it is yesterday's date");
  assert.equal(at("2026-11-20T12:00:00Z"), "昨天", "24 hours ago and yesterday's calendar day");
  assert.equal(at("2026-11-19T16:30:00Z"), "昨天", "00:30 yesterday (Taipei) is 昨天");
  assert.equal(at("2026-11-19T15:30:00Z"), "2 天前", "23:30 two days back (Taipei)");
  assert.equal(at("2026-11-14T12:00:00Z"), "7 天前");
  assert.equal(at("2026-11-13T12:00:00Z"), "11/13");
  assert.equal(notificationAgo("2025-12-31T16:30:00Z", new Date("2026-01-20T00:00:00Z"), "Asia/Taipei", "zh-TW"), "1/1", "31 Dec 16:30 UTC is 1 Jan 00:30 in Taipei: this year");
  assert.equal(notificationAgo("2025-12-31T12:00:00Z", new Date("2026-01-20T00:00:00Z"), "Asia/Taipei", "zh-TW"), "2025/12/31");
  // America/Los_Angeles across the 2026-11-01 DST change: 25 wall-clock hours back is still 昨天.
  assert.equal(notificationAgo("2026-11-01T06:30:00Z", new Date("2026-11-02T07:00:00Z"), "America/Los_Angeles", "zh-TW"), "昨天");
  assert.equal(notificationAgo("2026-11-21 19:59:00+08", now, "Asia/Taipei", "zh-TW"), "1 分鐘前", "Postgres timestamptz text");
  assert.equal(notificationAgo("not a date", now, "Asia/Taipei", "zh-TW"), "");
  assert.equal(notificationAgo("2026-11-21T11:00:00Z", now, "Asia/Taipei", "en"), "1 h ago");
});

test("PLT-43-AC8 context: only via=n, a center kind and an ISO instant; display-only", () => {
  assert.deepEqual(readNotificationContext({ via: "n", nk: "rent_due", nt: "2026-11-21T11:00:00.000Z", nz: "Asia/Taipei" }),
    { kind: "rent_due", at: "2026-11-21T11:00:00.000Z", zone: "Asia/Taipei" });
  for (const bad of [{ nk: "rent_due", nt: "2026-11-21T11:00:00.000Z" }, { via: "n", nk: "free text", nt: "2026-11-21T11:00:00.000Z" },
    { via: "n", nk: "rent_due", nt: "yesterday" }, { via: "n", nk: ["rent_due"], nt: "2026-11-21T11:00:00.000Z" }])
    assert.equal(readNotificationContext(bad as Record<string, string>), null, JSON.stringify(bad));
  assert.equal(readNotificationContext({ via: "n", nk: "rent_due", nt: "2026-11-21T11:00:00.000Z", nz: "Bogus/Zone" })?.zone, null);
  assert.equal(contextInstant("2026-11-21 19:00:00.123456+08"), "2026-11-21T11:00:00.123Z");
  assert.equal(contextParams("payment_rejected", "2026-11-21 19:00:00+08", "Asia/Taipei").toString(), "via=n&nk=payment_rejected&nt=2026-11-21T11%3A00%3A00.000Z&nz=Asia%2FTaipei");
  const now = new Date("2026-11-21T14:00:00Z");
  const line = html(<NotificationContextLine context={{ kind: "rent_due", at: "2026-11-21T11:00:00.000Z", zone: "Asia/Taipei" }} locale="zh-TW" now={now} />);
  assert.equal(line, `<p class="noti-context" role="status" data-testid="notification-context">通知：${centerCopy("zh-TW").kinds.rent_due}・3 小時前</p>`);
  assert.equal(html(<NotificationContextLine context={null} locale="zh-TW" now={now} />), "");
});

const item = (over: Partial<{ read_at: string | null; place: string | null; unit_label: string | null }> = {}) => ({
  recipient_id: ID, kind: "vendor_job_assigned" as const, occurred_at: "2026-11-21 19:00:00+08", read_at: null, place: "信義路 2 樓", unit_label: "3F",
  org_timezone: "Asia/Taipei", ...over,
});
test("N-OWN / N-TEN / N-VEN / M-NOTI rows: dot, sentence, place・time (staff with unit), whole-row POST, no solid primary", () => {
  const now = new Date("2026-11-21T12:00:00Z");
  const owner = html(<NotificationListV3 page={{ items: [item(), item({ read_at: "2026-11-21 19:30:00+08" })], continuation: null }} locale="zh-TW" party="o"
    action="/api/notification-center/open" now={now} empty={<p>empty</p>} />);
  assert.equal((owner.match(/<form action="\/api\/notification-center\/open" method="post">/g) ?? []).length, 2);
  assert.match(owner, new RegExp(`<input type="hidden" name="recipientId" value="${ID}"/><button type="submit" class="noti-row" data-testid="notification-row">`));
  assert.match(owner, /<span class="noti-dot noti-unread" role="img" aria-label="未讀"><\/span>/);
  assert.match(owner, /<span class="noti-dot noti-read" role="img" aria-label="已讀"><\/span>/);
  assert.match(owner, new RegExp(`<span class="noti-title">${centerCopy("zh-TW").kinds.vendor_job_assigned}</span><span class="noti-sub">信義路 2 樓・1 小時前</span>`));
  assert.match(owner, /<span class="noti-chev" aria-hidden="true">›<\/span>/);
  assert.doesNotMatch(owner, /noti-primary|<h1/, "no solid primary; the owner shell draws the h1");
  assert.doesNotMatch(owner, /href=/, "rows are buttons: no GET marks anything");
  const staff = html(<NotificationListV3 page={{ items: [item()], continuation: OTHER }} locale="zh-TW" party="m" action="/api/notification-center/open" now={now} empty={null} />);
  assert.match(staff, /<h1 class="noti-lead">通知<\/h1>/);
  assert.match(staff, /信義路 2 樓・3F・1 小時前/, "M-NOTI 「{物件}・{單位}・{多久前}」");
  assert.match(staff, new RegExp(`<form class="noti-next" method="get"><input type="hidden" name="cursor" value="${OTHER}"/><button type="submit" class="noti-outline">下一頁</button></form>`));
  const tenant = html(<NotificationListV3 page={{ items: [item({ place: null })], continuation: null }} locale="zh-TW" party="t" action="/api/notification-center/open" now={now} empty={null} />);
  assert.match(tenant, /<span class="noti-sub">1 小時前<\/span>/);
  assert.equal(html(<NotificationListV3 page={{ items: [], continuation: null }} locale="zh-TW" party="v" action="/vendor-account/notifications/open" now={now} empty={<p>EMPTY</p>} />),
    '<section class="v3-notifications" data-testid="notifications-v3"><p>EMPTY</p></section>');
});

test("OWN-29-AC4 / TEN-50-AC4 / VEN-16-AC3 / PLT-43-AC7: drawing 16, the approved sentences, one primary per party", () => {
  const drawing = renderToStaticMarkup(<BellIllustration />);
  assert.match(drawing, /data-v3-illustration="16"/); assert.doesNotMatch(drawing, /#[0-9a-f]{3,8}|<title|aria-label/i);
  for (const [party, href, label] of [["o", "/o", "回到首頁"], ["t", "/t", "回到首頁"], ["v", "/vendor-account", "回到工作台"]] as const) {
    const out = html(<NotificationEmptyV3 locale="zh-TW" party={party} />);
    // Spec-Change: hub tone-formal-r16.md § 第 16b 輪 (Ron 2026-11-30 「A 全部照建議改 (Recommended)」): pre-r16 3.0 strings, built pages too.
    assert.equal(out, `<div class="noti-empty" data-testid="notifications-empty">${drawing}<h2>目前沒有新通知</h2><p>目前沒有新通知，有新事項時會在此處通知你。</p><a class="noti-primary" href="${href}">${label}</a></div>`);
  }
});

test("OWN-29-AC5 / TEN-50-AC5 / VEN-16-AC4: skeleton without a count; in-place read error with retry (GS-02)", () => {
  const loading = html(<NotificationLoadingV3 locale="zh-TW" party="t" />);
  assert.match(loading, /aria-busy="true"/); assert.doesNotMatch(loading, /\d+ 則|0 件|NT\$/, "no count, no amount");
  assert.equal(html(<NotificationErrorV3 locale="zh-TW" party="o" retryHref="/o/notifications" />),
    '<section class="v3-notifications" data-testid="notifications-error"><div class="noti-alert" role="alert"><p>目前無法載入，請再試一次。</p><a class="noti-primary" href="/o/notifications">再試一次</a></div></section>');
});

test("N-DEEP (PLT-43-AC2): party sentence with {公司}; staff B1-NOPERM sentence; drawing 26", () => {
  const lock = renderToStaticMarkup(<Illustration name="26" />);
  assert.equal(html(<NotificationDeniedV3 locale="zh-TW" party="t" company="安居物業" homeHref="/t" />),
    `<section class="v3-notifications noti-denied" data-testid="notification-denied">${lock}<h1>你無法查看此頁</h1><p>你目前無法查看此頁。如有需要，請聯絡安居物業。</p><a class="noti-primary" href="/t">回到首頁</a></section>`);
  assert.match(html(<NotificationDeniedV3 locale="zh-TW" party="m" company="" homeHref="/m" />), /<p>你目前的角色無法查看此頁。如有需要，請公司管理員為你開啟權限。<\/p><a class="noti-primary" href="\/m">回到首頁<\/a>/);
  assert.equal(html(<LeaseSwitchedToast locale="zh-TW" address="民生東路 3F" />), '<p class="noti-switched" role="status" data-testid="lease-switched">已切換到 民生東路 3F</p>');
});

test("P52: every reused string equals its source lane", () => {
  const zh = brandV3NotificationsCopy("zh-TW");
  assert.equal(zh.home, brandV3OwnerDecidedCopy("zh-TW").home);
  assert.equal(zh.staffDenied, brandV3OwnerDecidedCopy("zh-TW").noPerm);
  assert.equal(zh.readFailed, brandV3AcctCopy("zh-TW").readFailed);
  assert.equal(zh.retry, brandV3AcctCopy("zh-TW").retry);
  assert.deepEqual([zh.emptyTitle, zh.emptyBody, zh.workbench, zh.deniedTitle, zh.deniedBody, zh.context, zh.switched],
    ["目前沒有新通知", "目前沒有新通知，有新事項時會在此處通知你。", "回到工作台", "你無法查看此頁", "你目前無法查看此頁。如有需要，請聯絡{company}。", "通知：{sentence}・{time}", "已切換到 {address}"]);
});

const session = (kind: Session["kind"], over: Partial<Session> = {}): Session => ({ userId: ID, sessionId: ID, kind, role: kind === "staff" ? "manager" : null,
  orgId: ID, liveOrgId: ID, environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null, email: "x@example.test", name: "X", ...over });
const opened = (kind: CenterOpened["item"]["kind"], destination: CenterOpened["destination"]): CenterOpened => ({
  item: { recipient_id: ID, kind, occurred_at: "2026-11-21 19:00:00+08", read_at: "2026-11-21 20:00:00+08", place: "P", unit_label: null, org_timezone: "Asia/Taipei" }, destination,
});
const ctx = "via=n&nk=KIND&nt=2026-11-21T11%3A00%3A00.000Z&nz=Asia%2FTaipei";
const c = (kind: string) => ctx.replace("KIND", kind);
test("PLT-43-AC2 / AC8 landings: context, scope and item on every redirect; TEN-50-AC6 lease switch; staff notice cookie", async () => {
  const none = { billCursor: async () => assert.fail("no cursor lookup") } as never;
  const t = await sessionLanding(session("tenant", { leaseId: OTHER }), opened("vendor_job_assigned", { kind: "repair", ref: OTHER, lease: LEASE, unit: UNIT, room: null, property: PROPERTY, month: null }), none);
  assert.deepEqual(t, { leaseCookie: LEASE, location: `/t/repair?${c("vendor_job_assigned")}&id=${OTHER}&lease=${LEASE}&switched=1` });
  const rent = await sessionLanding(session("tenant", { leaseId: LEASE }), opened("rent_due", { kind: "rent", ref: OTHER, lease: LEASE, unit: null, room: null, property: PROPERTY, month: "2026-11" }), none);
  assert.deepEqual(rent, { leaseCookie: LEASE, location: `/t/pay?${c("rent_due")}&lease=${LEASE}&invoice=${OTHER}&month=2026-11` }, "rent rows always land on 繳款 (no switch toast for the selected lease)");
  const pay = await sessionLanding(session("tenant"), opened("payment_rejected", { kind: "payment", ref: OTHER, lease: LEASE, unit: null, room: null, property: PROPERTY, month: "2026-10" }), none);
  assert.equal(pay.location, `/t/pay?${c("payment_rejected")}&lease=${LEASE}&payment=${OTHER}&month=2026-10`);
  const owner = await sessionLanding(session("owner"), opened("vendor_job_assigned", { kind: "repair", ref: OTHER, lease: null, unit: UNIT, room: null, property: PROPERTY, month: null }), none);
  assert.deepEqual(owner, { location: `/o?${c("vendor_job_assigned")}&property=${PROPERTY}&ticket=${OTHER}&unit=${UNIT}` }, "O-EST carries the property (no ticket→property map on 首頁)");
  const ticket = await sessionLanding(session("staff"), opened("vendor_job_assigned", { kind: "repair", ref: OTHER, lease: LEASE, unit: UNIT, room: null, property: PROPERTY, month: null }), none);
  assert.deepEqual(ticket, { location: `/m/tickets/${OTHER}?${c("vendor_job_assigned")}`, noticeCookie: true });
  const money = await sessionLanding(session("staff"), opened("payment_confirmed", { kind: "payment", ref: OTHER, lease: LEASE, unit: null, room: null, property: PROPERTY, month: "2026-11" }),
    { billCursor: async (month, lease) => { assert.deepEqual([month, lease], ["2026-11", LEASE]); return { found: true, cursor: "abc" }; } });
  assert.deepEqual(money, { location: `/m/payments?month=2026-11&tab=all&cursor=abc&${c("payment_confirmed")}&bill=${LEASE}`, noticeCookie: true });
  const unlisted = await sessionLanding(session("staff"), opened("rent_due", { kind: "rent", ref: OTHER, lease: LEASE, unit: null, room: null, property: PROPERTY, month: "2026-11" }),
    { billCursor: async () => ({ found: false }) });
  assert.equal(unlisted.location, `/m/payments?month=2026-11&tab=all&${c("rent_due")}`, "no bill row: the month without a highlight");
  for (const kind of ["tenant", "owner", "staff"] as const) assert.equal((await sessionLanding(session(kind), null, none)).location, `/${kind === "tenant" ? "t" : kind === "owner" ? "o" : "m"}/notifications?denied=1`);
  assert.deepEqual(vendorLanding(opened("vendor_job_assigned", { kind: "repair", ref: OTHER, lease: null, unit: null, room: null, property: PROPERTY, month: null })),
    { location: `/vendor-account/jobs/${OTHER}?${c("vendor_job_assigned")}` });
  assert.deepEqual(vendorLanding(null), { location: "/vendor-account/notifications?denied=1" });
});

test("landing response: 303, the picker's lease cookie, the short staff notice cookie; open form accepts exactly recipientId", async () => {
  const response = landingResponse({ location: "/t/pay", leaseCookie: LEASE, noticeCookie: true } as Landing, { "Cache-Control": "private, no-store" });
  assert.equal(response.status, 303); assert.equal(response.headers.get("location"), "/t/pay");
  const cookies = response.headers.getSetCookie();
  assert.ok(cookies.some(v => v.startsWith(`condola_lease=${LEASE}; Path=/; SameSite=Lax`) && !/HttpOnly|Max-Age/.test(v)), cookies.join(" | "));
  assert.ok(cookies.some(v => v.startsWith("condola_notice=1; Path=/m; SameSite=Lax; HttpOnly") && v.includes("Max-Age=120")), cookies.join(" | "));
  const form = (body: string, type = "application/x-www-form-urlencoded") => readOpenForm(new Request("http://localhost/x", { method: "POST", headers: { "content-type": type }, body }));
  assert.equal(await form(`recipientId=${ID.toUpperCase()}`), ID);
  for (const bad of [`recipientId=${ID}&x=1`, "recipientId=nope", `recipientId=${ID}&recipientId=${ID}`, "x".repeat(1100)]) assert.equal(await form(bad), null, bad.slice(0, 40));
  assert.equal(await form(JSON.stringify({ recipientId: ID }), "application/json"), null);
});

test("VEN-16 narrow admission (r3-B1): session → consent → org → flags before any business read; OFF or a throw stops there", async () => {
  const run = async (over: Partial<Record<keyof VendorNotificationDeps, unknown>>, preferredOrg?: string) => {
    const calls: string[] = [];
    const step = <T,>(name: string, value: T) => async () => { calls.push(name); if (value instanceof Error) throw value; return value; };
    const deps: VendorNotificationDeps = {
      actor: step("actor", "actor") as never, consent: step("consent", true) as never, orgs: step("orgs", [PROPERTY]) as never,
      brandV3: step("brand_v3", true) as never, center: step("center", true) as never, profile: step("profile", { name: " 陳師傅 ", company: "安居物業" }) as never,
      ...Object.fromEntries(Object.entries(over).map(([k, v]) => [k, step(k === "brandV3" ? "brand_v3" : k, v)])),
    };
    return { result: await vendorNotificationAccess("credential", preferredOrg, deps), calls };
  };
  const on = await run({});
  assert.deepEqual(on.calls, ["actor", "consent", "orgs", "brand_v3", "center", "profile"]);
  assert.deepEqual(on.result, { state: "on", scope: { orgId: PROPERTY, name: "陳師傅", company: "安居物業" }, credential: "credential" });
  assert.deepEqual((await run({}, PROPERTY)).calls, ["actor", "consent", "brand_v3", "center", "orgs", "profile"], "a cookie org: flags first, then the account-in-org check");
  for (const [over, stop] of [[{ actor: null }, ["actor"]], [{ consent: false }, ["actor", "consent"]], [{ orgs: [] }, ["actor", "consent", "orgs"]],
    [{ orgs: [PROPERTY, UNIT] }, ["actor", "consent", "orgs"]], [{ brandV3: false }, ["actor", "consent", "orgs", "brand_v3"]],
    [{ center: false }, ["actor", "consent", "orgs", "brand_v3", "center"]]] as const) {
    const out = await run(over as never);
    assert.deepEqual(out.result, { state: "off" }, JSON.stringify(over)); assert.deepEqual(out.calls, stop, JSON.stringify(over));
  }
  for (const key of ["actor", "consent", "orgs", "brandV3", "center", "profile"] as const) {
    const out = await run({ [key]: new Error("lookup failed") });
    assert.deepEqual(out.result, { state: "off" }, key);
    assert.ok(!out.calls.includes("profile") || key === "profile", key);
  }
  assert.deepEqual((await run({}, UNIT)).result, { state: "off" }, "a cookie org this account does not hold");
  assert.deepEqual(await vendorNotificationAccess(undefined, undefined), { state: "off" });
});

test("registries: the migration is add-only and pinned; both 今天 flags registered OFF (CEO 2026-11-21); no seed", () => {
  const flags = read("ops/flags.yaml");
  // today_dash_msg_reply_parties was registered doc-only (nothing read it) and removed 12/19
  // before its expiry; MGT-121-AC2 re-registers it when B-023 owner/vendor threads exist.
  assert.equal(flags.includes("\n  today_dash_msg_reply_parties:\n"), false);
  for (const key of ["today_dash_msg_reply"]) {
    const block = flags.split(`\n  ${key}:\n`)[1]?.split(/\n  [a-z0-9_]+:\n/)[0] ?? "";
    assert.match(block, /^    default: false$/m, key); assert.match(block, /global_kill: "no platform_settings row/, key);
  }
  assert.match(read("scripts/write-pr-migrations.mjs"), /"supabase\/migrations\/20261121140000_b064_center_destinations\.sql": \{\n    addOnly: true,/);
  const sql = read("supabase/migrations/20261121140000_b064_center_destinations.sql");
  assert.doesNotMatch(sql, /platform_settings\s*\(|CREATE OR REPLACE|ALTER TABLE (?!app\.b064_)|DROP |LOCK\s+TABLE/i);
  assert.doesNotMatch(sql, /GRANT [^;]* TO (authenticated|anon|PUBLIC)/);
});

test("VEN-16-AC6 / PLT-55-AC13: the 3.0 token shell has no header bell; the legacy token page keeps its entry", () => {
  // Spec-Change: VEN-01, the tabs moved out of the shell into token-tabs.tsx; both are read.
  const shell = read("src/components/v3/vendor/token-shell.tsx") + read("src/components/v3/vendor/token-tabs.tsx");
  // Spec-Change: PLT-55-AC13 — the notification tab opens the token notification page; no header bell.
  assert.doesNotMatch(shell, /v-token-bell"/);
  assert.match(shell, /tab.icon === "bell" && notificationHref \? <a key=\{tab.icon\} href=\{notificationHref\}/);
  assert.match(read("src/app/v/[token]/page.tsx"), /<VendorNotificationCenterEntry token=\{token\} locale=\{prefs\.locale\} \/>/);
});
