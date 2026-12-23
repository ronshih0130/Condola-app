// One's own account on a database, through the real actions: password, two-step sign-in, signed-in devices, the page.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { mock } from "node:test";
import nextHeaders from "next/headers";
import { Client } from "pg";
import { POST as signOutRoute } from "@/app/api/auth/sign-out/route";
import { cookieName } from "@/lib/cookie-names";
import { AccountSection } from "@/components/v3/m/settings/account-page";
import { AccountError } from "@/components/v3/m/settings/account";
import { beginMfa, CHALLENGE_COOKIE, completeSecondFactor, listSessions, mfaStatus, peekChallenge, resetPassword, SESSION_COOKIE, signIn as signInByEmail, verifyPassword } from "./auth";
import { actionBeginMfa, actionChangePassword, actionConfirmMfa, actionDisableMfa, actionRequireMfa, actionReset, actionRevokeOthers, actionRevokeSession, actionSecondFactor, actionSignIn, actionSignOut } from "./auth-actions";
import { accountRead } from "./b073-account";
import { governCustomRole, guardEffectiveSession } from "./b017-custom-role-governance";
import { buildStoredConsent } from "./consent";
import { DEMO_PASSWORD } from "./demo-password";
import { ORG_ID, USERS } from "./ids";
import type { PermKey } from "./perms";
import { resetAndSeed } from "./seed";
import { getSession, readSession, sessionTokenHash } from "./session";
import { actionSaveStaffDisplayName } from "./staff-profile-actions";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import { randomBase32, totpCode } from "./totp";
import type { Session } from "./types";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const saved = { ...process.env };
let clone: Awaited<ReturnType<typeof cloneTestDatabase>>, db: Client;
let path = "/m/account";
const jar = new Map<string, string>();
mock.method(nextHeaders, "cookies", async () => ({
  get: (name: string) => jar.has(name) ? { name, value: jar.get(name)! } : undefined,
  getAll: () => [...jar].map(([name, value]) => ({ name, value })),
  set: (name: string, value: string) => { if (value) jar.set(name, value); else jar.delete(name); },
  delete: (name: string) => { jar.delete(name); },
}));
mock.method(nextHeaders, "headers", async () => new Headers({ "x-pathname": path }));

test.before(async () => {
  for (const name of ["SUPABASE_URL", "NEXT_PUBLIC_SUPABASE_URL", "SUPABASE_ANON_KEY", "NEXT_PUBLIC_SUPABASE_ANON_KEY"]) process.env[name] = "";
  clone = await cloneTestDatabase();
  db = new Client({ connectionString: clone.url });
  await db.connect();
});
test.after(async () => {
  await db?.end();
  await clone?.cleanup();
  mock.restoreAll();
  process.env = saved;
});
test.beforeEach(async () => {
  process.env.CUSTOM_ROLES_ORG_ALLOWLIST = JSON.stringify([ORG_ID]);
  await resetAndSeed();
  await db.query(`INSERT INTO platform_settings(key,value) VALUES('custom_roles',jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text)))
    ON CONFLICT(key) DO UPDATE SET value=excluded.value`, [ORG_ID]);
  await db.query(`UPDATE organizations SET feature_flags=feature_flags||'{"custom_roles":true}' WHERE id=$1`, [ORG_ID]);
  jar.clear();
  path = "/m/account";
});

