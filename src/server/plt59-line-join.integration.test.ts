// Spec-Change: PLT-59 PR 3 — successful flagged card joins now require both explicit consents.
import "./legal-texts-test-loader";
import assert from "node:assert/strict";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { shownTerms } from "./shown-terms";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import { resetAndSeed } from "./seed";
import { ORG_ID, ORG2_ID, USERS } from "./ids";
import { DEMO_PASSWORD } from "./demo-password";
import { createSessionOn, provisionAcceptedLogin, SESSION_COOKIE } from "./auth";
import { TERMS_VERSION, PRIVACY_VERSION } from "./legal-versions";
import { lineHash } from "./line/login-token";
import { createLineHandlers, LINE_BROWSER_COOKIE, LINE_CSRF_COOKIE, LINE_JOIN_RECOVERY_COOKIE } from "./line/login-routes";
import { randomProof } from "./line/login-link";
import { createLiffBootstrap } from "./line/bootstrap";
import { makeT } from "../i18n";
import { lineJoinEnabledOn } from "./line/invite-join";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const origin = "https://app.condola.app", previousEnv = { ...process.env };
const originalFetch = globalThis.fetch;
// Ephemeral local signing material; no external provider, network or captured credentials.
const secret = randomBytes(32).toString("hex"), pepper = randomBytes(32).toString("hex");
const sub = `U${randomBytes(16).toString("hex")}`;
const handlers = createLineHandlers({ resolveSecret: async () => ({ secret, identityPepper: pepper, destination: "plt59-local" }) });
let db: Client, clone: Awaited<ReturnType<typeof cloneTestDatabase>>, channel: string, contact: string, lease: string, browser: string, csrf: string;
let seededFlag: { enabled: boolean; allowed_org_ids: string[] };
function jwt(subject = sub) {
 const now = Math.floor(Date.now() / 1000);
 const raw = [{ alg: "HS256", typ: "JWT" }, { iss: "https://access.line.me", aud: "plt59-local", sub: subject, iat: now - 1, exp: now + 300 }]
  .map(v => Buffer.from(JSON.stringify(v)).toString("base64url")).join(".");
 return `${raw}.${createHmac("sha256", secret).update(raw).digest("base64url")}`;
}
function req(path: string, body?: Record<string, unknown>) {
 return new Request(origin + path, { method: body ? "POST" : "GET", headers: { "Content-Type": "application/json", Origin: origin,
  Cookie: `${LINE_BROWSER_COOKIE}=${browser}; ${LINE_CSRF_COOKIE}=${csrf}` }, ...(body ? { body: JSON.stringify({ ...body, csrf }) } : {}) });
}
async function parsed(res: Response, status = 200) { assert.equal(res.status, status, await res.clone().text()); return res.json(); }
async function flag(on: boolean) {
 await db.query("UPDATE platform_settings SET value=$1 WHERE key='plt59_line_join'", [JSON.stringify({ enabled: on, allowed_org_ids: [ORG_ID], expires_at: "2099-12-31T00:00:00Z" })]);
 await db.query("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object('plt59_line_join',$2::boolean) WHERE id=$1", [ORG_ID, on]);
}
async function invite() {
 const token = randomProof(), id = randomUUID();
 const email = (await db.query("SELECT email FROM contacts WHERE id=$1", [contact])).rows[0].email;
 await db.query("UPDATE invitations SET status='revoked' WHERE contact_id=$1 AND status='pending'", [contact]);
 await db.query(`INSERT INTO invitations(id,org_id,kind,contact_id,lease_id,email,code_hash,status,expires_at,invited_by)
  VALUES($1,$2,'tenant',$3,$4,$5,$6,'pending',now()+interval '1 day',$7)`, [id, ORG_ID, contact, lease, email, lineHash(token), USERS.admin]);
 const response = await handlers.flows(req("/api/line/flows", { purpose: "invite", inviteToken: token }));
 const f = await parsed(response, 201);
 return { ...f, id, cookies: response.headers.get("set-cookie") ?? "" } as { flow: string; expiresAt: string; id: string; cookies: string };
}
async function accept(flow: string, fields: Record<string, unknown> = {}) {
 return handlers.accept(req("/api/line/invites/accept", { flow, idToken: jwt(), consentTextKey: "line.binding.v1", shownTerms: await shownTerms(), ...fields }));
}
async function wizard() {
 const email = `plt59-${randomUUID()}@example.test`;
 await db.query("BEGIN");
 let id: string | null;
 try { id = await provisionAcceptedLogin(db, { email, name: "PLT59", phone: null, password: null }); await db.query("COMMIT"); }
 catch (error) { await db.query("ROLLBACK"); throw error; }
 assert.ok(id);
 await db.query("UPDATE contacts SET user_id=$2,email=$3 WHERE id=$1", [contact, id, email]);
 return id;
}
async function page(flow: string) { const res = await createLiffBootstrap("tenant")(req(`/t/liff?flow=${flow}`)); assert.equal(res.status, 200); return res.text(); }
async function verify(flow: string) { await parsed(await handlers.session(req("/api/line/session", { flow, idToken: jwt() }))); }
async function pending(id: string) { assert.equal((await db.query("SELECT status FROM invitations WHERE id=$1", [id])).rows[0].status, "pending"); }

