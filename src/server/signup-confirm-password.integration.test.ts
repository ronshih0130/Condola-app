import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { acceptInvite, completePasswordReset, createSession, inviteMember, requestPasswordReset, resetPassword, signIn } from "./auth";
import { query } from "./db";
import { ORG_ID, USERS } from "./ids";
import { useEmailBinding } from "./mail";
import { hashInviteToken } from "./portal-invite";
import * as signup from "./signup";
import { cloneTestDatabase } from "./test-database-clone";

const { changeSignupEmail, confirmSignupToken, createFirm, confirmSupabaseAccessToken, confirmSupabaseTokenHash, resendSignup, startSignup } = signup;
const meta = { ip: "127.0.0.1", ua: "signup confirmation test" };
const origin = "http://127.0.0.1:43123";
const BEGUN = "Begun12345", OWN = "Own1234567", NEXT = "Next123456";
const setSignupPassword = (input: { ticket: string; password: string; confirm: string }, from: typeof meta, consent = true) => signup.setSignupPassword({ ...input, consent }, from);
const saved = { ...process.env };
let clone: Awaited<ReturnType<typeof cloneTestDatabase>>;

const provider = () => { process.env.SUPABASE_URL = "https://auth.invalid"; process.env.SUPABASE_ANON_KEY = randomUUID(); };
const local = () => { for (const key of ["SUPABASE_URL", "NEXT_PUBLIC_SUPABASE_URL", "SUPABASE_ANON_KEY", "CONDOLA_ENV"]) delete process.env[key]; };
test.before(async () => { clone = await cloneTestDatabase(); });
test.beforeEach(local);
test.after(async () => { for (const key of ["SUPABASE_URL", "SUPABASE_ANON_KEY", "SIGNUP_MAIL_VIA", "NEXT_PUBLIC_SUPABASE_URL", "CONDOLA_ENV", "TEAM_INVITES_ORG_ALLOWLIST", "SUPABASE_SERVICE_ROLE_KEY", "MAIL_PROVIDER", "CONDOLA_SITE_URL"]) if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key]; await clone.cleanup(); });

const address = () => `confirm.${randomUUID()}@example.test`;
const idOf = async (email: string) => (await query<{ id: string }>("SELECT id::text AS id FROM auth.users WHERE email = $1", [email])).rows[0].id;
const answer = async (email: string, password: string) => { const r = await signIn(email, password, false, meta); return r.ok ? "signed in" : "error" in r ? r.error : "step"; };
const sessions = async (id: string) => (await query<{ n: number }>("SELECT count(*)::int AS n FROM auth_sessions WHERE user_id = $1 AND revoked_at IS NULL", [id])).rows[0].n;

