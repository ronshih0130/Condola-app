// PLT-59 AC0/AC7/AC8: real WebKit UI, synthetic provider, local disposable clone only.
import { devices, expect, test, type Browser, type Page, type Response, type Route } from "@playwright/test";
import { createHmac, randomBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { assertLocalHarness, localTestSecret, TEST_CHANNEL, TEST_ORIGIN } from "./plt59-local-only.mjs";
import { seedPlt59, joinedState, type Plt59Fixture } from "./plt59-line-join-fixtures";
import { readServerLog, serverLogReport, safeDiagnostic, safeSpecError, safeFinalUrl } from "./plt59-diagnostics.mjs";
import { lineHash } from "../src/server/line/login-token";

assertLocalHarness();
if (process.env.PLT59_PRIVATE_E2E !== "1") throw new Error("Use the PLT59 private runner");
const origin = TEST_ORIGIN;
const evidence = resolve("e2e-evidence/PLT-59");
const callbackPath = "/api/line/login/callback";
const fallback = "使用 Email 登入";
const unavailable = "請重新登入或開啟邀請。";
const pathOf = (raw: string) => new URL(raw).pathname;
const api = (path: string) => (r: Response) => r.url().startsWith(origin) && pathOf(r.url()) === path && r.request().method() === "POST";

type SdkMode = "init-failed" | "oauth" | "in-client" | "external-clean" | "external-dirty" | "cached-expired" | "cached-valid";
type Probe = { scenario: string; finalUrl: string; entryStatus: number | null; entryError: string | null;
  sessionStatus: number | null; sessionError: string | null; documentStatus: number | null;
  entryAttempts: { status: number; error: string | null }[]; documents: { path: string; status: number }[]; sdkLogout: number; sdkLogin: number;
  lineEntry: boolean; fallbackVisible: boolean; fallbackMessageVisible: boolean; authorizeHits: number; note: string; errorSource: string | null };
type Evidence = { mode: string; completed: string[]; bugA: boolean | null; probes: Probe[];
  joinHttp: { endpoint: string; status: number; error: string | null }[];
  confirmLabel?: string; failedStep?: string; failedReason?: string; nextDevIssue?: string;
  oauthTrace: string[]; authorizeHits: number; homeVariant?: string; homeCheck?: string;
  portalConsentShown?: boolean; appFinding?: string; warmup: WarmupReceipt;
  serverErrors?: ReturnType<typeof serverLogReport>["serverErrors"];
  fullReloads?: ReturnType<typeof serverLogReport>["fullReloads"];
  signOutRequests?: ReturnType<typeof serverLogReport>["signOutRequests"] };
type WarmupReceipt = { requests: { method: string; path: string; status: number }[]; browserStartAfterLine: number };

function warmupReceipt(): WarmupReceipt {
  if (!process.env.PLT59_WARMUP_RECEIPT) throw new Error("PLT59 global route warm-up did not complete");
  return JSON.parse(process.env.PLT59_WARMUP_RECEIPT) as WarmupReceipt;
}

function syntheticIdToken(sub: string, expired: boolean) {
  const now = Math.floor(Date.now() / 1000);
  const encoded = [{ alg: "HS256", typ: "JWT" }, { iss: "https://access.line.me", aud: TEST_CHANNEL,
    sub, iat: expired ? now - 600 : now - 1, exp: expired ? now - 300 : now + 300 }]
    .map(part => Buffer.from(JSON.stringify(part)).toString("base64url")).join(".");
  return encoded + "." + createHmac("sha256", localTestSecret()).update(encoded).digest("base64url");
}

function sdkModule(mode: SdkMode, sub: string) {
  assertLocalHarness();
  const cached = mode === "cached-expired" || mode === "cached-valid" || mode === "in-client";
  // Simulate SDK redirect completion in this browser only. No access.line.me navigation,
  // provider requests, cookies, or real session credentials. Dirty mode deliberately
  // leaves the exact synthetic query keys for parseLiffSelectors.
  return `const mode = ${JSON.stringify(mode)};
const token = ${JSON.stringify(syntheticIdToken(sub, mode === "cached-expired"))};
const freshToken = ${JSON.stringify(syntheticIdToken(sub, false))};
const key = "plt59-sdk-completed-" + mode;
let loggedOut = false;
function count(action) {
  const key = "plt59-sdk-" + mode + "-" + action;
  sessionStorage.setItem(key, String(Number(sessionStorage.getItem(key) || 0) + 1));
}
export default {
  async init() { if (mode === "init-failed") throw new Error("Synthetic SDK init failure"); },
  isInClient() { return mode === "in-client"; },
  isLoggedIn() { return !loggedOut && (${cached} || (mode.startsWith("external-") && sessionStorage.getItem(key) === "yes")); },
  getIDToken() { return this.isLoggedIn() ? (mode === "cached-expired" && sessionStorage.getItem(key) === "yes" ? freshToken : token) : null; },
  login({redirectUri}) {
    if (!mode.startsWith("external-") && !(mode === "cached-expired" && loggedOut)) throw new Error("Unexpected SDK login");
    count("login");
    const url = new URL(redirectUri);
    if (url.origin !== location.origin) throw new Error("Local redirect required");
    sessionStorage.setItem(key, "yes");
    if (mode === "external-dirty") {
      url.searchParams.set("code","x"); url.searchParams.set("state","y");
      url.searchParams.set("liffClientId","z"); url.searchParams.set("liffRedirectUri",location.origin + "/liff");
    }
    location.assign(url.href);
  },
  openWindow({url}) { if (new URL(url).origin !== location.origin) throw new Error("Local navigation required"); location.assign(url); },
  closeWindow() {}, logout() { count("logout"); loggedOut = true; sessionStorage.removeItem(key); },
  getContext() { return null; }, getOS() { return "ios"; }
};`;
}

async function shot(page: Page, dir: string, name: string) {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await page.screenshot({ path: resolve(dir, name + ".png"), animations: "disabled", timeout: 8_000 });
}

// Keep the working LIFF same-origin transport. OAuth no longer depends on
// cross-origin WebKit navigation, which stalled after the real start 302 in run 3.
async function navigationRelay(route: Route, destination: URL, log: Evidence) {
  log.oauthTrace.push("navigationRelay:begin " + destination.pathname);
  const escaped = destination.href.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
  await route.fulfill({ status: 200, contentType: "text/html; charset=utf-8",
    headers: { "cache-control": "no-store", "referrer-policy": "no-referrer" },
    body: `<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="0;url=${escaped}"><p>Local test: LIFF handoff</p>` });
  log.oauthTrace.push("navigationRelay:fulfilled 200");
}

async function installFakes(page: Page, sub: string, mode: () => SdkMode, log: Evidence,
  onStart: () => Promise<void>, legacyStart = true) {
  assertLocalHarness();
  let captured: { destination: URL } | { cause: unknown } | undefined;
  // Every non-local request is denied, including authorize. The synthetic
  // authorize handler below consumes the captured Location in memory only.
  await page.context().route("**/*", route => withSafeErrors(async () => {
    if (new URL(route.request().url()).origin === origin) return route.continue();
    log.oauthTrace.push("network fence:blocked nonlocal request");
    return route.abort();
  }));
  // Legacy transport regression cases exercise the retained ordinary JSON flow.
  // Only these cases adapt the response into a synthetic link; the cross-context
  // case below observes the real mint and real LIFF anchor without this adapter.
  if (legacyStart) {
    const syntheticPrefix = "https://liff.line.me/1234567890-Legacy?handoff=";
    await page.route("**/api/line/flows", route => withSafeErrors(async () => {
      if (new URL(route.request().url()).origin !== origin) return route.abort();
      const body = route.request().postDataJSON();
      if (body.purpose !== "invite" || body.handoff !== "true") return route.continue();
      delete body.handoff;
      const response = await route.fetch({ postData: body, maxRedirects: 0 });
      const result = await response.json();
      if (response.status() !== 201 || !/^[\w-]{43}$/.test(result.flow)) throw Error("Expected ordinary invite flow");
      await route.fulfill({ response, json: { ...result, handoffUrl: syntheticPrefix + result.flow } });
    }));
    await page.addInitScript(prefix => {
      document.addEventListener("click", event => {
        const anchor = event.target instanceof Element ? event.target.closest("a") : null;
        if (!anchor || !anchor.href.startsWith(prefix)) return;
        const flow = anchor.href.slice(prefix.length);
        if (!/^[\w-]{43}$/.test(flow)) return;
        event.preventDefault();
        location.assign("/api/line/login/start?flow=" + encodeURIComponent(flow));
      });
    }, syntheticPrefix);
  }
  await page.route("**/line-liff-sdk.js", route => withSafeErrors(async () => {
    if (new URL(route.request().url()).origin !== origin) return route.abort();
    log.oauthTrace.push("SDK:intercept /line-liff-sdk.js");
    await route.fulfill({ contentType: "application/javascript", body: sdkModule(mode(), sub) });
    log.oauthTrace.push("SDK:fulfilled 200");
  }));
  await page.route("**/api/line/login/start?flow=*", async route => {
    log.oauthTrace.push("login/start:intercept");
    try {
      assertLocalHarness();
      const url = new URL(route.request().url());
      const handle = url.searchParams.get("flow");
      if (url.origin !== origin || !handle || !/^[\w-]{43}$/.test(handle)) throw new Error("Invalid local start request");
      await onStart();
      log.oauthTrace.push("login/start:screenshot");
      if (mode() === "in-client") {
        const destination = new URL("/liff", origin);
        destination.search = new URLSearchParams({ portal: "tenant", flow: handle }).toString();
        await navigationRelay(route, destination, log);
        return;
      }
      if (mode() !== "oauth") throw new Error("Unexpected login/start mode");
      log.oauthTrace.push("login/start:fetch");
      // Real local application response, context cookie jar, no remote follow.
      const response = await route.fetch({ maxRedirects: 0, timeout: 30_000 });
      log.joinHttp.push({ endpoint: "/api/line/login/start", status: response.status(), error: null });
      log.oauthTrace.push("login/start:response " + response.status());
      if (response.status() !== 302) throw new Error("Expected local login/start 302");
      const redirect = response.headers().location;
      const destination = redirect ? new URL(redirect) : null;
      if (!destination || destination.origin !== "https://access.line.me" ||
          destination.pathname !== "/oauth2/v2.1/authorize") throw new Error("Unexpected authorize Location");
      log.oauthTrace.push("login/start:validated /oauth2/v2.1/authorize");
      // Commit an inert same-origin document, rather than aborting and leaving
      // invite recovery code running. The test body drives the callback later.
      await route.fulfill({ status: 200, contentType: "text/html; charset=utf-8",
        headers: { "cache-control": "no-store", "referrer-policy": "no-referrer" },
        body: '<!doctype html><meta charset="utf-8"><p>Local test: LINE handoff</p>' });
      log.oauthTrace.push("login/start:fulfilled inert 200");
      captured = { destination };
    } catch (cause) {
      captured = { cause };
      log.oauthTrace.push("login/start:failed");
      await route.abort().catch(() => {});
    }
  });

  async function authorize(beforeCallback?: (callback: URL) => Promise<void>) {
    await expect.poll(() => captured !== undefined, { timeout: 45_000, message: "local OAuth start capture" }).toBe(true);
    if (!captured || "cause" in captured) throw new Error("Local OAuth start failed", { cause: captured?.cause });
    log.oauthTrace.push("authorize:begin /oauth2/v2.1/authorize");
    const url = captured.destination;
    const state = url.searchParams.get("state"), nonce = url.searchParams.get("nonce"), redirect = url.searchParams.get("redirect_uri");
    if (mode() !== "oauth" || url.origin !== "https://access.line.me" || url.pathname !== "/oauth2/v2.1/authorize" ||
        redirect !== origin + callbackPath || !state || !nonce ||
        !/^[\w-]{43}$/.test(state) || !/^[\w-]{43}$/.test(nonce) || url.searchParams.get("client_id") !== TEST_CHANNEL) {
      throw new Error("Unexpected local authorize handoff");
    }
    log.authorizeHits++;
    log.oauthTrace.push("authorize:validated");
    await page.waitForURL(url => url.origin === origin && url.pathname === "/api/line/login/start",
      { waitUntil: "domcontentloaded", timeout: 15_000 });
    await expect(page.getByText("Local test: LINE handoff", { exact: true })).toBeVisible();
    log.oauthTrace.push("login/start:inert document committed");
    const callback = new URL(redirect);
    callback.searchParams.set("state", state);
    callback.searchParams.set("code", Buffer.from(JSON.stringify({ sub, nonce })).toString("base64url"));
    await beforeCallback?.(callback);
    log.oauthTrace.push("callback:goto " + callbackPath);
    // The original Page (and real context cookies) receives the real callback
    // and follows the app's own 303. No manual cookie or app response changes.
    const callbackResponse = page.waitForResponse(r => new URL(r.url()).origin === origin && pathOf(r.url()) === callbackPath, { timeout: 40_000 });
    void callbackResponse.catch(() => {});
    try {
      const [response] = await Promise.all([
        callbackResponse,
        page.goto(callback.href, { waitUntil: "commit", timeout: 40_000 }),
      ]);
      log.oauthTrace.push("callback:response " + response.status());
      expect(response.status(), "real OAuth callback").toBe(303);
    } finally { await callbackResponse.catch(() => {}); }
  }
  return { authorize, hits: () => log.authorizeHits, routeFailure: () => captured && "cause" in captured ? captured.cause : undefined };
}

async function clickVisibleShellControl(page: Page, log: Evidence, testId: string) {
  const visible = page.getByTestId(testId).filter({ visible: true });
  try {
    await expect(visible, `exactly one visible shell control: ${testId}`).toHaveCount(1);
    await visible.click();
  } catch (cause) {
    const count = await visible.count().catch(() => 0);
    if (count > 1) log.appFinding = `${testId}: ${count} visible shell controls at the 390px viewport (expected one).`;
    throw cause;
  }
}

async function signOut(page: Page, log: Evidence) {
  const url = new URL(page.url());
  expect(url.pathname === "/t", "tenant home before sign-out").toBe(true);
  await clickVisibleShellControl(page, log, "avatar-menu-trigger");
  await clickVisibleShellControl(page, log, "sign-out");
  await page.waitForURL(url => url.pathname === "/login");
  expect((await page.context().cookies()).some(c => c.name === "condola_session" && c.value !== "")).toBe(false);
}

async function tenantHome(page: Page, dir?: string, log?: Evidence) {
  await page.waitForURL(url => url.pathname === "/t" || url.pathname === "/consent/portal");
  if (pathOf(page.url()) === "/consent/portal") {
    if (log) log.portalConsentShown = true;
    if (dir) await shot(page, dir, "06-portal-legal-consent");
    await page.getByTestId("consent-check").check();
    await page.getByTestId("consent-submit").click();
    await page.waitForURL(url => url.pathname === "/t");
  }
  // TEN-54 intentionally falls back to the legacy home when payment history
  // is OFF. Both are valid tenant homes; require actual home content, not
  // merely /t or a join notice (which also appears on the lease picker).
  const v3 = page.getByTestId("tenant-home-v3");
  const legacy = page.getByTestId("rent-due-notice");
  await expect(v3.or(legacy).first(), "tenant home body (v3 or legacy rent card)").toBeVisible();
  if (log) log.homeVariant = await v3.isVisible() ? "v3" : "legacy-rent-card";
}

async function recordFailure(page: Page, dir: string, log: Evidence, name: string, cause: unknown) {
  if (!log.failedStep) {
    log.failedStep = name;
    const causes: string[] = [];
    let current = cause;
    for (let i = 0; i < 4 && current !== undefined; i++) {
      causes.push(safeDiagnostic(current instanceof Error ? current.message : current));
      current = current instanceof Error ? current.cause : undefined;
    }
    log.failedReason = causes.join("\nCaused by: ").slice(0, 6000);
    // Next's dev tools live inside a shadow root. Read rendered text only;
    // a collapsed issue badge may expose only its count, not the error.
    log.nextDevIssue = await page.locator("nextjs-portal").evaluate(host => {
      const root = host.shadowRoot;
      if (!root) return "";
      const rendered = [...root.querySelectorAll("[data-issues], [data-nextjs-dialog-root], [role=dialog], [data-nextjs-error-message]")]
        .filter(el => el.getClientRects().length > 0)
        .map(el => (el as HTMLElement).innerText?.trim() || el.getAttribute("aria-label") || "")
        .filter(Boolean);
      return rendered.join("\n");
    }, undefined, { timeout: 2_000 }).then(value => safeDiagnostic(value).slice(0, 6000)).catch(() => "");
    if (!log.nextDevIssue) delete log.nextDevIssue;
    await shot(page, dir, name + "-failed").catch(() => {});
  }
  return new Error("PLT59 failed at " + log.failedStep + " (see local evidence)", { cause: safeSpecError(cause) });
}

// Always check the log after each test, including failed journey steps. A second,
// global check in setup teardown catches reloads outside the per-test receipt.
async function finishEvidence(page: Page, dir: string, log: Evidence, testStartAfterLine: number) {
  const report = serverLogReport(readServerLog(), log.warmup.browserStartAfterLine, testStartAfterLine);
  Object.assign(log, report);
  let reloadFailure: Error | undefined;
  if (report.fullReloads.length) {
    reloadFailure = await recordFailure(page, dir, log, "dev-full-reload",
      new Error(`Fast Refresh full reload after warm-up at server log lines ${report.fullReloads.map(e => e.line).join(", ")}`));
  } else {
    const findings: string[] = [];
    if (report.serverErrors.length) findings.push(`Warm-run database failed at server log lines ${report.serverErrors.map(e => e.line).join(", ")}; compare tenant-home screenshot and serverErrors.`);
    if (log.failedStep === "08-signed-out") findings.push("Warm-run sign-out failed; compare signOutRequests and 08-signed-out-failed.png.");
    if (findings.length) log.appFinding = [log.appFinding, ...findings].filter(Boolean).join(" ");
  }
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeFile(resolve(dir, "observations.json"), JSON.stringify(log, null, 2) + "\n", { mode: 0o600 });
  if (reloadFailure) throw reloadFailure;
}

// The outer boundary also covers setup, expected-failure assertions and finally
// blocks, which may fail outside of the named-step diagnostic wrapper.
async function withSafeErrors(work: () => Promise<void>) {
  try { await work(); }
  catch (cause) { throw safeSpecError(cause); }
}

async function step(page: Page, dir: string, log: Evidence, name: string, work: () => Promise<void>) {
  try {
    await work();
    await shot(page, dir, name);
    log.completed.push(name);
  } catch (cause) {
    throw await recordFailure(page, dir, log, name, cause);
  }
}

async function errorCode(response: Response | null) {
  if (!response || response.ok()) return null;
  const json = await response.json().catch(() => null);
  return typeof json?.error === "string" && /^[a-z_]{1,80}$/.test(json.error) ? json.error as string : null;
}

async function reentry(page: Page, dir: string, name: string, path: string,
  hits: () => number, note: string, expectEntry: boolean, mode: SdkMode): Promise<Probe> {
  const before = hits();
  let entry: Response | null = null, session: Response | null = null;
  const attempts: { response: Response; error: Promise<string | null> }[] = [], documents: Probe["documents"] = [];
  const observe = (response: Response) => {
    if (api("/api/line/entry")(response)) {
      entry = response;
      // Capture the first 401 body before the SDK navigates to a fresh document.
      attempts.push({ response, error: errorCode(response) });
    }
    if (response.request().isNavigationRequest() && response.url().startsWith(origin)) documents.push({ path: pathOf(response.url()), status: response.status() });
    if (api("/api/line/session")(response)) session = response;
  };
  page.on("response", observe);
  const entryReady = expectEntry ? page.waitForResponse(r => api("/api/line/entry")(r) && r.ok(), { timeout: 20_000 }).catch(() => null) : null;
  try {
    const doc = await page.goto(origin + path, { waitUntil: "commit" });
    await page.waitForLoadState("domcontentloaded");
    if (entryReady) await entryReady;
    const observedEntry = entry as Response | null;
    if (observedEntry?.ok()) {
      // The real bootstrap may proceed to /api/line/session, then /t or portal consent.
      await page.waitForURL(url => url.pathname === "/t" || url.pathname === "/consent/portal",
        { timeout: 12_000 }).catch(() => {});
      if (pathOf(page.url()) === "/consent/portal") await tenantHome(page);
    }
    await shot(page, dir, name);
    const lineEntry = await page.getByRole("link", { name: /LINE/i }).count() > 0 ||
      await page.getByRole("button", { name: /LINE/i }).count() > 0;
    const entryError = await (attempts.at(-1)?.error ?? Promise.resolve(null)), sessionError = await errorCode(session);
    const errorSource = entryError === "invalid_request" ? "liff-url.ts (parseLiffSelectors)"
      : entryError === "invalid_line_token" ? "entry.ts -> login-token.ts (token verification, before session lookup)"
      : sessionError === "reauth_required" ? "login-link.ts:226 or :231 (credentialsOn)"
      : sessionError === "invalid_line_token" ? "login-link.ts:211 -> login-token.ts:109 (flow token verification)" : null;
    return { scenario: name, finalUrl: safeFinalUrl(page.url()), entryStatus: observedEntry?.status() ?? null,
      entryAttempts: await Promise.all(attempts.map(async r => ({ status: r.response.status(), error: await r.error }))), documents,
      ...await page.evaluate(mode => ({
        sdkLogout: Number(sessionStorage.getItem("plt59-sdk-" + mode + "-logout") || 0),
        sdkLogin: Number(sessionStorage.getItem("plt59-sdk-" + mode + "-login") || 0),
      }), mode),
      entryError, sessionStatus: (session as Response | null)?.status() ?? null,
      sessionError, documentStatus: doc?.status() ?? null, lineEntry,
      fallbackVisible: await page.getByText(fallback, { exact: true }).isVisible(),
      fallbackMessageVisible: await page.getByText(unavailable, { exact: true }).isVisible(),
      authorizeHits: hits() - before, note, errorSource };
  } finally {
    await entryReady;
    page.off("response", observe);
  }
}

// PLT-75 AC5. The existing PLT-59 fixtures exercise the LIFF anchor and the legacy start adapter inside LINE.
test.use({ userAgent: devices["iPhone 15"].userAgent + " Line/1.0" });

for (const kind of ["oauth", "liff"] as const) {
  test(`PLT-59 ${kind}: invite, consent, tenant home and ordered re-entry probes`, async ({ page, baseURL, browser }) => withSafeErrors(async () => {
    expect(baseURL === origin).toBe(true);
    const dir = resolve(evidence, kind === "oauth" ? "webkit" : "webkit-liff");
    const log: Evidence = { mode: kind, completed: [], bugA: null, probes: [], joinHttp: [], oauthTrace: [], authorizeHits: 0, warmup: warmupReceipt() };
    const testStartAfterLine = readServerLog().length;
    const joinEndpoints = new Set(["/t/liff", "/liff", "/api/line/entry", "/api/line/flows",
      callbackPath, "/api/line/session", "/api/line/invites/accept", "/api/line/links"]);
    const pendingHttp: Promise<void>[] = [];
    const observeJoin = (response: Response) => {
      const url = new URL(response.url());
      if (url.origin !== origin || !joinEndpoints.has(url.pathname)) return;
      const record = { endpoint: url.pathname, status: response.status(), error: null as string | null };
      log.joinHttp.push(record);
      if (response.status() >= 400) pendingHttp.push(errorCode(response).then(value => { record.error = value; }));
    };
    page.on("response", observeJoin);
    let fixtureToClose: Plt59Fixture | undefined;
    const sub = `U${randomBytes(16).toString("hex")}`;
    let mode: SdkMode = kind === "oauth" ? "oauth" : "in-client";
    let flow = "", handoffCaptured = false, initialShellCaptured = false, shellCaptureStarted = false;

    try {
      const fixture = fixtureToClose = await seedPlt59();
      const { hits, authorize, routeFailure } = await installFakes(page, sub, () => mode, log, async () => {
        await shot(page, dir, "02-after-line-tap");
        handoffCaptured = true;
      });
      // Pause the actual entry request before it can resolve. Do not synthesize
      // an application response or manually add proof cookies.
      await page.route("**/api/line/entry", route => withSafeErrors(async () => {
        const body = route.request().postDataJSON() as { query?: string };
        if (!shellCaptureStarted && new URLSearchParams(body.query ?? "").has("flow") && pathOf(page.url()) === "/liff") {
          shellCaptureStarted = true;
          log.bugA = await page.getByText(fallback, { exact: true }).isVisible() ||
            await page.getByText(unavailable, { exact: true }).isVisible();
          try { await shot(page, dir, "03-liff-before-entry-resolves"); initialShellCaptured = true; }
          finally { await route.continue(); }
        } else await route.continue();
      }));
      const flowResponse = page.waitForResponse(api("/api/line/flows"), { timeout: 40_000 });
      void flowResponse.catch(() => {});
      await step(page, dir, log, "01-invite-page", async () => {
        await page.goto(origin + "/accept/" + fixture.invite);
        await expect(page.getByTestId("invite-v3-line")).toHaveText("用 LINE 加入");
      });
      // 02 is captured in the paused handoff, while the real invite UI is still displayed.
      const liffSession = kind === "liff" ? page.waitForResponse(api("/api/line/session"), { timeout: 45_000 }) : null;
      // If the click or the preceding step fails, teardown can reject either
      // waiter. Mark both handled immediately; normal awaits still fail the step.
      void flowResponse.catch(() => {});
      void liffSession?.catch(() => {});
      try {
        // The anchor is pre-minted after load; tap only once it carries its href.
        await expect(page.getByTestId("invite-v3-line")).toHaveAttribute("href", /\?handoff=/);
        await page.getByTestId("invite-v3-line").click({ noWaitAfter: true });
        const response = await flowResponse;
        expect(response.status()).toBe(201);
        flow = (await response.json()).flow;
        expect(typeof flow === "string" && /^[\w-]{43}$/.test(flow)).toBe(true);
        if (kind === "oauth") await authorize(async () => {
          await shot(page, dir, "02b-fake-authorize-hit");
        });
        if (liffSession) expect((await liffSession).status()).toBe(200);
        await page.waitForURL(url => url.pathname === "/liff");
        await expect.poll(() => handoffCaptured && initialShellCaptured).toBe(true);
        expect(hits()).toBe(kind === "oauth" ? 1 : 0);
        if (kind === "oauth") expect(log.joinHttp.some(r => r.endpoint === "/api/line/login/start" && r.status === 302)).toBe(true);
        expect(log.bugA, "no fallback text before entry resolves").toBe(false);
        log.completed.push("02-after-line-tap", ...(kind === "oauth" ? ["02b-fake-authorize-hit"] : []), "03-liff-before-entry-resolves");
      } catch (cause) {
        throw await recordFailure(page, dir, log, handoffCaptured ? "03-liff-landing" : "02-line-handoff", routeFailure() ?? cause);
      } finally { await Promise.allSettled([flowResponse, liffSession]); }
      const card = page.getByTestId("plt59-line-new");
      // PLT-76: the last step, 「同意並加入」. It can always be pressed; an empty box says what is missing.
      const submit = card.locator("#line-submit");
      await step(page, dir, log, "04-confirm-needs-consent", async () => {
        await expect(card).toBeVisible();
        log.confirmLabel = (await submit.textContent())?.trim();
        expect(log.confirmLabel).toBe("同意並加入");
        await submit.click();
        await expect(card.locator("#line-consent-missing")).toBeVisible();
      });
      await step(page, dir, log, "05-consent-ticked", async () => {
        await card.locator('input[name="consent"]').check();
        await expect(card.locator("#line-consent-missing")).toBeVisible();
        await card.locator('input[name="portalConsent"]').check();
        await expect(card.locator("#line-consent-missing")).toBeHidden();
        await expect(submit).toBeEnabled();
      });
      // Capture the mounted submit state while the real acceptance request is paused.
      let submitCaptured = false;
      const captureSubmit = (route: Route) => withSafeErrors(async () => {
        try { await shot(page, dir, "06-after-submit"); submitCaptured = true; }
        finally { await route.continue(); }
      });
      await page.route("**/api/line/invites/accept", captureSubmit, { times: 1 });
      const accepted = page.waitForResponse(api("/api/line/invites/accept"));
      void accepted.catch(() => {});
      try {
        await submit.click({ noWaitAfter: true });
        expect((await accepted).status()).toBe(200);
        expect(submitCaptured).toBe(true);
        log.completed.push("06-after-submit");
      } catch (cause) {
        throw await recordFailure(page, dir, log, "06-after-submit", cause);
      } finally { await accepted.catch(() => {}); }
      await step(page, dir, log, "07-tenant-home", async () => {
        log.homeCheck = "ui";
        try { await page.waitForURL(url => url.pathname === "/t"); await tenantHome(page, dir, log); }
        catch (cause) {
          log.appFinding = "Tenant home UI did not satisfy the real-home check; inspect 07-tenant-home-failed.png and failedReason (classification pending).";
          throw cause;
        }
        log.homeCheck = "joinedState";
        try { await joinedState(fixture, flow); }
        catch (cause) {
          log.appFinding = "Joined-state assertion failed after tenant home rendered; inspect 07-tenant-home-failed.png and failedReason (classification pending).";
          throw cause;
        }
        log.homeCheck = "passed";
      });
      await step(page, dir, log, "08-signed-out", () => signOut(page, log));

      page.off("response", observeJoin);
      await Promise.all(pendingHttp);
      // Keep all re-entry probes on the same browser and subject.
      const probe = async (name: string, path: string, nextMode: SdkMode, note: string, entry: boolean) => {
        mode = nextMode;
        try {
          const result = await reentry(page, dir, name, path, hits, note, entry, nextMode);
          log.probes.push(result);
          log.completed.push(name);
          if (pathOf(page.url()) === "/t") await signOut(page, log);
        } catch (cause) {
          throw await recordFailure(page, dir, log, name, cause);
        }
      };
      await probe("09a-login", "/login", "cached-valid", "Approved live LINE entry (demo shortcut explicitly OFF).", false);
      await probe("09b-tenant-alias", "/t/liff", "cached-valid", "Legacy alias redirects to persona-only canonical entry.", true);
      await probe("09c-portal-only", "/liff?portal=tenant", "external-clean", "Persona-only selector discovers the bound tenant identity.", true);
      // Independent external SDK login completions; clear only the stub marker,
      // not the browser's Condola proof or LINE identity.
      await page.evaluate(() => sessionStorage.removeItem("plt59-sdk-completed-external-clean"));
      await probe("09d-bare-clean", "/liff", "external-clean", "Bare selector resolves the already bound identity.", true);
      await probe("09d-bare-provider-query", "/liff", "external-dirty", "LINE redirect keys are ignored.", true);
      await probe("09e1-cached-expired", "/liff", "cached-expired",
        "Expired token is rejected; one SDK logout/login gets a fresh valid token.", true);
      await probe("09e2-cached-valid", "/liff", "cached-valid",
        "Valid token is a separate control; entry.ts:51 verifies it, :59 checks optional session, no existing session required.", true);
      await joinedState(fixture, flow);

      const [a,b,c,clean,dirty,expired,valid] = log.probes;
      expect(b.documents).toContainEqual({ path: "/t/liff", status: 303 });
      expect(b.documents).toContainEqual({ path: "/liff", status: 200 });
      expect(expired.entryAttempts).toEqual([{ status: 401, error: "invalid_line_token" }, { status: 200, error: null }]);
      expect(expired.sdkLogout).toBe(1);
      expect(expired.sdkLogin).toBe(1);
      expect(expired.authorizeHits).toBe(0);
      expect(valid.authorizeHits).toBe(0);
      for (const result of [b, c, clean, dirty, expired, valid]) {
        expect(result.entryStatus, result.scenario + " entry").toBe(200);
        expect(result.sessionStatus, result.scenario + " session").toBe(200);
        expect(new URL(result.finalUrl.replace("[query redacted]", "")).pathname, result.scenario + " landing").toBe("/t");
        expect(result.fallbackVisible).toBe(false);
        expect(result.fallbackMessageVisible).toBe(false);
      }

      mode = "init-failed";
      await page.goto(origin + "/liff?portal=tenant&code=fixture&state=fixture&liff.example=fixture");
      await expect(page.getByText("目前無法載入，請再試一次。", { exact: true })).toBeVisible();
      await expect(page.getByRole("link", { name: "再試一次", exact: true })).toHaveAttribute("href", "/liff?portal=tenant");
      await expect(page.getByRole("link", { name: fallback, exact: true })).toHaveCount(0);

      // All required probes must pass; no expected-failure marker remains.
      expect(serverLogReport(readServerLog(), log.warmup.browserStartAfterLine).fullReloads, "no post-warm-up Fast Refresh reload").toHaveLength(0);
      // Spec-Change: PLT-59 PR 3, CoS 12/07 A1. Capture the actual native link,
      // then enter the bare LIFF path in isolated in-LINE browser contexts.
      expect(a.lineEntry).toBe(true);
      const { liff_id: liffId } = (await fixture.db.query("SELECT liff_id FROM line_channels WHERE id=$1", [fixture.channel])).rows[0];
      const expectedHref = `https://liff.line.me/${liffId}`;
      let capturedLogin: URL | undefined;
      await page.route("https://liff.line.me/**", route => withSafeErrors(async () => {
        const destination = new URL(route.request().url());
        if (destination.href !== expectedHref) throw Error("Expected bare configured LIFF URL");
        capturedLogin = new URL("/liff", origin);
        await route.fulfill({ status: 200, contentType: "text/html", body: "<p>Local test: LIFF login</p>" });
      }));
      await page.goto(origin + "/login");
      const loginLine = page.getByTestId("login-line-entry");
      await expect(loginLine).toHaveCount(1);
      await expect(page.getByTestId("line-login")).toHaveCount(0);
      await expect(loginLine).toHaveAttribute("href", expectedHref);
      await loginLine.click({ noWaitAfter: true });
      await expect.poll(() => !!capturedLogin, { message: "capture bare LIFF login tap" }).toBe(true);
      log.completed.push("09-login-bare-link-tapped");
      for (const linked of [true, false]) {
        const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1, serviceWorkers: "block", ignoreHTTPSErrors: true,
          proxy: { server: "http://127.0.0.1:1", bypass: "127.0.0.1,localhost" } });
        try {
          expect((await context.cookies()).length).toBe(0);
          const target = await context.newPage();
          await installFakes(target, linked ? sub : `U${randomBytes(16).toString("hex")}`, () => "in-client", log, async () => {}, false);
          await target.goto(capturedLogin!.href);
          if (linked) {
            await target.waitForURL(url => url.pathname === "/t");
            await tenantHome(target);
            log.completed.push("09-login-linked-tenant-home");
          } else {
            await expect(target.getByText(unavailable, { exact: true })).toBeVisible();
            await expect(target.getByRole("link", { name: fallback, exact: true })).toHaveAttribute("href", "/login");
            await expect(target.getByRole("link", { name: fallback, exact: true })).toBeVisible();
            expect(pathOf(target.url())).toBe("/liff");
            log.completed.push("09-login-unlinked-unavailable");
          }
        } finally { await context.close(); }
      }
    } catch (cause) {
      if (log.failedStep || test.info().expectedStatus === "failed") throw cause;
      throw await recordFailure(page, dir, log, "journey", cause);
    } finally {
      page.off("response", observeJoin);
      await Promise.allSettled(pendingHttp);
      try { await finishEvidence(page, dir, log, testStartAfterLine); }
      finally { await fixtureToClose?.db.end(); }
    }
  }));
}