test.before(async () => {
 clone = await cloneTestDatabase(); db = new Client({ connectionString: process.env.DATABASE_URL }); await db.connect();
 // resetAndSeed preserves platform_settings; inspect the migration seed before any flag mutation.
 seededFlag = (await db.query("SELECT value FROM platform_settings WHERE key='plt59_line_join'")).rows[0]?.value;
 assert.deepEqual(seededFlag, { enabled: false, allowed_org_ids: [] });
 assert.equal(Object.hasOwn(seededFlag, "expires_at"), false);
 assert.equal(await lineJoinEnabledOn(db, ORG_ID), false);
 globalThis.fetch = async () => { throw new Error("PLT-59 external HTTP forbidden"); };
});
test.beforeEach(async () => {
 process.env.DEMO_MODE = "true"; process.env.ID_DOC_ENCRYPTION_KEY = randomBytes(32).toString("hex"); await resetAndSeed(); process.env.DEMO_MODE = "false";
 process.env.LINE_PLATFORM_ENABLED = "true"; browser = randomProof(); csrf = randomProof();
 for (const key of ["line_platform", "line_tenant_portal"]) {
  await db.query("UPDATE platform_settings SET value=$2 WHERE key=$1", [key, JSON.stringify({ enabled: true, allowed_org_ids: [ORG_ID] })]);
  await db.query("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object($2::text,true) WHERE id=$1", [ORG_ID, key]);
 }
 channel = (await db.query("SELECT id FROM line_channels WHERE mode='platform_default' AND is_active")).rows[0].id;
 await db.query("SELECT app.b033_liff_configure($1,'plt59-tenant','plt59-vendor','plt59-owner')", [channel]);
 await db.query("UPDATE line_channels SET login_channel_id='plt59-local',login_channel_secret_ref='PLT59_TEST_SECRET_REF' WHERE id=$1", [channel]);
 await db.query("SELECT app.b033_channel_verify($1)", [channel]);
 contact = (await db.query("SELECT id FROM contacts WHERE org_id=$1 AND user_id=$2", [ORG_ID, USERS.tenant])).rows[0].id;
 lease = (await db.query("SELECT lease_id FROM lease_parties WHERE org_id=$1 AND contact_id=$2 AND role='primary'", [ORG_ID, contact])).rows[0].lease_id;
 await db.query("DELETE FROM line_account_links WHERE contact_id=$1", [contact]);
 await flag(true);
});
test.after(async () => {
 globalThis.fetch = originalFetch; await db?.end(); await clone?.cleanup();
 for (const key of ["DEMO_MODE", "ID_DOC_ENCRYPTION_KEY", "LINE_PLATFORM_ENABLED"]) {
  if (previousEnv[key] === undefined) delete process.env[key]; else process.env[key] = previousEnv[key];
 }
});

test("PLT-59 AC0/AC7: seeded flag stays OFF without expiry even with enabled and org override ON", async () => {
 // beforeEach enabled the org override; the second case isolates missing expiry from the allowlist.
 for (const value of [{ ...seededFlag, enabled: true }, { ...seededFlag, enabled: true, allowed_org_ids: [ORG_ID] }]) {
  await db.query("UPDATE platform_settings SET value=$1 WHERE key='plt59_line_join'", [JSON.stringify(value)]);
  assert.equal(await lineJoinEnabledOn(db, ORG_ID), false);
 }
});

// The setting's own expires_at is the only end date: no date in the code may end joining earlier.
test("PLT-59 AC7: only the setting's expires_at ends joining, also after 2027-01-01", async t => {
 const set = (expires_at: string) => db.query("UPDATE platform_settings SET value=$1 WHERE key='plt59_line_join'",
  [JSON.stringify({ enabled: true, allowed_org_ids: [ORG_ID], expires_at })]);
 t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2027-01-15T00:00:00Z") });
 await set("2027-01-31T08:00:00Z");
 assert.equal(await lineJoinEnabledOn(db, ORG_ID), true, "before the setting's end");
 t.mock.timers.setTime(Date.parse("2027-01-31T08:00:00Z"));
 assert.equal(await lineJoinEnabledOn(db, ORG_ID), false, "at the setting's end");
});