for (const v3 of [false, true]) {
  const lane = v3 ? "3.0" : "2.0";
  const begin = async (email: string, password: string) => {
    await query("INSERT INTO platform_settings(key, value) VALUES ('brand_v3_signup', $1::jsonb) ON CONFLICT (key) DO UPDATE SET value = excluded.value", [JSON.stringify({ enabled: v3 })]);
    const result = await startSignup({ email, password, confirm: password, partnerCode: "", origin, meta, consent: true, ...(v3 ? { v3: true } : {}) });
    assert.ok(result.ok && "status" in result && result.status === "verify", JSON.stringify(result));
    return result;
  };
  const ticketOf = (result: object) => {
    assert.ok("ticket" in result && "error" in result && result.error === "password" && !("token" in result), Object.keys(result).join());
    return result.ticket as string;
  };

  test(`MGT-159 ${lane}: the browser that signed up confirms without another step`, async () => {
    const email = address(), begun = await begin(email, OWN);
    const confirmed = await confirmSignupToken(begun.devToken!, meta, begun.proof);
    assert.ok(confirmed.ok && confirmed.token);
    assert.equal(await answer(email, OWN), "signed in");
  });

  test(`MGT-159 ${lane}: another browser sets the password, and only that one signs in`, async () => {
    const email = address(), begun = await begin(email, BEGUN), id = await idOf(email);
    const ticket = ticketOf(await confirmSignupToken(begun.devToken!, meta));
    assert.deepEqual([await sessions(id), await answer(email, BEGUN)], [0, "invalid"]);
    assert.deepEqual(await setSignupPassword({ ticket, password: "short", confirm: "short" }, meta), { ok: false, error: "weak" });
    assert.deepEqual(await setSignupPassword({ ticket, password: OWN, confirm: NEXT }, meta), { ok: false, error: "mismatch" });
    const set = await setSignupPassword({ ticket, password: OWN, confirm: OWN }, meta);
    assert.ok(set.ok && "token" in set && set.token);
    assert.equal(await sessions(id), 1);
    assert.deepEqual([await answer(email, BEGUN), await answer(email, OWN)], ["invalid", "signed in"]);
    assert.deepEqual(await setSignupPassword({ ticket, password: NEXT, confirm: NEXT }, meta), { ok: false, error: "expired" });
  });

  test(`MGT-159 ${lane}: the page of the link asks for the password in another browser only, and opening it uses nothing`, async () => {
    const { signupLinkAsksPassword } = await import("./signup-proof").catch(() => assert.fail("the page of the link asks for nothing"));
    const email = address(), begun = await begin(email, BEGUN), token = begun.devToken!;
    for (let opened = 0; opened < 2; opened += 1) {
      assert.deepEqual([await signupLinkAsksPassword({ token }, begun.proof), await signupLinkAsksPassword({ token }, undefined)], [false, true]);
    }
    await query("UPDATE auth.users SET confirmation_token = $2 WHERE email = $1", [email, `hash-${email}`]);
    assert.deepEqual([await signupLinkAsksPassword({ tokenHash: `hash-${email}` }, begun.proof), await signupLinkAsksPassword({ tokenHash: `hash-${email}` }, undefined)], [false, true]);
    ticketOf(await confirmSignupToken(token, meta));
    assert.deepEqual([await signupLinkAsksPassword({ token }, undefined), await signupLinkAsksPassword({}, undefined)], [false, false]);
  });

  test(`MGT-159 ${lane}: whoever sets the password agrees to the terms, and may use the password of the sign-up`, async () => {
    const email = address(), begun = await begin(email, BEGUN), id = await idOf(email);
    const consents = async () => (await query<{ accepted_at: Date; source: string }>("SELECT accepted_at, source FROM consents WHERE user_id = $1 ORDER BY recorded_at", [id])).rows;
    const ticket = ticketOf(await confirmSignupToken(begun.devToken!, meta)), before = await consents();
    assert.equal(before.length, 1);
    const form = { ticket, password: BEGUN, confirm: BEGUN };
    assert.deepEqual(await setSignupPassword(form, meta, false), { ok: false, error: "consent" });
    assert.deepEqual(await setSignupPassword({ ticket, password: "password123", confirm: "password123" }, meta), { ok: false, error: "common" });
    assert.deepEqual([(await consents()).length, await answer(email, BEGUN)], [1, "invalid"]);
    const at = Date.now(), set = await setSignupPassword(form, { ...meta, ua: "the browser that confirms" });
    assert.ok(set.ok);
    const after = await consents();
    assert.ok(after.length === 2 && after[1].source === "signup" && after[1].accepted_at.getTime() >= at - 1000);
    assert.deepEqual((await query("SELECT user_agent FROM auth_sessions WHERE user_id = $1", [id])).rows, [{ user_agent: "the browser that confirms" }]);
    assert.equal(await answer(email, BEGUN), "signed in");
  });

  test(`MGT-159 ${lane}: a second sign-up with another password gets the page of a new address and changes nothing`, async () => {
    const email = address(), begun = await begin(email, BEGUN), id = await idOf(email);
    const stored = (await query("SELECT encrypted_password FROM auth.users WHERE id = $1", [id])).rows[0];
    const again = await begin(email, OWN);
    assert.deepEqual([again.proof?.length, again.mail, again.email], [begun.proof?.length, undefined, email]);
    assert.deepEqual((await query("SELECT encrypted_password FROM auth.users WHERE id = $1", [id])).rows[0], stored);
    // The newest mail counts, and it leads to a new password in this browser too.
    assert.deepEqual(await confirmSignupToken(begun.devToken!, meta, begun.proof), { ok: false, error: "expired" });
    const ticket = ticketOf(await confirmSignupToken(again.devToken!, meta, again.proof));
    assert.ok((await setSignupPassword({ ticket, password: OWN, confirm: OWN }, meta)).ok);
    assert.deepEqual([await answer(email, BEGUN), await answer(email, OWN)], ["invalid", "signed in"]);
  });

  test(`MGT-159 ${lane}: what another account or an earlier password left in the browser doesn't count`, async () => {
    const other = await begin(address(), OWN), email = address(), begun = await begin(email, OWN);
    assert.ok(begun.proof && other.proof && begun.proof !== other.proof);
    ticketOf(await confirmSignupToken(begun.devToken!, meta, other.proof));
    const changed = address(), first = await begin(changed, BEGUN);
    await query("UPDATE auth.users SET encrypted_password = crypt($2, gen_salt('bf')) WHERE email = $1", [changed, NEXT]);
    ticketOf(await confirmSignupToken(first.devToken!, meta, first.proof));
  });

  test(`MGT-159 ${lane}: the address changed before the confirmation asks the new mailbox for a password`, async () => {
    const email = address(), next = address();
    await begin(email, BEGUN);
    const moved = await changeSignupEmail({ currentEmail: email, nextEmail: next, password: BEGUN, origin });
    assert.ok(moved.ok && moved.devToken);
    ticketOf(await confirmSignupToken(moved.devToken!, meta));
    assert.equal(await answer(next, BEGUN), "invalid");
  });

  test(`MGT-159 ${lane}: confirmed at the mail provider only, the password doesn't sign in yet`, async t => {
    const email = address();
    await begin(email, BEGUN);
    const id = await idOf(email);
    await query("UPDATE auth.users SET email_confirmed_at = now() WHERE id = $1", [id]);
    assert.equal(await answer(email, BEGUN), "unconfirmed");
    assert.deepEqual(await startSignup({ email, password: BEGUN, confirm: BEGUN, partnerCode: "", origin, meta, consent: true, ...(v3 ? { v3: true } : {}) }), { ok: false, error: "duplicate" });
    provider();
    t.mock.method(globalThis, "fetch", async () => Response.json({ id, email, email_confirmed_at: new Date() }));
    const iat = Math.floor(Date.now() / 1000), jwt = ["a", Buffer.from(JSON.stringify({ iat, exp: iat + 60 })).toString("base64url"), randomUUID()].join(".");
    const ticket = ticketOf(await confirmSupabaseAccessToken(jwt, meta));
    local();
    assert.ok((await setSignupPassword({ ticket, password: OWN, confirm: OWN }, meta)).ok);
    assert.deepEqual([await answer(email, BEGUN), await answer(email, OWN)], ["invalid", "signed in"]);
  });
}