/** Signs this person in on one more device; the browser under test holds the newest one. Terms are accepted. */
async function signIn(userId: string): Promise<string> {
  const sessionId = randomUUID(), token = randomUUID(), consent = buildStoredConsent("reconsent");
  await db.query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 day')", [sessionId, userId, sessionTokenHash(token)]);
  await db.query("INSERT INTO consents(user_id,accepted_at,terms_version,privacy_version,source) VALUES($1,now(),$2,$3,'reconsent')", [userId, consent.terms_version, consent.privacy_version]);
  jar.clear();
  jar.set("condola_env", "live");
  jar.set(cookieName(SESSION_COOKIE), token);
  return sessionId;
}
async function adminSession(): Promise<Session> {
  const sessionId = await signIn(USERS.admin);
  return { userId: USERS.admin, sessionId, role: "admin", orgId: ORG_ID, liveOrgId: ORG_ID, environment: "live", kind: "staff",
    locale: "zh-TW", calendar: "gregorian", leaseId: null, email: "admin@example.test", name: "Fixture" };
}
/** Gives a member a custom role with exactly these permissions. */
async function customRole(userId: string, grants: PermKey[] = ["props.view"]): Promise<string> {
  const admin = await adminSession();
  const { roleId } = await governCustomRole(admin, { operation: "create", grants, requestId: randomUUID() });
  const memberId = (await db.query<{ id: string }>("SELECT id FROM org_members WHERE org_id=$1 AND user_id=$2", [ORG_ID, userId])).rows[0].id;
  await governCustomRole(admin, { operation: "assign", roleId: roleId!, memberId, requestId: randomUUID() });
  return roleId!;
}
/** Where a call sends the browser. */
async function goesTo(run: Promise<unknown>): Promise<string> {
  try { await run; } catch (error) {
    const to = /^NEXT_REDIRECT;[a-z]+;(.*);\d+;$/.exec((error as { digest?: string }).digest ?? "")?.[1];
    if (to !== undefined) return to;
    throw error;
  }
  throw new Error("No redirect");
}
const ended = async (sessionId: string) => (await db.query<{ ended: boolean }>("SELECT revoked_at IS NOT NULL AS ended FROM auth_sessions WHERE id=$1", [sessionId])).rows[0].ended;
const signedOutHere = () => !jar.has(cookieName(SESSION_COOKIE));
const form = (fields: Record<string, string> = {}) => { const data = new FormData(); for (const [name, value] of Object.entries(fields)) data.set(name, value); return data; };

const NEW_PASSWORD = "Synthetic-Pass-2026!";
async function changePassword(current: string) {
  return goesTo(actionChangePassword(form({ current, password: NEW_PASSWORD, confirm: NEW_PASSWORD })));
}
test("changing the password needs the current one and signs out the other devices", async () => {
  await customRole(USERS.manager);
  const otherDevice = await signIn(USERS.manager), here = await signIn(USERS.manager), email = (await getSession()).email;
  assert.equal(await changePassword("not the password"), "/m/account?error=errors.authInvalid");
  assert.equal(await verifyPassword(email, NEW_PASSWORD), null);
  assert.equal(await ended(otherDevice), false);
  assert.equal(await changePassword(DEMO_PASSWORD), "/m/account?saved=1");
  assert.equal(await verifyPassword(email, NEW_PASSWORD), USERS.manager);
  assert.deepEqual([await ended(here), await ended(otherDevice)], [false, true]);
});

/** While this runs, the database refuses to end a session. Says how often it was asked. */
async function sessionsCannotEnd(run: () => Promise<void>): Promise<number> {
  await db.query(`CREATE SEQUENCE IF NOT EXISTS public.own_account_asked;
    ALTER SEQUENCE public.own_account_asked RESTART;
    CREATE OR REPLACE FUNCTION public.own_account_busy() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS
      $$ BEGIN PERFORM nextval('public.own_account_asked'); RAISE EXCEPTION 'busy' USING ERRCODE='55P03'; END $$;
    CREATE TRIGGER own_account_busy BEFORE UPDATE OF revoked_at ON auth_sessions FOR EACH STATEMENT EXECUTE FUNCTION public.own_account_busy()`);
  const quiet = mock.method(console, "error", () => {});
  try { await run(); } finally {
    quiet.mock.restore();
    await db.query("DROP TRIGGER own_account_busy ON auth_sessions");
  }
  return Number((await db.query("SELECT CASE WHEN is_called THEN last_value ELSE 0 END AS n FROM public.own_account_asked")).rows[0].n);
}
const lastAudit = async (userId: string, event: string) => (await db.query<{ row: Record<string, unknown> }>(
  "SELECT new_row AS row FROM audit_log WHERE actor_user_id=$1 AND event_type=$2 ORDER BY id DESC LIMIT 1", [userId, event])).rows[0]?.row;