test("PLT-59 AC0(a)/AC7: pinned new email provisions confirmed passwordless user, links contact and returns home notice", async () => {
 const email = `plt59-${randomUUID()}@example.test`;
 await db.query("UPDATE contacts SET user_id=NULL,email=$2 WHERE id=$1", [contact, email]);
 const f = await invite(); await verify(f.flow);
 const html = await page(f.flow); assert.match(html, /plt59-line-new/); assert.doesNotMatch(html, /name="password"|name="secondFactor"/);
 const response = await accept(f.flow, { portalConsent: "true" }); const result = await parsed(response);
 // Spec-Change: PLT-59 PR 3
 assert.equal(result.next, "/t");
 assert.match(response.headers.get("set-cookie") ?? "", /condola_line_joined=/);
 const row = (await db.query(`SELECT u.id,u.encrypted_password,u.email_confirmed_at FROM auth.users u JOIN contacts c ON c.user_id=u.id WHERE c.id=$1 AND u.email=$2`, [contact, email])).rows[0];
 assert.ok(row); assert.equal(row.encrypted_password, null); assert.ok(row.email_confirmed_at);
 assert.deepEqual((await db.query("SELECT source,terms_version,privacy_version FROM public.consents WHERE user_id=$1", [row.id])).rows,
  [{ source: "portal", terms_version: TERMS_VERSION, privacy_version: PRIVACY_VERSION }]);
 assert.deepEqual((await db.query("SELECT consent_text_key FROM line_account_links WHERE contact_id=$1", [contact])).rows,
  [{ consent_text_key: "line.binding.v1" }]);
 await assert.rejects(db.query("UPDATE public.consents SET terms_version='obsolete' WHERE user_id=$1", [row.id]), /append-only/);
 assert.equal((await db.query("SELECT accepted_by FROM invitations WHERE id=$1", [f.id])).rows[0].accepted_by, row.id);
});
test("PLT-59 PR3 existing credentialed account without portal consent retains PR2 email-code admission", async () => {
 const f = await invite(); await verify(f.flow);
 assert.match(await page(f.flow), /plt59-line-send/);
 const before = (await db.query("SELECT count(*)::int n FROM public.consents WHERE user_id=$1 AND source='portal'", [USERS.tenant])).rows[0].n;
 assert.deepEqual(await parsed(await accept(f.flow, { password: DEMO_PASSWORD }), 401), { error: "email_code_required" });
 await pending(f.id);
 assert.equal((await db.query("SELECT count(*)::int n FROM public.consents WHERE user_id=$1 AND source='portal'", [USERS.tenant])).rows[0].n, before);
});
test("PLT-59 AC0: collected-email invite with no pinned email stays EXISTING with flag ON", async () => {
 const email = `plt59-collected-${randomUUID()}@example.test`;
 await db.query("UPDATE contacts SET user_id=NULL,email=NULL WHERE id=$1", [contact]);
 const f = await invite(); await verify(f.flow);
 assert.equal((await db.query("SELECT email FROM invitations WHERE id=$1", [f.id])).rows[0].email, null);
 const html = await page(f.flow);
 assert.match(html, /"lineJoin":true/); assert.match(html, /"joinWithoutCredentials":false/);
 assert.match(html, /name="password"/); assert.doesNotMatch(html, /plt59-line-new/);
 // Even a supplied password cannot substitute for prior verification of a collected address.
 for (const fields of [{ email }, { email, password: DEMO_PASSWORD }]) {
  const response = await accept(f.flow, fields); assert.deepEqual(await parsed(response, 401), { error: "reauth_required" });
  assert.doesNotMatch(response.headers.get("set-cookie") ?? "", /condola_line_joined=|condola_session=/);
  await pending(f.id);
 }
 assert.equal((await db.query("SELECT user_id FROM contacts WHERE id=$1", [contact])).rows[0].user_id, null);
 assert.equal((await db.query("SELECT count(*)::int n FROM auth.users WHERE email=$1", [email])).rows[0].n, 0);
 assert.equal((await db.query("SELECT count(*)::int n FROM line_account_links WHERE contact_id=$1", [contact])).rows[0].n, 0);
});
test("PLT-59 PR3 collected address of existing account retains base refusal without portal consent", async () => {
 const email = (await db.query("SELECT email FROM auth.users WHERE id=$1", [USERS.tenant])).rows[0].email;
 await db.query("UPDATE contacts SET user_id=NULL,email=NULL WHERE id=$1", [contact]);
 const f = await invite(); await verify(f.flow);
 assert.match(await page(f.flow), /"joinWithoutCredentials":false/);
 assert.deepEqual(await parsed(await accept(f.flow, { email, password: DEMO_PASSWORD }), 401), { error: "email_code_required" });
 await pending(f.id);
 assert.equal((await db.query("SELECT count(*)::int n FROM public.consents WHERE user_id=$1 AND source='portal'", [USERS.tenant])).rows[0].n, 0);
});
// The wizard's minted login is internal only. Invitation email is copied from the contact.
async function mintedWizard(contactHasMintedEmail = false) {
 const user = await wizard(), email = `portal-${randomUUID()}@demo.condola.local`;
 const contactEmail = contactHasMintedEmail ? email : null;
 await db.query("UPDATE auth.users SET email=$2 WHERE id=$1", [user, email]);
 await db.query("UPDATE contacts SET email=$2 WHERE id=$1", [contact, contactEmail]);
 return { user, email, contactEmail };
}
async function unchangedMintedEmails(id: string, { user, email, contactEmail }: Awaited<ReturnType<typeof mintedWizard>>) {
 assert.deepEqual((await db.query("SELECT user_id,email FROM contacts WHERE id=$1", [contact])).rows[0], { user_id: user, email: contactEmail });
 assert.equal((await db.query("SELECT email FROM auth.users WHERE id=$1", [user])).rows[0].email, email);
 assert.equal((await db.query("SELECT email FROM invitations WHERE id=$1", [id])).rows[0].email, contactEmail);
 assert.equal((await db.query("SELECT count(*)::int n FROM app.plt59_email_codes WHERE invitation_id=$1", [id])).rows[0].n, 0);
}
async function mintedUnbound(id: string, fixture: Awaited<ReturnType<typeof mintedWizard>>) {
 await pending(id); await unchangedMintedEmails(id, fixture);
 assert.equal((await db.query("SELECT count(*)::int n FROM line_account_links WHERE contact_id=$1", [contact])).rows[0].n, 0);
}
for (const scenario of ["no-email", "minted-email", "minted-email with ignored credentials"] as const) test(`PLT-59 AC0/AC8: ${scenario} wizard tenant joins with LINE`, async () => {
 const fixture = await mintedWizard(scenario !== "no-email");
 const f = await invite(); await verify(f.flow);
 // Spec-Change: CoS 12/06 ruling — a pristine wizard auto-user with a minted email joins with LINE (PLT-59 AC0/AC8 amended: fail-closed applies to an existing account)
 const html = await page(f.flow);
 assert.match(html, /"joinWithoutCredentials":true/); assert.match(html, /plt59-line-new/);
 assert.doesNotMatch(html, /name="password"|plt59-send|"emailCode":/);
 await parsed(await accept(f.flow, { emailAction: "send" }), 404);
 // Both email variants join without credentials; submitted email/password are ignored on the minted branch.
 const response = await accept(f.flow, { portalConsent: "true", ...(scenario === "minted-email with ignored credentials" ? { email: "ignored@example.test", password: DEMO_PASSWORD } : {}) });
 const result = await parsed(response);
 assert.ok(result.linkId);
 assert.match(response.headers.get("set-cookie") ?? "", /condola_line_joined=/);
 assert.match(response.headers.get("set-cookie") ?? "", /condola_session=/);
 assert.deepEqual((await db.query("SELECT id,status FROM line_account_links WHERE contact_id=$1", [contact])).rows, [{ id: result.linkId, status: "linked" }]);
 assert.deepEqual((await db.query("SELECT status,accepted_by FROM invitations WHERE id=$1", [f.id])).rows[0], { status: "accepted", accepted_by: fixture.user });
 await unchangedMintedEmails(f.id, fixture);
});
async function joinedForRelogin(user: string) {
 const f = await invite(); await verify(f.flow);
 assert.match(await page(f.flow), /"joinWithoutCredentials":true/);
 const response = await accept(f.flow, { portalConsent: "true" });
 assert.ok((await parsed(response)).linkId);
 const token = /condola_session=([^;,]+)/.exec(response.headers.get("set-cookie") ?? "")?.[1];
 assert.ok(token);
 assert.equal((await db.query("SELECT accepted_by FROM invitations WHERE id=$1", [f.id])).rows[0].accepted_by, user);
 // Spec-Change: PLT-59 PR 3 — no separate portal acceptance.
 assert.equal((await db.query("SELECT count(*)::int n FROM public.consents WHERE user_id=$1 AND source='portal'", [user])).rows[0].n, 1);
 await db.query("UPDATE auth_sessions SET revoked_at=now() WHERE user_id=$1", [user]);
 browser = randomProof(); csrf = randomProof();
 const login = await parsed(await handlers.flows(req("/api/line/flows", { purpose: "login", orgId: ORG_ID, persona: "tenant" })), 201);
 return { id: f.id, flow: login.flow as string, token };
}
async function noReturningSession(response: Response, user: string) {
 assert.doesNotMatch(response.headers.get("set-cookie") ?? "", /condola_session=/);
 assert.equal((await db.query("SELECT count(*)::int n FROM auth_sessions WHERE user_id=$1 AND revoked_at IS NULL", [user])).rows[0].n, 0);
}
for (const unconfirmed of [false, true]) test(`PLT-59: no-email tenant signs in again with the same LINE identity${unconfirmed ? " (NULL email_confirmed_at)" : ""}`, async () => {
 const fixture = await mintedWizard(), { user, email } = fixture;
 if (unconfirmed) await db.query("UPDATE auth.users SET email_confirmed_at=NULL WHERE id=$1", [user]);
 const login = await joinedForRelogin(user);
 const response = await handlers.session(req("/api/line/session", { flow: login.flow, idToken: jwt() }));
 // Spec-Change: PLT-59 PR 3 — card consent also covers later re-entry.
 assert.equal((await parsed(response)).next, "/t");
 const token = /condola_session=([^;,]+)/.exec(response.headers.get("set-cookie") ?? "")?.[1];
 assert.ok(token); assert.notEqual(token, login.token);
 assert.equal((await db.query("SELECT user_id FROM auth_sessions WHERE token_hash=$1 AND revoked_at IS NULL", [lineHash(token)])).rows[0].user_id, user);
 const account = (await db.query("SELECT email,encrypted_password,email_confirmed_at FROM auth.users WHERE id=$1", [user])).rows[0];
 assert.equal(account.email, email); assert.match(account.email, /^portal-[0-9a-f-]+@demo\.condola\.local$/);
 assert.equal(account.encrypted_password, null);
 if (unconfirmed) assert.equal(account.email_confirmed_at, null);
 await unchangedMintedEmails(login.id, fixture);
});
test("PLT-59: different LINE identity cannot sign in as the no-email tenant", async () => {
 const { user } = await mintedWizard(), login = await joinedForRelogin(user);
 const response = await handlers.session(req("/api/line/session", { flow: login.flow, idToken: jwt(`U${randomBytes(16).toString("hex")}`) }));
 assert.deepEqual(await parsed(response), { action: "account_required" });
 await noReturningSession(response, user);
});
// CoS 12/06 guard 1: "linked" means linked now. After an org unlink (the contact link) or a global unlink (the
// identity), the same LINE subject gets no session; guard 2: an unlinked subject never resolves to the minted
// account by any email or contact lookup (it ends at account_required).
for (const unlink of ["org unlink", "global unlink"] as const) test(`PLT-59: no-email tenant gets no LINE session after ${unlink}`, async () => {
 const fixture = await mintedWizard(), { user } = fixture, login = await joinedForRelogin(user);
 const link = (await db.query("SELECT id,login_identity_id FROM line_account_links WHERE contact_id=$1 AND status='linked'", [contact])).rows[0];
 assert.ok(link);
 if (unlink === "org unlink") await db.query("UPDATE line_account_links SET status='unlinked',unlinked_at=now(),notification_opt_in=false WHERE id=$1", [link.id]);
 else await db.query("UPDATE app.b033_line_identities SET status='unlinked',unlinked_at=now() WHERE id=$1", [link.login_identity_id]);
 const response = await handlers.session(req("/api/line/session", { flow: login.flow, idToken: jwt() }));
 assert.deepEqual(await parsed(response), { action: "account_required" });
 await noReturningSession(response, user);
 await unchangedMintedEmails(login.id, fixture);
});
test("PLT-59: no-email tenant's LINE link does not sign them in to another org", async () => {
 const fixture = await mintedWizard(), { user } = fixture;
 await joinedForRelogin(user);
 // Enable LINE for org 2 too, so the refusal comes from the org-scoped link, not a closed flow.
 for (const key of ["line_platform", "line_tenant_portal"]) {
  await db.query("UPDATE platform_settings SET value=$2 WHERE key=$1", [key, JSON.stringify({ enabled: true, allowed_org_ids: [ORG_ID, ORG2_ID] })]);
  await db.query("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object($2::text,true) WHERE id=$1", [ORG2_ID, key]);
 }
 const other = await parsed(await handlers.flows(req("/api/line/flows", { purpose: "login", orgId: ORG2_ID, persona: "tenant" })), 201);
 const response = await handlers.session(req("/api/line/session", { flow: other.flow, idToken: jwt() }));
 assert.deepEqual(await parsed(response), { action: "account_required" });
 await noReturningSession(response, user);
});
for (const guard of ["personal MFA", "org-required MFA", "lockout"] as const) test(`PLT-59: no-email tenant LINE sign-in still enforces ${guard}`, async () => {
 const { user, email } = await mintedWizard(), login = await joinedForRelogin(user);
 if (guard === "personal MFA") await db.query("INSERT INTO user_mfa(user_id,enabled,totp_secret) VALUES($1,true,$2)", [user, "JBSWY3DPEHPK3PXP"]);
 if (guard === "org-required MFA") {
  await db.query("INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,'maintenance','active')", [ORG2_ID, user]);
  await db.query("UPDATE organizations SET settings=settings||'{\"require_2fa\":true}' WHERE id=$1", [ORG2_ID]);
 }
 if (guard === "lockout") await db.query("INSERT INTO auth_login_attempts(email,failed_count,locked_until) VALUES($1,5,now()+interval '10 minutes')", [email]);
 const response = await handlers.session(req("/api/line/session", { flow: login.flow, idToken: jwt() }));
 assert.deepEqual(await parsed(response, 401), { error: "reauth_required" });
 await noReturningSession(response, user);
});
test("PLT-59: linked LINE sign-in still refuses a real unconfirmed email", async () => {
 const user = await wizard(), login = await joinedForRelogin(user);
 await db.query("UPDATE auth.users SET email_confirmed_at=NULL WHERE id=$1", [user]);
 const response = await handlers.session(req("/api/line/session", { flow: login.flow, idToken: jwt() }));
 assert.deepEqual(await parsed(response, 401), { error: "reauth_required" });
 await noReturningSession(response, user);
});
for (const guard of ["signed in", "auth identity", "staff active", "staff invited", "staff removed", "other contact", "password", "MFA row", "unlinked LINE identity"] as const) test(`PLT-59 AC8: minted wizard with ${guard} refuses to company`, async () => {
 const fixture = await mintedWizard(), { user } = fixture;
 if (guard === "staff invited" || guard === "staff removed") await db.query("INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,'maintenance',$3)", [ORG2_ID, user, guard.slice(6)]);
 if (guard === "unlinked LINE identity") await db.query(`INSERT INTO app.b033_line_identities(line_channel_id,provider_user_hash,user_id,persona,status,unlinked_at)
  VALUES($1,$2,$3,'tenant','unlinked',now())`, [channel, lineHash(randomProof()), user]);
 if (guard === "signed in") await db.query("UPDATE auth.users SET last_sign_in_at=now() WHERE id=$1", [user]);
 if (guard === "auth identity") await db.query(`INSERT INTO auth.identities(id,user_id,provider_id,provider,identity_data) VALUES($1,$2,$3,'google',$4::jsonb)`, [randomUUID(), user, randomUUID(), JSON.stringify({ sub: randomUUID() })]);
 if (guard === "staff active") await db.query("INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,'maintenance','active')", [ORG2_ID, user]);
 if (guard === "other contact") await db.query("INSERT INTO contacts(org_id,user_id,display_name,is_tenant) VALUES($1,$2,'PLT59 other',true)", [ORG2_ID, user]);
 if (guard === "password") await db.query("UPDATE auth.users SET encrypted_password=crypt($2,gen_salt('bf')) WHERE id=$1", [user, DEMO_PASSWORD]);
 if (guard === "MFA row") await db.query("INSERT INTO user_mfa(user_id,enabled) VALUES($1,false)", [user]);
 const f = await invite(); await verify(f.flow);
 const html = await page(f.flow);
 assert.match(html, /"joinContactCompany":true/); assert.doesNotMatch(html, /plt59-line-new|name="password"|plt59-send/);
 const response = await accept(f.flow);
 assert.equal((await parsed(response, 409)).error, "contact_company");
 assert.doesNotMatch(response.headers.get("set-cookie") ?? "", /condola_line_joined=|condola_session=/);
 await mintedUnbound(f.id, fixture);
});
test("PLT-59 AC8: minted invitation email without the contact's wizard auto-user refuses to company", async () => {
 const email = `portal-${randomUUID()}@demo.condola.local`;
 await db.query("UPDATE contacts SET user_id=NULL,email=$2 WHERE id=$1", [contact, email]);
 const f = await invite(); await verify(f.flow);
 const html = await page(f.flow);
 assert.match(html, /"joinContactCompany":true/); assert.doesNotMatch(html, /name="password"|plt59-line-new|plt59-send/);
 assert.equal((await parsed(await accept(f.flow), 409)).error, "contact_company");
 await pending(f.id);
 assert.deepEqual((await db.query("SELECT user_id,email FROM contacts WHERE id=$1", [contact])).rows[0], { user_id: null, email });
 assert.equal((await db.query("SELECT email FROM invitations WHERE id=$1", [f.id])).rows[0].email, email);
 assert.equal((await db.query("SELECT count(*)::int n FROM auth.users WHERE email=$1", [email])).rows[0].n, 0);
 assert.equal((await db.query("SELECT count(*)::int n FROM line_account_links WHERE contact_id=$1", [contact])).rows[0].n, 0);
});
test("PLT-59 AC0: minted wizard invite reads nothing before LINE verification", async () => {
 const fixture = await mintedWizard(), f = await invite();
 const html = await page(f.flow);
 assert.doesNotMatch(html, /joinWithoutCredentials|joinContactCompany|plt59-line-new/);
 const response = await handlers.accept(req("/api/line/invites/accept", { flow: f.flow, consentTextKey: "line.binding.v1" }));
 assert.equal((await parsed(response, 401)).error, "invalid_line_token");
 await mintedUnbound(f.id, fixture);
});
test("PLT-59: a stray emailCode on accept still joins the no-email wizard tenant via LINE, with no code row", async () => {
 const fixture = await mintedWizard(), f = await invite(); await verify(f.flow);
 assert.ok((await parsed(await accept(f.flow, { emailCode: "123456", portalConsent: "true" }))).linkId);
 assert.equal((await db.query("SELECT count(*)::int n FROM app.plt59_email_codes WHERE invitation_id=$1", [f.id])).rows[0].n, 0);
 await unchangedMintedEmails(f.id, fixture);
});
test("PLT-59 AC8: minted contact email without a wizard user refuses send and a typed email to company", async () => {
 const email = `portal-${randomUUID()}@demo.condola.local`;
 await db.query("UPDATE contacts SET user_id=NULL,email=$2 WHERE id=$1", [contact, email]);
 const f = await invite(); await verify(f.flow);
 assert.equal((await parsed(await accept(f.flow, { email: "different@example.test" }), 409)).error, "contact_company");
 assert.equal((await parsed(await accept(f.flow, { emailAction: "send" }), 409)).error, "contact_company");
 await pending(f.id);
 assert.equal((await db.query("SELECT count(*)::int n FROM auth.users WHERE email IN ($1,'different@example.test')", [email])).rows[0].n, 0);
});
test("PLT-59 AC8: minted wizard eligibility is rechecked on accept after a NEW preview", async () => {
 const fixture = await mintedWizard(), f = await invite(); await verify(f.flow);
 assert.match(await page(f.flow), /"joinWithoutCredentials":true/);
 await db.query("INSERT INTO user_mfa(user_id,enabled) VALUES($1,false)", [fixture.user]);
 assert.equal((await parsed(await accept(f.flow), 409)).error, "contact_company");
 await mintedUnbound(f.id, fixture);
});
test("PLT-59 OFF: no-email wizard stays account_mismatch", async () => {
 const fixture = await mintedWizard(); await flag(false);
 const f = await invite(); await verify(f.flow);
 assert.doesNotMatch(await page(f.flow), /"lineJoin":true|joinWithoutCredentials|joinContactCompany/);
 assert.deepEqual(await parsed(await accept(f.flow), 409), { error: "account_mismatch" });
 await mintedUnbound(f.id, fixture);
});
test("PLT-59 AC8: no-email wizard cannot join with a different active session", async () => {
 const fixture = await mintedWizard(), f = await invite(); await verify(f.flow);
 const token = await createSessionOn(db, USERS.owner, false, { ua: null, ip: null });
 const request = req("/api/line/invites/accept", { flow: f.flow, idToken: jwt(), consentTextKey: "line.binding.v1" });
 request.headers.set("Cookie", request.headers.get("Cookie") + `; ${SESSION_COOKIE}=${token}`);
 const response = await handlers.accept(request);
 assert.deepEqual(await parsed(response, 409), { error: "account_mismatch" });
 assert.doesNotMatch(response.headers.get("set-cookie") ?? "", /condola_line_joined=|condola_session=/);
 await mintedUnbound(f.id, fixture);
});
for (const empty of [null, ""]) test(`PLT-59 AC0(b): wizard user with ${empty === null ? "NULL" : "empty"} password binds without credentials`, async () => {
 const user = await wizard(); await db.query("UPDATE auth.users SET encrypted_password=$2,last_sign_in_at=NULL WHERE id=$1", [user, empty]);
 const f = await invite(); await parsed(await accept(f.flow, { portalConsent: "true" }));
 assert.equal((await db.query("SELECT user_id FROM contacts WHERE id=$1", [contact])).rows[0].user_id, user);
});
for (const guard of ["staff active", "staff invited", "staff removed", "staff LINE binding", "owner contact", "other tenant", "vendor account", "LINE identity", "unlinked LINE identity", "auth identity", "MFA row", "password", "signed in", "unclaimed account"] as const) test(`PLT-59 AC0 CoS guard: ${guard} is EXISTING and cannot bind passwordless`, async () => {
 const user = await wizard();
 if (guard === "staff active" || guard === "staff invited" || guard === "staff removed") await db.query("INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,'maintenance',$3)", [ORG2_ID, user, guard.slice(6)]);
 if (guard === "staff LINE binding") {
  const member = (await db.query("INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,'maintenance','active') RETURNING id", [ORG2_ID, user])).rows[0].id;
  const owner = (await db.query(`INSERT INTO app.line_identity_owners(provider_namespace,provider_user_hash,hash_version,principal_snapshot,live_user_id)
   VALUES('line',$1,'v1',$2,$2) RETURNING id`, [lineHash(randomProof()), user])).rows[0].id;
  await db.query("INSERT INTO app.staff_line_bindings(org_id,member_id,user_id,owner_id) VALUES($1,$2,$3,$4)", [ORG2_ID, member, user, owner]);
 }
 if (guard === "owner contact" || guard === "other tenant") await db.query(`INSERT INTO contacts(org_id,user_id,display_name,is_owner,is_tenant) VALUES($1,$2,'PLT59 other',$3,$4)`, [ORG2_ID, user, guard === "owner contact", guard === "other tenant"]);
 if (guard === "vendor account") {
  // Vendor authority lives in b026; NULL contact.user_id isolates it from the other-contact guard.
  const vendorContact = (await db.query("INSERT INTO contacts(org_id,display_name,is_vendor) VALUES($1,'PLT59 vendor',true) RETURNING id", [ORG2_ID])).rows[0].id;
  const vendorInvite = (await db.query(`INSERT INTO app.b026_vendor_account_invites(org_id,contact_id,user_id,token_hash,created_by,expires_at,claimed_at)
   VALUES($1,$2,$3,$4,$5,now()+interval '1 day',now()) RETURNING id`, [ORG2_ID, vendorContact, user, lineHash(randomProof()), USERS.coastAdmin])).rows[0].id;
  await db.query("INSERT INTO app.b026_vendor_accounts(org_id,contact_id,user_id,invite_id) VALUES($1,$2,$3,$4)", [ORG2_ID, vendorContact, user, vendorInvite]);
 }
 if (guard === "LINE identity") await db.query(`INSERT INTO app.b033_line_identities(line_channel_id,provider_user_hash,user_id,persona) VALUES($1,$2,$3,'tenant')`, [channel, lineHash(randomProof()), user]);
 if (guard === "unlinked LINE identity") await db.query(`INSERT INTO app.b033_line_identities(line_channel_id,provider_user_hash,user_id,persona,status,unlinked_at)
  VALUES($1,$2,$3,'tenant','unlinked',now())`, [channel, lineHash(randomProof()), user]);
 if (guard === "auth identity") await db.query(`INSERT INTO auth.identities(id,user_id,provider_id,provider,identity_data) VALUES($1,$2,$3,'google',$4::jsonb)`, [randomUUID(), user, randomUUID(), JSON.stringify({ sub: randomUUID() })]);
 if (guard === "MFA row") await db.query("INSERT INTO user_mfa(user_id,enabled) VALUES($1,false)", [user]);
 if (guard === "password") await db.query("UPDATE auth.users SET encrypted_password=crypt($2,gen_salt('bf')) WHERE id=$1", [user, DEMO_PASSWORD]);
 if (guard === "signed in") await db.query("UPDATE auth.users SET last_sign_in_at=now() WHERE id=$1", [user]);
 if (guard === "unclaimed account") await db.query("UPDATE contacts SET user_id=NULL WHERE id=$1", [contact]);
 // Spec-Change: docs/plt59/PR2-design.md; every excluded principal now needs email proof, never a password.
 const f = await invite(); await verify(f.flow); assert.match(await page(f.flow), /plt59-line-send/); assert.doesNotMatch(await page(f.flow), /name="password"/);
 await parsed(await accept(f.flow), 401); await pending(f.id);
 assert.equal((await db.query("SELECT count(*)::int n FROM line_account_links WHERE contact_id=$1", [contact])).rows[0].n, 0);
});
test("PLT-59 AC8: same verified live LINE joins an activated account with no password", async () => {
 // PR 1 legacy binding is setup only; assertions exercise flag-ON same_LINE/history behavior.
 await flag(false); const first = await invite(); await parsed(await accept(first.flow, { password: DEMO_PASSWORD })); await flag(true);
 const second = await invite(); await verify(second.flow); assert.match(await page(second.flow), /plt59-line-new/);
 await parsed(await accept(second.flow, { portalConsent: "true" }));
});
test("PLT-59 forwarded invite: different LINE cannot attach to activated account without credentials", async () => {
 const f = await invite(); await parsed(await accept(f.flow, { idToken: jwt(`U${randomBytes(16).toString("hex")}`) }), 401); await pending(f.id);
});
test("PLT-59 AC0: no branch/2FA signal before LINE verification, including invalid token", async () => {
 const f = await invite(), before = await page(f.flow);
 await wizard(); assert.equal(await page(f.flow), before);
 assert.doesNotMatch(before, /joinWithoutCredentials|joinIdentity|plt59-line-new/);
 await parsed(await handlers.session(req("/api/line/session", { flow: f.flow, idToken: "invalid" })), 401);
 assert.equal(await page(f.flow), before);
 await verify(f.flow); assert.match(await page(f.flow), /plt59-line-new/);
});
test("PLT-59 acceptance rechecks guard after a NEW preview; consent and cross-org hints fail closed", async () => {
 const user = await wizard(), f = await invite(); await verify(f.flow); assert.match(await page(f.flow), /plt59-line-new/);
 await parsed(await accept(f.flow, { consentTextKey: undefined, portalConsent: "true" }), 403);
 await parsed(await accept(f.flow, { portalConsent: undefined }), 403);
 await pending(f.id);
 assert.equal((await db.query("SELECT count(*)::int n FROM public.consents WHERE user_id=$1", [user])).rows[0].n, 0);
 await parsed(await accept(f.flow, { orgId: ORG2_ID, portalConsent: "true" }), 404);
 await db.query("INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,'maintenance','invited')", [ORG2_ID, user]);
 await parsed(await accept(f.flow), 401); await pending(f.id);
});
test("PLT-59 OFF: new account still requires password, legacy page and five minute flow", async () => {
 await flag(false); await db.query("UPDATE contacts SET user_id=NULL,email=$2 WHERE id=$1", [contact, `plt59-${randomUUID()}@example.test`]);
 const f = await invite(); assert.ok(Date.parse(f.expiresAt) - Date.now() <= 300000); assert.equal(f.cookies, "");
 await verify(f.flow); const html = await page(f.flow); assert.match(html, /name="password"/); assert.doesNotMatch(html, /lineJoin|plt59-line-new/);
 await parsed(await accept(f.flow), 401);
 // Spec-Change: PLT-59 PR 3 — OFF accepts exactly the legacy input; no card legal consent is written.
 await parsed(await accept(f.flow, { password: DEMO_PASSWORD }));
 const user = (await db.query("SELECT user_id FROM contacts WHERE id=$1", [contact])).rows[0].user_id;
 assert.equal((await db.query("SELECT count(*)::int n FROM public.consents WHERE user_id=$1", [user])).rows[0].n, 0);
});
test("PLT-59 invite TTL and proof cookies are 15 minutes; ordinary login remains five", async () => {
 const f = await invite(), ttl = Date.parse(f.expiresAt) - Date.now(); assert.ok(ttl > 890000 && ttl <= 900000); assert.match(f.cookies, /Max-Age=900/i);
 const loginResponse = await handlers.flows(req("/api/line/flows", { purpose: "login", orgId: ORG_ID, persona: "tenant" }));
 assert.ok(!(loginResponse.headers.get("set-cookie") ?? "").includes(LINE_JOIN_RECOVERY_COOKIE));
 const login = await parsed(loginResponse, 201);
 assert.ok(Date.parse(login.expiresAt) - Date.now() <= 300000);
 const loginStart = await handlers.start(req(`/api/line/login/start?flow=${login.flow}`));
 assert.equal(loginStart.status, 302); assert.ok(!(loginStart.headers.get("set-cookie") ?? "").includes(LINE_JOIN_RECOVERY_COOKIE));
 const started = await handlers.start(req(`/api/line/login/start?flow=${f.flow}`)); assert.equal(started.status, 302); assert.match(started.headers.get("set-cookie") ?? "", /Max-Age=900/i);
 assert.ok((started.headers.get("set-cookie") ?? "").includes(LINE_JOIN_RECOVERY_COOKIE));
});