test("MGT-159: the link of our own mail follows the same rule at the provider", async t => {
  for (const same of [true, false]) {
    local();
    const email = address();
    const begun = await startSignup({ email, password: BEGUN, confirm: BEGUN, partnerCode: "", origin, meta, consent: true, v3: true });
    assert.ok(begun.ok && "proof" in begun && begun.proof);
    const id = await idOf(email);
    provider();
    t.mock.method(globalThis, "fetch", async () => {
      await query("UPDATE auth.users SET email_confirmed_at = now() WHERE id = $1", [id]);
      return Response.json({ user: { id, email } });
    });
    const confirmed = await confirmSupabaseTokenHash(randomUUID(), "signup", meta, same ? begun.proof : undefined);
    assert.deepEqual([confirmed.ok, "ticket" in confirmed], [same, !same]);
  }
});

test("MGT-159: a confirmation without the sign-up's browser ends what the account had", async () => {
  const email = address();
  const begun = await startSignup({ email, password: BEGUN, confirm: BEGUN, partnerCode: "", origin, meta, consent: true, v3: true });
  assert.ok(begun.ok && "devToken" in begun && begun.devToken);
  const id = await idOf(email);
  await createSession(id, true, meta);
  await query("INSERT INTO user_mfa(user_id, totp_secret, enabled) VALUES ($1, 'x', true)", [id]);
  const link = (await requestPasswordReset(email)).token!;
  assert.ok(link);
  const confirmed = await confirmSignupToken(begun.devToken!, meta);
  assert.ok("ticket" in confirmed);
  assert.equal(await sessions(id), 0);
  assert.equal((await query("SELECT 1 FROM user_mfa WHERE user_id = $1", [id])).rows.length, 0);
  assert.deepEqual(await resetPassword(link, NEXT, NEXT), { ok: false, error: "expired" });
});

test("MGT-159: a reset before the address is confirmed leaves the confirmation as the step that sets the password", async t => {
  const email = address();
  const begun = await startSignup({ email, password: BEGUN, confirm: BEGUN, partnerCode: "", origin, meta, consent: true, v3: true });
  assert.ok(begun.ok && "devToken" in begun && begun.devToken);
  assert.ok((await resetPassword((await requestPasswordReset(email)).token!, OWN, OWN)).ok);
  const id = await idOf(email);
  await query("UPDATE auth.users SET email_confirmed_at = now() WHERE id = $1", [id]);
  assert.equal(await answer(email, OWN), "unconfirmed");
  provider();
  t.mock.method(globalThis, "fetch", async () => Response.json({ user: { id, email } }));
  const confirmed = await confirmSupabaseTokenHash(randomUUID(), "signup", meta);
  local();
  assert.ok("ticket" in confirmed);
  assert.ok((await setSignupPassword({ ticket: confirmed.ticket as string, password: OWN, confirm: OWN }, meta)).ok);
  assert.deepEqual([await answer(email, BEGUN), await answer(email, OWN)], ["invalid", "signed in"]);
});

test("MGT-159: confirmed at the provider and not finished here, asking for the mail again brings one that sets the password", async () => {
  const email = address();
  const begun = await startSignup({ email, password: BEGUN, confirm: BEGUN, partnerCode: "", origin, meta, consent: true, v3: true });
  assert.ok(begun.ok);
  const id = await idOf(email), resets = async () => (await query("SELECT 1 FROM auth_password_resets WHERE user_id = $1", [id])).rows.length;
  await query("UPDATE auth.users SET email_confirmed_at = now() WHERE id = $1", [id]);
  assert.equal(await answer(email, BEGUN), "unconfirmed");
  assert.deepEqual([await resets(), await resendSignup(email, origin), await resets()], [0, { devToken: null }, 1]);
  assert.ok((await resetPassword((await requestPasswordReset(email)).token!, OWN, OWN)).ok);
  assert.deepEqual([await answer(email, BEGUN), await answer(email, OWN)], ["invalid", "signed in"]);
  // Finished: asking again brings nothing.
  const before = await resets();
  assert.deepEqual([await resendSignup(email, origin), await resets()], [{ devToken: null }, before]);
});

