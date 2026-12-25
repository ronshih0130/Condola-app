// PLT-56-AC6, PLT-34, MGT-159. Acceptance commits the grant. Sign-in follows the
// account's second-step policy, including membership acquired in this acceptance.
import { provedJoin } from "./join-code-test-helper";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import {
  acceptInvite, completeSecondFactor, describeInviteForPage, hashInviteToken, inviteMember,
  peekChallenge, signIn, upsertInvitedUser,
} from "./auth";
import { brand, fixture, meta, password, staff } from "./b005-s2b-test-fixture";
import { query, withClient } from "./db";
import { ORG_ID, ORG2_ID } from "./ids";
import { acceptInviteV3Core } from "./invite-accept-v3";
import { mintPortalLoginEmail } from "./portal-login";
import { resetAndSeed } from "./seed";
import { sessionTokenHash } from "./session";
import { confirmSignupToken, confirmSupabaseAccessToken, confirmSupabaseTokenHash, startSignup } from "./signup";
import { brandV3SignupEnabled } from "./signup-admission";
import { insertTestAuthSession } from "./test-auth-session";
import { disposableDbUrl } from "./test-disposable-db";
import { randomBase32, totpCode } from "./totp";

const env = { ...process.env };
let flags: { id: string; feature_flags: unknown; settings: unknown }[] = [];
test.before(async () => {
  disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
  process.env.TEAM_INVITES_ORG_ALLOWLIST = ORG_ID;
  await resetAndSeed();
  flags = (await query("SELECT id, feature_flags, settings FROM organizations WHERE id IN ($1,$2)", [ORG_ID, ORG2_ID])).rows as typeof flags;
  staff.sessionId = await withClient(c => insertTestAuthSession(c, staff.userId));
  await query(`UPDATE organizations SET feature_flags=feature_flags || '{"cotenant_portal_invite":true}'::jsonb WHERE id=$1`, [ORG_ID]);
  await brand(true);
});
test.after(async () => {
  // The suites after this one share the database and expect the seeded switches.
  for (const org of flags) await query("UPDATE organizations SET feature_flags=$2::jsonb, settings=$3::jsonb WHERE id=$1",
    [org.id, JSON.stringify(org.feature_flags), JSON.stringify(org.settings)]);
  for (const key of ["SUPABASE_URL", "NEXT_PUBLIC_SUPABASE_URL", "TEAM_INVITES_ORG_ALLOWLIST", "SUPABASE_ANON_KEY"]) {
    if (env[key] === undefined) delete process.env[key];
    else process.env[key] = env[key];
  }
});
test.beforeEach(async () => {
  delete process.env.SUPABASE_URL;
  delete process.env.NEXT_PUBLIC_SUPABASE_URL;
  await query("DELETE FROM portal_invite_attempts");
  await query("UPDATE organizations SET settings=settings - 'require_2fa' WHERE id IN ($1,$2)", [ORG_ID, ORG2_ID]);
});

type Role = "owner" | "tenant" | "staff";
const home = { owner: "/o/statements", tenant: "/t", staff: "/auth/continue" };

async function account(email: string, factor: boolean) {
  const id = await withClient(c => upsertInvitedUser(c, email, "Member", password));
  assert.ok(id);
  const secret = randomBase32();
  if (factor) await query("INSERT INTO user_mfa(user_id,enabled,totp_secret) VALUES($1,true,$2)", [id, secret]);
  return { id, secret };
}

async function invitation(role: Role) {
  if (role !== "staff") return fixture(role);
  const issued = await inviteMember(staff, { email: mintPortalLoginEmail(), name: "Member", role: "manager" });
  return { ...issued, id: issued.invitationId };
}

async function sessionCount(id: string) {
  return (await query("SELECT count(*)::int AS n FROM auth_sessions WHERE user_id=$1", [id])).rows[0].n;
}

async function checkSession(token: string, id: string, role: Role) {
  assert.equal(await sessionCount(id), 1);
  const context = await query(`SELECT c.active_role,c.org_id,c.auth_method FROM auth_sessions s
    JOIN app.session_contexts c ON c.session_id=s.id AND c.user_id=s.user_id
    WHERE s.user_id=$1 AND s.token_hash=$2`, [id, sessionTokenHash(token)]);
  assert.deepEqual(context.rows, [{ active_role: role, org_id: ORG_ID, auth_method: "email" }]);
}

async function finish(result: object, id: string, secret: string, step: "2fa" | "enroll", destination?: string) {
  assert.equal("token" in result, false, "expected the standard second step");
  assert.equal(await sessionCount(id), 0);
  assert.ok("step" in result && result.step === step && "challengeId" in result && typeof result.challengeId === "string");
  const challenge = await peekChallenge(result.challengeId);
  assert.equal(challenge?.purpose, step);
  const key = step === "enroll" ? challenge?.secret : secret;
  assert.ok(key);
  const code = totpCode(key);
  const done = await completeSecondFactor(result.challengeId, code, meta);
  assert.ok(done.ok && done.remember);
  assert.equal(done.inviteDestination, destination);
  assert.equal(Boolean(done.backupCodes?.length), step === "enroll");
  assert.equal((await completeSecondFactor(result.challengeId, code, meta)).ok, false);
  return done.token;
}

