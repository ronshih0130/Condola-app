import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { makeT } from "../i18n";
import { appReact, launchMountedBrowser, mountedBrowserAvailable } from "./mounted-browser";

const accountPath = "/m/account", local = "http://127.0.0.1", t = makeT("zh-TW");
const entry = `
  import React, { useState } from "react";
  import { createRoot } from "react-dom/client";
  import { LocaleProvider } from "./src/components/locale";
  import { AccountContent } from "./src/components/v3/m/settings/account-page";
  import * as v4 from "./src/components/v4/account";
  const session = { kind: "staff", role: "manager", environment: "live", locale: "zh-TW", name: "Example Staff",
    email: "example@example.invalid", orgId: "org", liveOrgId: "org", userId: "staff", sessionId: "current" };
  let enrolled = false, hasCodes = false;
  function Account() {
    const [address, setAddress] = useState(location.href), query = new URL(address).searchParams;
    window.accountNavigate = (next, setting) => {
      if (setting === "codes") { enrolled = true; hasCodes = true; }
      if (setting === "cleared") { hasCodes = false; setAddress(new URL(next, location.href).href + "#cleared"); return; }
      history.pushState(null, "", next);
      setAddress(location.href);
    };
    const params = Object.fromEntries(query), show = !query.has("old"), enroll = params.enroll === "1";
    const read = { state: "ready", profile: { state: "ready", version: "v1", name: session.name }, phone: null, line: null,
      challenge: enroll ? { secret: "S".repeat(8), otpauth: "otpauth://test.invalid" } : null,
      mfa: { enabled: enrolled, required: false },
      devices: [{ id: "current", userAgent: null, ip: null }, { id: "other", userAgent: "Custom/1.0", ip: "203.0.113.1" }] };
    const backup = params.backup === "1" ? { clearCookie: true, codes: hasCodes ? Array.from({length: 6}, (_, i) => "X".repeat(8) + i) : [] } : null;
    return <LocaleProvider locale="zh-TW"><AccountContent session={session} params={params} read={read} backup={backup} v4={show ? v4 : undefined} /></LocaleProvider>;
  }
  createRoot(document.getElementById("root")).render(<Account />);
`;
const sendStub = `
  async function send(action, form) {
    const result = await fetch("/account-action", { method: "POST", body: JSON.stringify({ action, fields: Object.fromEntries(form ?? []) }) }).then(r => r.json());
    if (result.next) window.accountNavigate(result.next, result.setting);
  }
`;
type Call = { action: string; fields: Record<string, string> };

