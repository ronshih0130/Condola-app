// B-005 S1 S1-R04 (Ron PR-074 a): the mounted 3.0 invitation card with brand_v3 ON: 「用 LINE 加入」 pending/failure/retry/success,
// Email join in place, sign-in join, dead link, LINE-off state. brand_v3 OFF against an older version: b005-s1-accept-old-new.by-hand.ts.
// No outbound: every LINE request is intercepted in the browser; the dev server has no channel credentials.
import { expect, test } from "@playwright/test";
import { Client } from "pg";
import { lineButtonStates, seedInvites } from "./b005-s1-accept-fixtures";
import { enterJoinCode } from "./join-code";
import { resetDemo } from "./session";
import { keepSwitches } from "./switches";

let db: Client;

test.use({ viewport: { width: 390, height: 900 } });
keepSwitches("line_platform", "line_tenant_portal", "line_owner_portal", "plt59_line_join");
test.beforeAll(async () => { db = new Client({ connectionString: process.env.DATABASE_URL }); await db.connect(); });
test.afterAll(async () => { await db.end(); });

test("Phase B — brand_v3 ON (head): the mounted 3.0 card", async ({ page, baseURL }, info) => {
  await resetDemo(page);
  await page.context().clearCookies();
  const fx = await seedInvites();
  await db.query(`UPDATE organizations SET feature_flags = feature_flags || '{"brand_v2": true, "brand_v3": true}'::jsonb WHERE id = $1`, [fx.org]);
  const tenantUrl = `${baseURL}/accept/${fx.tenant}`;
  await page.goto(tenantUrl, { waitUntil: "networkidle" });
  const card = page.locator(".inv-v3");
  await expect(card).toBeVisible();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(/^加入/);
  await expect(page.getByText("用手機加入")).toHaveCount(0);
  const line = page.getByTestId("invite-v3-line");
  await expect(line).toHaveClass(/inv-v3-btn pri/);
  await expect(page.getByTestId("invite-v3-email")).toHaveClass(/inv-v3-btn sec/);
  await page.screenshot({ path: info.outputPath("r14-accept-390.png"), fullPage: true, caret: "initial" });
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.screenshot({ path: info.outputPath("r14-accept-1280.png"), fullPage: true, caret: "initial" });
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
  await page.screenshot({ path: info.outputPath("r17-accept-email-390.png"), fullPage: true, caret: "initial" });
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
  await page.screenshot({ path: info.outputPath("r10-join-dead-390.png"), fullPage: true, caret: "initial" });

  // Sign-in join never creates an account: an owner without a login gets the password error, invite stays pending.
  const ownerUrl = `${baseURL}/accept/${fx.owner}`;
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
  await page.screenshot({ path: info.outputPath("r17-accept-noline-390.png"), fullPage: true, caret: "initial" });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
});
