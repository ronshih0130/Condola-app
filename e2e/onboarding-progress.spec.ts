import { createHash, randomBytes } from "node:crypto";
import { expect, test, type BrowserContext, type Page, type TestInfo } from "@playwright/test";
import { Client } from "pg";
import { disposableDbUrl } from "../src/server/test-disposable-db";
import { ORG_ID, USERS } from "../src/server/ids";
import { ACCOUNTS, signIn, waitPastConsent } from "./session";
import { failedLine } from "./failed-line";

const db = disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
if (process.env.DEMO_MODE !== "true" || process.env.B005_PRIVATE_HTTP_CONFIG !== "1" || process.env.PLAYWRIGHT_NO_COPY_PROMPT !== "1") throw new Error("Local synthetic demo mode required");

const origin = "http://127.0.0.1:43136";
type Control = { value: unknown; description: string | null; updated_at: string };
type Org = { id: string; feature_flags: unknown; settings: unknown; contact_phone: string | null };
function guard(info: TestInfo) {
  if (!info.config.configFile?.endsWith("/e2e/b005-onboarding-private-playwright.config.ts") || info.project.use.trace !== "off" || info.project.use.video !== "off" || info.project.use.screenshot !== "off" || info.config.reporter.length !== 1 || info.config.reporter[0][0] !== "line" || process.env.PLAYWRIGHT_NO_COPY_PROMPT !== "1") throw new Error("B005 private configuration required");
}
async function fence(context: BrowserContext, errors: string[]) {
  await context.route("**/*", async route => {
    try { if (new URL(route.request().url()).origin === origin) { await route.continue(); return; } } catch { /* reject invalid URLs */ }
    errors.push("off-origin request"); await route.abort();
  });
}
function watch(page: Page, errors: string[]) {
  page.on("pageerror", () => errors.push("page error"));
  page.on("console", message => { if (message.type() === "error") errors.push("console error"); });
  page.on("response", response => { if (response.status() >= 500) errors.push("server error"); });
}
async function reset(page: Page) {
  await signIn(page, ACCOUNTS.admin);
  let status: number;
  try { status = (await page.request.post(`${origin}/api/demo/reset`, { maxRedirects: 0 })).status(); }
  catch { throw new Error("B005 local reset request failed"); }
  expect(status).toBe(200);
  await signIn(page, ACCOUNTS.admin);
}
function safeFailure(phase: string, error: unknown) {
  const code = typeof error === "object" && error !== null && "code" in error ? (error as { code?: unknown }).code : null;
  return `${phase}${typeof code === "string" && /^[0-9A-Z]{5}$/.test(code) ? ` (${code})` : ""}${failedLine(error, __filename)}`;
}
async function restore(client: Client, control: Control | undefined, orgs: Org[]) {
  await client.query("BEGIN");
  try {
    await client.query(`DELETE FROM platform_settings WHERE key='onboarding_progress'`);
    if (control) await client.query(`INSERT INTO platform_settings(key,value,description,updated_at) VALUES ('onboarding_progress',$1::jsonb,$2,$3::timestamptz)`, [JSON.stringify(control.value),control.description,control.updated_at]);
    for (const org of orgs) await client.query(`UPDATE organizations SET feature_flags=$2::jsonb,settings=$3::jsonb,contact_phone=$4 WHERE id=$1`, [org.id,JSON.stringify(org.feature_flags),JSON.stringify(org.settings),org.contact_phone]);
    const actual = (await client.query<Control>(`SELECT value,description,updated_at::text AS updated_at FROM platform_settings WHERE key='onboarding_progress'`)).rows;
    const actualOrgs = (await client.query<Org>(`SELECT id::text,feature_flags,settings,contact_phone FROM organizations WHERE id=ANY($1::uuid[]) ORDER BY id`, [orgs.map(o=>o.id)])).rows;
    expect(JSON.stringify(actual) === JSON.stringify(control ? [control] : []) && JSON.stringify(actualOrgs) === JSON.stringify(orgs)).toBe(true);
    await client.query("COMMIT");
  } catch (error) { try { await client.query("ROLLBACK"); } catch { /* retain primary */ } throw error; }
}