test("changing the password when the other devices cannot be signed out: the page says so, and the button does it later", async () => {
  await customRole(USERS.manager);
  const otherDevice = await signIn(USERS.manager), here = await signIn(USERS.manager), email = (await getSession()).email;
  const tries = await sessionsCannotEnd(async () => { assert.equal(await changePassword(DEMO_PASSWORD), "/m/account?saved=devices"); });
  assert.equal(tries, 2, "once more, and then no more");
  assert.deepEqual([await verifyPassword(email, NEW_PASSWORD), await verifyPassword(email, DEMO_PASSWORD)], [USERS.manager, null]);
  assert.equal((await getSession()).sessionId, here);
  assert.deepEqual([await ended(here), await ended(otherDevice)], [false, false]);
  assert.deepEqual(await lastAudit(USERS.manager, "password_change"), { event: "password_change", other_sessions_ended: false });
  assert.equal(await goesTo(actionRevokeOthers()), "/m/account?saved=1");
  assert.deepEqual([await ended(here), await ended(otherDevice)], [false, true]);
  await signIn(USERS.manager);
  assert.equal(await goesTo(actionChangePassword(form({ current: NEW_PASSWORD, password: `${NEW_PASSWORD}2`, confirm: `${NEW_PASSWORD}2` }))), "/m/account?saved=1");
  assert.deepEqual(await lastAudit(USERS.manager, "password_change"), { event: "password_change" });
});

/** Somebody who is only a vendor, with an account, in a company that has vendor accounts switched on. */
async function vendor(): Promise<string> {
  for (const key of ["vendor_account", "vendor_dispatch"]) {
    await db.query(`INSERT INTO platform_settings(key,value) VALUES($1,jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($2::text)))
      ON CONFLICT(key) DO UPDATE SET value=excluded.value`, [key, ORG_ID]);
    await db.query("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object($2::text,true) WHERE id=$1", [ORG_ID, key]);
  }
  const userId = randomUUID(), email = `${userId}@example.test`, invite = randomUUID();
  await db.query("INSERT INTO auth.users(id,email,encrypted_password,email_confirmed_at) VALUES($1,$2,crypt($3,gen_salt('bf')),now())", [userId, email, DEMO_PASSWORD]);
  await db.query("INSERT INTO profiles(id,display_name,email) VALUES($1,'Vendor',$2)", [userId, email]);
  const contact = (await db.query("INSERT INTO contacts(org_id,is_vendor,display_name) VALUES($1,true,'Vendor') RETURNING id", [ORG_ID])).rows[0].id;
  await db.query(`INSERT INTO app.b026_vendor_account_invites(id,org_id,contact_id,user_id,token_hash,created_by,expires_at,claimed_at)
    VALUES($1,$2,$3,$4,$5,$6,now()+interval '1 day',now())`, [invite, ORG_ID, contact, userId, sessionTokenHash(invite), USERS.admin]);
  await db.query("INSERT INTO app.b026_vendor_accounts(org_id,contact_id,user_id,invite_id) VALUES($1,$2,$3,$4)", [ORG_ID, contact, userId, invite]);
  return userId;
}
const PEOPLE = { staff: async () => USERS.manager, tenant: async () => USERS.tenant, owner: async () => USERS.owner, vendor } as const;
for (const [kind, who] of Object.entries(PEOPLE)) {
  test(`${kind}: after a reset that could not sign out the other devices, one sign-out ends all sessions`, async () => {
    const userId = await who(), email = (await db.query("SELECT email FROM auth.users WHERE id=$1", [userId])).rows[0].email as string;
    if (kind !== "vendor") {
      await signIn(userId);
      assert.equal((await readSession())?.kind, kind);
    }
    const older = [await signIn(userId), await signIn(userId)], link = randomUUID();
    jar.clear();
    await db.query("INSERT INTO auth_password_resets(user_id,token_hash,expires_at) VALUES($1,$2,now()+interval '1 hour')", [userId, sessionTokenHash(link)]);
    const reset = (password: string) => goesTo(actionReset(form({ token: link, password, confirm: password })));
    const tries = await sessionsCannotEnd(async () => { assert.equal(await reset(NEW_PASSWORD), "/login?reset=devices"); });
    assert.equal(tries, 2);
    assert.equal(await verifyPassword(email, NEW_PASSWORD), userId);
    assert.deepEqual(await Promise.all(older.map(ended)), [false, false]);
    assert.deepEqual(await lastAudit(userId, "password_reset"), { event: "password_reset", other_sessions_ended: false });
    // The link stays used up.
    assert.match(await reset(`${NEW_PASSWORD}2`), /error=expired/);
    assert.equal(await verifyPassword(email, NEW_PASSWORD), userId);
    // As the sentence says: signs in with the new password, then signs out once, with the button that everybody has.
    const signedIn = await signInByEmail(email, NEW_PASSWORD, false, { ua: "test", ip: null });
    assert.ok("token" in signedIn && signedIn.token, JSON.stringify(signedIn));
    assert.equal("destination" in signedIn ? signedIn.destination : undefined, kind === "vendor" ? "vendor" : undefined);
    jar.set(cookieName(SESSION_COOKIE), signedIn.token);
    assert.ok((await validSessions(userId)).length >= 3);
    assert.equal((await signOutRoute(new Request("https://example.test/api/auth/sign-out", { method: "POST" }))).status, 303);
    assert.deepEqual(await validSessions(userId), []);
    assert.deepEqual(await Promise.all(older.map(ended)), [true, true]);
  });
}

