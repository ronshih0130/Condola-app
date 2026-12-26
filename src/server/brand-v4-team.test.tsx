import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { LocaleProvider } from "@/components/locale";
import { TeamSecurityRow } from "@/components/v3/m/settings/team-security-row";
import { TeamFullV4, TeamPermissionsV4, TeamPersonV4, TeamV4 } from "@/components/v4/team";
import { teamPermissionMatrix, teamRowActions, type TeamRowV3 } from "@/server/b073-team";
import { appReact, launchMountedBrowser, mountedBrowserAvailable } from "@/server/mounted-browser";

(globalThis as { React?: typeof React }).React = React;
const router = { push() {}, replace() {}, refresh() {}, back() {}, forward() {}, prefetch() {} } as never;
const html = (node: React.ReactNode) => renderToStaticMarkup(<AppRouterContext.Provider value={router}><LocaleProvider locale="zh-TW">{node}</LocaleProvider></AppRouterContext.Provider>);
const row = (key: string, name: string, over: Partial<TeamRowV3> = {}): TeamRowV3 => ({ key, memberId: key, invitationId: null, name, contact: `${key}@example.com`, role: "manager", status: "active", inviteLive: false, self: false, lastAdmin: false, offboarding: { billingOwner: false, openRepairs: 0 }, ...over });
const self = row("a", "陳安禾", { role: "admin", self: true }), fixer = row("d", "劉志強", { role: "maintenance", offboarding: { billingOwner: false, openRepairs: 2 } });
const invited = row("i", "許雅雯", { memberId: null, invitationId: "i", status: "invited", inviteLive: true }), stopped = row("s", "林雅筑", { role: "maintenance", status: "disabled" });
const rows = [self, row("m", "黃雅婷"), fixer, stopped, invited], actions = (one: TeamRowV3, full = false) => teamRowActions(one, { invites: "live", full });
const list = (over: Partial<React.ComponentProps<typeof TeamV4>> = {}) => html(<TeamV4 locale="zh-TW" rows={rows} seats={{ used: 5, limit: null }} actionsOf={one => actions(one)} assignOf={() => null} security={null} notice={null} panel={null} {...over} />);
const person = (one: TeamRowV3, off = false, all = rows) => html(<TeamPersonV4 locale="zh-TW" row={one} colleagues={all} actions={actions(one)} assignHref={null} off={off} />);

test("Brand 4.0 團隊：等待加入的人排最前面，其他動作收在「更多」；每個人能做的事和現在相同", () => {
  const page = list(), cards = page.slice(page.indexOf('data-testid="team-cards"'));
  assert.match(page, /<h1[^>]*>團隊人數 5<\/h1><p[^>]*>每位同事都算一人，不分角色。<\/p>/);
  assert.deepEqual([...cards.matchAll(/<li[^>]*>.*?<b>([^<]+)<\/b>/g)].map(match => match[1]), ["許雅雯", "陳安禾", "黃雅婷", "劉志強", "林雅筑"]);
  assert.match(cards, /href="\/m\/team\?who=i&amp;link=1"[^>]*>重新產生連結/);
  assert.match(cards, /經理・<span class="b4-st warn">邀請中/); assert.match(cards, /維修・<span class="b4-st mute">已停用/);
  // No solid button on the page itself, and a full team offers no 重新啟用.
  assert.doesNotMatch(page, /b4-btn pri/); assert.match(page, />重新啟用</);
  assert.doesNotMatch(list({ actionsOf: one => actions(one, true) }), />重新啟用</);
  // An invitation that has run out has no new link, only 撤銷.
  assert.doesNotMatch(list({ rows: [{ ...invited, inviteLive: false }] }), /重新產生連結/);
});

