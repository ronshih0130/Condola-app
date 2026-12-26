import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { ConversationV4, MessagesEmptyV4, MessagesV4, TenantMessagesV4 } from "@/components/v4/messages";
import { conversationCopy } from "@/i18n/lanes/brand-v3-messages";
import type { ConversationMessage } from "@/server/conversations";
import { appReact, launchMountedBrowser, mountedBrowserAvailable } from "@/server/mounted-browser";

(globalThis as { React?: typeof React }).React = React;
const router = { push() {}, replace() {}, refresh() {}, back() {}, forward() {}, prefetch() {} } as never, action = async () => undefined;
const html = (node: React.ReactNode) => renderToStaticMarkup(<AppRouterContext.Provider value={router}>{node}</AppRouterContext.Provider>);
const said = (id: string, body: string, at: string, over: Partial<ConversationMessage>): ConversationMessage => ({ id, body, at, mine: false, from: null, roommate: false, timezone: "Asia/Taipei", ...over });
const sides = (page: string) => [...page.matchAll(/data-testid="conversation-message" data-side="(\w+)"><span class="b4-m">([^<]*)<\/span><p>([^<]*)/g)].map(match => match.slice(1));
const row = (id: string, tenant: string, waiting: boolean) => ({ id, tenants: [tenant], place: `中和景平路套房 ${id}`, preview: `${tenant}說的話`, waiting });

test("Brand 4.0 訊息：標題說有幾則在等；待你回覆的排前面，兩段都照伺服器的順序", () => {
  const page = html(<MessagesV4 locale="zh-TW" threads={[row("1", "林家豪", false), row("2", "吳承翰", true), row("3", "張志明", false), row("4", "林雅筑", true)]} />), phone = page.slice(page.indexOf("v3-narrow-only"));
  assert.match(page, /<h1[^>]*>共 4 則對話，2 則待你回覆。<\/h1>/);
  assert.deepEqual([...phone.matchAll(/<h2[^>]*>([^<]+)|<b>([^<]+)<\/b>/g)].map(match => match[1] ?? match[2]), ["待你回覆", "吳承翰", "林雅筑", "其他對話", "林家豪", "張志明"]);
  assert.match(phone, /href="\/m\/messages\/2"/);
  const quiet = html(<MessagesV4 locale="zh-TW" threads={[row("1", "林家豪", false)]} />);
  assert.match(quiet, />共 1 則對話。<\/h1>/); assert.doesNotMatch(quiet, /其他對話|待你回覆/);
});

test("Brand 4.0 訊息：還沒有對話時，句子和按鈕的規則和現在相同", () => {
  const setup = { step: 4, hasUnits: true, checklistOn: false, v3: true, inviteMode: "invite", inviteHref: "/m/leases/9#tenant-invite", permissions: ["leases.edit", "tenants.invite", "props.view", "team.manage"], tenantJoined: false, checklist: null } as never;
  assert.match(html(<MessagesEmptyV4 locale="zh-TW" setup={setup} />), /<h1[^>]*>租客加入後即可對話<\/h1><p>尚無租客加入，因此尚無訊息。請先將邀請傳給租客。<\/p>/);
  assert.match(html(<MessagesEmptyV4 locale="zh-TW" setup={{ ...(setup as object), tenantJoined: true } as never} />), /<h1[^>]*>尚無訊息<\/h1><p>租客傳來的訊息將顯示於此。<\/p>/);
});

test("Brand 4.0 一則對話：租客在左、公司在右，同事寫的也在右；空白的錯誤寫在欄位下面，其他錯誤在上面", () => {
  const messages = [said("1", "可以請人來看嗎？", "2026-12-21T11:40:00Z", { from: "沈家瑜" }), said("2", "目前有漏水嗎？", "2026-12-21T11:52:00Z", { from: "陳安禾", company: true }), said("3", "明天過去。", "2026-12-21T12:52:00Z", { from: "黃雅婷", company: true, mine: true })];
  const one = (error?: string) => html(<ConversationV4 id="t" head={{ leaseId: "l", tenants: ["沈家瑜", "高子翔"], place: "松山民生社區三樓" }} messages={messages} locale="zh-TW" error={error} action={action} />);
  assert.deepEqual(sides(one()), [["left", "沈家瑜，12/21（一） 19:40", "可以請人來看嗎？"], ["right", "陳安禾，12/21（一） 19:52", "目前有漏水嗎？"], ["right", "黃雅婷，12/21（一） 20:52", "明天過去。"]]);
  assert.match(one(), /<h1[^>]*>沈家瑜、高子翔<\/h1>/); assert.match(one(), /<a[^>]*href="\/m\/leases\/l"[^>]*>松山民生社區三樓/);
  assert.doesNotMatch(one(), /role="alert"/);
  assert.match(one("errors.required"), /aria-invalid="true"[^>]*><\/textarea><\/label><p class="b4-err" role="alert"/); assert.doesNotMatch(one("errors.required"), /error-banner/);
  assert.match(one("errors.forbidden"), /error-banner/); assert.doesNotMatch(one("errors.forbidden"), /aria-invalid/);
});