const challenge = () => jar.get(cookieName(CHALLENGE_COOKIE)) ?? "";
const confirmWith = (code: string) => goesTo(actionConfirmMfa(form({ code })));
test("two-step sign-in: on with the right code, then off", async () => {
  await customRole(USERS.manager);
  await signIn(USERS.manager);
  assert.equal(await goesTo(actionBeginMfa()), "/m/account?enroll=1");
  const secret = (await peekChallenge(challenge()))!.secret!, right = totpCode(secret);
  const wrong = right === "000000" ? "111111" : "000000";
  assert.match(await confirmWith(wrong), /error=errors\.authInvalid/);
  assert.equal((await mfaStatus(USERS.manager)).enabled, false);
  assert.equal(await confirmWith(totpCode(secret)), "/m/account?backup=1");
  assert.equal((await mfaStatus(USERS.manager)).enabled, true);
  assert.equal(await goesTo(actionDisableMfa()), "/m/account?saved=1");
  assert.equal((await mfaStatus(USERS.manager)).enabled, false);
});

test("two-step sign-in keeps its limits: too many codes wait, another person's set-up is refused, a company rule holds", async () => {
  await customRole(USERS.manager);
  await signIn(USERS.accountant);
  await goesTo(actionBeginMfa());
  const theirs = challenge(), theirCode = totpCode((await peekChallenge(theirs))!.secret!);
  await signIn(USERS.manager);
  jar.set(cookieName(CHALLENGE_COOKIE), theirs);
  assert.match(await confirmWith(theirCode), /error=errors\.authInvalid/);
  assert.equal((await mfaStatus(USERS.accountant)).enabled, false);

  await goesTo(actionBeginMfa());
  const secret = (await peekChallenge(challenge()))!.secret!, wrong = totpCode(secret) === "000000" ? "111111" : "000000";
  let last = "";
  for (let i = 0; i < 20 && !last.includes("secondStepWait"); i += 1) last = await confirmWith(wrong);
  assert.match(last, /error=errors\.secondStepWait/);
  assert.match(await confirmWith(totpCode(secret)), /error=errors\.secondStepWait/);
  assert.equal((await mfaStatus(USERS.manager)).enabled, false);

  await db.query("INSERT INTO user_mfa(user_id,totp_secret,enabled) VALUES($1,$2,true) ON CONFLICT(user_id) DO UPDATE SET totp_secret=excluded.totp_secret,enabled=true", [USERS.manager, secret]);
  await db.query(`UPDATE organizations SET settings=jsonb_set(coalesce(settings,'{}'),'{require_2fa}','true') WHERE id=$1`, [ORG_ID]);
  assert.match(await goesTo(actionDisableMfa()), /error=errors\.mfaRequired/);
  assert.equal((await mfaStatus(USERS.manager)).enabled, true);
});

