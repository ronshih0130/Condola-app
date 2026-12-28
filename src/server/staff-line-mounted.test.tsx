import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { build } from "esbuild";
import test from "node:test";
import { staffLineCopy } from "../i18n/lanes/staff-line";
import { appReact, launchMountedBrowser, mountedBrowserAvailable } from "./mounted-browser";

/** PLT-82-AC18 in a browser: 「LINE 群組」 on 我的帳號 and its panel, with stand-ins for the two actions. STAFF_LINE_PICTURES=<folder> keeps a picture of every state. */
const pictures = process.env.STAFF_LINE_PICTURES, c = staffLineCopy["zh-TW"];
const source = `
  import React, { useState } from "react"; import { createRoot } from "react-dom/client"; import { makeT } from "./src/i18n"; import { AccountLayoutV4, StaffLineNoticeV4, StaffLinePanelV4, StaffLineSectionV4 } from "./src/components/v4/account";
  window.calls = []; const act = what => async () => { window.calls.push(what); };
  function App() { const [view, set] = useState({ locale: "zh-TW", line: { may: true, open: true, connected: null, several: false } }); window.show = next => set(old => ({ panel: undefined, said: undefined, locale: old.locale, line: old.line, ...next }));
    const { locale, line, panel, said } = view, t = makeT(locale);
    return <AccountLayoutV4 {...{ locale, t, name: "範例經理", email: "manager@example.invalid", phone: "09xx-•••-123", line: null, mfaOn: false, deviceCount: 2, nameEdit: <p />, basicsNote: null, password: <p />, mfa: <p />, devices: <p />, footer: true, panel: null, mfaTitle: "", codesTitle: "", codes: null, notice: null }}
      staffLine={{ notice: <StaffLineNoticeV4 {...{ locale, line, said }} />, section: <StaffLineSectionV4 locale={locale} line={line} />, panel: <StaffLinePanelV4 key={panel + said + !!line.connected} {...{ locale, line, panel, said }} connect={act("connect")} disconnect={act("disconnect")} /> }} />; }
  createRoot(document.getElementById("root")).render(<App />);
`;

test("PLT-82-AC18 我的帳號 › LINE 群組: every state of the panel, on a phone and on a computer, in both languages", { timeout: 120_000 }, async t => {
  if (!await mountedBrowserAvailable()) return t.skip("No local Chromium or Chrome");
  const js = (await build({ stdin: { contents: source, resolveDir: process.cwd(), loader: "tsx" }, bundle: true, write: false, platform: "browser", jsx: "automatic", define: { "process.env.NODE_ENV": '"production"' }, alias: { "@": `${process.cwd()}/src` },
    plugins: [appReact, { name: "stubs", setup(b) { b.onResolve({ filter: /components\/link$|^next\/link$|^next\/navigation$/ }, args => ({ path: args.path.endsWith("navigation") ? "navigation" : "link", namespace: "stub" })); b.onResolve({ filter: /\/server\/|^node:|staff-invite-qr$/ }, () => ({ path: "none", namespace: "stub" }));
      b.onLoad({ filter: /.*/, namespace: "stub" }, args => args.path === "none" ? { loader: "js", contents: "module.exports = {};" } : ({ loader: "jsx", resolveDir: process.cwd(), contents: args.path === "navigation" ? "const router = { push: to => { window.address = to; } }; export const useRouter = () => router; export const usePathname = () => '/m/account';"
        : "import React from 'react'; export const useLinkStatus = () => ({ pending: false }); export default ({ prefetch, scroll, ...rest }) => <a {...rest} onClick={event => { event.preventDefault(); window.address = rest.href; }} />;" })); } }] })).outputFiles[0].text;
  const css = ["tokens", "components", "shell"].map(name => readFileSync(`public/brand/v4/${name}.css`, "utf8")).join("\n"), browser = await launchMountedBrowser(); t.after(() => browser.close());
  const page = await (await browser.newContext({ viewport: { width: 390, height: 844 } })).newPage(), broken: string[] = [];
  page.on("pageerror", error => broken.push(error.message)); page.on("console", message => { if (message.type() === "error") broken.push(message.text()); });
  await page.route("**/*", route => route.fulfill({ contentType: "text/html", body: `<!doctype html><html lang="zh-TW" data-brand="v4"><head><meta name="viewport" content="width=device-width"><style>${css}</style></head><body><div id="root"></div></body></html>` }));
  await page.goto("http://127.0.0.1/m/account"); await page.addScriptTag({ content: js }); await page.getByTestId("account-staff-line").waitFor(); assert.deepEqual(broken, []);
  const none = { may: true, open: true, connected: null, several: false }, on = { ...none, connected: "2026-12-27T02:00:00Z" };
  const show = async (name: string, view: object, words: string[]) => {
    await page.evaluate(next => (window as unknown as { show: (next: object) => void }).show(next), view); for (const one of words) await page.getByText(one, { exact: false }).last().waitFor();
    for (const width of [390, 1280]) { await page.setViewportSize({ width, height: 844 }); assert.equal(await page.evaluate("document.documentElement.scrollWidth <= innerWidth && [...document.querySelectorAll('dialog[open]')].every(one => one.scrollWidth <= one.clientWidth)"), true, `${name}: nothing sticks out at ${width}`);
      if (pictures) await page.screenshot({ path: `${pictures}/${name}-${width}.png`, fullPage: !await page.locator("dialog[open]").count() }); }
    await page.setViewportSize({ width: 390, height: 844 });
  };
  await show("01-page", { line: none }, [c.section, c.none]); await page.getByTestId("account-staff-line").getByRole("link").click(); assert.equal(await page.evaluate("window.address"), "/m/account?panel=line");
  await show("02-link", { panel: "line" }, [c.title, c.direct, c.limits, c.kept]); await page.getByTestId("staff-line-connect").click(); await page.waitForFunction("window.calls.length === 1"); assert.deepEqual(await page.evaluate("window.calls"), ["connect"]);
  await page.getByRole("link", { name: c.cancel, exact: true }).click(); assert.equal(await page.evaluate("window.address"), "/m/account");
  await show("03-several", { panel: "line", line: { ...none, several: true } }, [c.several]); await show("04-not-linked", { panel: "line", said: "failed", line: none }, [c.failed]); await show("05-taken", { panel: "line", said: "taken" }, [c.taken]); await show("06-off", { panel: "line", said: "off" }, [c.off]);
  await show("07-linked", { said: "ok", line: on }, [c.linked, c.on]); await show("08-panel", { panel: "line" }, ["已連結，2026/12/27", c.again]); await page.getByTestId("staff-line-end").click(); assert.equal(await page.evaluate("window.address"), "/m/account?panel=line-end");
  await show("09-role", { panel: "line", line: { ...on, may: false, open: false } }, [c.role]); await show("10-ask", { panel: "line-end", line: on }, [c.ask, c.askWhy, c.keep]); await page.getByTestId("staff-line-end-yes").click(); await page.waitForFunction("window.calls.length === 2"); assert.deepEqual(await page.evaluate("window.calls"), ["connect", "disconnect"]);
  await show("11-ended", { said: "ended", line: none }, [c.unlinked, c.none]); const en = staffLineCopy.en; await show("12-en-link", { locale: "en", panel: "line" }, [en.title, en.limits]); await show("13-en-ask", { panel: "line-end", line: on }, [en.ask, en.askWhy]); await show("14-en-page", { line: on }, [en.section, en.on]);
  assert.deepEqual(broken, []);
});