for (const role of ["owner", "tenant", "staff"] as const) {
  // Spec-Change: PLT-76-AC13 — a colleague's account no longer joins as tenant or owner, and only a colleague's company asks to enroll.
  for (const step of role === "staff" ? ["2fa", "enroll", "direct", "wrong"] as const : ["2fa", "direct", "wrong"] as const) {
    test(`PLT-34 ${role} invitation follows the account sign-in rule (${step})`, async () => {
      const invite = await invitation(role);
      const { id, secret } = await account(invite.email, step === "2fa" || step === "wrong");
      // A second grant makes the chosen invitation context observable.
      if (role === "staff") await query("INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,'manager','active')", [ORG2_ID, id]);
      else await query("INSERT INTO contacts(org_id,is_owner,is_tenant,display_name,user_id) VALUES($1,$2,$3,'Portal',$4)", [ORG2_ID, role === "owner", role === "tenant", id]);
      if (step === "enroll") await query(`UPDATE organizations SET settings=settings || '{"require_2fa":true}'::jsonb WHERE id=$1`, [ORG_ID]);
      const pass = step === "wrong" ? password + randomUUID() : password;
      const result = await acceptInvite(invite.token, "Member", pass, pass, meta, "", "", true, role !== "staff");
      const accepted = (await query("SELECT status,accepted_by FROM invitations WHERE id=$1", [invite.id])).rows[0];
      if (step === "wrong") {
        assert.ok(!result.ok && result.error === "auth");
        assert.equal(accepted.status, "pending");
        assert.equal(await sessionCount(id), 0);
        assert.equal((await query("SELECT 1 FROM auth_challenges WHERE user_id=$1", [id])).rowCount, 0);
        return;
      }
      assert.ok(accepted.status === "accepted" && accepted.accepted_by === id);
      assert.equal("destination" in result ? result.destination : "/auth/continue", home[role]);
      if (step === "direct") {
        assert.ok(result.ok);
        await checkSession(result.token, id, role);
      } else {
        await checkSession(await finish(result, id, secret, step, home[role]), id, role);
      }
    });
  }

  test(`PLT-34 new ${role} account follows the joining company rule`, async () => {
    if (role === "staff") await query(`UPDATE organizations SET settings=settings || '{"require_2fa":true}'::jsonb WHERE id=$1`, [ORG_ID]);
    const invite = await invitation(role);
    const result = await acceptInvite(invite.token, "Member", password, password, meta, "", "", true, false, await provedJoin(invite.token));
    const id = (await query("SELECT accepted_by FROM invitations WHERE id=$1", [invite.id])).rows[0].accepted_by;
    assert.ok(id);
    if (role === "staff") await checkSession(await finish(result, id, "", "enroll", home.staff), id, role);
    else {
      assert.ok(result.ok);
      await checkSession(result.token, id, role);
    }
  });
}

// Spec-Change: PLT-81-AC8 — "create" is for a new account. An address that has one signs in, so only "signin" gets here.
for (const mode of ["signin"]) {
  test(`PLT-56-AC6 3.0 ${mode} asks for the second step and keeps the accepted home`, async () => {
    const invite = await fixture("owner");
    const { id, secret } = await account(invite.email, true);
    const form = new FormData();
    for (const [k, v] of Object.entries({ token: invite.token, mode, password, confirm: password, consent: "on" })) form.set(k, v);
    const result = await acceptInviteV3Core(form, { describe: describeInviteForPage, accept: acceptInvite, meta: async () => meta, currentEmail: async () => "" });
    assert.ok(result.kind === "challenge" && result.destination === home.owner);
    assert.equal((await query("SELECT 1 FROM consents WHERE user_id=$1 AND source='portal'", [id])).rowCount, 0);
    await checkSession(await finish(result, id, secret, "2fa", home.owner), id, "owner");
  });
}

for (const role of ["owner", "tenant", "staff"] as const) {
  test(`PLT-56 a later sign-in keeps the accepted ${role} grant after the second step ran out`, async () => {
    const invite = await invitation(role);
    const { id, secret } = await account(invite.email, true);
    const first = await acceptInvite(invite.token, "Member", password, password, meta, "", "", true, role !== "staff");
    assert.ok("step" in first && typeof first.challengeId === "string");
    await query("UPDATE auth_challenges SET expires_at=now() WHERE user_id=$1", [id]);
    assert.equal((await completeSecondFactor(first.challengeId, totpCode(secret), meta)).ok, false);
    const later = await signIn(invite.email, password, true, meta);
    await checkSession(await finish(later, id, secret, "2fa"), id, role);
    const accepted = await query("SELECT status FROM invitations WHERE id=$1", [invite.id]);
    assert.deepEqual(accepted.rows, [{ status: "accepted" }]);
  });
}