test("signing out one device, or all others, reaches only the person's own devices", async () => {
  await customRole(USERS.manager);
  const colleague = await signIn(USERS.accountant);
  const [first, second, here] = [await signIn(USERS.manager), await signIn(USERS.manager), await signIn(USERS.manager)];
  assert.equal(await goesTo(actionRevokeSession(form({ sessionId: colleague }))), "/m/account");
  assert.equal(await goesTo(actionRevokeSession(form({ sessionId: first }))), "/m/account");
  assert.deepEqual([await ended(colleague), await ended(first), await ended(second), await ended(here)], [false, true, false, false]);
  assert.equal(await goesTo(actionRevokeOthers()), "/m/account?saved=1");
  assert.deepEqual([await ended(colleague), await ended(second), await ended(here)], [false, true, false]);
  assert.equal(await goesTo(actionRevokeSession(form({ sessionId: here }))), "/login");
  assert.deepEqual([await ended(here), signedOutHere()], [true, true]);
});

test("the account page shows only the person's own account", async () => {
  await customRole(USERS.manager);
  const colleague = await signIn(USERS.accountant), here = await signIn(USERS.manager), session = await getSession();
  const read = await accountRead(session);
  assert.equal(read.state, "ready");
  if (read.state !== "ready") return;
  assert.deepEqual(read.devices.map(device => device.id).sort(), (await listSessions(USERS.manager)).map(device => device.id).sort());
  assert.ok(read.devices.some(device => device.id === here) && !read.devices.some(device => device.id === colleague));
  assert.notEqual((await AccountSection({ session, params: {} })).type, AccountError);
});

const setUps = async (userId: string) => (await db.query<{ n: number }>("SELECT count(*)::int AS n FROM auth_challenges WHERE user_id=$1 AND purpose='enroll'", [userId])).rows[0].n;
const validSessions = async (userId: string) => (await listSessions(userId)).map(device => device.id).sort();
/** What a person can do that ends sessions; each runs on their newest device and gets the id of the older one. */
const ENDS_SESSIONS: Record<string, (older: string) => Promise<unknown>> = {
  "changing the password": () => changePassword(DEMO_PASSWORD),
  "resetting the password": async () => {
    await db.query("INSERT INTO auth_password_resets(user_id,token_hash,expires_at) VALUES($1,$2,now()+interval '1 hour')", [USERS.manager, sessionTokenHash("synthetic")]);
    assert.equal((await resetPassword("synthetic", NEW_PASSWORD, NEW_PASSWORD)).ok, true);
  },
  "signing out the other devices": () => goesTo(actionRevokeOthers()),
  "signing out one device": older => goesTo(actionRevokeSession(form({ sessionId: older }))),
  "signing out": () => goesTo(actionSignOut()),
};
for (const [name, act] of Object.entries(ENDS_SESSIONS)) {
  test(`${name} also closes the person's open two-step set-ups, and nobody else's`, async () => {
    await customRole(USERS.manager);
    await signIn(USERS.accountant);
    await goesTo(actionBeginMfa());
    const older = await signIn(USERS.manager);
    await goesTo(actionBeginMfa());
    const handle = challenge(), code = totpCode((await peekChallenge(handle))!.secret!);
    await signIn(USERS.manager);
    await act(older);
    assert.equal(await ended(older), true);
    const left = await validSessions(USERS.manager);
    assert.deepEqual([await setUps(USERS.manager), await setUps(USERS.accountant)], [0, 1]);
    assert.deepEqual(await completeSecondFactor(handle, code, { ua: null, ip: null }), { ok: false, error: "invalid" });
    assert.equal((await mfaStatus(USERS.manager)).enabled, false);
    assert.deepEqual(await validSessions(USERS.manager), left);
  });
}

