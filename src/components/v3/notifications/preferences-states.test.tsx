import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { notificationSwitchCopy } from "../../../i18n/lanes/brand-v3-notification-switch";
import { PreferenceCard, NotificationPreferencesPanel, savePreference, type Channels } from "./preferences";
import { appReact } from "../../../server/mounted-browser";

const copy = notificationSwitchCopy("zh-TW");
const prefs = { handoffAction: false, handoffResult: true };
const channels: Channels = { email: null, phone: null, company: "測試公司", line: "unlinked", friendId: "@synthetic", orgId: "synthetic" };

test("PLT-55 G-LOAD: five skeleton rows and no interactive switches or loading text", () => {
  const html = renderToStaticMarkup(<NotificationPreferencesPanel locale="zh-TW" persona="owner" orgId="synthetic" />);
  assert.match(html, /aria-busy="true"/);
  // Spec-Change: PLT-55 G-LOAD — page-owned skeleton markup and lane copy.
  assert.equal((html.match(/class="v3-self-skeleton-row"/g) ?? []).length, 5);
  assert.doesNotMatch(html, /role="switch"|<button|載入中/);
  assert.doesNotMatch(html.replace(/<[^>]+>/g, ""), /\S/, "loading has no visible copy");
});

test("PLT-55 initial read failure: title, retry and bell line stay inside the card", () => {
  const html = renderToStaticMarkup(<PreferenceCard locale="zh-TW" persona="owner" prefs={null} channels={null} retry={() => {}} />);
  // Spec-Change: PLT-55 read failure — keep the same ordered content within the page-owned card.
  assert.match(html, new RegExp(`<section[^>]*data-testid="self-notify"[^>]*>.*${copy.title}.*${copy.readFailed}.*<button[^>]*v3-self-action[^>]*>${copy.retry}</button>.*${copy.footer}.*</section>`));
  assert.doesNotMatch(html, /role="switch"|<dl/);
  const en = renderToStaticMarkup(<PreferenceCard locale="en" persona="owner" prefs={null} channels={channels} />);
  assert.match(en, /We couldn&#x27;t load this\. Please try again\./);
  assert.match(en, />Try again<\/button>/);
});

test("PLT-55 channel-only read failure: switches stay usable", () => {
  const html = renderToStaticMarkup(<PreferenceCard locale="zh-TW" persona="tenant" prefs={prefs} channels={null} retry={() => {}} />);
  assert.match(html, /目前無法載入，請再試一次。.*再試一次<\/button>/);
  assert.equal((html.match(/role="switch"/g) ?? []).length, 2);
  assert.doesNotMatch(html, /aria-disabled="true"|<dl/);
  assert.match(html, /aria-checked="false"/);
  assert.match(html, /aria-checked="true"/);
});

test("PLT-55 AC11 failed save after channel read failure: revert and show approved line", async () => {
  const outcome = await savePreference(prefs, "handoffResult", async patch => {
    assert.deepEqual(patch, { handoffResult: false });
    throw new Error("synthetic");
  });
  assert.deepEqual(outcome, { prefs, failed: true });
  const html = renderToStaticMarkup(<PreferenceCard locale="en" persona="owner" prefs={outcome.prefs} channels={null} failed={outcome.failed} />);
  assert.match(html, /aria-checked="true"/);
  assert.match(html, /That didn&#x27;t save\. Please try again\./);
});

test("PLT-55 AC10 owner missing Email and mobile have no setup action; messaging destinations stay", () => {
  for (const line of ["unlinked", "notFriend"] as const) {
    const html = renderToStaticMarkup(<PreferenceCard locale="zh-TW" persona="owner" prefs={prefs} channels={{ ...channels, line }} lineHref="/o/liff?org=synthetic" />);
    assert.match(html, /<dt>Email<\/dt><dd data-tone="mute">未設定<\/dd>/);
    assert.match(html, /<dt>手機<\/dt><dd data-tone="mute">未設定<\/dd>/);
    assert.doesNotMatch(html, />設定<\/(?:a|button)>/);
    assert.ok(html.includes(line === "unlinked" ? 'href="/o/liff?org=synthetic">綁定' : 'href="https://line.me/R/ti/p/%40synthetic">加入好友'));
  }
  for (const persona of ["tenant", "vendor"] as const) {
    const html = renderToStaticMarkup(<PreferenceCard locale="zh-TW" persona={persona} prefs={prefs} channels={channels} />);
    const account = persona === "tenant" ? "/t/account" : "/vendor-account/account";
    assert.equal(html.split(`href="${account}">設定`).length - 1, 2);
  }
});

test("the row that connects links only to the address the page was given, and keeps its state without one", () => {
  for (const persona of ["tenant", "owner"] as const) {
    const off = renderToStaticMarkup(<PreferenceCard locale="zh-TW" persona={persona} prefs={prefs} channels={channels} />);
    assert.match(off, /<dt>[^<]+<\/dt><dd data-tone="mute">未綁定<\/dd>/); assert.doesNotMatch(off, /liff/);
  }
  const on = renderToStaticMarkup(<PreferenceCard locale="zh-TW" persona="tenant" prefs={prefs} channels={channels} lineHref="/t/liff?org=synthetic&mode=manage" />);
  assert.match(on, /未綁定<a class="v3-self-action" href="\/t\/liff\?org=synthetic&amp;mode=manage">綁定<\/a>/);
  const linked = renderToStaticMarkup(<PreferenceCard locale="zh-TW" persona="tenant" prefs={prefs} channels={{ ...channels, line: "linked" }} lineHref="/t/liff?org=synthetic&mode=manage" />);
  assert.match(linked, /已綁定/); assert.doesNotMatch(linked, /liff/);
});

test("PLT-55 retry re-reads failed data and PATCH rollback works with failed channels", { timeout: 120000 }, async t => {
  const { build } = await import("esbuild");
  const { launchMountedBrowser } = await import("../../../server/mounted-browser");
  const bundle = await build({
    stdin: { contents: `
      import React from 'react'; import {createRoot} from 'react-dom/client';
      import {NotificationPreferencesPanel} from './src/components/v3/notifications/preferences';
      createRoot(document.getElementById('root')).render(<NotificationPreferencesPanel locale="zh-TW" persona="owner" orgId="synthetic" />);
    `, resolveDir: process.cwd(), loader: "tsx" },
    bundle: true, write: false, platform: "browser", plugins: [appReact], jsx: "automatic",
  });
  const browser = await launchMountedBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage();
  let preferenceReads = 0;
  let channelReads = 0;
  await page.route("**/*", async route => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/api/notifications/preferences" || path === "/api/notifications/channels") {
      assert.equal(route.request().headers()["x-notification-persona"], "owner");
      assert.equal(route.request().headers()["x-notification-org"], "synthetic");
    }
    if (path === "/api/notifications/preferences") {
      if (route.request().method() === "PATCH") {
        assert.deepEqual(route.request().postDataJSON(), { handoffAction: true });
        await route.fulfill({ status: 500 });
      } else {
        preferenceReads++;
        await route.fulfill(preferenceReads === 1 ? { status: 500 } : { json: prefs });
      }
    } else if (path === "/api/notifications/channels") {
      channelReads++;
      await route.fulfill(channelReads <= 2 ? { status: 500 } : { json: channels });
    } else if (path === "/") {
      await route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' });
    } else {
      await route.fulfill({ contentType: "text/css", body: "" });
    }
  });
  await page.goto("http://127.0.0.1/");
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  const card = page.getByTestId("self-notify");
  const retry = card.getByRole("button", { name: "再試一次", exact: true });
  await retry.waitFor();
  assert.equal(await card.getByRole("switch").count(), 0);
  await retry.click();
  const action = card.getByRole("switch", { name: "輪到我" });
  await action.waitFor();
  assert.equal(await retry.isVisible(), true);
  assert.equal(await action.isEnabled(), true);
  await action.click();
  await card.getByText("沒有存成功，請再試一次。", { exact: true }).waitFor();
  assert.equal(await action.getAttribute("aria-checked"), "false");
  await retry.click();
  await card.getByText("未設定", { exact: true }).first().waitFor();
  assert.equal(await retry.count(), 0);
  assert.equal(preferenceReads, 2);
  assert.equal(channelReads, 3);
  assert.equal(await action.isEnabled(), true);
});
