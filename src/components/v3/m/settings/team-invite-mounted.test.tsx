import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { TeamRowV3 } from "../../../../server/b073-team";
import { appReact, launchMountedBrowser, mountedBrowserAvailable } from "../../../../server/mounted-browser";
import { TeamView } from "./team";

// MGT-133-AC2a and the list on a phone. The real form and the real list in a local headless browser; nothing leaves it.
const css = ["src/app/tokens.css", "public/brand/v3/data-tokens.css", "public/brand/v3/theme.css", "public/brand/v3/shell.css", "public/brand/v3/components.css", "public/brand/v3/settings-team.css"];
const source = `
  import React from "react";
  import { createRoot } from "react-dom/client";
  import { LocaleProvider } from "./src/components/locale";
  import { TeamInviteForm } from "./src/components/team-invite-form";
  import { TeamJoin } from "./src/components/team-join";
  window.mount = locale => createRoot(document.getElementById("form")).render(<LocaleProvider locale={locale}><TeamInviteForm linkOnly rowLinks /></LocaleProvider>);
  window.join = () => createRoot(document.body).render(<LocaleProvider locale="zh-TW"><TeamJoin /></LocaleProvider>);
`;
const actions = `
  export const actionCreateTeamInviteLink = async form => { window.sent = Object.fromEntries(form); return window.answer; };
  export const actionIssueTeamInviteLink = async () => ({ ok: false, error: "errors.generic" });
  export const actionResendInvite = async () => {};
  export const actionDescribeTeamJoin = async () => ({ ok: true, email: "colleague@example.invalid", name: window.typedName, role: "manager", firm: "範例公司", inviter: "陳志明" });
  export const actionResumeTeamJoin = async () => null;
  export const actionAcceptTeamJoin = async input => { window.accepted = input; return { ok: false, error: "errors.weakPassword" }; };
`;
const row = (over: Partial<TeamRowV3>): TeamRowV3 => ({ key: "k", memberId: null, invitationId: null, name: "", contact: null, role: "admin",
  status: "active", inviteLive: false, self: false, lastAdmin: false, ...over });
const rows = [row({ key: "m1", memberId: "m1", name: "陳志明", contact: "someone.with.a.long.address@example.invalid" }),
  row({ key: "i1", invitationId: "i1", name: "王小明", contact: "colleague@example.invalid", role: "maintenance", status: "invited", inviteLive: true })];