test("PLT-59 AC8 fail closed: same LINE with MFA requires email proof and the account factor", async () => {
 // PR 1 legacy binding is setup only; assertions exercise flag-ON same_LINE/history behavior.
 await flag(false); const first = await invite(); await parsed(await accept(first.flow, { password: DEMO_PASSWORD })); await flag(true);
 await db.query("INSERT INTO user_mfa(user_id,enabled) VALUES($1,true) ON CONFLICT(user_id) DO UPDATE SET enabled=true", [USERS.tenant]);
 const second = await invite(); await verify(second.flow); assert.match(await page(second.flow), /"requiresTotp":true/); assert.match(await page(second.flow), /plt59-line-send/); assert.doesNotMatch(await page(second.flow), /name="password"/);
 await parsed(await accept(second.flow), 401); await pending(second.id);
});

test("PLT-59 AC8 fail closed: same LINE with org-required 2FA stays EXISTING", async () => {
 // PR 1 legacy binding is setup only; assertions exercise flag-ON same_LINE/history behavior.
 await flag(false); const first = await invite(); await parsed(await accept(first.flow, { password: DEMO_PASSWORD })); await flag(true);
 // Isolate the organization requirement from user_mfa.enabled, including a different org.
 await db.query("DELETE FROM user_mfa WHERE user_id=$1", [USERS.tenant]);
 await db.query("INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,'maintenance','active')", [ORG2_ID, USERS.tenant]);
 await db.query("UPDATE organizations SET settings=settings||'{\"require_2fa\":true}'::jsonb WHERE id=$1", [ORG2_ID]);
 const second = await invite(); await verify(second.flow);
 const html = await page(second.flow);
 assert.match(html, /"joinWithoutCredentials":false/); assert.match(html, /plt59-line-send/); assert.doesNotMatch(html, /name="password"/);
 assert.match(html, /"requiresTotp":true/); assert.doesNotMatch(html, /plt59-line-new/);
 await parsed(await accept(second.flow), 401);
 await parsed(await accept(second.flow, { password: DEMO_PASSWORD }), 401); await pending(second.id);
});

