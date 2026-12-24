// B-005 S1 S1-R04 (Ron PR-074 a): mounted LINE buttons and full-page parity on a seeded local app.
// Phase A (brand_v3 OFF): base and head dev servers serve the same /accept pages — identical `.auth-wrap` markup,
// identical SQL statement sequences (Postgres log_statement=all; the only allowed delta is the two brand-flag
// columns), identical mounted v2 LINE button behaviour. Phase B (brand_v3 ON, head): the 3.0 card, mounted
// 「用 LINE 加入」 pending/failure/retry/success, Email join in place, sign-in join, dead link, LINE-off state.
// No outbound: every LINE request is intercepted in the browser; the dev servers have no channel credentials.
import { enterJoinCode } from "./join-code";
import { readFileSync, statSync } from "node:fs";
import { expect, test, type Page, type Route } from "@playwright/test";
import { Client } from "pg";

const BASE = process.env.B005S1_BASE_URL!;
const HEAD = process.env.B005S1_HEAD_URL!;
const LOG = process.env.B005S1_PG_LOG!;
const SHOTS = process.env.B005S1_SHOTS!;
const fx = JSON.parse(readFileSync(process.env.B005S1_FIXTURES!, "utf8")) as { revoked: string; tenant: string; owner: string; invalid: string; org: string };
const FRAGMENT = ", o.feature_flags -> 'brand_v2' AS brand_v2, o.feature_flags -> 'brand_v3' AS brand_v3";
let db: Client;
let markId = 0;

test.beforeAll(async () => { db = new Client({ connectionString: process.env.DATABASE_URL }); await db.connect(); });
test.afterAll(async () => { await db.end(); });

async function mark() {
  const id = `b005s1-mark-${++markId}`;
  await db.query(`SELECT '${id}'`);
  return id;
}
/** Statements logged between two markers, normalized; parameters (DETAIL lines) and the allowed fragment removed. */
function statementsBetween(from: string, to: string, offset: number) {
  // offset is a byte size (statSync); slice the bytes, not the decoded string (multi-byte seed text shifts it).
  const text = readFileSync(LOG).subarray(offset).toString("utf8");
  const entries: string[] = [];
  for (const line of text.split("\n")) {
    if (/^\d{4}-\d\d-\d\d /.test(line)) entries.push(line);
    else if (line.startsWith("\t") && entries.length) entries[entries.length - 1] += " " + line.trim();
  }
  const start = entries.findIndex((entry) => entry.includes(`'${from}'`));
  const end = entries.findIndex((entry) => entry.includes(`'${to}'`));
  return entries.slice(start + 1, end)
    .map((entry) => /LOG: {2}(?:statement|execute [^:]+): (.*)$/.exec(entry)?.[1])
    .filter((sql): sql is string => Boolean(sql))
    .map((sql) => sql.replace(/\s+/g, " ").trim().split(FRAGMENT).join(""));
}
async function capture(page: Page, origin: string, token: string) {
  await page.goto(`${origin}/accept/${token}`); // warm-up (dev compile)
  const offset = statSync(LOG).size;
  const from = await mark();
  await page.goto(`${origin}/accept/${token}`, { waitUntil: "networkidle" });
  const to = await mark();
  await page.waitForTimeout(300);
  const html = await page.locator(".auth-wrap").evaluate((node) => node.outerHTML);
  return { html, sql: statementsBetween(from, to, offset) };
}
/** Mounted LINE button: pending (disabled) while the bootstrap is in flight; failure message and re-enabled; retry. */
async function lineButtonStates(page: Page, button: ReturnType<Page["locator"]>, failed: ReturnType<Page["locator"]>) {
  let calls = 0;
  let release: () => void = () => {};
  await page.route("**/t/liff**", async (route: Route) => {
    calls += 1;
    await new Promise<void>((resolve) => { release = resolve; });
    await route.fulfill({ status: 500, body: "x" });
  });
  await page.route("**/o/liff**", (route) => route.fulfill({ status: 500, body: "x" }));
  await page.route("https://access.line.me/**", (route) => route.abort());
  const states: string[] = [];
  await button.click();
  await expect(button).toBeDisabled(); states.push("pending:disabled");
  release();
  await expect(failed).toBeVisible(); states.push("failed:visible");
  await expect(button).toBeEnabled(); states.push("after-failure:enabled");
  await button.click();
  await expect.poll(() => calls).toBe(2); states.push("retry:second-request");
  release();
  await expect(failed).toBeVisible();
  await page.unrouteAll({ behavior: "ignoreErrors" });
  return states;
}