test("Brand 4.0 團隊：變更角色、停用、交接和撤銷送出的資料和現在相同；自己和付款負責人不能停用", () => {
  const member = person(rows[1]);
  assert.match(member, /name="memberId" value="m"[^]*name="role"/); assert.match(member, /href="\/m\/team\?who=m&amp;off=1"/);
  assert.match(member, /看今天和報表，處理物件、租客、租約/);
  assert.doesNotMatch(member, /name="confirm"/, "nothing stops a colleague before the question");
  const off = person(fixer, true, [...rows, row("k", "高志偉", { role: "maintenance" })]);
  assert.match(off, /停用劉志強/); assert.match(off, /name="active" value="0"/); assert.match(off, /name="confirm" value="yes"/); assert.match(off, /<dt>未結案<\/dt><dd[^>]*>2<\/dd>/);
  assert.deepEqual([...off.matchAll(/<option value="(\w+)"/g)].map(match => match[1]), ["k"]);
  assert.match(person(fixer, true), /<button[^>]*disabled=""[^>]*>確認停用/, "nobody to take the repairs over");
  assert.match(person(self), /不能變更自己的角色。請另一位管理員變更。/); assert.doesNotMatch(person(self, true), /<form/);
  assert.doesNotMatch(person(row("p", "付款", { offboarding: { billingOwner: true, openRepairs: 0 } }), true), /name="active"/);
  assert.match(person(invited), /name="invitationId" value="i"[^]*撤銷/);
  assert.doesNotMatch(person(row("z", "暫停", { status: "paused" })), /name="role"/);
});

test("Brand 4.0 團隊：權限表來自同一份規則、人數已滿時沒有表單，全公司的規則是同一個設定", () => {
  const perms = html(<TeamPermissionsV4 locale="zh-TW" />);
  assert.equal([...perms.matchAll(/data-perm=/g)].length, teamPermissionMatrix().length);
  assert.equal([...perms.matchAll(/✓/g)].length, teamPermissionMatrix().flatMap(one => Object.values(one.roles)).filter(Boolean).length);
  const full = html(<TeamFullV4 locale="zh-TW" seats={{ used: 5, limit: 5 }} />);
  assert.match(full, /團隊人數已滿（5／5）/); assert.doesNotMatch(full, /<form|看方案/);
  const rule = html(<TeamSecurityRow locale="zh-TW" required error look="v4" onToggle={() => {}} />);
  assert.match(rule, /type="checkbox"[^>]*checked=""/); assert.match(rule, /role="alert">沒有存成功，請再試一次。/);
});

