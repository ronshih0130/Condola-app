import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";
import { appReact, launchMountedBrowser } from "./mounted-browser";
import { reportDraftKey, writeDraft, REPORT_DRAFT_TTL_MS } from "../components/v3/tenant/pay-client";

const owner = { userId: "tenant-a", orgId: "org-a", leaseId: "lease-a" };
const values = { amount: "100", paidOn: "2026-12-19", last5: "", note: "" };
const key = reportDraftKey(owner);
const expiredOwner = { ...owner, leaseId: "lease-expired", reportId: "report-expired" };
const expiredKey = reportDraftKey(expiredOwner);

test("F22 mounted lifecycle sweeps expired drafts, handles logout and current-session revocation", { timeout: 120000 }, async t => {
  const bundle = await build({
    stdin: { resolveDir: process.cwd(), loader: "tsx", contents: `
      import React, { useEffect, useState } from "react";
      import { createRoot } from "react-dom/client";
      import { ReportDraftLifecycle } from "./src/components/report-draft-lifecycle";
      import { RevokeSessionForm } from "./src/components/revoke-session-form";
      function Fixture() {
        const [ready, setReady] = useState(false);
        useEffect(() => setReady(true), []);
        return <>
          <ReportDraftLifecycle userId="tenant-a" orgId="org-a" />
          <form method="post" action="/api/auth/sign-out"><button>Sign out</button></form>
          <RevokeSessionForm current action={async (data, clientHandlesLogout) => {
            await fetch("/revoke", { method: "POST", body: JSON.stringify({
              sessionId: data.get("sessionId"), clientHandlesLogout
            }) });
          }}>
            <input type="hidden" name="sessionId" value="current-session" />
            <button>Revoke current</button>
          </RevokeSessionForm>
          {ready && <span>Mounted</span>}
        </>;
      }
      createRoot(document.getElementById("root")).render(<Fixture />);
    ` },
    bundle: true, write: false, platform: "browser", jsx: "automatic",
    define: { "process.env.NODE_ENV": '"test"' },
    plugins: [appReact, { name: "unused-link-stub", setup(b) {
      b.onResolve({ filter: /^next\/link$/ }, () => ({ path: "link", namespace: "stub" }));
      b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({ contents: "export default function Link() { return null; }" }));
    } }],
  });
  const browser = await launchMountedBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage();
  let finishRevoke!: () => void;
  const revokePending = new Promise<void>(resolve => { finishRevoke = resolve; });
  await page.route("**/*", async route => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/") return route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' });
    // The form POST navigates away; Chromium rejects intercepted navigation redirects,
    // so the stub answers the POST with the signed-out page directly.
    if (path === "/api/auth/sign-out") return route.fulfill({ contentType: "text/html", body: "Signed out" });
    if (path === "/revoke") {
      await revokePending;
      return route.fulfill({ status: 200, body: "ok" });
    }
    if (path === "/login") return route.fulfill({ contentType: "text/html", body: "Signed out" });
    return route.abort();
  });
  await page.goto("http://127.0.0.1/");
  const fresh = writeDraft(owner, values);
  const expired = writeDraft(expiredOwner, values, Date.now() - REPORT_DRAFT_TTL_MS);
  const seed = () => page.evaluate(({ key, fresh }) => sessionStorage.setItem(key, fresh), { key, fresh });
  const stored = (k: string) => page.evaluate(k => sessionStorage.getItem(k), k);
  await seed();
  await page.evaluate(({ expiredKey, expired }) => {
    sessionStorage.setItem(expiredKey, expired);
    sessionStorage.setItem("unrelated", "keep");
  }, { expiredKey, expired });
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  await page.getByText("Mounted").waitFor();
  assert.equal(await stored(expiredKey), null, "expired current-account edit draft removed on mount");
  assert.equal(await stored(key), fresh, "fresh current-account draft survives mount");

  const signOut = page.waitForResponse(r => r.url().endsWith("/api/auth/sign-out") && r.request().method() === "POST");
  await page.getByRole("button", { name: "Sign out", exact: true }).click();
  await signOut;
  await page.getByText("Signed out").waitFor();
  assert.equal(await stored(key), null, "sign-out form removes draft");
  await page.goto("http://127.0.0.1/");
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  await page.getByText("Mounted").waitFor();
  await seed();
  await page.evaluate(() => {
    const channel = new BroadcastChannel("condola:report-draft-logout");
    channel.postMessage("logout");
    channel.close();
  });
  await page.waitForFunction(k => sessionStorage.getItem(k) === null, key);
  assert.equal(await stored(key), null, "broadcast logout removes draft");

  await seed();
  const revoke = page.waitForRequest(r => r.url().endsWith("/revoke"));
  await page.getByRole("button", { name: "Revoke current" }).click();
  assert.deepEqual((await revoke).postDataJSON(), { sessionId: "current-session", clientHandlesLogout: true });
  assert.equal(await stored(key), fresh, "draft retained while revocation action is pending");
  finishRevoke();
  await page.getByText("Signed out").waitFor();
  assert.equal(await stored(key), null, "successful current-session revocation removes draft");
  assert.equal(await stored("unrelated"), "keep");
});