test("MGT-159: an account that already works in a company signs in as before, also without the note of its confirmation", async () => {
  const email = address();
  const begun = await startSignup({ email, password: OWN, confirm: OWN, partnerCode: "", origin, meta, consent: true, v3: true });
  assert.ok(begun.ok);
  const id = await idOf(email);
  await query("UPDATE auth.users SET email_confirmed_at = now() WHERE id = $1", [id]);
  assert.equal(await answer(email, OWN), "unconfirmed");
  await query("INSERT INTO org_members(org_id, user_id, role, status) SELECT id, $1, 'manager', 'active' FROM organizations ORDER BY id LIMIT 1", [id]);
  assert.equal(await answer(email, OWN), "signed in");
});

for (const v3 of [false, true]) for (const reset of ["before", "after"] as const) {
  test(`MGT-159 ${v3 ? "3.0" : "2.0"}: after a change of the address its mailbox sets the password, also with a reset ${reset} the change`, async () => {
    await query("INSERT INTO platform_settings(key, value) VALUES ('brand_v3_signup', $1::jsonb) ON CONFLICT (key) DO UPDATE SET value = excluded.value", [JSON.stringify({ enabled: v3 })]);
    const first = address(), last = address();
    const begun = await startSignup({ email: first, password: BEGUN, confirm: BEGUN, partnerCode: "", origin, meta, consent: true, ...(v3 ? { v3: true } : {}) });
    assert.ok(begun.ok && "status" in begun && begun.status === "verify");
    const link = (await requestPasswordReset(first)).token!;
    if (reset === "before") assert.ok((await resetPassword(link, NEXT, NEXT)).ok);
    const changed = await changeSignupEmail({ currentEmail: first, nextEmail: last, password: reset === "before" ? NEXT : BEGUN, origin, ...(v3 ? { v3: true } : {}) });
    assert.ok(changed.ok && changed.devToken);
    if (reset === "after") await resetPassword(link, NEXT, NEXT);
    const confirmed = await confirmSignupToken(changed.devToken, meta);
    assert.ok("ticket" in confirmed);
    assert.equal(await answer(last, NEXT), "invalid");
    assert.ok((await setSignupPassword({ ticket: confirmed.ticket as string, password: OWN, confirm: OWN }, meta)).ok);
    assert.deepEqual([await answer(last, NEXT), await answer(last, OWN)], ["invalid", "signed in"]);
  });
}

test("MGT-159: an invitation takes the password of a sign-up once that is confirmed", async () => {
  process.env.TEAM_INVITES_ORG_ALLOWLIST = ORG_ID;
  const admin = { userId: USERS.admin, sessionId: "x", email: "", name: "x", kind: "staff", role: "admin", orgId: ORG_ID, liveOrgId: ORG_ID, environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null } as Parameters<typeof inviteMember>[0];
  for (const kind of ["team_member", "owner"] as const) {
    const email = address();
    const begun = await startSignup({ email, password: BEGUN, confirm: BEGUN, partnerCode: "", origin, meta, consent: true, v3: true });
    assert.ok(begun.ok && "devToken" in begun && begun.devToken);
    const id = await idOf(email);
    let token: string = randomUUID();
    if (kind === "team_member") token = (await inviteMember(admin, { email, name: "Synthetic", role: "manager" })).token;
    else {
      const contact = (await query<{ id: string }>(`INSERT INTO contacts (org_id, is_owner, display_name, email) VALUES ($1, true, 'Synthetic', $2) RETURNING id::text`, [ORG_ID, email])).rows[0].id;
      await query(`INSERT INTO invitations (org_id, kind, contact_id, email, code_hash, status, expires_at, invited_by) VALUES ($1, 'owner', $2, $3, $4, 'pending', now() + interval '7 days', $5)`,
        [ORG_ID, contact, email, hashInviteToken(token), USERS.manager]);
    }
    const join = async (password: string) => acceptInvite(token, "Synthetic", password, password, meta, "", "", true, true);
    const early = await join(BEGUN);
    assert.deepEqual([kind, early.ok, "error" in early && early.error, await sessions(id)], [kind, false, "auth", 0]);
    const confirmed = await confirmSignupToken(begun.devToken, meta);
    assert.ok("ticket" in confirmed);
    assert.ok((await setSignupPassword({ ticket: confirmed.ticket as string, password: OWN, confirm: OWN }, meta)).ok);
    const joined = await join(OWN);
    assert.deepEqual([kind, joined.ok, "error" in joined && joined.error], [kind, true, false]);
  }
});