async function noIdentity(fixture: Plt59Fixture, flow: string) {
  const row = (await fixture.db.query(`SELECT
    (SELECT count(*)::int FROM app.b033_line_identities WHERE line_channel_id=$1) AS identities,
    (SELECT count(*)::int FROM line_account_links WHERE contact_id=$2) AS links,
    (SELECT verified_hash IS NULL AND consumed_at IS NULL FROM app.b033_line_flows WHERE flow_hash=$3) AS untouched`,
  [fixture.channel, fixture.contact, lineHash(flow)])).rows[0];
  expect(row).toEqual({ identities: 0, links: 0, untouched: true });
}

async function rejectForeignContext(browser: Browser, callback: URL, dir: string, log: Evidence) {
  // A new WebKit context, not a cookie copy or injected session.
  const other = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1, serviceWorkers: "block", ignoreHTTPSErrors: true,
    proxy: { server: "http://127.0.0.1:1", bypass: "127.0.0.1,localhost" } });
  try {
    await other.route("**/*", route => withSafeErrors(async () =>
      new URL(route.request().url()).origin === origin ? route.continue() : route.abort()));
    expect((await other.cookies()).length).toBe(0);
    const page = await other.newPage();
    const response = await page.goto(callback.href);
    log.oauthTrace.push("foreign callback:response " + (response?.status() ?? "none"));
    await shot(page, dir, "01-foreign-context-rejected");
    expect(response?.status()).toBe(403);
    // WebKit cannot reliably retrieve a navigation response body. Status and
    // untouched DB state are the assertions; no second callback request.
  } finally { await other.close(); }
}