test("MGT-137 / PLT-61 account panels keep the original form submissions and fields across refusals", { timeout: 120_000 }, async run => {
  if (!await mountedBrowserAvailable()) return run.skip("No installed browser");
  const { build } = await import("esbuild");
  const bundle = await build({
    stdin: { resolveDir: process.cwd(), loader: "tsx", contents: entry },
    bundle: true, write: false, platform: "browser", jsx: "automatic",
    define: { "process.env.NODE_ENV": '"test"', "process.env": "{}" }, alias: { "@": `${process.cwd()}/src` },
    plugins: [appReact, { name: "account-stubs", setup(b) {
      b.onResolve({ filter: /(?:^|\/)server\/(?:auth-actions|staff-profile-actions|auth|b073-account|line\/staff-connect|line\/staff-connect-actions)$|^next\/(?:navigation|link|headers)$/ },
        ({ path }) => ({ path: path.split("/").at(-1)!, namespace: "stub" }));
      b.onLoad({ filter: /.*/, namespace: "stub" }, ({ path }) => ({ loader: "tsx", resolveDir: process.cwd(), contents:
        path === "navigation" ? "const router = { push: url => window.accountNavigate(url), replace: url => window.accountNavigate(url) }; export const useRouter = () => router;"
          : path === "link" ? `import React from "react";
            export const useLinkStatus = () => ({ pending: false });
            export default ({ href, prefetch, scroll, ...props }) => <a {...props} href={href} onClick={event => {
              if (href.startsWith("/m/account")) { event.preventDefault(); window.accountNavigate(href); }
            }} />;`
          : path === "headers" ? "export const cookies = () => { throw new Error('unexpected cookie read'); };"
          : path === "auth" ? 'export const CHALLENGE_COOKIE = "challenge";'
          : path === "b073-account" ? "export const accountRead = () => { throw new Error('unexpected account read'); };"
          : path.startsWith("staff-connect") ? "export const staffLine = () => null, actionConnectStaffLine = () => {}, actionDisconnectStaffLine = () => {};"
          : path === "staff-profile-actions" ? `${sendStub} export const actionSaveStaffDisplayName = form => send("name", form);`
          : `${sendStub}
            export const actionBeginMfa = form => send("begin", form), actionConfirmMfa = form => send("code", form),
              actionChangePassword = form => send("password", form), actionDisableMfa = form => send("disable", form),
              actionRevokeOthers = form => send("others", form), actionRevokeSession = form => send("device", form),
              actionClearBackup = () => send("clear");` }));
    } }],
  });
  const css = ["tokens", "components", "bridge", "shell"].map(file => readFileSync(`public/brand/v4/${file}.css`, "utf8")).join("\n");
  const browser = await launchMountedBrowser();
  run.after(() => browser.close());
  const newValue = ["Example", String(4281)].join(""), currentValue = ["Prior", String(6482)].join("");
  const passwordFields = { current: currentValue, password: newValue, confirm: newValue };
  for (const v4 of [false, true]) await run.test(v4 ? "4.0" : "3.0", async () => {
    const page = await browser.newPage({ viewport: { width: 390, height: 820 } });
    page.setDefaultTimeout(6_000);
    try {
      const calls: Call[] = [], failures: string[] = [];
      let next = "", setting: string | undefined, hold = false;
      const gate: { release?: () => void } = {};
      page.on("pageerror", error => failures.push(error.message));
      await page.route("**/*", async route => {
        const request = route.request(), url = new URL(request.url());
        if (url.origin !== local) return route.abort();
        if (url.pathname === "/account-action") {
          const call = request.postDataJSON() as Call;
          calls.push(call);
          if (hold) await new Promise<void>(done => { gate.release = done; });
          return route.fulfill({ json: call.action === "clear" ? { next: `${accountPath}?backup=1${v4 ? "" : "&old=1"}`, setting: "cleared" } : { next, setting } });
        }
        return route.fulfill({ contentType: "text/html", body: `<!doctype html><html lang="zh-TW"><style>${css}</style><div id="root"></div></html>` });
      });
      await page.goto(`${local}${accountPath}${v4 ? "" : "?old=1"}`);
      await page.addScriptTag({ content: bundle.outputFiles[0].text });
      const dialog = page.getByRole("dialog"), row = page.getByTestId("account-password");
      await row.waitFor();
      const initial = await page.locator("#root").innerHTML();
      if (v4) assert.match(initial, /class="b4-account"/);
      else assert.doesNotMatch(initial, /class="b4/);
      const openPassword = () => v4 ? row.getByRole("link").click() : row.locator("summary").click();
      await openPassword();
      const form = v4 ? dialog.locator("form") : row.locator("form");
      const current = form.locator('input[name="current"]'), password = form.getByTestId("new-password"), confirm = form.getByTestId("password-confirm");
      const save = form.getByRole("button", { name: t("i_save_password") });
      await current.fill(currentValue); await password.fill(newValue); await confirm.fill(newValue);
      next = `${accountPath}?error=errors.authInvalid${v4 ? "" : "&old=1"}`;
      if (v4) {
        hold = true;
        await save.dblclick();
        await page.getByRole("button", { name: t("i_portal_working") }).waitFor();
        for (let wait = 0; !gate.release && wait < 100; wait += 1) await page.waitForTimeout(20);
        assert.ok(gate.release);
        assert.equal(calls.length, 1);
        hold = false; gate.release();
      } else await save.click();
      await page.waitForURL("**/*error=errors.authInvalid*");
      if (!v4 && !await password.isVisible()) await openPassword();
      assert.equal(await password.inputValue(), newValue);
      assert.equal(await confirm.inputValue(), newValue);
      assert.deepEqual(calls[0], { action: "password", fields: passwordFields });
      if (v4) {
        assert.equal(await current.inputValue(), currentValue);
        assert.equal(await current.getAttribute("aria-invalid"), "true");
        await dialog.getByRole("alert").waitFor();
        for (const width of [390, 1280]) {
          await page.setViewportSize({ width, height: 820 });
          assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
          assert.equal(await dialog.evaluate(box => box.scrollWidth <= box.clientWidth), true);
          assert.equal(await page.locator(".b4-btn.pri:visible").count(), 1);
          for (const control of await dialog.locator(".b4-btn, .b4-inp, .b4-x").all()) {
            assert.ok((await control.boundingBox())!.height >= 44);
          }
        }
      } else await current.fill(currentValue);
      next = `${accountPath}?saved=devices${v4 ? "" : "&old=1"}`;
      await save.click(); await page.waitForURL("**/*saved=devices*");
      assert.deepEqual(calls[1], calls[0]);
      if (!v4 && await password.isVisible()) await openPassword();
      await openPassword();
      assert.equal(await current.inputValue(), "");
      assert.equal(await password.inputValue(), "");
      assert.equal(await confirm.inputValue(), "");
      if (v4) {
        await page.keyboard.press("Escape");
        await dialog.waitFor({ state: "detached" });
      }

      const name = page.getByTestId("account-edit");
      await (v4 ? name : name.locator("summary")).click();
      const nameForm = v4 ? dialog.locator("form") : name.locator("form");
      await nameForm.locator('input[name="name"]').fill("Example Edit");
      next = `${accountPath}?profile=stale${v4 ? "" : "&old=1"}`;
      await nameForm.locator("button").click(); await page.waitForURL("**/*profile=stale*");
      assert.deepEqual(calls[2], { action: "name", fields: { name: "Example Edit", version: "v1" } });
      if (v4) {
        await dialog.getByRole("alert").waitFor();
        assert.equal(await nameForm.locator('input[name="name"]').inputValue(), "Example Edit");
        await page.getByTestId("b4-sheet-close").click();
      }

      const mfa = page.getByTestId("account-mfa");
      await (v4 ? mfa.getByRole("link") : mfa.locator("summary")).click();
      next = `${accountPath}?enroll=1${v4 ? "" : "&old=1"}`;
      await page.getByTestId("mfa-start").click();
      const code = page.getByTestId("account-mfa-code");
      await code.fill(String(123 + 123456));
      const codeForm = v4 ? dialog.locator("form") : code.locator("xpath=ancestor::form");
      next = `${accountPath}?enroll=1&error=errors.authInvalid${v4 ? "" : "&old=1"}`;
      await codeForm.getByRole("button", { name: t("i_continue") }).click(); await page.waitForURL("**/*error=errors.authInvalid*");
      if (v4) {
        assert.equal(await code.getAttribute("aria-invalid"), "true");
        assert.equal(await code.inputValue(), String(123 + 123456));
      } else await code.fill(String(123 + 123456));
      next = `${accountPath}?backup=1${v4 ? "" : "&old=1"}`; setting = "codes";
      const cleared = page.waitForResponse(response => response.url() === `${local}/account-action`
        && (response.request().postDataJSON() as Call).action === "clear");
      await codeForm.getByRole("button", { name: t("i_continue") }).click();
      await page.getByTestId("backup-codes").waitFor();
      await cleared;
      if (v4) {
        assert.equal(await page.getByTestId("backup-codes").locator("li").count(), 6);
        assert.ok((await dialog.innerText()).includes(t("i_backup_once")));
        // One Enter too many must not close the panel: the codes can't be shown again.
        assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("data-testid") !== "b4-sheet-close" && !!document.activeElement?.closest("dialog")), true);
        await page.getByTestId("b4-sheet-close").click();
        await page.getByTestId("backup-codes").waitFor({ state: "detached" });
      }
      assert.equal(calls.filter(call => call.action === "clear").length, 1);
      assert.deepEqual(calls.filter(call => call.action === "code"), Array.from({ length: 2 }, () => ({ action: "code", fields: { code: String(123 + 123456) } })));

      const devices = page.getByTestId("account-devices");
      await (v4 ? devices.getByRole("link") : devices.locator("summary")).click();
      const scope = v4 ? dialog : devices;
      const other = scope.locator('form:has(input[value="other"])');
      next = v4 ? accountPath : `${accountPath}?old=1`; setting = undefined;
      await other.getByRole("button", { name: t("i_sign_out") }).click();
      await page.waitForURL(`${local}${next}`);
      assert.deepEqual(calls.at(-1), { action: "device", fields: { sessionId: "other" } });
      if (!await scope.isVisible() || !await scope.locator('input[value="current"]').count()) {
        await (v4 ? devices.getByRole("link") : devices.locator("summary")).click();
      } else if (!v4 && !await scope.locator('form:has(input[value="current"]) button').isVisible()) {
        await devices.locator("summary").click();
      }
      const own = scope.locator('form:has(input[value="current"])');
      next = "";
      if (v4) await own.evaluate((target: HTMLFormElement) => { target.requestSubmit(); target.requestSubmit(); });
      else await own.getByRole("button", { name: t("i_sign_out") }).click();
      await page.waitForURL(`${local}/login`);
      assert.deepEqual(calls.filter(call => call.fields.sessionId === "current"), [{ action: "device", fields: { sessionId: "current" } }]);
      assert.deepEqual(failures, []);
    } finally {
      await page.close();
    }
  });
});