test("Phase A — brand_v3 OFF: base and head serve identical /accept pages, SQL and mounted v2 LINE button", async ({ page }) => {
  for (const [name, token] of [["tenant", fx.tenant], ["owner", fx.owner], ["revoked", fx.revoked], ["invalid", fx.invalid]] as const) {
    const base = await capture(page, BASE, token);
    const head = await capture(page, HEAD, token);
    expect(head.html, `${name} markup`).toBe(base.html);
    expect(head.sql, `${name} SQL sequence`).toEqual(base.sql);
    expect(head.sql.length, `${name} SQL captured`).toBeGreaterThan(0);
    console.log(`B005S1-PARITY ${name}: markup equal (${head.html.length} chars), SQL equal (${head.sql.length} statements)`);
  }
  const observed: Record<string, string[]> = {};
  for (const [label, origin] of [["base", BASE], ["head", HEAD]] as const) {
    await page.goto(`${origin}/accept/${fx.tenant}`, { waitUntil: "networkidle" });
    observed[label] = await lineButtonStates(page, page.getByRole("button", { name: "綁定 LINE" }), page.getByText("請重新登入或開啟邀請。"));
  }
  expect(observed.head).toEqual(observed.base);
  console.log(`B005S1-PARITY v2 LINE button: ${observed.head.join(", ")}`);
});