for (const v3 of [false, true]) {
  test(`MGT-159 ${v3 ? "3.0" : "2.0"}: an address confirmed while it is being changed leaves no password behind`, async t => {
    await query("INSERT INTO platform_settings(key, value) VALUES ('brand_v3_signup', $1::jsonb) ON CONFLICT (key) DO UPDATE SET value = excluded.value", [JSON.stringify({ enabled: v3 })]);
    const first = address(), last = address();
    const begun = await startSignup({ email: first, password: BEGUN, confirm: BEGUN, partnerCode: "", origin, meta, consent: true, ...(v3 ? { v3: true } : {}) });
    assert.ok(begun.ok);
    const id = await idOf(first);
    provider();
    process.env.CONDOLA_ENV = "production"; // Production has no address list. The provider is mocked.
    process.env.SIGNUP_MAIL_VIA = "supabase";
    process.env.SUPABASE_SERVICE_ROLE_KEY = randomUUID();
    t.mock.method(globalThis, "fetch", async (_input: unknown, init?: RequestInit) => {
      if (init?.method === "PUT") await query("UPDATE auth.users SET email = $2, email_confirmed_at = now() WHERE id = $1", [id, last]);
      return Response.json({ id, email: init?.method === "PUT" ? last : first });
    });
    const changed = await changeSignupEmail({ currentEmail: first, nextEmail: last, password: BEGUN, origin });
    local(); delete process.env.SIGNUP_MAIL_VIA; delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    assert.deepEqual(changed, { ok: false, error: "required" });
    assert.equal(await answer(last, BEGUN), "invalid");
    assert.ok((await resetPassword((await requestPasswordReset(last)).token!, OWN, OWN)).ok);
    assert.equal(await answer(last, OWN), "signed in");
  });
}

for (const v3 of [false, true]) for (const kind of ["reset of the address before", "own confirmation of the new address", "lost answer"] as const) {
  test(`MGT-159 ${v3 ? "3.0" : "2.0"}: a change of the address that meets a confirmation, with the ${kind}`, async t => {
    await query("INSERT INTO platform_settings(key, value) VALUES ('brand_v3_signup', $1::jsonb) ON CONFLICT (key) DO UPDATE SET value = excluded.value", [JSON.stringify({ enabled: v3 })]);
    const first = address(), last = address();
    const begun = await startSignup({ email: first, password: BEGUN, confirm: BEGUN, partnerCode: "", origin, meta, consent: true, ...(v3 ? { v3: true } : {}) });
    assert.ok(begun.ok);
    const id = await idOf(first), link = (await requestPasswordReset(first)).token!;
    provider();
    process.env.CONDOLA_ENV = "production"; // Production has no address list. The provider is mocked.
    process.env.SIGNUP_MAIL_VIA = "supabase";
    process.env.SUPABASE_SERVICE_ROLE_KEY = randomUUID();
    t.mock.method(globalThis, "fetch", async (_input: unknown, init?: RequestInit) => {
      if (init?.method !== "PUT") return Response.json({ id, email: first });
      if (JSON.parse(String(init.body)).password) return new Response("", { status: 503 }); // Then the row here is written.
      await query("UPDATE auth.users SET email = $2, email_confirmed_at = now() WHERE id = $1", [id, last]);
      if (kind === "own confirmation of the new address") {
        await query("INSERT INTO funnel_events(event_type, user_id, email) VALUES ('email_confirmed', $1, $2)", [id, last]);
        await query("UPDATE auth.users SET encrypted_password = crypt($2, gen_salt('bf')) WHERE id = $1", [id, OWN]);
        return Response.json({ id, email: last });
      }
      assert.equal((await resetPassword(link, NEXT, NEXT)).ok, false);
      await query("INSERT INTO auth_sessions(user_id, token_hash, expires_at) VALUES ($1, $2, now() + interval '1 day')", [id, randomUUID()]);
      if (kind === "lost answer") throw new Error("connection lost");
      return Response.json({ id, email: last });
    });
    await changeSignupEmail({ currentEmail: first, nextEmail: last, password: BEGUN, origin }).catch(() => null);
    local(); delete process.env.SIGNUP_MAIL_VIA; delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (kind !== "own confirmation of the new address") assert.equal(await sessions(id), 0);
    assert.equal((await resetPassword(link, NEXT, NEXT)).ok, false);
    assert.deepEqual([await answer(last, BEGUN), await answer(last, NEXT)], [kind === "lost answer" ? "unconfirmed" : "invalid", "invalid"]);
    if (kind === "own confirmation of the new address") return assert.equal(await answer(last, OWN), "signed in");
    assert.ok((await resetPassword((await requestPasswordReset(last)).token!, OWN, OWN)).ok);
    assert.equal(await answer(last, OWN), "signed in");
  });
}