for (const history of ["unlinked identity", "revoked identity", "unlinked contact link"] as const) test(`PLT-59 AC8 fail closed: same LINE with ${history} stays EXISTING`, async () => {
 // PR 1 legacy binding is setup only; assertions exercise flag-ON same_LINE/history behavior.
 await flag(false); const first = await invite(); await parsed(await accept(first.flow, { password: DEMO_PASSWORD })); await flag(true);
 const link = (await db.query("SELECT id,login_identity_id FROM line_account_links WHERE contact_id=$1 AND status='linked'", [contact])).rows[0];
 assert.ok(link);
 if (history === "unlinked contact link") {
  await db.query("UPDATE line_account_links SET status='unlinked',unlinked_at=now(),notification_opt_in=false WHERE id=$1", [link.id]);
 } else {
  // Keep the contact link live to isolate the identity's status from the link-status check.
  await db.query("UPDATE app.b033_line_identities SET status=$2,unlinked_at=now() WHERE id=$1", [link.login_identity_id, history === "unlinked identity" ? "unlinked" : "revoked"]);
 }
 const historyRows = () => db.query(`SELECT i.status AS identity_status,i.unlinked_at AS identity_unlinked_at,l.status AS link_status,l.unlinked_at AS link_unlinked_at
  FROM app.b033_line_identities i JOIN line_account_links l ON l.login_identity_id=i.id WHERE l.id=$1`, [link.id]);
 const before = (await historyRows()).rows;
 const second = await invite(); await verify(second.flow);
 const html = await page(second.flow);
 assert.match(html, /"joinWithoutCredentials":false/); assert.match(html, /plt59-line-send/); assert.doesNotMatch(html, /name="password"/); assert.doesNotMatch(html, /plt59-line-new/);
 await parsed(await accept(second.flow), 401); await pending(second.id);
 assert.deepEqual((await historyRows()).rows, before, "rejected passwordless acceptance cannot reactivate history");
});