test("Brand 4.0 租客的訊息：自己在右只寫時間；室友的名字照伺服器遮住；同住提醒緊接在輸入框上面；取消的租約只能看", () => {
  const shared = conversationCopy("zh-TW").shared, messages = [said("1", "燈不亮。", "2026-12-20T01:02:00Z", { from: "林○美", roommate: true }), said("2", "會派人。", "2026-12-20T01:30:00Z", { from: "安禾租賃管理" }), said("3", "謝謝。", "2026-12-20T04:15:00Z", { mine: true })];
  const base = { messages, locale: "zh-TW" as const, earlier: [], shared: true, lease: { company: "安禾租賃管理", place: "永和中正路公寓 2F" }, box: { action, fields: { threadId: "t", returnTo: "tenant" } } };
  const page = html(<TenantMessagesV4 {...base} />);
  assert.deepEqual(sides(page), [["left", "林○美（室友），12/20（日） 09:02", "燈不亮。"], ["left", "安禾租賃管理，12/20（日） 09:30", "會派人。"], ["right", "12/20（日） 12:15", "謝謝。"]]);
  assert.match(page, new RegExp(`${shared}</p><form`)); assert.match(page, /name="returnTo" value="tenant"/);
  // No box, no line about roommates; no lease, only what is there to read.
  assert.doesNotMatch(html(<TenantMessagesV4 {...base} box={null} />), new RegExp(`${shared}|<textarea`));
  const none = html(<TenantMessagesV4 {...base} lease={null} messages={[]} box={null} shared={false} />);
  assert.match(none, /<h1[^>]*>目前沒有資料。<\/h1>/); assert.doesNotMatch(none, /<textarea/);
  const old = html(<TenantMessagesV4 {...base} lease={null} messages={[]} box={null} shared={false} earlier={[{ id: "o", company: "安禾租賃管理", start: "2026-07-01", messages: [messages[2]] }]} />);
  assert.match(old, /<h1[^>]*>訊息<\/h1>/); assert.match(old, /<b>安禾租賃管理，2026\/7\/1 起租，此租約已取消。<\/b>/); assert.doesNotMatch(old, /<textarea/);
});

test("Brand 4.0 租約結束後的舊對話：沒有進行中的租約時直接打開，輸入框的位置放電話和 Email；其他的收合；讀不到要說", () => {
  const old = (id: string, room: string, movedOutOn: string | null = null) => ({ id, lease: { leaseId: id, status: "ended" as const, startsOn: "2025-10-01", endsOn: "2027-09-30", movedOutOn, propertyLabel: "永和中正路公寓", unitLabel: "2F", roomLabel: room, archive: { property: false, unit: false, room: false } },
    messages: [said(`${id}1`, `${room} 的燈不亮。`, "2026-11-20T01:02:00Z", { mine: true }), said(`${id}2`, `${room} 會派人。`, "2026-11-20T01:30:00Z", { from: "安禾租賃管理" })] });
  const ended = { company: "安禾租賃管理", phone: "02-2345-6789", email: "hello@example.test", threads: [old("a", "A", "2026-12-10"), old("b", "B")] }, over = "此租約已結束，無法在此傳送訊息。如有需要，請聯絡安禾租賃管理。";
  const base = { lease: null, messages: [], shared: false, box: null, earlier: [], locale: "zh-TW" as const }, page = html(<TenantMessagesV4 {...base} ended={ended} />);
  assert.match(page, /<h1[^>]*>訊息<\/h1><p class="b4-m b4-past-line">安禾租賃管理，永和中正路公寓 2F A<br\/>已結束，2025\/10\/1–2027\/9\/30，2026\/12\/10\u00a0搬離<\/p>/);
  assert.ok(page.indexOf("A 會派人。") < page.indexOf(over) && page.indexOf(over) < page.indexOf("<details"), "the latest one is open, then the way to the company, then the others");
  assert.match(page, /href="tel:0223456789"[^>]*>02-2345-6789/); assert.match(page, /href="mailto:hello@example.test"/); assert.equal(page.split("<details").length, 2); assert.match(page, /<details[^>]*><summary><span><b>永和中正路公寓 2F B<\/b>/);
  assert.doesNotMatch(page, /<textarea|<form|name="threadId"/, "nobody writes there");
  const bare = html(<TenantMessagesV4 {...base} ended={{ ...ended, phone: null, email: null, threads: [old("a", "A")] }} />); assert.ok(bare.includes(over)); assert.doesNotMatch(bare, /<dl|tel:|mailto:|<details/);
  // The company's phone is free text: a link only for one number, without its extension; the text itself always stands there.
  for (const [phone, href] of [["02-2345-6789 分機 12", "tel:0223456789"], ["(02) 2345-6789#12", "tel:0223456789"], ["+886 2 2345 6789", "tel:+886223456789"], ["0912-345-678", "tel:0912345678"],
    ["02-2345-6789 / 0912-345-678", null], ["02-2345-6789 0912-345-678", null], ["+886 (0)2 2345 6789", null], ["週一至週五 02-2345-6789", null], ["請寫 Email", null]] as const) {
    const one = html(<TenantMessagesV4 {...base} ended={{ ...ended, phone }} />); assert.ok(one.includes(phone), phone); assert.equal(/href="(tel:[^"]*)"/.exec(one)?.[1] ?? null, href, phone);
  }
  // Beside a running lease every old conversation is folded, and the box belongs to the running one.
  const both = html(<TenantMessagesV4 {...base} ended={ended} lease={{ company: "安禾租賃管理", place: "新家 3F" }} messages={[said("n", "新的訊息", "2026-12-20T01:02:00Z", { mine: true })]} box={{ action, fields: { threadId: "new", returnTo: "tenant" } }} />);
  assert.equal(both.split("<details").length, 3); assert.ok(both.indexOf("<textarea") < both.indexOf("<details")); assert.ok(!both.includes(over)); assert.match(both, /name="threadId" value="new"/);
  const failed = html(<TenantMessagesV4 {...base} ended={{ threads: null }} />); assert.match(failed, /<h1[^>]*>訊息<\/h1>/); assert.match(failed, /role="alert"[^>]*><p>目前無法載入，請再試一次。<\/p><a[^>]*href="\/t\/messages"/);
  assert.match(html(<TenantMessagesV4 {...base} ended={{ ...ended, threads: [] }} />), /<h1[^>]*>目前沒有資料。<\/h1>/);
});