const signInForm = (email: string, password: string) => goesTo(actionSignIn(form({ email, password })));
const emailOf = async (userId: string) => (await db.query<{ email: string }>("SELECT email FROM auth.users WHERE id=$1", [userId])).rows[0].email;
async function withFactor(userId: string): Promise<string> {
  const secret = randomBase32();
  await db.query("INSERT INTO user_mfa(user_id,totp_secret,enabled,confirmed_at) VALUES($1,$2,true,now()) ON CONFLICT(user_id) DO UPDATE SET totp_secret=excluded.totp_secret,enabled=true", [userId, secret]);
  return secret;
}
/** A sign-in with the right password that now waits for its code; answers with the browser's step cookie. */
async function waitingSignIn(userId: string): Promise<string> {
  jar.clear();
  assert.match(await signInForm(await emailOf(userId), DEMO_PASSWORD), /^\/login\?step=2fa/);
  return challenge();
}
const finish = (handle: string, code: string, next = "") => {
  jar.clear();
  jar.set(cookieName(CHALLENGE_COOKIE), handle);
  return goesTo(actionSecondFactor(form({ code, step: "2fa", next })));
};
for (const [name, act] of Object.entries(ENDS_SESSIONS)) {
  const goesOn = name === "signing out one device";
  test(`${name}: a sign-in at its second step ${goesOn ? "goes on" : "starts again"}, and nobody else's changes`, async () => {
    const secret = await withFactor(USERS.manager), theirSecret = await withFactor(USERS.accountant);
    const theirs = await waitingSignIn(USERS.accountant), waiting = await waitingSignIn(USERS.manager);
    const older = await signIn(USERS.manager);
    await signIn(USERS.manager);
    await act(older);
    const left = await validSessions(USERS.manager);
    if (goesOn) {
      assert.match(await finish(waiting, totpCode(secret)), /^\/auth\/enter\?/);
      assert.equal((await validSessions(USERS.manager)).length, left.length + 1);
    } else {
      assert.equal(await finish(waiting, totpCode(secret), "/m/leases"), "/login?error=invalid&next=%2Fm%2Fleases");
      assert.deepEqual(await validSessions(USERS.manager), left);
    }
    assert.match(await finish(theirs, totpCode(theirSecret)), /^\/auth\/enter\?/);
  });
}

test("a wrong code stays on the second step, and the right one finishes it", async () => {
  const secret = await withFactor(USERS.manager), waiting = await waitingSignIn(USERS.manager);
  const right = totpCode(secret), wrong = right === "000000" ? "111111" : "000000";
  assert.equal(await finish(waiting, wrong), "/login?step=2fa&error=invalid");
  assert.match(await finish(waiting, totpCode(secret)), /^\/auth\/enter\?/);
});

test("a second step finished at the same moment as the other devices are signed out leaves only this device", async () => {
  const secret = await withFactor(USERS.manager);
  for (let round = 0; round < 8; round += 1) {
    const waiting = await waitingSignIn(USERS.manager), here = await signIn(USERS.manager);
    await Promise.allSettled([completeSecondFactor(waiting, totpCode(secret), { ua: null, ip: null }), goesTo(actionRevokeOthers())]);
    assert.deepEqual(await validSessions(USERS.manager), [here]);
  }
});

test("a set-up opened or finished at the same moment as the other devices are signed out leaves only this device", async () => {
  for (let round = 0; round < 8; round += 1) {
    await db.query("DELETE FROM user_mfa WHERE user_id=$1", [USERS.manager]);
    await signIn(USERS.manager);
    const olderSession = await getSession(), first = await beginMfa(olderSession), code = totpCode(first.secret);
    const here = await signIn(USERS.manager);
    await Promise.allSettled([completeSecondFactor(first.challengeId, code, { ua: null, ip: null }), goesTo(actionRevokeOthers()), beginMfa(olderSession)]);
    assert.deepEqual([await validSessions(USERS.manager), await setUps(USERS.manager)], [[here], 0]);
  }
});