test("PLT-59 anonymous visitor cannot verify/classify/accept a flow without its browser proof", async () => {
 await wizard(); const f = await invite();
 const response = await handlers.session(new Request(origin + "/api/line/session", { method: "POST", headers: { "Content-Type": "application/json", Origin: origin }, body: JSON.stringify({ flow: f.flow, csrf, idToken: jwt() }) }));
 await parsed(response, 403); await pending(f.id);
 assert.equal((await db.query("SELECT verified_hash FROM app.b033_line_flows WHERE flow_hash=$1", [lineHash(f.flow)])).rows[0].verified_hash, null);
});

for (const status of ["invited", "removed"] as const) test(`PLT-59 same-LINE branch uses only active 2FA memberships (${status})`, async () => {
 await flag(false); const first = await invite(); await parsed(await accept(first.flow, { password: DEMO_PASSWORD })); await flag(true);
 await db.query("DELETE FROM user_mfa WHERE user_id=$1", [USERS.tenant]);
 await db.query("INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,'maintenance',$3)", [ORG2_ID, USERS.tenant, status]);
 await db.query("UPDATE organizations SET settings=settings||'{\"require_2fa\":true}'::jsonb WHERE id=$1", [ORG2_ID]);
 const second = await invite(); await verify(second.flow);
 const html = await page(second.flow);
 assert.match(html, /"joinWithoutCredentials":true/);
 assert.doesNotMatch(html, /"requiresTotp":true|plt59-line-send/);
 await parsed(await accept(second.flow, { portalConsent: "true" }));
});