test("Brand 4.0 訊息：開關在讀到登入和對話之後才問；公司的人由伺服器判斷", () => {
  for (const [file, read] of [["src/app/m/messages/page.tsx", "listConversations(session)"], ["src/app/m/messages/[id]/page.tsx", "if (!head) notFound()"], ["src/app/t/messages/page.tsx", "openLeaseCompany(session"]]) {
    const source = readFileSync(file, "utf8"); assert.ok(source.indexOf(read) > 0 && source.indexOf(read) < source.indexOf("await pageBrandV4(session.orgId)"), file);
  }
  const reads = readFileSync("src/server/conversations.ts", "utf8");
  assert.equal(reads.split("m.sender_member_id IS NOT NULL AS company").length, 2); assert.ok(reads.indexOf("AS company") > reads.indexOf("app.mgt207_message_senders($1)"), "only the staff read has it");
});

test("Brand 4.0 訊息：空白不送出，錯誤寫在欄位下面；長對話打開就在最新的一則", { timeout: 90_000 }, async t => {
  if (!await mountedBrowserAvailable()) return t.skip("no browser");
  const { build } = await import("esbuild"), { expect } = await import("playwright/test");
  const bundle = await build({ stdin: { resolveDir: process.cwd(), loader: "tsx", contents: `import React from 'react'; import {createRoot} from 'react-dom/client'; import {MessageBoxV4} from '@/components/v4/message-box';
    window.sent=[]; createRoot(document.getElementById('root')).render(<><div style={{height:3000}}/><MessageBoxV4 action={form=>{window.sent.push(form.get('body')+form.get('threadId'))}} fields={{threadId:'t'}} count={9} label="訊息" send="回覆" sending="處理中…" required="請填寫" error={null}/></>);` },
    bundle: true, write: false, platform: "browser", plugins: [appReact], jsx: "automatic", define: { "process.env.NODE_ENV": '"production"' }, tsconfig: "tsconfig.json" });
  const browser = await launchMountedBrowser(); t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 700 } });
  await page.setContent('<div id="root"></div>'); await page.addScriptTag({ content: bundle.outputFiles[0].text });
  await expect(page.getByRole("button", { name: "回覆" })).toBeInViewport();
  await page.getByLabel("訊息").fill("   "); await page.getByRole("button", { name: "回覆" }).click();
  await expect(page.getByRole("alert")).toHaveText("請填寫"); await expect(page.getByLabel("訊息")).toBeFocused();
  await page.getByLabel("訊息").fill("好的"); await expect(page.getByRole("alert")).toHaveCount(0);
  await page.getByRole("button", { name: "回覆" }).click();
  await expect.poll(() => page.evaluate(() => (window as never as { sent: string[] }).sent)).toEqual(["好的t"]);
});