test("Phase B — brand_v3 ON (head): the mounted 3.0 card", async ({ page }) => {
  await db.query(`UPDATE organizations SET feature_flags = feature_flags || '{"brand_v2": true, "brand_v3": true}'::jsonb WHERE id = $1`, [fx.org]);
  const tenantUrl = `${HEAD}/accept/${fx.tenant}`;
  await page.goto(tenantUrl, { waitUntil: "networkidle" });
  const card = page.locator(".inv-v3");
  await expect(card).toBeVisible();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(/^加入/);
  await expect(page.getByText("用手機加入")).toHaveCount(0);
  const line = page.getByTestId("invite-v3-line");
  await expect(line).toHaveClass(/inv-v3-btn pri/);
  await expect(page.getByTestId("invite-v3-email")).toHaveClass(/inv-v3-btn sec/);
  await page.screenshot({ path: `${SHOTS}/r14-accept-390.png`, fullPage: true });
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.screenshot({ path: `${SHOTS}/r14-accept-1280.png`, fullPage: true });
  await page.setViewportSize({ width: 390, height: 900 });

  const states = await lineButtonStates(page, line, page.getByTestId("invite-v3-line-failed"));
  expect(states).toEqual(["pending:disabled", "failed:visible", "after-failure:enabled", "retry:second-request"]);

  // Success hand-off, fully intercepted: the token travels only in the POST body.
  const urls: string[] = [];
  let posted = "";
  page.on("request", (request) => urls.push(request.url()));
  await page.route("**/t/liff**", (route) => route.fulfill({ status: 200, body: "ok", headers: { "set-cookie": "condola_line_csrf=csrf-test; Path=/" } }));
  await page.route("**/api/line/flows", (route) => { posted = route.request().postData() ?? ""; return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ flow: "F".repeat(43) }) }); });
  await page.route("**/api/line/login/start**", (route) => route.fulfill({ status: 200, contentType: "text/plain", body: "intercepted" }));
  await page.route("https://access.line.me/**", (route) => route.abort());
  await line.click();
  await page.waitForURL(/\/api\/line\/login\/start\?flow=F{43}$/);
  expect(JSON.parse(posted).inviteToken).toBe(fx.tenant);
  expect(urls.filter((url) => url.includes(fx.tenant) && !url.startsWith(tenantUrl))).toEqual([]);
  await page.unrouteAll({ behavior: "ignoreErrors" });

  // Email join in place: consent gates the submit; a mismatch returns to the expanded card; then success.
  await page.goto(tenantUrl, { waitUntil: "networkidle" });
  await page.getByTestId("invite-v3-email").click();
  await expect(page.getByTestId("invite-v3-form-create")).toBeVisible();
  await expect(page.getByTestId("invite-v3-submit")).toBeDisabled();
  await page.getByTestId("invite-v3-password").fill("Fresh1234");
  await page.getByTestId("invite-v3-confirm").fill("Other1234");
  await page.getByTestId("invite-v3-consent").check();
  await page.screenshot({ path: `${SHOTS}/r17-accept-email-390.png`, fullPage: true });
  await page.getByTestId("invite-v3-submit").click();
  await expect(page.locator(".inv-v3 [data-testid=invite-v3-error]")).toHaveText("兩次密碼不一致。請再輸入一次。");
  await expect(page.getByTestId("invite-v3-consent")).toBeChecked();
  await page.getByTestId("invite-v3-confirm").fill("Fresh1234");
  await page.getByTestId("invite-v3-submit").click();
  await expect(page.locator(".inv-v3 [data-testid=invite-v3-error]")).toHaveText("驗證碼未能寄出，請再試一次。"); // No mail leaves this run.
  await enterJoinCode(page, fx.tenant, await page.getByTestId("invite-v3-email-input").inputValue(), "Fresh1234");
  await page.waitForURL((url) => url.pathname === "/t" || url.pathname.startsWith("/t/"));
  const consent = await db.query<{ n: string }>(`SELECT count(*)::text AS n FROM public.consents s JOIN invitations i ON i.accepted_by = s.user_id
    WHERE i.code_hash = encode(sha256(convert_to($1, 'UTF8')), 'hex') AND s.source = 'portal'`, [fx.tenant]);
  expect(consent.rows[0].n).toBe("1");
  await page.context().clearCookies();

  // The used link is dead. Spec-Change: 1124b #319 (CEO: expired, revoked or used tokens return state and kind only),
  // so the page is the generic state page with no organization name instead of the 3.0 R10-JOIN-DEAD card.
  await page.goto(tenantUrl, { waitUntil: "networkidle" });
  await expect(page.getByTestId("invite-state")).toHaveText("這個連結已失效，請向管理公司索取新的連結");
  await expect(page.locator(".inv-v3")).toHaveCount(0);
  const firm = (await db.query<{ name: string }>("SELECT name FROM organizations WHERE id = $1", [fx.org])).rows[0].name;
  expect(firm.length).toBeGreaterThan(0);
  await expect(page.locator("body")).not.toContainText(firm);
  await page.screenshot({ path: `${SHOTS}/r10-join-dead-390.png`, fullPage: true });

  // Sign-in join never creates an account: an owner without a login gets the password error, invite stays pending.
  const ownerUrl = `${HEAD}/accept/${fx.owner}`;
  await page.goto(ownerUrl, { waitUntil: "networkidle" });
  await page.getByTestId("invite-v3-existing").click();
  await expect(page.getByTestId("invite-v3-form-signin")).toBeVisible();
  await expect(page.locator("input[name=confirm], input[name=consent]")).toHaveCount(0);
  await page.getByTestId("invite-v3-password").fill("Fresh1234");
  await page.getByTestId("invite-v3-submit").click();
  await page.waitForURL(/mode=signin&error=auth/);
  await expect(page.getByTestId("invite-v3-error")).toHaveText("密碼不正確。請再試一次。");
  const owner = await db.query<{ status: string }>(`SELECT status::text FROM invitations WHERE code_hash = encode(sha256(convert_to($1, 'UTF8')), 'hex')`, [fx.owner]);
  expect(owner.rows[0].status).toBe("pending");

  // PLT-56-AC5: no LINE entry for owners → 「用 Email 加入」 is the solid button.
  await db.query(`UPDATE organizations SET feature_flags = feature_flags || '{"line_owner_portal": false}'::jsonb WHERE id = $1`, [fx.org]);
  await page.goto(ownerUrl, { waitUntil: "networkidle" });
  await expect(page.getByTestId("invite-v3-line")).toHaveCount(0);
  await expect(page.getByTestId("invite-v3-email")).toHaveClass(/inv-v3-btn pri/);
  await page.screenshot({ path: `${SHOTS}/r17-accept-noline-390.png`, fullPage: true });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
});