test("the team list fits a phone, and an Email invited twice leads to its row", { timeout: 120_000 }, async t => {
  if (!await mountedBrowserAvailable()) { t.skip("No local Chromium or Chrome"); return; }
  const { build } = await import("esbuild");
  const bundle = await build({ stdin: { contents: source, resolveDir: process.cwd(), loader: "tsx" }, bundle: true, write: false,
    platform: "browser", jsx: "automatic", tsconfig: "tsconfig.json", define: { "process.env.NODE_ENV": '"test"', "process.env": "{}" },
    plugins: [appReact, { name: "stubs", setup(b) {
      b.onResolve({ filter: /server\/auth-actions$/ }, () => ({ path: "actions", namespace: "stub" }));
      b.onResolve({ filter: /^next\/navigation$/ }, () => ({ path: "navigation", namespace: "stub" }));
      b.onResolve({ filter: /components\/link$/ }, () => ({ path: "link", namespace: "stub" }));
      b.onLoad({ filter: /.*/, namespace: "stub" }, args => ({ contents: args.path === "actions" ? actions : args.path === "link" ? 'export default "a";' : 'export const usePathname = () => "/m/team"; export const unstable_isUnrecognizedActionError = () => false;' }));
    } }] });
  const list = renderToStaticMarkup(<TeamView locale="zh-TW" rows={rows} seats={{ used: 2, limit: 5 }} panel="add" invite={<div id="form" />}
    rowActions={member => member.invitationId ? <div className="v3-team-actions"><button type="button" className="btn txt">重新產生連結</button></div> : <div className="v3-team-actions" />} />);
  const browser = await launchMountedBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await page.route("**/*", route => route.fulfill({ contentType: "text/html", body: `<!doctype html><html data-brand="v2" data-brand-v3><meta charset="utf-8"><body style="margin:16px;line-height:24px">${list}</body></html>` }));
  await page.goto("http://127.0.0.1/m/team?add=1");
  for (const file of css) await page.addStyleTag({ content: readFileSync(file, "utf8").replace(/@import[^;]+;/g, "") });
  const measure = () => page.evaluate(() => {
    const cells = [...document.querySelectorAll(".v3-team-list tbody tr")].map(tr => [...tr.children]);
    return { wide: document.documentElement.scrollWidth - innerWidth, scrolls: [...document.querySelectorAll(".v3-team-list-card > .v3-team-scroll")].some(el => el.scrollWidth > el.clientWidth),
      roleLines: cells.map(tds => Math.round(tds[1].getBoundingClientRect().height / parseFloat(getComputedStyle(tds[1]).lineHeight))), nameWidth: Math.min(...cells.map(tds => tds[0].getBoundingClientRect().width)),
      formFirst: document.getElementById("v3-team-panel")!.getBoundingClientRect().top < document.querySelector(".v3-team-list")!.getBoundingClientRect().top };
  });
  const phone = await measure();
  assert.deepEqual([phone.wide <= 0, phone.scrolls, phone.roleLines, phone.formFirst], [true, false, [1, 1], true], "MGT133_PHONE_LIST");
  assert.ok(phone.nameWidth > 250, `the name has the whole row (${phone.nameWidth})`);
  if (process.env.TEAM_SHOT) await page.screenshot({ path: process.env.TEAM_SHOT, fullPage: true });
  await page.setViewportSize({ width: 1280, height: 900 });
  const wide = await measure();
  assert.deepEqual([wide.wide <= 0, wide.formFirst, wide.nameWidth < 700], [true, true, true]);
  await page.setViewportSize({ width: 390, height: 844 });

  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  await page.evaluate(() => { const w = window as unknown as { mount: (l: string) => void; answer: unknown }; w.answer = { ok: false, error: "errors.teamInviteOpen", openInvitationId: "i1" }; w.mount("zh-TW"); });
  await page.fill('[name="email"]', "colleague@example.invalid"); await page.fill('[name="name"]', "王小明");
  await page.click('#form button[type="submit"]');
  await page.waitForSelector('#form [role="alert"]');
  assert.equal((await page.textContent('#form [role="alert"]'))!.replace(/\s+/g, " ").trim(), "colleague@example.invalid · 邀請中 · 重新產生連結");
  assert.deepEqual(await page.evaluate(() => [(document.querySelector('[data-testid="team-invite-open"]') as HTMLAnchorElement).getAttribute("href"), document.querySelector('[id="v3-team-invite-i1"]')?.textContent]),
    ["/m/team#v3-team-invite-i1", "重新產生連結"]);
  assert.deepEqual([await page.inputValue('[name="email"]'), await page.inputValue('[name="name"]')], ["colleague@example.invalid", "王小明"], "what was typed stays");
  await page.evaluate(() => { (window as unknown as { answer: unknown }).answer = { ok: false, error: "errors.emailTaken" }; });
  await page.click('#form button[type="submit"]');
  await page.waitForFunction(() => /已經用過/.test(document.querySelector('#form [role="alert"]')?.textContent ?? ""));
  assert.equal(await page.locator('[data-testid="team-invite-open"]').count(), 0);

  // The join page starts with the typed name, sends the colleague's correction, and keeps it after a refusal.
  for (const typedName of ["王小明", ""]) {
    await page.goto(`http://127.0.0.1/join?n=${typedName ? 1 : 0}#t=synthetic`);
    await page.addScriptTag({ content: bundle.outputFiles[0].text });
    await page.evaluate(name => { const w = window as unknown as { typedName: string; join: () => void }; w.typedName = name; w.join(); }, typedName);
    await page.waitForSelector('[data-testid="team-join-form"]');
    assert.equal(await page.inputValue('[data-testid="accept-name"]'), typedName);
  }
  await page.fill('[data-testid="accept-name"]', "王曉明");
  for (const name of ["password", "confirm"]) await page.fill(`[name="${name}"]`, "synthetic-1");
  await page.click('[data-testid="invite-consent"]');
  await page.click('[data-testid="accept-submit"]');
  await page.waitForSelector('[data-testid="team-join-form"] [role="alert"]');
  assert.equal(await page.evaluate(() => (window as unknown as { accepted: { name: string } }).accepted.name), "王曉明");
  assert.equal(await page.inputValue('[data-testid="accept-name"]'), "王曉明");
});