test("Brand 4.0 團隊：開關關閉時頁面和現在相同，權限檢查後才讀開關", () => {
  const page = readFileSync("src/app/m/team/page.tsx", "utf8");
  assert.ok(page.indexOf("pageBrandV4(session.orgId)") > page.indexOf('"team.manage"'));
  assert.match(page, /if \(await brandV3EnabledForOrg\(session\.orgId\)\) \{[^]*if \(await pageBrandV4\(session\.orgId\)\) return <Suspense/);
});

const source = `
  import React from "react";
  import { createRoot } from "react-dom/client";
  import { LocaleProvider } from "./src/components/locale";
  import { TeamInviteFormV4, TeamRelinkFormV4 } from "./src/components/v4/team-invite";
  const root = createRoot(document.getElementById("root"));
  window.show = what => root.render(<LocaleProvider locale="zh-TW">{what === "form" ? <TeamInviteFormV4 linkOnly /> : <TeamRelinkFormV4 invitationId="i" legacy={false} who={{ name: "許雅雯", email: "hsu@example.com", role: "manager" }} />}</LocaleProvider>);
`;
const stubs = {
  actions: `export const actionCreateTeamInviteLink = async form => { window.sent = Object.fromEntries(form); return window.answer; }; export const actionIssueTeamInviteLink = async input => { window.issued = input; return window.answer; }; export const actionResendInvite = async () => {}; export const actionInvite = async () => {};`,
  navigation: `const router = { push() {} }; export const usePathname = () => "/m/team"; export const useRouter = () => router;`, link: `import React from "react"; export default ({ scroll, ...rest }) => React.createElement("a", rest);`,
};
test("Brand 4.0 新增同事：欄位在回覆有問題時仍保留，連結要按了才顯示，重新產生前先說舊連結會失效", { timeout: 120_000 }, async t => {
  if (!await mountedBrowserAvailable()) { t.skip("No local Chromium or Chrome"); return; }
  const { build } = await import("esbuild"), { expect } = await import("@playwright/test");
  const bundle = await build({ stdin: { contents: source, resolveDir: process.cwd(), loader: "tsx" }, bundle: true, write: false, platform: "browser", jsx: "automatic", tsconfig: "tsconfig.json", define: { "process.env.NODE_ENV": '"test"', "process.env": "{}" },
    plugins: [appReact, { name: "stubs", setup(b) {
      for (const [filter, path] of [[/server\/auth-actions$/, "actions"], [/^next\/navigation$/, "navigation"], [/components\/link$/, "link"]] as const) b.onResolve({ filter }, () => ({ path, namespace: "stub" }));
      b.onLoad({ filter: /.*/, namespace: "stub" }, args => ({ contents: stubs[args.path as keyof typeof stubs], loader: "jsx", resolveDir: process.cwd() }));
    } }] });
  const browser = await launchMountedBrowser(); t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await page.route("**/*", route => route.fulfill({ contentType: "text/html", body: '<!doctype html><html lang="zh-TW"><body><div id="root"></div></body></html>' }));
  await page.goto("http://127.0.0.1/m/team?add=1");
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  const answer = (value: object) => page.evaluate(next => { (window as never as { answer: object }).answer = next; }, value), show = (what: string) => page.evaluate(name => (window as never as { show: (w: string) => void }).show(name), what);
  await show("form");
  await answer({ ok: false, error: "errors.email" });
  await page.getByTestId("invite-email").fill("hsu@example"); await page.getByTestId("invite-name").fill("許雅雯"); await page.getByTestId("invite-role-accountant").check();
  const create = page.getByRole("button", { name: "建立邀請連結" });
  await create.click();
  await expect(page.getByRole("alert")).toHaveText("電子郵件格式不正確。");
  await expect(page.getByTestId("invite-email")).toHaveAttribute("aria-invalid", "true");
  await expect(page.getByTestId("invite-name")).toHaveValue("許雅雯"); await expect(page.getByTestId("invite-role-accountant")).toBeChecked();
  await answer({ ok: false, error: "errors.teamInviteOpen", openInvitationId: "i9" });
  await page.getByTestId("invite-email").fill("hsu@example.com"); await create.click();
  await expect(page.getByTestId("team-invite-open")).toHaveAttribute("href", "/m/team?who=i9&link=1");
  await answer({ ok: true, url: "https://example.com/join#t=secret", expiresAt: "2026-12-29T03:00:00Z", email: "hsu@example.com" });
  await create.click();
  await expect(page.getByTestId("team-invite-ready")).toHaveText("邀請連結已建立，請自行傳給對方。");
  await expect(page.getByText("2026/12/29 到期")).toBeVisible(); await expect(page.getByText("會計")).toBeVisible();
  assert.deepEqual(await page.evaluate(() => (window as never as { sent: object }).sent), { email: "hsu@example.com", name: "許雅雯", role: "accountant" });
  assert.doesNotMatch(await page.content(), /secret/);
  await page.getByRole("button", { name: "顯示連結" }).click();
  await expect(page.getByRole("textbox")).toHaveValue(/secret/);

  await page.evaluate(() => { document.querySelector("dialog")?.close(); });
  await show("again");
  await expect(page.getByRole("dialog")).toContainText("重新產生後，舊連結即失效。");
  assert.equal(await page.evaluate(() => (window as never as { issued?: object }).issued ?? null), null);
  await page.getByTestId("team-relink").click();
  await expect(page.getByTestId("team-invite-ready")).toBeVisible();
  assert.deepEqual(await page.evaluate(() => (window as never as { issued: object }).issued), { invitationId: "i" });
});