for (const v3 of [false, true]) for (const moved of [false, true]) {
  test(`MGT-159 ${v3 ? "3.0" : "2.0"}: the provider's link of a reset before the confirmation ${moved ? "ends with a change of the address" : "sets the password once"}`, async t => {
    await query("ALTER TABLE auth.users ADD COLUMN IF NOT EXISTS recovery_sent_at timestamptz");
    await query("INSERT INTO platform_settings(key, value) VALUES ('brand_v3_signup', $1::jsonb) ON CONFLICT (key) DO UPDATE SET value = excluded.value", [JSON.stringify({ enabled: v3 })]);
    const first = address(), last = address(), link = randomUUID();
    const begun = await startSignup({ email: first, password: BEGUN, confirm: BEGUN, partnerCode: "", origin, meta, consent: true, ...(v3 ? { v3: true } : {}) });
    assert.ok(begun.ok);
    const id = await idOf(first), now = moved ? last : first;
    await query("UPDATE auth.users SET recovery_token = $2, recovery_sent_at = now() WHERE id = $1", [id, link]);
    provider();
    process.env.CONDOLA_ENV = "production"; // Production has no address list. The provider is mocked.
    process.env.SIGNUP_MAIL_VIA = "supabase";
    process.env.SUPABASE_SERVICE_ROLE_KEY = randomUUID();
    t.mock.method(globalThis, "fetch", async (input: unknown, init?: RequestInit) => {
      const path = new URL(String(input)).pathname, body = init?.body ? JSON.parse(String(init.body)) as { email?: string; password?: string } : {};
      if (path.endsWith("/verify")) await query("UPDATE auth.users SET email_confirmed_at = now(), recovery_token = '' WHERE id = $1", [id]);
      if (init?.method === "PUT" && body.password) return new Response("", { status: 503 }); // Then the row here is written.
      if (init?.method === "PUT") await query("UPDATE auth.users SET email = $2 WHERE id = $1", [id, body.email]);
      return Response.json({ id, email: (await query<{ email: string }>("SELECT email FROM auth.users WHERE id = $1", [id])).rows[0].email });
    });
    if (moved) assert.ok((await changeSignupEmail({ currentEmail: first, nextEmail: last, password: BEGUN, origin })).ok);
    const set = await completePasswordReset({ tokenHash: link, type: "recovery", password: OWN, confirm: OWN });
    local(); delete process.env.SIGNUP_MAIL_VIA; delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    assert.equal(set.ok, !moved);
    assert.deepEqual([await answer(now, BEGUN), await answer(now, OWN)], moved ? ["unconfirmed", "invalid"] : ["invalid", "signed in"]);
  });
}

test("MGT-159: a provider that confirms without a mail doesn't replace the mailbox", async t => {
  await query("INSERT INTO platform_settings(key, value) VALUES ('brand_v3_signup', $1::jsonb) ON CONFLICT (key) DO UPDATE SET value = excluded.value", [JSON.stringify({ enabled: true })]);
  const email = address();
  provider();
  process.env.CONDOLA_ENV = "production"; // Production has no address list. The provider is mocked.
  process.env.SIGNUP_MAIL_VIA = "supabase";
  t.mock.method(globalThis, "fetch", async (input: unknown, init?: RequestInit) => {
    if (new URL(String(input)).pathname !== "/auth/v1/signup") return Response.json({});
    const id = randomUUID(), body = JSON.parse(String(init?.body)) as { email: string; password: string };
    await query("INSERT INTO auth.users(id, email, encrypted_password, email_confirmed_at, role, aud) VALUES ($1, $2, crypt($3, gen_salt('bf')), now(), 'authenticated', 'authenticated')", [id, body.email, body.password]);
    return Response.json({ user: { id, email: body.email, email_confirmed_at: new Date() } });
  });
  const begun = await startSignup({ email, password: BEGUN, confirm: BEGUN, partnerCode: "", origin, meta, consent: true, v3: true });
  local(); delete process.env.SIGNUP_MAIL_VIA;
  assert.ok(begun.ok && begun.status === "verify" && !("token" in begun));
  const id = await idOf(email);
  assert.deepEqual([await sessions(id), await answer(email, BEGUN)], [0, "unconfirmed"]);
  assert.equal((await query("SELECT 1 FROM auth_password_resets WHERE user_id = $1", [id])).rows.length, 1);
  assert.ok((await resetPassword((await requestPasswordReset(email)).token!, OWN, OWN)).ok);
  assert.deepEqual([await answer(email, BEGUN), await answer(email, OWN)], ["invalid", "signed in"]);
});

test("MGT-159: a company created without the password of the sign-up doesn't take that password along", async () => {
  await query("INSERT INTO platform_settings(key, value) VALUES ('brand_v3_signup', $1::jsonb) ON CONFLICT (key) DO UPDATE SET value = excluded.value", [JSON.stringify({ enabled: true })]);
  const firm = async (settled: boolean) => {
    const email = address();
    const begun = await startSignup({ email, password: BEGUN, confirm: BEGUN, partnerCode: "", origin, meta, consent: true, v3: true });
    assert.ok(begun.ok && "proof" in begun && "devToken" in begun && begun.devToken);
    const id = await idOf(email);
    if (settled) assert.ok((await confirmSignupToken(begun.devToken, meta, begun.proof)).ok);
    else {
      await query("UPDATE auth.users SET email_confirmed_at = now() WHERE id = $1", [id]);
      await createSession(id, true, meta); // As LINE signs somebody in.
    }
    const made = await createFirm({ userId: id, email, kind: "firm", name: `Synthetic ${randomUUID()}`, contactName: "Tester", phone: "0912345678", partnerCode: "", country: "TW", v3: true });
    assert.ok(made.ok, JSON.stringify(made));
    assert.equal(await sessions(id), 1);
    return email;
  };
  assert.equal(await answer(await firm(true), BEGUN), "signed in");
  const email = await firm(false);
  assert.equal(await answer(email, BEGUN), "invalid");
  assert.ok((await resetPassword((await requestPasswordReset(email)).token!, OWN, OWN)).ok);
  assert.equal(await answer(email, OWN), "signed in");
});

