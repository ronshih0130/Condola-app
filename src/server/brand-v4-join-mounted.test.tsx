import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import type { Locator } from "playwright";
import { makeT } from "../i18n";
import { joinEmailCopy } from "../i18n/lanes/join-email-code";
import { appReact, launchMountedBrowser, mountedBrowserAvailable } from "./mounted-browser";

const SHOWN = `${"a".repeat(64)}.${"b".repeat(64)}`, NEWER = SHOWN.replace(/b/g, "c");
const EMAIL = "join@example.test", TOKEN = "t".repeat(43), PASSWORD = "Synthetic1234", OLD_PASSWORD = "SyntheticOld1234", NAME = "Test Colleague";
const CODE = { step: "code", email: EMAIL, state: "code", wait: 0 };
const t = makeT("zh-TW"), copy = joinEmailCopy("zh-TW");
type Call = Parameters<typeof import("./auth-actions").actionAcceptTeamJoin>[0];
type Client = Window & {
  calls: Call[]; answer: unknown; held: unknown; description: "dead" | "other" | "portal" | null;
  mount: (v4: boolean) => void; pause: boolean; release: () => void;
};

test("PLT-81 team invitation uses the same fields and actions in both looks", { timeout: 120_000 }, async (run) => {
  if (!await mountedBrowserAvailable()) return run.skip("No installed browser");
  const { build } = await import("esbuild");
  const bundle = await build({
    stdin: { resolveDir: process.cwd(), loader: "tsx", contents: `
      import React from "react"; import { createRoot } from "react-dom/client";
      import { LocaleProvider } from "./src/components/locale"; import { TeamJoin } from "./src/components/team-join";
      import { InviteFrameV4 } from "./src/components/v4/invite";
      window.calls = [];
      window.mount = v4 => createRoot(document.getElementById("root")).render(<LocaleProvider locale="zh-TW">{
        v4 ? <InviteFrameV4><TeamJoin shown="${SHOWN}" look="v4" /></InviteFrameV4> : <TeamJoin shown="${SHOWN}" />
      }</LocaleProvider>);
    ` },
    bundle: true, write: false, platform: "browser", jsx: "automatic", define: { "process.env.NODE_ENV": '"test"', "process.env": "{}" },
    alias: { "@": `${process.cwd()}/src` },
    plugins: [appReact, { name: "stubs", setup(b) {
      b.onResolve({ filter: /\/server\/auth-actions$|^next\/navigation$/ }, ({ path }) => ({ path, namespace: "stub" }));
      b.onLoad({ filter: /.*/, namespace: "stub" }, ({ path }) => ({ loader: "tsx", contents:
        path === "next/navigation" ? `export const useRouter = () => ({}); export const usePathname = () => "/join"; export const unstable_isUnrecognizedActionError = () => false;`
        : `const description = { ok: true, email: "${EMAIL}", firm: "Example Rentals", inviter: "Test Inviter", role: "manager", name: "" };
          export const actionDescribeTeamJoin = async () => window.description === "other" ? { ok: false, error: "account" }
            : window.description === "dead" ? { ok: false, error: "errors.teamInviteUnavailable" } : { ...description, portal: window.description === "portal" };
          export const actionResumeTeamJoin = async () => window.held ? { token: "${TOKEN}", name: "${NAME}", answer: window.held, description } : null;
          export async function actionAcceptTeamJoin(sent) {
            window.calls.push(sent);
            if (window.pause) await new Promise(done => { window.release = done; });
            if (window.answer === "joined") { location.assign("/auth/continue"); return; }
            return window.answer;
          }` }));
    } }],
  });
  const styles = ["components", "bridge", "shell"].map(file => readFileSync(`public/brand/v4/${file}.css`, "utf8"));
  const browser = await launchMountedBrowser();
  run.after(() => browser.close());
  const traces: { calls: Call[][]; fields: string[][][] }[] = [];

  for (const v4 of [false, true]) await run.test(v4 ? "4.0" : "3.0", async () => {
    const page = await browser.newPage({ viewport: { width: 390, height: 850 } });
    page.setDefaultTimeout(5_000);
    try {
      const failures: string[] = [], trace: typeof traces[number] = { calls: [], fields: [] };
      page.on("pageerror", error => failures.push(error.message));
      await page.route("**/*", route => {
        const url = new URL(route.request().url());
        if (url.origin !== "http://127.0.0.1") return route.abort();
        const file = ["/brand/v4/components.css", "/brand/v4/bridge.css", "/brand/v4/shell.css"].indexOf(url.pathname);
        if (file >= 0) return route.fulfill({ contentType: "text/css", body: styles[file] });
        return route.fulfill({ contentType: "text/html", body: '<meta charset="utf-8"><div id="root"></div>' });
      });
      const at = (id: string) => page.getByTestId(id);
      const form = at("team-join-form"), send = at("accept-submit"), tick = at("invite-consent"), name = at("accept-name");
      const code = at("join-code-input"), join = at("join-code-submit"), resend = at("join-code-resend");
      const password = form.getByTestId("new-password"), confirm = form.getByTestId("password-confirm");
      const calls = () => page.evaluate(() => (window as unknown as Client).calls);
      const next = (answer: unknown, pause = false) => page.evaluate(([reply, hold]) => {
        Object.assign(window, { answer: reply, pause: hold });
      }, [answer, pause] as const);
      const open = async (description: Client["description"] = null, held: unknown = null) => {
        if (page.url().startsWith("http://127.0.0.1/join")) trace.calls.push(await calls());
        await page.goto("about:blank");
        await page.goto(`http://127.0.0.1/join${held ? "" : `#t=${TOKEN}`}`);
        await page.addScriptTag({ content: bundle.outputFiles[0].text });
        await page.evaluate(([on, state, saved]) => {
          Object.assign(window, { description: state, held: saved });
          (window as unknown as Client).mount(on);
        }, [v4, description, held] as const);
        await page.waitForURL("http://127.0.0.1/join");
        if (v4) await page.waitForFunction(() => { const sheets = [...document.querySelectorAll<HTMLLinkElement>('link[href^="/brand/v4/"]')]; return sheets.length === 3 && sheets.every(link => link.sheet); });
      };
      const alert = (message: string) => page.getByText(message, { exact: true }).filter({ visible: true });
      // One after the other: two fills at once can put one text into the other field.
      const passwordPair = async (scope: Locator, id = "new-password") => {
        await scope.getByTestId(id).fill(PASSWORD); await scope.getByTestId("password-confirm").fill(PASSWORD);
      };
      const record = async (target: Locator) => {
        trace.fields.push(await target.evaluate(form => [...form.querySelectorAll("input")].map(input => [
          input.name, input.type, input.value, input.required.toString(), input.readOnly.toString(), input.checked.toString(), input.autocomplete,
        ])));
        const html = await page.locator("#root").innerHTML();
        assert.ok(!html.includes(TOKEN));
      };
      const layout = async (primary: number) => {
        if (!v4) return;
        assert.equal(await page.locator(".b4-btn.pri:visible").count(), primary);
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
        for (const target of await page.locator(".b4-lk:visible, .b4-inp:visible, .b4-btn:visible").all()) {
          assert.ok((await target.boundingBox())!.height >= 44);
        }
        // The two links run inside their sentence: no taller line, and the tick stands on the first one.
        for (const link of await page.locator(".b4-ck a:visible").all()) {
          assert.equal(await link.evaluate(node => getComputedStyle(node).display), "inline");
        }
      };
      const enterCode = async (value = "123456") => { await code.fill(value); await join.click(); };

      await open();
      await form.waitFor();
      const initial = await page.locator("#root").innerHTML();
      if (v4) assert.match(initial, /class="b4-invite"[\s\S]*Test Inviter，Example Rentals，經理/);
      else { assert.doesNotMatch(initial, /class="b4/); assert.match(initial, /class="auth-wrap"[\s\S]*Test Inviter · Example Rentals · 經理/); }
      await record(form);
      await layout(1);
      if (v4) {
        const desktop = { width: 1280, height: 850 };
        await page.setViewportSize(desktop);
        await layout(1);
        assert.ok((await form.boundingBox())!.width <= 380);
        await page.setViewportSize({ width: 390, height: 850 });
      }
      await name.fill(NAME);
      await passwordPair(form);
      await send.click();
      const noTick = at("invite-consent-error");
      await noTick.waitFor();
      if (v4) {
        assert.equal(await noTick.getAttribute("role"), "alert");
        assert.equal(await tick.getAttribute("aria-invalid"), "true");
      }
      assert.deepEqual(await calls(), []);
      await at("join-not-mine").click();
      await at("join-wrong-email").waitFor();
      await layout(0);
      assert.equal(await at("join-back").evaluate(button => button === document.activeElement), true);
      await at("join-back").click();
      assert.equal(await password.inputValue(), PASSWORD);
      await tick.check();

      await next({ step: "form", error: "mail" });
      await send.click();
      await alert(copy.mailFailed).waitFor();
      assert.equal(await name.inputValue(), NAME);
      assert.equal(await confirm.inputValue(), PASSWORD);
      await next({ ...CODE, wait: 3 }, true);
      await send.dblclick();
      assert.equal(await send.innerText(), t("i_portal_working"));
      assert.equal(await send.isDisabled(), true);
      assert.equal((await calls()).length, 2);
      await page.evaluate(() => (window as unknown as Client).release());
      await code.waitFor();
      await at("join-code-wait").waitFor();
      assert.equal(await resend.count(), 0);
      assert.equal(await code.evaluate(input => input === document.activeElement), true);
      assert.equal(await form.isVisible(), false);
      await record(at("team-join-code"));
      await layout(1);
      await resend.waitFor();
      if (v4) assert.equal(await resend.getAttribute("class"), "b4-lk");

      await next({ ...CODE, state: "code_wrong" });
      await enterCode();
      await at("join-code-error").waitFor();
      assert.equal(await code.getAttribute("aria-invalid"), "true");
      assert.equal(await code.inputValue(), "123456");
      await at("join-code-out").click();
      await at("join-wrong-email").waitFor();
      await at("join-back").click();
      assert.equal(await code.inputValue(), "123456");
      await layout(1);

      for (const state of ["code_expired", "code_locked"]) {
        await next({ ...CODE, state });
        await enterCode();
        await code.waitFor({ state: "detached" });
        assert.equal(await at("join-code-error").innerText(), state === "code_expired" ? copy.code_expired : copy.code_locked);
        await layout(1);
        if (v4) assert.equal(await resend.getAttribute("class"), "b4-btn pri wide");
        await next(CODE);
        await resend.click();
        await code.waitFor();
        assert.equal(await code.inputValue(), "");
      }
      await next({ ...CODE, blocked: "day", error: "day" });
      await resend.click();
      await alert(copy.day).waitFor();
      assert.equal(await resend.count(), 0);

      await next({ shown: NEWER, change: "privacy" });
      await enterCode();
      await at("terms-changed").waitFor();
      assert.equal(await tick.isChecked(), false);
      assert.equal(await name.inputValue(), NAME);
      assert.equal(await password.inputValue(), PASSWORD);
      assert.equal(await confirm.inputValue(), PASSWORD);
      await record(form);
      await tick.check();
      await next(CODE);
      await send.click();
      await code.waitFor();
      await next({ step: "exists", email: EMAIL });
      await enterCode("654321");
      const existing = at("team-join-exists"), old = at("join-old-password");
      await old.waitFor();
      await record(existing);
      await layout(1);
      await old.fill(OLD_PASSWORD);
      await next({ ok: false, error: "i_portal_password_wrong" });
      await at("join-signin").click();
      await alert("密碼不正確。請再試一次。").waitFor();
      assert.equal(await old.inputValue(), OLD_PASSWORD);
      if (v4) assert.equal(await old.getAttribute("aria-invalid"), "true");

      await open(null, CODE);
      await code.waitFor();
      const card = at("team-join-code");
      assert.equal(await card.getByTestId("join-password").inputValue(), "");
      assert.equal(await code.evaluate(input => input === document.activeElement), false);
      assert.deepEqual(await calls(), []);
      await record(card);
      await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true })));
      await at("invite-state").waitFor();
      assert.equal(await page.locator("input[type=password]").count(), 0);
      await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })));
      await code.waitFor();
      assert.equal(await card.getByTestId("join-password").inputValue(), "");
      await passwordPair(card, "join-password");
      await next("joined", true);
      await enterCode("654321");
      assert.equal(await join.isDisabled(), true);
      trace.calls.push(await calls());
      await page.evaluate(() => (window as unknown as Client).release());
      await page.waitForURL("**/auth/continue");

      for (const [step, message] of [
        ["company", copy.cannotJoin], ["line", copy.lineAccountContact], ["portal_account", copy.portalAccount + copy.wrongEmail],
      ]) {
        await open(null, CODE);
        await code.waitFor();
        await passwordPair(card, "join-password");
        await next({ step, email: EMAIL });
        await enterCode();
        await alert(message.replaceAll("{company}", "Example Rentals")).waitFor();
        assert.equal(await page.locator("input:visible, button:visible").count(), 0);
        await layout(0);
      }
      await open("portal");
      await at("join-cannot").waitFor();
      await layout(0);
      await open("other");
      await at("team-account-mismatch").waitFor();
      assert.equal(await page.locator('form[action="/api/auth/sign-out?next=/join"]').getAttribute("method"), "post");
      await layout(1);
      await open("dead");
      await at("invite-state").waitFor();
      assert.equal(await page.locator('#root a[href="/login"]').count(), v4 ? 1 : 0);
      await layout(0);
      assert.deepEqual(failures, []);
      traces.push(trace);
    } finally {
      await page.close();
    }
  });
  assert.equal(traces.length, 2);
  assert.deepEqual(traces[1], traces[0]);
  const sent = traces[0].calls[0];
  assert.deepEqual(sent[0], { token: TOKEN, step: "send", code: "", name: NAME, password: PASSWORD, confirm: PASSWORD, consent: true, shown: SHOWN });
  assert.ok(sent.some(call => call.step === "resend" && call.password === PASSWORD));
  assert.equal(sent.at(-1)!.step, "signin");
  assert.equal(sent.at(-1)!.password, OLD_PASSWORD);
  assert.equal(sent.at(-1)!.confirm, "");
  assert.equal(sent.at(-1)!.shown, NEWER);
  assert.deepEqual(traces[0].calls[1], [{ token: TOKEN, step: "join", code: "654321", name: NAME, password: PASSWORD, confirm: PASSWORD, consent: false, shown: SHOWN }]);
});