test("PLT-34 a backup code finishes an invitation, also without a stored authenticator secret, and works once", async () => {
  const invite = await fixture("owner");
  const { id } = await account(invite.email, false);
  const codes = ["BACKUP-ONE", "BACKUP-TWO"];
  await query("INSERT INTO user_mfa(user_id,enabled,totp_secret,backup_code_hashes) VALUES($1,true,NULL,$2)", [id, codes.map(hashInviteToken)]);
  const result = await acceptInvite(invite.token, "", password, "", meta, "", "", false, true);
  assert.ok("step" in result && result.step === "2fa" && typeof result.challengeId === "string");
  assert.equal((await completeSecondFactor(result.challengeId, "WRONG", meta)).ok, false);
  const done = await completeSecondFactor(result.challengeId, codes[0], meta);
  assert.ok(done.ok);
  await checkSession(done.token, id, "owner");
  const again = await signIn(invite.email, password, true, meta);
  assert.ok("step" in again && typeof again.challengeId === "string");
  assert.equal((await completeSecondFactor(again.challengeId, codes[0], meta)).ok, false);
  assert.equal((await completeSecondFactor(again.challengeId, codes[1], meta)).ok, true);
});

test("PLT-34 a member paused before the second step gets no session", async () => {
  const invite = await invitation("staff");
  const { id, secret } = await account(invite.email, true);
  const result = await acceptInvite(invite.token, "Member", password, password, meta, "", "", true);
  assert.ok("step" in result && typeof result.challengeId === "string");
  await query("UPDATE org_members SET status='suspended' WHERE user_id=$1 AND org_id=$2", [id, ORG_ID]);
  assert.equal((await completeSecondFactor(result.challengeId, totpCode(secret), meta)).ok, false);
  assert.equal(await sessionCount(id), 0);
});

test("PLT-34 invitation challenges stay with the accepted grant and expire normally", async () => {
  const invite = await fixture("owner");
  const { id, secret } = await account(invite.email, true);
  const result = await acceptInvite(invite.token, "", password, "", meta, "", invite.email, false, true);
  assert.ok("step" in result && result.step === "2fa");
  const code = totpCode(secret);
  for (const value of ["", result.challengeId.replace(invite.id, randomUUID())]) {
    assert.equal(await peekChallenge(value), null);
    assert.equal((await completeSecondFactor(value, code, meta)).ok, false);
  }
  assert.ok(await peekChallenge(result.challengeId));
  await query("UPDATE auth_challenges SET expires_at=now() WHERE user_id=$1", [id]);
  assert.equal((await completeSecondFactor(result.challengeId, code, meta)).ok, false);
  assert.equal(await sessionCount(id), 0);
});

test("MGT-159 signup re-entry and regular sign-in ask for the account factor before firm setup", async () => {
  const email = mintPortalLoginEmail();
  const { id, secret } = await account(email, true);
  const regular = await signIn(email, password, true, meta);
  assert.ok("step" in regular && regular.step === "2fa" && regular.destination === "firm");
  const result = await startSignup({ email, password, confirm: password, partnerCode: "", consent: true, origin: "", meta, v3: await brandV3SignupEnabled() });
  await finish(result, id, secret, "2fa");
});

test("MGT-159 local confirmation applies the current account rule once", async () => {
  const email = mintPortalLoginEmail();
  const { id, secret } = await account(email, true);
  const token = randomUUID();
  await query(`INSERT INTO signup_verifications(user_id,email,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')`,
    [id, email, hashInviteToken(token)]);
  await finish(await confirmSignupToken(token, meta), id, secret, "2fa");
  assert.deepEqual(await confirmSignupToken(token, meta), { ok: false, error: "expired" });
});

for (const source of ["access", "email", "signup"] as const) {
  test(`MGT-159 verified ${source} confirmation asks for the current account factor`, async t => {
    const email = mintPortalLoginEmail();
    const { id, secret } = await account(email, true);
    process.env.SUPABASE_URL = "https://auth.invalid";
    process.env.SUPABASE_ANON_KEY = randomUUID();
    t.mock.method(globalThis, "fetch", async () => Response.json({ id, email, email_confirmed_at: new Date() }));
    const iat = Math.floor(Date.now() / 1000);
    const payload = Buffer.from(JSON.stringify({ iat, exp: iat + 60 })).toString("base64url");
    const result = source === "access"
      ? await confirmSupabaseAccessToken([randomUUID(), payload, randomUUID()].join("."), meta)
      : await confirmSupabaseTokenHash(randomUUID(), source, meta);
    await finish(result, id, secret, "2fa");
  });
}