test("MGT-159: the new password doesn't sign in when the address changes while it is saved", async t => {
  const first = address(), last = address();
  const begun = await startSignup({ email: first, password: BEGUN, confirm: BEGUN, partnerCode: "", origin, meta, consent: true, v3: true });
  assert.ok(begun.ok && "devToken" in begun && begun.devToken);
  const id = await idOf(first), confirmed = await confirmSignupToken(begun.devToken, meta);
  assert.ok("ticket" in confirmed);
  provider();
  process.env.SUPABASE_SERVICE_ROLE_KEY = randomUUID();
  t.mock.method(globalThis, "fetch", async () => {
    await query("UPDATE auth.users SET email = $2 WHERE id = $1", [id, last]);
    return new Response("", { status: 503 }); // Then the row here is written.
  });
  const set = await setSignupPassword({ ticket: confirmed.ticket as string, password: OWN, confirm: OWN }, meta);
  local(); delete process.env.SUPABASE_SERVICE_ROLE_KEY;
  assert.deepEqual([set.ok, "error" in set && set.error, await sessions(id), await answer(last, OWN)], [false, "expired", 0, "unconfirmed"]);
  assert.ok((await resetPassword((await requestPasswordReset(last)).token!, NEXT, NEXT)).ok);
  assert.equal(await answer(last, NEXT), "signed in");
});

test("MGT-159: the confirmation of an address the account no longer has does not count for the new one", async () => {
  const first = address(), last = address();
  const begun = await startSignup({ email: first, password: BEGUN, confirm: BEGUN, partnerCode: "", origin, meta, consent: true, v3: true });
  assert.ok(begun.ok && "proof" in begun);
  const id = await idOf(first);
  await query("UPDATE auth.users SET email_confirmed_at = now() WHERE id = $1", [id]);
  await query("INSERT INTO funnel_events(event_type, user_id, email) VALUES ('email_confirmed', $1, $2)", [id, first]);
  assert.equal(await answer(first, BEGUN), "signed in");
  await query("UPDATE auth.users SET email = $2 WHERE id = $1", [id, last]);
  assert.equal(await answer(last, BEGUN), "unconfirmed");
});

test("MGT-159: a second sign-up sends the mail again within the limit, and its answer is that of a new address", async t => {
  const known = address(), fresh = address();
  const begun = await startSignup({ email: known, password: BEGUN, confirm: BEGUN, partnerCode: "", origin, meta, consent: true, v3: true });
  assert.ok(begun.ok);
  provider();
  process.env.CONDOLA_ENV = "production"; // Production has no address list. The provider is mocked.
  process.env.SIGNUP_MAIL_VIA = "supabase";
  const calls: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: unknown, init?: RequestInit) => {
    const path = new URL(String(input)).pathname, body = JSON.parse(String(init?.body)) as { email: string; password?: string };
    calls.push(`${path} ${body.email === known ? "known" : "new"}`);
    if (path !== "/auth/v1/signup") return Response.json({});
    const id = randomUUID();
    await query("INSERT INTO auth.users(id, email, encrypted_password, role, aud) VALUES ($1, $2, crypt($3, gen_salt('bf')), 'authenticated', 'authenticated')", [id, body.email, body.password]);
    return Response.json({ id, email: body.email, email_confirmed_at: null });
  });
  const start = async (email: string) => {
    const result = await startSignup({ email, password: OWN, confirm: OWN, partnerCode: "", origin, meta, consent: true, v3: true });
    return Object.fromEntries(Object.entries(result).map(([key, value]) => [key, key === "proof" ? String(value).length : value === email ? "the address" : value]));
  };
  const plain = await start(fresh);
  assert.deepEqual(await start(known), plain);
  assert.deepEqual(calls, ["/auth/v1/signup new"], "a mail has just gone out");
  await query("UPDATE signup_verifications SET created_at = now() - interval '10 minutes' WHERE email = $1", [known]);
  assert.deepEqual(await start(known), plain);
  assert.deepEqual(calls, ["/auth/v1/signup new", "/auth/v1/resend known"]);
});