test("PLT-59 callback without original browser cookies rejects and creates no identity", async ({ page, browser }) => withSafeErrors(async () => {
  const dir = resolve(evidence, "webkit-negative");
  const testStartAfterLine = readServerLog().length;
  let fixtureToClose: Plt59Fixture | undefined;
  const sub = `U${randomBytes(16).toString("hex")}`;
  const log: Evidence = { mode: "negative", completed: [], bugA: null, probes: [], joinHttp: [], oauthTrace: [], authorizeHits: 0, warmup: warmupReceipt() };
  try {
    const fixture = fixtureToClose = await seedPlt59();
    const { hits, authorize } = await installFakes(page, sub, () => "oauth", log, async () => {
      await shot(page, dir, "00-after-line-tap");
    });
    const flowResponse = page.waitForResponse(api("/api/line/flows"), { timeout: 40_000 });
    void flowResponse.catch(() => {});
    await page.goto(origin + "/accept/" + fixture.invite);
    let response: Response;
    try {
      // The anchor is pre-minted after load; tap only once it carries its href.
      await expect(page.getByTestId("invite-v3-line")).toHaveAttribute("href", /\?handoff=/);
      await page.getByTestId("invite-v3-line").click({ noWaitAfter: true });
      response = await flowResponse;
    } finally { await flowResponse.catch(() => {}); }
    expect(response.status()).toBe(201);
    const flow = (await response.json()).flow;
    expect(typeof flow === "string" && /^[\w-]{43}$/.test(flow)).toBe(true);
    await authorize(async callback => {
      // Check the foreign context before allowing the legitimate original callback.
      await rejectForeignContext(browser, callback, dir, log);
      await noIdentity(fixture, flow);
      log.completed.push("01-foreign-context-rejected");
    });
    expect(hits()).toBe(1);
    // No acceptance/consent from the first browser, either.
    await expect(page.getByTestId("plt59-line-new")).toBeVisible();
    const counts = (await fixture.db.query(`SELECT
      (SELECT count(*)::int FROM app.b033_line_identities WHERE line_channel_id=$1) AS identities,
      (SELECT count(*)::int FROM line_account_links WHERE contact_id=$2) AS links`,
    [fixture.channel, fixture.contact])).rows[0];
    expect(counts).toEqual({ identities: 0, links: 0 });
    log.completed.push("02-original-context-new-card");
  } catch (cause) {
    throw await recordFailure(page, dir, log, "negative", cause);
  } finally {
    try { await finishEvidence(page, dir, log, testStartAfterLine); }
    finally { await fixtureToClose?.db.end(); }
  }
}));