test("live onboarding resumes and respects real acceptance", async ({ page, browser }, info) => {
  guard(info);
  const width = info.project.use.viewport?.width;
  if (width !== 390 && width !== 1280) throw new Error("B005 invalid viewport");
  const errors: string[] = [];
  await fence(page.context(), errors); watch(page, errors);
  let client: Client | undefined, control: Control | undefined, orgs: Org[] = [], captured = false;
  let primary: string | undefined, restoration: string | undefined;
  try {
    await reset(page);
    await page.goto("/api/env?set=sandbox&next=/m"); await expect(page.getByTestId("env-banner")).toBeVisible();
    await page.goto("/api/demo/locale?set=zh-TW&next=/m");
    await page.goto("/api/env?set=live&next=/m");
    client = new Client({ connectionString: db.href }); await client.connect();
    const sandbox = (await client.query<{id:string}>(`SELECT id::text FROM organizations WHERE environment='sandbox' AND live_org_id=$1`,[ORG_ID])).rows;
    expect(sandbox.length === 1).toBe(true);
    control = (await client.query<Control>(`SELECT value,description,updated_at::text AS updated_at FROM platform_settings WHERE key='onboarding_progress'`)).rows[0];
    orgs = (await client.query<Org>(`SELECT id::text,feature_flags,settings,contact_phone FROM organizations WHERE id=ANY($1::uuid[]) ORDER BY id`,[[ORG_ID,sandbox[0].id]])).rows;
    const value = control?.value as { enabled?: unknown; allowed_org_ids?: unknown } | undefined;
    expect((control === undefined || (!!value && typeof value === "object" && !Array.isArray(value) && value.enabled === false && Array.isArray(value.allowed_org_ids))) && orgs.length === 2).toBe(true);
    expect(orgs.every(org => (org.feature_flags as Record<string, unknown>).onboarding_progress !== true)).toBe(true);
    const inbound = (await client.query<{n:number}>(`SELECT count(*)::int AS n FROM pg_constraint WHERE contype='f' AND confrelid='public.platform_settings'::regclass`)).rows[0].n;
    expect(inbound === 0).toBe(true);
    captured = true;
    await client.query(`INSERT INTO platform_settings(key,value) VALUES ('onboarding_progress',jsonb_build_object('enabled',false,'allowed_org_ids',to_jsonb($1::text[]))) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value`,[orgs.map(o=>o.id)]);
    await client.query(`UPDATE organizations SET feature_flags=feature_flags || '{"onboarding_progress":true}'::jsonb,settings=settings-'onboarding_progress' WHERE id=ANY($1::uuid[])`,[orgs.map(o=>o.id)]);
    await page.goto("/m"); await expect(page.getByTestId("live-onboarding")).toHaveCount(0);
    for (const table of ["properties","units","rooms","leases","lease_parties","contacts","invoices","property_owners","org_members","invitations"]) {
      await client.query(`INSERT INTO sample_marks(org_id,entity_table,entity_id) SELECT org_id,$2,id FROM ${table} WHERE org_id=$1 ON CONFLICT DO NOTHING`,[ORG_ID,table]);
    }
    await client.query(`UPDATE platform_settings SET value=jsonb_set(value,'{enabled}','true'::jsonb) WHERE key='onboarding_progress'`);
    await page.goto("/api/env?set=sandbox&next=/m"); await expect(page.getByTestId("env-banner")).toBeVisible(); await expect(page.getByTestId("live-onboarding")).toHaveCount(0);
    await page.goto("/api/env?set=live&next=/m");
    const card = page.getByTestId("live-onboarding"); await expect(card).toBeVisible();
    const labels = card.locator(".setup-steps li > span:nth-child(2)");
    const marks = card.locator(".setup-number");
    await expect(labels).toHaveText(["填公司資料", "建立單位", "邀請租客", "租客加入"]);
    await expect(marks).toHaveText(["1", "2", "3", "4"]);
    await client.query(`UPDATE organizations SET contact_phone='+12025550123' WHERE id=$1`,[ORG_ID]);
    await page.reload(); await expect(marks).toHaveText(["✓", "2", "3", "4"]);
    const property = (await client.query<{id:string}>(`INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES ($1,'B005 browser','TW','TWD','Asia/Taipei') RETURNING id::text`,[ORG_ID])).rows[0].id;
    const unit = (await client.query<{id:string}>(`INSERT INTO units(org_id,property_id,label) VALUES ($1,$2,'browser') RETURNING id::text`,[ORG_ID,property])).rows[0].id;
    await page.reload(); await expect(marks).toHaveText(["✓", "✓", "3", "4"]);
    const lease = (await client.query<{id:string}>(`INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,start_date,currency,rent_amount_minor) VALUES ($1,$2,$3,$3,'active','2026-01-01','TWD',0) RETURNING id::text`,[ORG_ID,property,unit])).rows[0].id;
    const contact = (await client.query<{id:string}>(`INSERT INTO contacts(org_id,is_tenant,display_name,email) VALUES ($1,true,'B005 browser','b005-tenant@example.test') RETURNING id::text`,[ORG_ID])).rows[0].id;
    await client.query(`INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES ($1,$2,$3,'primary')`,[ORG_ID,lease,contact]);
    const expiredHash = createHash("sha256").update(randomBytes(32)).digest("hex");
    await client.query(`INSERT INTO invitations(org_id,kind,contact_id,lease_id,email,code_hash,expires_at,invited_by,status) VALUES ($1,'tenant',$2,$3,'b005-tenant@example.test',$4,now()-interval '1 day',$5,'expired')`,[ORG_ID,contact,lease,expiredHash,USERS.admin]);
    await page.reload(); await expect(marks).toHaveText(["✓", "✓", "3", "4"]);
    expect((await client.query<{unbound:boolean}>(`SELECT user_id IS NULL AS unbound FROM contacts WHERE id=$1 AND org_id=$2`,[contact,ORG_ID])).rows[0].unbound).toBe(true);
    const token = randomBytes(32).toString("base64url"); const hash = createHash("sha256").update(token).digest("hex");
    const invitation = (await client.query<{id:string}>(`INSERT INTO invitations(org_id,kind,contact_id,lease_id,email,code_hash,expires_at,invited_by) VALUES ($1,'tenant',$2,$3,'b005-tenant@example.test',$4,now()+interval '1 day',$5) RETURNING id::text`,[ORG_ID,contact,lease,hash,USERS.admin])).rows[0].id;
    await page.reload(); await expect(marks).toHaveText(["✓", "✓", "✓", "4"]);
    await expect(card.locator("li[aria-current=step] small")).toHaveText("等租客用邀請加入");
    const guest = await browser.newContext({ baseURL: origin, viewport: { width, height: 844 } }); await fence(guest, errors); const guestPage = await guest.newPage(); watch(guestPage, errors);
    try {
      await guestPage.goto(`/accept/${token}`); await expect(guestPage.getByTestId("portal-invite-title")).toBeVisible();
      await guestPage.getByTestId("new-password").fill("Synthetic1234"); await guestPage.getByTestId("portal-submit").click();
      await waitPastConsent(guestPage,"liff-frame");
    } finally { await guest.close(); }
    const accepted = (await client.query<{valid:boolean}>(`SELECT (i.status='accepted' AND i.accepted_at IS NOT NULL AND i.accepted_by IS NOT NULL AND i.accepted_by=c.user_id AND u.encrypted_password IS NOT NULL AND btrim(u.encrypted_password)<>'') AS valid FROM invitations i JOIN contacts c ON c.id=i.contact_id AND c.org_id=i.org_id LEFT JOIN auth.users u ON u.id=c.user_id WHERE i.id=$1 AND i.org_id=$2 AND c.id=$3`,[invitation,ORG_ID,contact])).rows;
    expect(accepted.length === 1 && accepted[0].valid === true).toBe(true);
    const summary = card.locator("summary");
    await page.reload();
    await expect(summary).toHaveText("✓ 設定完成・第一位租客已加入，清單先收起來 查看");
    await expect(card.locator("ol")).toBeHidden();
    await summary.click();
    await expect(card.locator("ol")).toBeVisible();
    await expect(marks).toHaveText(["✓", "✓", "✓", "✓"]);
    if (width === 390) await page.getByTestId("nav-toggle").click();
    await page.getByTestId(width === 390 ? "sign-out-drawer" : "sign-out").click(); await expect(page).toHaveURL(/\/login/);
    await signIn(page,ACCOUNTS.admin); await expect(card).toBeVisible();
    await expect(card.locator("ol")).toBeHidden();
    await summary.click(); await expect(marks).toHaveText(["✓", "✓", "✓", "✓"]);
    expect((await client.query(`SELECT 1 FROM audit_log WHERE org_id=$1 AND actor_user_id=$2 AND event_type='onboarding_setup_completed'`,[ORG_ID,USERS.admin])).rowCount).toBe(1);
    await page.screenshot({caret:"initial",path:info.outputPath("onboarding.png"),fullPage:true});
    await signIn(page,ACCOUNTS.manager); await expect(card).toBeVisible();
    await summary.click();
    await expect(labels).toHaveText(["建立單位", "邀請租客", "租客加入"]);
    await expect(marks).toHaveText(["✓", "✓", "✓"]);
    await signIn(page,ACCOUNTS.accountant); await expect(card).toHaveCount(0);
    expect(errors).toEqual([]);
  } catch (error) { primary = safeFailure("onboarding flow", error); }
  if (client && captured) try {
    await restore(client, control, orgs);
    await reset(page);
    await page.goto("/api/env?set=sandbox&next=/m");
    await page.goto("/api/env?set=live&next=/m");
  } catch (error) { restoration = safeFailure("demo restoration", error); }
  if (client) try { await client.end(); } catch { restoration ??= "connection cleanup"; }
  if (primary || restoration) throw new Error([primary, restoration].filter(Boolean).join("; "));
});