for (const provided of ["done", "refused", "lost"] as const) {
  test(`MGT-159 3.0: a mistyped address is corrected, the provider's answer is ${provided}`, { timeout: 30_000 }, async t => {
    await query("INSERT INTO platform_settings(key, value) VALUES ('brand_v3_signup', $1::jsonb) ON CONFLICT (key) DO UPDATE SET value = excluded.value", [JSON.stringify({ enabled: true })]);
    // As at the provider: the local stand-in has neither.
    await query("ALTER TABLE auth.users ADD COLUMN IF NOT EXISTS recovery_sent_at timestamptz");
    await query(`CREATE TABLE IF NOT EXISTS auth.one_time_tokens (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid NOT NULL,
      token_type text NOT NULL, token_hash text NOT NULL, created_at timestamp NOT NULL DEFAULT now())`);
    const first = address(), last = address(), signupHash = randomUUID(), resetHash = randomUUID();
    const begun = await startSignup({ email: first, password: BEGUN, confirm: BEGUN, partnerCode: "", origin, meta, consent: true, v3: true });
    assert.ok(begun.ok && "proof" in begun && "devToken" in begun && begun.devToken);
    const id = await idOf(first), ours = (await requestPasswordReset(first)).token!;
    await query("UPDATE auth.users SET recovery_token = $2, recovery_sent_at = now() WHERE id = $1", [id, resetHash]);
    await query("INSERT INTO auth.one_time_tokens(user_id, token_type, token_hash) VALUES ($1, 'recovery_token', $2), ($1, 'confirmation_token', $3)", [id, resetHash, randomUUID()]);
    await query("UPDATE signup_verifications SET created_at = now() - interval '10 minutes' WHERE user_id = $1", [id]); // The next mail needn't wait.
    provider();
    Object.assign(process.env, { CONDOLA_ENV: "production", SUPABASE_SERVICE_ROLE_KEY: randomUUID(), MAIL_PROVIDER: "cloudflare", CONDOLA_SITE_URL: "https://staging.condola.app" }); // Nothing leaves the test.
    delete process.env.SIGNUP_MAIL_VIA;
    const mails: { to: string; text: string }[] = [], asked: string[] = [];
    useEmailBinding({ async send(message) { mails.push({ to: String(message.to), text: message.text || "" }); return { messageId: randomUUID() }; } });
    t.mock.method(globalThis, "fetch", async (input: unknown, init?: RequestInit) => {
      const path = new URL(String(input)).pathname, method = init?.method ?? "GET";
      asked.push(`${method} ${path.split("/")[4] ?? path.split("/")[3]}`);
      if (method === "PUT" && provided === "refused") return new Response("{}", { status: 500 });
      if (method === "PUT") await query("UPDATE auth.users SET email = $2 WHERE id = $1", [id, (JSON.parse(String(init?.body)) as { email: string }).email]);
      if (method === "PUT" && provided === "lost") throw new Error("connection lost");
      if (path.endsWith("/verify")) await query("UPDATE auth.users SET email_confirmed_at = now() WHERE id = $1", [id]);
      const person = (await query<{ email: string; email_confirmed_at: Date | null }>("SELECT email, email_confirmed_at FROM auth.users WHERE id = $1", [id])).rows[0];
      return Response.json(path.endsWith("/verify") ? { user: { id, ...person } } : { id, ...person, ...(path.endsWith("/generate_link") ? { hashed_token: signupHash } : {}) });
    });
    const correct = async () => {
      const from = Date.now(), changed = await changeSignupEmail({ currentEmail: first, nextEmail: last, password: BEGUN, origin });
      assert.ok(Date.now() - from < 5_000, "it waited for itself");
      return changed;
    };
    try {
      const changed = await correct();
      assert.deepEqual(changed, provided === "refused" ? { ok: false, error: "required" }
        : provided === "lost" ? { ok: true, email: first, devToken: null, mail: "failed" } : { ok: true, email: last, devToken: null });
      // The links of a reset that went to the address before, ours and the provider's.
      const before = asked.length;
      assert.deepEqual(await resetPassword(ours, NEXT, NEXT), { ok: false, error: "expired" });
      assert.deepEqual(await completePasswordReset({ tokenHash: resetHash, type: "recovery", password: NEXT, confirm: NEXT }), { ok: false, error: "expired" });
      assert.equal(asked.length, before, "the provider isn't asked");
      assert.deepEqual((await query<{ token_type: string }>("SELECT token_type FROM auth.one_time_tokens WHERE user_id = $1", [id])).rows, [{ token_type: "confirmation_token" }]);
      if (provided === "refused") {
        assert.equal(mails.length, 0);
        const kept = await confirmSignupToken(begun.devToken, meta, begun.proof); // The address stays, and so does its mail.
        assert.ok(kept.ok && kept.token);
        local();
        return assert.equal(await answer(first, BEGUN), "signed in");
      }
      if (provided === "lost") {
        assert.equal(mails.length, 0);
        assert.deepEqual(await correct(), { ok: true, email: last, devToken: null }); // The person tries again.
      }
      assert.deepEqual(mails.map(mail => mail.to), [last]);
      const hash = /token_hash=([^&\s"]+)/.exec(mails[0].text)?.[1];
      assert.equal(hash, signupHash);
      const confirmed = await confirmSupabaseTokenHash(hash!, "signup", meta, begun.proof);
      assert.ok(confirmed.ok && confirmed.token);
      local();
      assert.equal(await answer(last, BEGUN), "signed in");
    } finally {
      useEmailBinding(null);
      for (const key of ["SUPABASE_SERVICE_ROLE_KEY", "MAIL_PROVIDER", "CONDOLA_SITE_URL"]) delete process.env[key];
    }
  });
}