test("PLT-59 invite handoff crosses isolated browser contexts and same-subject replay after join reaches home", async ({ page, browser }) => withSafeErrors(async () => {
  const dir = resolve(evidence, "webkit-cross-browser");
  const log: Evidence = { mode: "cross-browser", completed: [], bugA: null, probes: [], joinHttp: [], oauthTrace: [], authorizeHits: 0, warmup: warmupReceipt() };
  const afterLine = readServerLog().length;
  const sub = "U" + randomBytes(16).toString("hex");
  const fixture = await seedPlt59();
  const contexts: Awaited<ReturnType<Browser["newContext"]>>[] = [];
  async function fresh() {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1, serviceWorkers: "block", ignoreHTTPSErrors: true,
      proxy: { server: "http://127.0.0.1:1", bypass: "127.0.0.1,localhost" } });
    contexts.push(context);
    expect((await context.cookies()).length).toBe(0);
    const target = await context.newPage();
    await installFakes(target, sub, () => "in-client", log, async () => {}, false);
    return target;
  }
  let captured: URL | undefined, expectedHref: string | null = null;
  let mintRequests = 0;
  page.on("request", request => { if (new URL(request.url()).origin === origin && pathOf(request.url()) === "/api/line/flows" && request.method() === "POST") mintRequests++; });
  try {
    await installFakes(page, sub, () => "in-client", log, async () => {}, false);
    await page.route("https://liff.line.me/**", route => withSafeErrors(async () => {
      const destination = new URL(route.request().url());
      if (!route.request().isNavigationRequest() || route.request().method() !== "GET" ||
          !/^https:\/\/liff\.line\.me\/\d{6,20}-[A-Za-z0-9_-]{1,64}\?handoff=[A-Za-z0-9_-]{43}$/.test(destination.href) ||
          destination.href !== expectedHref || route.request().redirectedFrom()) throw Error("Expected direct opaque LIFF anchor navigation");
      captured = new URL("/liff", origin); captured.search = destination.search;
      await route.fulfill({ status: 200, contentType: "text/html", body: "<p>Local test: LIFF handoff</p>" });
    }));
    const mintResponse = page.waitForResponse(api("/api/line/flows"), { timeout: 40_000 });
    void mintResponse.catch(() => {});
    await page.goto(origin + "/accept/" + fixture.invite);
    await expect(page.getByTestId("invite-v3-line")).toBeVisible();
    expect(captured === undefined).toBe(true);
    const lineButton = page.getByTestId("invite-v3-line");
    await expect(lineButton).toBeEnabled();
    const minted = await mintResponse;
    expect(minted.status()).toBe(201);
    expectedHref = (await minted.json()).handoffUrl;
    expect(typeof expectedHref === "string" && await lineButton.getAttribute("href") === expectedHref).toBe(true);
    expect(await lineButton.evaluate(node => node.tagName === "A" && node.hasAttribute("href"))).toBe(true);
    expect(mintRequests).toBe(1);
    expect((await fixture.db.query("SELECT count(*)::int n FROM app.plt59_liff_handoffs WHERE invitation_id=$1", [fixture.invitationId])).rows[0].n).toBe(1);
    // Spec-Change: PLT-75 AC2. Even a declined navigation keeps Email available without exposing a copy action.
    await lineButton.evaluate(node => node.addEventListener("click", event => event.preventDefault(), { once: true }));
    await lineButton.click();
    await expect(page.getByTestId("invite-v3-email")).toBeVisible();
    await expect(page.getByRole("button", { name: "複製連結", exact: true })).toHaveCount(0);
    await expect(page.getByText(/如果 LINE 沒有開啟/)).toHaveCount(0);
    expect(captured === undefined).toBe(true);
    // The second tap is a plain navigation of the already-minted anchor.
    await lineButton.click({ noWaitAfter: true });
    await expect.poll(() => !!captured, { message: "capture single-tap LIFF navigation (not its URL)" }).toBe(true);
    expect(mintRequests).toBe(1);
    log.completed.push("01-invite-context-A");
    const b = await fresh();
    await b.goto(captured!.href);
    const card = b.getByTestId("plt59-line-new");
    await expect(card).toBeVisible();
    expect(!new URL(b.url()).searchParams.has("handoff")).toBe(true);
    const used = (await fixture.db.query(`SELECT f.flow_hash FROM app.plt59_liff_handoffs h JOIN app.b033_line_flows f ON f.id=h.redeemed_flow_id WHERE h.invitation_id=$1`, [fixture.invitationId])).rows[0];
    expect(!!used?.flow_hash).toBe(true);
    log.completed.push("02-redeemed-context-B");
    await shot(b, dir, "02-redeemed-new");
    // Design ruling: before joining, replay must be expired; after joining, same subject goes home.
    const c = await fresh();
    await c.goto(captured!.href);
    await expect(c.getByTestId("plt59-line-expired")).toBeVisible();
    expect(!new URL(c.url()).searchParams.has("handoff")).toBe(true);
    await shot(c, dir, "03-replay-expired");
    log.completed.push("03-replay-context-C-before-join");
    const restart = c.locator("#plt59-restart");
    await expect(restart).toBeVisible();
    await expect(restart).toBeEnabled();
    await restart.click();
    const restarted = c.getByTestId("plt59-line-new");
    await expect(restarted).toBeVisible();
    await restarted.locator('input[name="consent"]').check();
    await restarted.locator('input[name="portalConsent"]').check();
    await restarted.locator("#line-submit").click();
    await c.waitForURL(url => url.pathname === "/t");
    await tenantHome(c, dir, log);
    expect((await fixture.db.query("SELECT status FROM invitations WHERE id=$1", [fixture.invitationId])).rows[0].status).toBe("accepted");
    expect((await fixture.db.query("SELECT consumed_at IS NOT NULL AS consumed FROM app.b033_line_flows WHERE flow_hash=$1", [used.flow_hash])).rows[0].consumed).toBe(true);
    await shot(c, dir, "04-tenant-home");
    log.completed.push("04-restarted-and-joined-context-C");
    const d = await fresh();
    await d.goto(captured!.href);
    await tenantHome(d, dir, log);
    log.completed.push("05-same-subject-replay-after-join");
    expect((await fixture.db.query("SELECT count(*)::int n FROM app.b033_line_flows WHERE invitation_id=$1", [fixture.invitationId])).rows[0].n).toBe(3);
  } catch (cause) {
    throw await recordFailure(page, dir, log, "cross-browser-handoff", cause);
  } finally {
    try { await finishEvidence(page, dir, log, afterLine); }
    finally { await Promise.all(contexts.map(context => context.close())); await fixture.db.end(); }
  }
}));