// Spec-Change: 1124b #319 LINE parity
for (const state of ["revoked", "accepted", "expired", "missing"] as const) test(`PLT-59 #319 legacy LIFF ${state} invitation has no org context`, async () => {
 const company = "PLT59-Private-Property-Company";
 const originalName = (await db.query("SELECT name FROM organizations WHERE id=$1", [ORG_ID])).rows[0].name;
 try {
  await db.query("UPDATE organizations SET name=$2 WHERE id=$1", [ORG_ID, company]);
  const f = await invite();
  if (state === "expired") await db.query("UPDATE invitations SET expires_at=now()-interval '1 minute' WHERE id=$1", [f.id]);
  // The flow's FK prevents deleting its invitation. Rotate the stored hash so inviteOn finds no matching row.
  else if (state === "missing") await db.query("UPDATE invitations SET code_hash=$2 WHERE id=$1", [f.id, lineHash(randomProof())]);
  else await db.query("UPDATE invitations SET status=$2 WHERE id=$1", [f.id, state]);
  const response = await createLiffBootstrap("tenant")(req(`/t/liff?flow=${f.flow}`));
  assert.equal(response.status, 200);
  const html = await response.text();
  const payload = /<script type="application\/json" id="line-bootstrap">([^<]+)<\/script>/.exec(html);
  assert.ok(payload);
  const config = JSON.parse(payload[1]);
  assert.equal(config.joinDead, true);
  for (const key of ["company", "orgId", "vendorMatch", "brandV3", "brandV2"]) assert.equal(Object.hasOwn(config, key), false, key);
  assert.equal(html.includes(company), false);
  assert.equal(html.includes(ORG_ID), false);
  function assertNoContext(value: string, where: string) {
   assert.equal(value.includes(company), false, where + ": company");
   assert.equal(value.includes(ORG_ID), false, where + ": org id");
  }
  response.headers.forEach((value, key) => assertNoContext(value, "header " + key));
  for (const cookie of response.headers.getSetCookie()) assertNoContext(cookie, "Set-Cookie");
  assert.ok(html.includes(makeT("zh-TW")("i_portal_invite_invalid")));
  assert.doesNotMatch(html, /<button\b/);
  const foreign = new Request(origin + `/t/liff?flow=${f.flow}`, { headers: { Cookie: `${LINE_BROWSER_COOKIE}=${randomProof()}; ${LINE_CSRF_COOKIE}=${csrf}` } });
  assert.equal((await createLiffBootstrap("tenant")(foreign)).status, 404);
 } finally {
  await db.query("UPDATE organizations SET name=$2 WHERE id=$1", [ORG_ID, originalName]);
 }
});