test("a set-up opened just before its session ends is closed with it", async () => {
  await signIn(USERS.manager);
  const older = await getSession();
  await signIn(USERS.manager);
  const holder = new Client({ connectionString: clone.url });
  await holder.connect();
  try {
    await holder.query("BEGIN");
    await holder.query("SELECT 1 FROM auth_sessions WHERE id=$1 FOR SHARE", [older.sessionId]);
    await holder.query("INSERT INTO auth_challenges(user_id,purpose,remember,totp_secret,expires_at) VALUES($1,'enroll',true,'SYNTHETIC',now()+interval '10 minutes')", [USERS.manager]);
    const ending = goesTo(actionRevokeOthers());
    for (let i = 0; i < 100; i += 1) {
      if ((await db.query("SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE '%UPDATE auth_sessions%'")).rowCount) break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    await holder.query("COMMIT");
    await ending;
  } finally { await holder.end(); }
  assert.equal(await setUps(USERS.manager), 0);
  await assert.rejects(beginMfa(older), /errors\.authInvalid/);
  assert.equal(await setUps(USERS.manager), 0);
});

test("the account page shows a set-up only to the person who opened it", async () => {
  await signIn(USERS.accountant);
  await goesTo(actionBeginMfa());
  const theirs = challenge();
  const own = await accountRead(await getSession(), { challengeId: theirs });
  assert.ok(own.state === "ready" && own.challenge?.secret);
  await signIn(USERS.manager);
  const other = await accountRead(await getSession(), { challengeId: theirs });
  assert.ok(other.state === "ready" && other.challenge === null);
});

const nameOf = async (userId: string) => (await db.query<{ name: string }>("SELECT display_name AS name FROM profiles WHERE id=$1", [userId])).rows[0].name;
test("saving the display name changes the person's own name only", async () => {
  await db.query(`INSERT INTO platform_settings(key,value) VALUES('company_profile_edit',jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text)))
    ON CONFLICT(key) DO UPDATE SET value=excluded.value`, [ORG_ID]);
  await db.query(`UPDATE organizations SET feature_flags=feature_flags||'{"company_profile_edit":true}' WHERE id=$1`, [ORG_ID]);
  await customRole(USERS.manager);
  await signIn(USERS.manager);
  const read = await accountRead(await getSession());
  assert.ok(read.state === "ready" && read.profile.state === "ready");
  const theirs = await nameOf(USERS.accountant), { version } = read.profile;
  assert.equal(await goesTo(actionSaveStaffDisplayName(form({ name: "Synthetic name", version, userId: USERS.accountant }))), "/m/account?profile=invalid");
  assert.equal(await goesTo(actionSaveStaffDisplayName(form({ name: "Synthetic name", version }))), "/m/account");
  assert.deepEqual([await nameOf(USERS.manager), await nameOf(USERS.accountant)], ["Synthetic name", theirs]);
  assert.equal(await goesTo(actionSaveStaffDisplayName(form({ name: "Later name", version }))), "/m/account?profile=stale");
});

test("one's own account after a role change", async () => {
  const roleId = await customRole(USERS.manager);
  await governCustomRole(await adminSession(), { operation: "retire", roleId, requestId: randomUUID() });
  await signIn(USERS.manager);
  assert.equal((await accountRead(await getSession())).state, "ready");
  assert.equal(await changePassword(DEMO_PASSWORD), "/m/account?saved=1");
});

test("one's own account gives no permission: company settings follow the role", async () => {
  await customRole(USERS.manager);
  await signIn(USERS.manager);
  const session = await getSession();
  assert.deepEqual(session.customRole?.keys, ["props.view"]);
  for (const key of ["settings.edit", "team.manage", null] as const) await assert.rejects(guardEffectiveSession(session, key), /errors\.forbidden/);
  assert.match(await goesTo(actionRequireMfa(form({ require: "on" }))), /error=errors\.forbidden/);
  assert.equal((await mfaStatus(USERS.manager)).required, false);
});

test("one's own account stays closed without a session", async () => {
  const here = await signIn(USERS.manager);
  await db.query("UPDATE auth_sessions SET revoked_at=now() WHERE id=$1", [here]);
  const own = [() => changePassword(DEMO_PASSWORD), () => goesTo(actionBeginMfa()), () => confirmWith("000000"), () => goesTo(actionDisableMfa()),
    () => goesTo(actionRevokeOthers()), () => goesTo(actionRevokeSession(form({ sessionId: here })))];
  for (const act of own) assert.equal(await act(), "/login");
});