test.describe("PLT-75 outside LINE", () => {
  test.use({ userAgent: devices["iPhone 15"].userAgent });
  test("AC1–3 real prepared anchor, cancel, web retry and same-browser consent", async ({ page }) => withSafeErrors(async () => {
    const fixture = await seedPlt59();
    const sub = "U" + randomBytes(16).toString("hex");
    const log: Evidence = { mode: "phone", completed: [], bugA: null, probes: [], joinHttp: [], oauthTrace: [], authorizeHits: 0, warmup: warmupReceipt() };
    try {
      await installFakes(page, sub, () => "oauth", log, async () => {}, false);
      const navigations: URL[] = [];
      await page.route("https://access.line.me/**", route => withSafeErrors(async () => {
        const request = route.request(), target = new URL(request.url());
        if (target.pathname !== "/oauth2/v2.1/authorize" || !request.isNavigationRequest() || request.redirectedFrom()
          || request.headers().referer || target.searchParams.get("redirect_uri") !== origin + callbackPath) throw Error("Expected direct private LINE navigation");
        navigations.push(target);
        await route.fulfill({ status: 200, contentType: "text/html", headers: { "referrer-policy": "no-referrer" }, body: "<p>Provider fixture</p>" });
      }));
      await page.goto(origin + "/accept/" + fixture.invite);
      for (const retry of [false, true]) {
        if (retry) await expect(page.getByRole("alert")).toHaveText("LINE 登入沒有完成，請再試一次，或用 Email 登入。");
        await expect(page.getByTestId("invite-v3-email")).toBeVisible();
        const anchor = page.getByTestId("invite-v3-line");
        // A link without an address still counts as enabled, so wait for the address itself.
        await expect(anchor).toHaveAttribute("href", /^https:\/\/access\.line\.me\//);
        const prepared = await anchor.getAttribute("href");
        expect(prepared?.startsWith("https://access.line.me/oauth2/v2.1/authorize?") && !prepared.includes(fixture.invite)).toBe(true);
        await anchor.click();
        await expect(page.getByText("Provider fixture")).toBeVisible();
        const target = navigations.at(-1)!;
        expect(target.href === prepared).toBe(true);
        expect(target.searchParams.has("max_age")).toBe(false);
        expect(target.searchParams.get("disable_auto_login")).toBe(retry ? "true" : null);
        const callback = new URL(callbackPath, origin);
        callback.searchParams.set("state", target.searchParams.get("state")!);
        if (retry) callback.searchParams.set("code", Buffer.from(JSON.stringify({ sub, nonce: target.searchParams.get("nonce") })).toString("base64url"));
        else callback.searchParams.set("error", "access_denied");
        await page.goto(callback.href);
        expect(page.url().includes(fixture.invite)).toBe(false);
      }
      const card = page.getByTestId("plt59-line-new");
      await expect(card).toBeVisible();
      expect(log.oauthTrace.some(line => line.startsWith("SDK:") || line.startsWith("login/start:"))).toBe(false);
      await card.locator('input[name="consent"]').check();
      await card.locator("#line-submit").click();
      await expect(card.locator("#line-consent-missing")).toBeVisible();
      await card.locator('input[name="portalConsent"]').check();
      await card.locator("#line-submit").click();
      await page.waitForURL(url => url.pathname === "/t");
      expect((await fixture.db.query("SELECT status FROM invitations WHERE id=$1", [fixture.invitationId])).rows[0].status).toBe("accepted");
    } finally { await fixture.db.end(); }
  }));
});
