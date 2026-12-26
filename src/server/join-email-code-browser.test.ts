// PLT-81 in a browser: the invitation card and the staff page, from the form to the code and to every answer. Synthetic
// server actions, no network, no database.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { appReact, launchMountedBrowser, mountedBrowserAvailable } from "./mounted-browser";

const SHOWN = `${"a".repeat(64)}.${"b".repeat(64)}`, EMAIL = "mei@example.test", TOKEN = "t".repeat(43);
type Page = Window & { calls: Record<string, string>[]; answers: unknown[]; mount: (what: string, held?: unknown) => void; held: unknown };
const CODE = { step: "code", email: EMAIL, state: "code", wait: 60, blocked: null };

test("PLT-81 the code card for tenants, owners and staff", { timeout: 120_000 }, async (t) => {
  if (!await mountedBrowserAvailable()) return t.skip("No installed browser");
  const { build } = await import("esbuild");
  const bundle = await build({
    stdin: { resolveDir: process.cwd(), loader: "tsx", contents: `
      import React from "react"; import { createRoot } from "react-dom/client"; import { LocaleProvider } from "./src/components/locale";
      import { TeamJoin } from "./src/components/team-join"; import { InviteAcceptV3 } from "./src/components/v3/invite/invite-accept"; import { act } from "test-actions";
      const card = { shown: ${JSON.stringify(SHOWN)}, locale: "zh-TW", token: "${TOKEN}", action: act, lead: "", identity: "租客，南京西路 88 號 3F-1", company: "松信租賃", initialMode: "create", error: "" };
      let root; window.calls = []; window.answers = []; window.mount = (what, held) => { root?.unmount(); window.calls = []; window.answers = []; window.held = held ?? null;
        root = createRoot(document.getElementById("root")); root.render(<LocaleProvider locale="zh-TW">{
          what === "team" ? <TeamJoin shown={card.shown} /> : <div className="b4"><InviteAcceptV3 {...card} look="v4" joinTitle="加入松信租賃" email="${EMAIL}" collectEmail={what === "choose"} held={held ?? undefined} line={what === "withLine" ? { orgId: "o", persona: "tenant" } : what === "ownerLine" ? { orgId: "o", persona: "owner" } : null} /></div>}</LocaleProvider>); };
    ` },
    bundle: true, write: false, platform: "browser", jsx: "automatic", define: { "process.env.NODE_ENV": '"test"', "process.env": "{}" }, alias: { "@": `${process.cwd()}/src` },
    plugins: [appReact, { name: "stubs", setup(b) {
      b.onResolve({ filter: /^test-actions$|\/server\/auth-actions$|^next\/navigation$|line-invite-entry$/ }, ({ path }) => ({ path, namespace: "stub" }));
      b.onLoad({ filter: /.*/, namespace: "stub" }, ({ path }) => ({ loader: "tsx", contents:
        path === "next/navigation" ? `export const useRouter = () => ({}); export const usePathname = () => "/"; export const unstable_isUnrecognizedActionError = () => false;`
        : path.endsWith("line-invite-entry") ? `const no = async () => ({}); export const agreePhoneInvite = no, createInviteHandoff = () => ({}), mintLineInvite = no, phoneOutsideLine = () => false, preparePhoneInvite = no, runLineInvite = no, startLineInvite = no;`
        : `export async function act(sent) {
            window.calls.push(sent instanceof FormData ? Object.fromEntries(sent) : sent); await new Promise(done => setTimeout(done, 150));
            return window.answers.shift();
          }
          export const actionAcceptTeamJoin = act;
          const description = { ok: true, email: "${EMAIL}", firm: "松信租賃", inviter: "林", role: "manager", name: "" };
          export const actionDescribeTeamJoin = async () => ({ ...description, portal: !!window.portal });
          export const actionResumeTeamJoin = async () => window.held ? { token: "${TOKEN}", name: "Mei", answer: window.held, description } : null;` }));
    } }],
  });
  const browser = await launchMountedBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 850 } });
  const failures: string[] = [];
  page.on("pageerror", error => failures.push(error.message));
  await page.route("**/*", route => route.request().url().startsWith("http://127.0.0.1/") ? route.fulfill({ contentType: "text/html", body: '<meta charset="utf-8"><div id="root"></div>' }) : route.abort());
  const open = async (what: string, held?: unknown, path = "/") => {
    await page.goto(`about:blank`);
    await page.goto(`http://127.0.0.1${path}`);
    await page.addStyleTag({ content: ["tokens", "components", "shell"].map(file => readFileSync(`public/brand/v4/${file}.css`, "utf8")).join("\n") });
    await page.addScriptTag({ content: bundle.outputFiles[0].text });
    await page.evaluate(([w, h]) => (window as unknown as Page).mount(w as string, h), [what, held] as const);
  };
  const at = (id: string) => page.getByTestId(id);
  const calls = () => page.evaluate(() => (window as unknown as Page).calls);
  const next = (answer: unknown) => page.evaluate(one => { (window as unknown as Page).answers = [one]; }, answer);
  const shot = async (name: string) => { if (process.env.JOIN_SHOTS) await page.screenshot({ path: `${process.env.JOIN_SHOTS}/${name}.png`, fullPage: true }); };

  const PAGES = {
    card: { form: "invite-v3-form-create", submit: "invite-v3-submit", first: "invite-v3-password", second: "invite-v3-confirm", tick: "invite-v3-consent", old: "invite-v3-password", signin: "invite-v3-submit", path: "/" },
    team: { form: "team-join-form", submit: "accept-submit", first: "new-password", second: "password-confirm", tick: "invite-consent", old: "join-old-password", signin: "join-signin", path: `/join#t=${TOKEN}` },
  };
  for (const [what, ids] of Object.entries(PAGES)) await t.test(what, async () => {
    const fill = async () => {
      if (what === "team") await at("accept-name").fill("Mei");
      await at(ids.first).fill("Synthetic1234"); await at(ids.second).fill("Synthetic1234"); await at(ids.tick).check();
    };
    await open(what, undefined, ids.path);
    await fill();
    await shot(`${what}-form`);
    assert.match(await page.locator("#root").innerText(), /會寄 6 位數驗證碼到這個 Email，確認是你本人。/);

    // 「這不是我的 Email」 before anything is sent, and back with everything typed.
    await at("join-not-mine").click();
    assert.equal(await at("join-wrong-email").innerText(), "請聯絡松信租賃更正邀請的 Email。更正後請使用新的邀請連結。");
    await shot(`${what}-wrong-email`);
    await at("join-back").click();
    assert.equal(await at(ids.first).inputValue(), "Synthetic1234");
    assert.deepEqual(await calls(), []);

    // A mail that doesn't go out keeps the form.
    await next({ step: "form", error: "mail" });
    await at(ids.submit).click();
    await page.getByText("驗證碼未能寄出，請再試一次。").waitFor();
    assert.deepEqual([await at(ids.first).inputValue(), await at(ids.tick).isChecked()], ["Synthetic1234", true]);

    await next({ ...CODE, wait: 1 });
    await at(ids.submit).click();
    assert.equal(await at(ids.submit).innerText(), "處理中…");
    assert.equal(await at(ids.submit).isDisabled(), true);
    await at("join-code-input").waitFor();
    const first = (await calls()).at(-1)!;
    assert.deepEqual([first.step, first.token, first.password, first.confirm, first.code], ["send", TOKEN, "Synthetic1234", "Synthetic1234", ""]);
    assert.equal(first.shown ?? first.shownTerms, SHOWN);
    assert.equal(await at("join-code-email").innerText(), EMAIL);
    assert.equal(await at("join-code-input").evaluate(node => node === document.activeElement), true, "the code field has the focus");
    assert.equal(await page.locator("input[type=password]:visible").count(), 0);
    await shot(`${what}-code`);

    await next({ ...CODE, state: "code_wrong", wait: 0 });
    await at("join-code-input").fill("123456");
    await at("join-code-submit").click();
    assert.equal(await at("join-code-submit").innerText(), "處理中…");
    await shot(`${what}-joining`);
    await at("join-code-error").waitFor();
    assert.equal(await at("join-code-error").innerText(), "驗證碼不正確，請再試一次。");
    await shot(`${what}-code-wrong`);
    const joining = (await calls()).at(-1)!;
    assert.deepEqual([joining.step, joining.code, joining.password], ["join", "123456", "Synthetic1234"], "the password goes along again, it was kept nowhere else");

    // The countdown ends in the button, and the button sends another mail.
    await at("join-code-resend").waitFor();
    await next(CODE);
    await at("join-code-resend").click();
    await at("join-code-wait").waitFor();
    assert.match(await at("join-code-wait").innerText(), /^重新寄送（(60|59) 秒後）$/);
    assert.equal((await calls()).at(-1)!.step, "resend");
    assert.equal(await at("join-code-input").inputValue(), "");

    await next({ ...CODE, state: "code_locked", wait: 0 });
    await at("join-code-input").fill("123456");
    await at("join-code-submit").click();
    await page.getByText("錯誤次數過多，這組驗證碼已失效。請重新寄送驗證碼。").waitFor();
    assert.equal(await at("join-code-input").count(), 0);
    await shot(`${what}-code-locked`);
    await next(CODE);
    await at("join-code-resend").click();
    await at("join-code-input").waitFor();

    // The right code, and the address has an account: its own password is asked for.
    await next({ step: "exists", email: EMAIL });
    await at("join-code-input").fill("654321");
    await at("join-code-submit").click();
    await page.getByText("這個 Email 已經有租多啦帳號").waitFor();
    assert.equal(await at(ids.old).inputValue(), "");
    await shot(`${what}-exists`);
    await at(ids.old).fill("Older1234");
    await next(undefined);
    await at(ids.signin).click();
    await page.waitForFunction(() => (window as unknown as Page).calls.at(-1)!.step === "signin");
    assert.equal((await calls()).at(-1)!.password, "Older1234");

    // One without a password: nothing to type, and the way on.
    await open(what, undefined, ids.path);
    await fill();
    await next(CODE); await at(ids.submit).click(); await at("join-code-input").fill("654321");
    await next({ step: "line", email: EMAIL }); await at("join-code-submit").click();
    await page.getByText("這個帳號使用 LINE 登入，請聯絡松信租賃。", { exact: true }).waitFor();
    assert.equal(await page.locator("input[type=password]:visible").count(), 0);
    await shot(`${what}-line`);

    // One that can't join with this invitation: one sentence, and nothing about LINE.
    await open(what, undefined, ids.path);
    await fill();
    await next(CODE); await at(ids.submit).click(); await at("join-code-input").fill("654321");
    await next({ step: "company", email: EMAIL }); await at("join-code-submit").click();
    await page.getByText("目前無法用這個 Email 加入，請聯絡松信租賃。", { exact: true }).waitFor();
    assert.doesNotMatch(await page.locator("#root").innerText(), /LINE/);
    assert.equal(await page.locator("input:visible").count(), 0);
    await shot(`${what}-company`);
    // An address that staff entered stays.
    assert.equal(await at("join-change-email").count(), 0);

    // Loaded again while reading the mail: the card is back, sends nothing, and asks for the password.
    await open(what, CODE);
    await at("join-code-input").waitFor();
    assert.equal(await page.locator("input[type=password]:visible").count(), 2);
    assert.deepEqual(await calls(), []);
    await shot(`${what}-again`);
    // At the limit of a day the sentence takes the place of the button. The field stays, and the last code joins.
    await open(what, undefined, ids.path);
    await fill();
    await next({ ...CODE, wait: 0 }); await at(ids.submit).click(); await at("join-code-resend").waitFor();
    await next({ ...CODE, blocked: "day", error: "day", wait: 0 }); await at("join-code-resend").click();
    await at("join-code-limit").waitFor();
    assert.equal(await at("join-code-limit").innerText(), "寄送次數過多，請 24 小時後再試。");
    assert.deepEqual([await at("join-code-resend").count(), await at("join-code-problem").count()], [0, 0], "one sentence, no button");
    await shot(`${what}-day`);
    await at("join-code-input").fill("654321");
    await next(undefined);
    await at("join-code-submit").click();
    await page.waitForFunction(() => (window as unknown as Page).calls.at(-1)!.step === "join");
    const last = (await calls()).at(-1)!;
    assert.deepEqual([last.code, last.password, last.confirm], ["654321", "Synthetic1234", "Synthetic1234"]);
    // A text changed meanwhile: the sentence about the text, an empty tick, and then the same code.
    await open(what, undefined, ids.path);
    await fill();
    await next(CODE); await at(ids.submit).click(); await at("join-code-input").fill("654321");
    const newer = SHOWN.replace(/b/g, "c");
    await next({ change: "privacy", shown: newer }); await at("join-code-submit").click();
    await at(ids.submit).waitFor();
    assert.equal(await at(ids.tick).isChecked(), false);
    assert.match(await page.locator("#root").innerText(), /《隱私權政策》已更新，因此尚未儲存你的同意。/);
    await at(ids.first).fill("Synthetic1234"); await at(ids.second).fill("Synthetic1234"); await at(ids.tick).check();
    await next(CODE); await at(ids.submit).click(); await at("join-code-input").fill("654321");
    const ticked = (await calls()).at(-1)!;
    assert.deepEqual([ticked.step, ticked.shown ?? ticked.shownTerms], ["send", newer]);
    await next(undefined); await at("join-code-submit").click();
    await page.waitForFunction(() => (window as unknown as Page).calls.at(-1)!.step === "join");
    assert.equal((await calls()).at(-1)!.code, "654321");
    // Without a code of this browser, on the form.
    await open(what, undefined, ids.path);
    await fill();
    await next({ step: "form", error: "day" }); await at(ids.submit).click();
    await page.getByText("寄送次數過多，請 24 小時後再試。", { exact: true }).waitFor();
  });
  // Both sentences that name LINE follow the button.
  await t.test("with LINE on the page", async () => {
    await open("withLine", { ...CODE, blocked: "day", wait: 0 });
    assert.equal(await at("join-code-limit").innerText(), "寄送次數過多，請改用 LINE 加入，或 24 小時後再試。");
    await at("join-code-input").fill("654321");
    await at("invite-v3-password").fill("Synthetic1234"); await at("invite-v3-confirm").fill("Synthetic1234");
    await next({ step: "line", email: EMAIL }); await at("join-code-submit").click();
    await page.getByText("這個帳號使用 LINE 登入，請改用 LINE 加入。", { exact: true }).waitFor();
    assert.equal(await at("invite-v3-line").isVisible(), true);
    await shot("card-line-button");
  });
  // Spec-Change: PLT-74-AC2, an owner whose page offers LINE is told so too; without LINE on the page the sentence stays as it was.
  await t.test("an owner with LINE on the page", async () => {
    await open("ownerLine", { ...CODE, blocked: "day", wait: 0 });
    assert.equal(await at("join-code-limit").innerText(), "寄送次數過多，請改用 LINE 加入，或 24 小時後再試。");
  });
  await t.test("whoever typed the address can change it", async () => {
    await open("choose", CODE);
    await at("join-code-input").fill("654321");
    await at("invite-v3-password").fill("Synthetic1234"); await at("invite-v3-confirm").fill("Synthetic1234");
    await next({ step: "company", email: EMAIL }); await at("join-code-submit").click();
    await page.getByText("目前無法用這個 Email 加入，請聯絡松信租賃。", { exact: true }).waitFor();
    assert.equal(await at("join-change-email").innerText(), "修改 Email");
    await shot("choose-company");
    await at("join-change-email").click();
    assert.equal(await at("invite-v3-email-input").isEditable(), true);
    assert.equal(await at("invite-v3-email-input").inputValue(), EMAIL);
  });
  await t.test("PLT-76-AC13 a colleague's account changes the Email where it was typed, else only the company can", async () => {
    const why = "你目前使用的是管理方帳號，暫時無法用同一個帳號加入為租客。", company = "請聯絡松信租賃更正邀請的 Email。更正後請使用新的邀請連結。";
    for (const [what, sentence] of [["choose", `${why}請改用其他 Email 加入，邀請仍然有效。`], ["card", why + company]]) {
      await open(what, CODE);
      await at("join-code-input").fill("654321");
      await at("invite-v3-password").fill("Synthetic1234"); await at("invite-v3-confirm").fill("Synthetic1234");
      await next({ step: "staff_account", email: EMAIL }); await at("join-code-submit").click();
      await page.getByText(sentence, { exact: true }).waitFor();
      assert.equal(await page.locator("input:visible").count(), 0);
      await shot(`${what}-staff`);
      assert.equal(await at("join-change-email").count(), what === "choose" ? 1 : 0);
    }
    await open("choose", { step: "staff_account", email: EMAIL });
    assert.equal(await at("join-change-email").innerText(), "改用其他 Email");
    await at("join-change-email").click();
    assert.equal(await at("invite-v3-email-input").isEditable(), true);
    // A tenant or an owner who opens a staff invitation reads it before typing anything, and once more after the code.
    const staff = "你目前使用的是租客或屋主帳號，暫時無法用同一個帳號加入為同事。" + company;
    await page.addInitScript(() => { (window as unknown as { portal: boolean }).portal = true; });
    await open("team", undefined, PAGES.team.path);
    await page.getByText(staff, { exact: true }).waitFor();
    assert.equal(await page.locator("input:visible, button:visible").count(), 0);
    await shot("team-portal");
    await open("team", { step: "portal_account", email: EMAIL });
    await page.getByText(staff, { exact: true }).waitFor();
  });
  assert.deepEqual(failures, []);
});
