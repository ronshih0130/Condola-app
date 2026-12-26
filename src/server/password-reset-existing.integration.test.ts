/** PLT-81-AC11: a password reset is for accounts that already have a password, and for people who joined with LINE and
 * proved the address with our code. Disposable clone, fake transport and fake
 * Auth provider, real transactions. Every account here is made by the app's own steps. */
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import { completePasswordReset, describeRecoveryHash, describeReset, requestPasswordReset, resetPassword, verifyPassword } from "./auth";
import { fixture, line, meta, password, setup, staff, web } from "./b005-s2b-test-fixture";
import { buildStoredConsent } from "./consent";
import { addCoTenant } from "./cotenants";
import { query } from "./db";
import { createLease } from "./domain";
import { ORG_ID } from "./ids";
import { sendInviteEmailCode } from "./line/invite-email-code";
import { acceptLineLink } from "./line/login-link";
import { useEmailBinding as setEmailBinding } from "./mail";
import { MAIL_DAILY_KEY } from "./mail-limit";
import { issuePortalInvite } from "./portal-invite";
import { shownTerms } from "./shown-terms";
import { confirmSupabaseAccessToken, confirmSupabaseTokenHash, resendSignup, startSignup } from "./signup";
import { actionConfirmSupabaseHash } from "./signup-actions";
import { directoryContactEditView, editDirectoryContact } from "./tenant-directory-edit";
import { cloneTestDatabase } from "./test-database-clone";

const origin = "https://staging.condola.app", NEXT = "Another1234";
const address = () => `${randomUUID()}@example.com`;
const one = async (sql: string, args: unknown[] = []) => (await query(sql, args)).rows[0];
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const sent: string[] = [], asked: string[] = [];
let clone: Awaited<ReturnType<typeof cloneTestDatabase>>, cleanup: Awaited<ReturnType<typeof setup>>;
const saved = process.env;

test.before(async () => {
  clone = await cloneTestDatabase();
  process.env = { ...saved, HYPERDRIVE_ENABLED: "false" };
  cleanup = await setup();
  staff.consent = buildStoredConsent("reconsent");
  // Mail really goes out here, to the one address that is asked for, and each request takes one of the day's slots.
  Object.assign(process.env, { CONDOLA_ENV: "staging", MAIL_PROVIDER: "cloudflare", CONDOLA_SITE_URL: origin, ESIGN_EMAIL_SECRET: randomUUID(),
    MAIL_ALLOWED_UNTIL: new Date(Date.now() + 3_600_000).toISOString(), MAIL_DAILY_LIMIT: "200" });
  for (const key of ["tenant_directory_edit", "room_invite_v1"]) {
    await query("UPDATE platform_settings SET value=$2 WHERE key=$1", [key, { enabled: true, allowed_org_ids: [ORG_ID] }]);
    await query("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object($2::text,true) WHERE id=$1", [ORG_ID, key]);
  }
  await query("UPDATE platform_settings SET value=$1 WHERE key='plt59_line_join'", [{ enabled: true, allowed_org_ids: [ORG_ID], expires_at: "2099-01-01T00:00:00Z" }]);
  await query(`UPDATE organizations SET feature_flags=feature_flags||'{"brand_v2":true,"brand_v3":true,"plt59_line_join":true}'::jsonb WHERE id=$1`, [ORG_ID]);
  // The provider's own column; the local schema may not have it.
  await query("ALTER TABLE auth.users ADD COLUMN IF NOT EXISTS recovery_sent_at timestamptz");
  setEmailBinding({ send: async message => { sent.push(...[message.to].flat().map(String)); return { messageId: randomUUID() }; } });
});
test.after(async () => {
  setEmailBinding(null);
  try { await cleanup?.(); } finally { process.env = saved; await clone?.cleanup(); }
});

type Account = { user: string; email: string };
const accountOf = async (contact: string): Promise<Account> =>
  one(`SELECT u.id::text AS "user", u.email::text AS email FROM contacts c JOIN auth.users u ON u.id=c.user_id WHERE c.id=$1`, [contact]) as Promise<Account>;
async function room() {
  const property = randomUUID(), unit = randomUUID(), id = randomUUID();
  await query("INSERT INTO properties(id,org_id,name,country_code,currency,timezone) VALUES($1,$2,$3,'TW','TWD','Asia/Taipei')", [property, ORG_ID, property]);
  await query("INSERT INTO units(id,org_id,property_id,label,rental_mode) VALUES($1,$2,$3,'U','by_room')", [unit, ORG_ID, property]);
  await query("INSERT INTO rooms(id,org_id,unit_id,label,room_type) VALUES($1,$2,$3,'R','suite')", [id, ORG_ID, unit]);
  return id;
}
async function lease() {
  const made = await createLease(staff, { roomId: await room(), tenantName: "Fixture", tenantPhone: "+12025550101", tenantEmail: address(),
    lineUserId: "", startDate: "2027-03-01", endDate: "2028-02-29", rentMajor: 9000, depositMonths: 2, depositReason: "", dueDay: 5,
    splitMethod: "even", periodStart: "2027-03-01", periodEnd: "2027-03-31", billTotalMajor: null, usageKwh: null, rateMajor: null,
    rateSource: "fixed_rate", overrideReason: "", subUsages: [], idempotencyKey: randomUUID() }, undefined, true);
  const contact = (await one("SELECT id::text FROM contacts WHERE org_id=$1 AND user_id=$2", [ORG_ID, made.tenantUserId])).id as string;
  return { lease: made.leaseId, contact };
}

/** Each way the app makes a sign-in without a password. */
const WAYS: Record<string, () => Promise<Account>> = {
  "a new lease": async () => accountOf((await lease()).contact),
  "a second tenant": async () => {
    const added = await addCoTenant(staff, { leaseId: (await lease()).lease, idempotencyKey: randomUUID(), name: "Second", phone: "+12025550102", email: address() });
    assert.ok(added.state === "saved", JSON.stringify(added));
    return accountOf(added.contactId);
  },
  "a corrected Email": async () => {
    const { contact } = await lease(), before = await accountOf(contact), view = await directoryContactEditView(staff, contact);
    assert.ok(view.state === "enabled");
    const email = address(), saved = await editDirectoryContact(staff, { contactId: contact, requestId: randomUUID(), expected: view.expected,
      name: view.name, email, phone: view.phone ?? "" }, "v3");
    assert.ok(saved.status === "recorded" && saved.outcome === "changed", JSON.stringify(saved));
    const after = await accountOf(contact);
    assert.deepEqual(after, { user: before.user, email });
    return after;
  },
  "joining with LINE": async () => {
    const { lease: leaseId, contact } = await lease();
    const invite = await issuePortalInvite(staff, { kind: "tenant", contactId: contact, pageId: leaseId, leaseId }, origin);
    assert.ok(!invite.activated);
    const joined = await line({ token: invite.token, id: "", contact, lease: leaseId, email: "", kind: "tenant" });
    await joined.callback(await joined.start());
    assert.equal(await joined.run(true, "true"), 200);
    assert.equal((await query("SELECT 1 FROM invitations WHERE contact_id=$1 AND status='accepted'", [contact])).rowCount, 1);
    return accountOf(contact);
  },
};
/** Joined with LINE, on an account that asks for our code from the mail first (PLT-59). */
async function withCode(enter = true): Promise<Account> {
  const { lease: leaseId, contact } = await lease(), account = await accountOf(contact);
  // Somebody has signed in to this account before, so LINE alone doesn't open it.
  // Spec-Change: PLT-59, an unused account that holds something at another company opens with that company's invitation.
  await query("UPDATE auth.users SET last_sign_in_at=now() WHERE id=$1", [account.user]);
  const invite = await issuePortalInvite(staff, { kind: "tenant", contactId: contact, pageId: leaseId, leaseId }, origin);
  assert.ok(!invite.activated);
  const joining = await line({ token: invite.token, id: "", contact, lease: leaseId, email: "", kind: "tenant" });
  await joining.callback(await joining.start());
  let code = "";
  await sendInviteEmailCode(joining.flow, joining.proof, async message => {
    assert.equal(message.to, account.email);
    code = /驗證碼是 (\d{6})，/.exec(message.text)![1];
    return { ok: true, messageId: randomUUID(), provider: "cloudflare" };
  });
  if (enter) await acceptLineLink({ flow: joining.flow, emailCode: code, consentTextKey: "line.binding.v1", portalConsent: "true", shownTerms: await shownTerms() }, joining.proof, joining.resolve, meta, "invite");
  if (!enter) await query("UPDATE auth.users SET last_sign_in_at=NULL WHERE id=$1", [account.user]);
  const codes = (await query("SELECT consumed_at IS NOT NULL AS entered FROM app.plt59_email_codes WHERE user_id=$1", [account.user])).rows;
  assert.deepEqual(codes, [{ entered: enter }]);
  return account;
}
async function withPassword(): Promise<Account> {
  const f = await fixture();
  assert.ok((await web(f)).ok);
  return accountOf(f.contact);
}

/** The fake provider: it knows every address, and accepts every link and token of `user`. */
function provider(t: { mock: { method: typeof test.mock.method } }, user?: Account) {
  Object.assign(process.env, { SUPABASE_URL: "https://auth.example.test", SUPABASE_SERVICE_ROLE_KEY: "synthetic", SUPABASE_ANON_KEY: "synthetic" });
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    const path = new URL(String(input)).pathname;
    asked.push(path);
    if (path.endsWith("/generate_link")) return Response.json({ id: randomUUID(), hashed_token: "h".repeat(40), verification_type: "recovery" });
    if (path.endsWith("/verify") || path.endsWith("/user")) return Response.json({ id: user?.user, email: user?.email, email_confirmed_at: new Date() });
    return new Response("{}", { status: 404 }); // The app then writes the password itself, as without a provider.
  });
}
function noProvider() { for (const name of ["SUPABASE_URL", "NEXT_PUBLIC_SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY", "SUPABASE_ANON_KEY"]) delete process.env[name]; }
/** What a reset or a sign-in would leave behind. */
const state = (user: string) => one(`SELECT coalesce(encrypted_password,'') AS password, last_sign_in_at,
  (SELECT count(*)::int FROM auth_password_resets r WHERE r.user_id=u.id AND r.used_at IS NULL) AS links,
  (SELECT count(*)::int FROM auth_sessions s WHERE s.user_id=u.id AND s.revoked_at IS NULL) AS sessions,
  (SELECT count(*)::int FROM auth_challenges c WHERE c.user_id=u.id) AS steps,
  (SELECT count(*)::int FROM audit_log a WHERE a.actor_user_id=u.id) AS audits FROM auth.users u WHERE u.id=$1`, [user]);
const slots = async () => (await one("SELECT coalesce(sum(attempts),0)::int AS n FROM app.b033_line_limits WHERE key_hash=$1", [MAIL_DAILY_KEY])).n as number;
async function ask(email: string) {
  sent.length = asked.length = 0;
  process.env.MAIL_ALLOWED_RECIPIENTS = email.toLowerCase(); // A mail to this address would go out.
  const before = await slots(), answer = await requestPasswordReset(email, origin);
  return { answer, sent: [...sent], asked: [...asked], slots: await slots() - before };
}
const NOBODY = { answer: { token: null }, sent: [], asked: [], slots: 1 };
/** Asking, a link of ours and one of the provider's all do nothing, with the same answers as for an unknown address. */
async function refused(t: Parameters<typeof provider>[0], account: Account) {
  const link = randomUUID(), recovery = randomUUID(), expired = { ok: false, error: "expired" };
  await query("INSERT INTO auth_password_resets(user_id,token_hash,expires_at) VALUES($1,$2,now()+interval '1 hour')", [account.user, hash(link)]);
  await query("UPDATE auth.users SET recovery_token=$2, recovery_sent_at=now() WHERE id=$1", [account.user, recovery]);
  const before = await state(account.user);
  assert.equal(before.password, "");
  assert.deepEqual([await ask(account.email), await ask(address())], [NOBODY, NOBODY]);
  assert.equal(await describeReset(link), "expired");
  assert.deepEqual(await resetPassword(link, NEXT, NEXT), expired);
  provider(t, account);
  assert.deepEqual([await ask(account.email), await ask(address())], [NOBODY, NOBODY]);
  assert.equal(await describeRecoveryHash(recovery, "recovery"), "expired");
  assert.deepEqual(await completePasswordReset({ tokenHash: recovery, type: "recovery", password: NEXT, confirm: NEXT }), expired);
  assert.deepEqual(asked, []);
  assert.deepEqual(await state(account.user), before);
}
const jwt = () => {
  const iat = Math.floor(Date.now() / 1000);
  return [randomUUID(), Buffer.from(JSON.stringify({ iat, exp: iat + 60 })).toString("base64url"), randomUUID()].join(".");
};

test.beforeEach(noProvider);

for (const [way, make] of Object.entries(WAYS)) {
  test(`PLT-81-AC11 ${way}: a reset request is answered like an address without an account`, async t => {
    const account = await make(), before = await state(account.user);
    assert.equal(before.password, "");
    const nobody = { answer: { token: null }, sent: [], asked: [], slots: 1 };
    assert.deepEqual([await ask(account.email), await ask(address())], [nobody, nobody], "answered like an address without an account");
    provider(t);
    assert.deepEqual([await ask(account.email.toUpperCase()), await ask(address())], [nobody, nobody], "answered like an address without an account");
    assert.deepEqual(await state(account.user), before);
  });

  test(`PLT-81-AC11 ${way}: a link from before, or one of the provider's own, sets no first password and signs nobody in`, async t => {
    const account = await make(), link = randomUUID(), recovery = randomUUID();
    await query("INSERT INTO auth_password_resets(user_id,token_hash,expires_at) VALUES($1,$2,now()+interval '1 hour')", [account.user, hash(link)]);
    await query("UPDATE auth.users SET recovery_token=$2, recovery_sent_at=now() WHERE id=$1", [account.user, recovery]);
    const before = await state(account.user), expired = { ok: false, error: "expired" };
    assert.equal(before.password, "");
    assert.equal(await describeReset(link), "expired");
    assert.deepEqual(await resetPassword(link, NEXT, NEXT), expired);
    provider(t, account); asked.length = 0;
    assert.equal(await describeRecoveryHash(recovery, "recovery"), "expired");
    assert.deepEqual(await completePasswordReset({ tokenHash: recovery, type: "recovery", password: NEXT, confirm: NEXT }), expired);
    assert.deepEqual(asked, [], "the provider's link is not spent");
    assert.deepEqual(await confirmSupabaseTokenHash(recovery, "email", meta), expired);
    assert.deepEqual(await confirmSupabaseTokenHash(recovery, "signup", meta), expired);
    assert.deepEqual(await confirmSupabaseAccessToken(jwt(), meta), expired);
    assert.deepEqual(await state(account.user), before);
  });
}

test("PLT-81-AC11 an account with a password keeps its reset, with and without a provider", async t => {
  const account = await withPassword();
  const local = await ask(account.email);
  assert.ok(local.answer.token);
  assert.deepEqual([local.sent, local.asked], [[account.email], []]);
  assert.equal(await describeReset(local.answer.token!), "ready");
  assert.equal((await resetPassword(local.answer.token!, NEXT, NEXT)).ok, true);
  assert.equal(await verifyPassword(account.email, NEXT), account.user);

  provider(t, account);
  assert.deepEqual(await ask(account.email), { answer: { token: null }, sent: [account.email], asked: ["/auth/v1/admin/generate_link"], slots: 1 });
  const recovery = randomUUID();
  await query("UPDATE auth.users SET recovery_token=$2, recovery_sent_at=now() WHERE id=$1", [account.user, recovery]);
  assert.equal(await describeRecoveryHash(recovery, "recovery"), "ready");
  assert.equal((await completePasswordReset({ tokenHash: recovery, type: "recovery", password, confirm: password })).ok, true);
  noProvider();
  assert.equal(await verifyPassword(account.email, password), account.user);
});

test("PLT-81-AC11 joining with the invitation still sets the password of a prepared sign-in", async () => {
  const { lease: leaseId, contact } = await lease(), account = await accountOf(contact);
  const invite = await issuePortalInvite(staff, { kind: "tenant", contactId: contact, pageId: leaseId, leaseId }, origin);
  assert.ok(!invite.activated);
  assert.ok((await web({ token: invite.token, id: "", contact, lease: leaseId, email: "", kind: "tenant" })).ok);
  assert.equal(await verifyPassword(account.email, password), account.user);
  assert.deepEqual((await ask(account.email)).sent, [account.email]);
});

test("PLT-81-AC11 joined with LINE and entered the code: the reset sets the first password, LINE stays, sessions end", async t => {
  const lineOf = (user: string) => one(`SELECT (SELECT jsonb_agg(to_jsonb(i)) FROM app.b033_line_identities i WHERE i.user_id=$1) AS identities,
    (SELECT jsonb_agg(to_jsonb(l)) FROM line_account_links l JOIN app.b033_line_identities i ON i.id=l.login_identity_id WHERE i.user_id=$1) AS links`, [user]);
  for (const hosted of [false, true]) {
    noProvider();
    const account = await withCode(), before = await state(account.user), connected = await lineOf(account.user);
    assert.deepEqual([before.password, before.sessions], ["", 1]);
    assert.equal(connected.identities[0].status, "linked");
    assert.equal(connected.links[0].status, "linked");
    if (hosted) {
      const recovery = randomUUID();
      provider(t, account);
      assert.deepEqual(await ask(account.email), { answer: { token: null }, sent: [account.email], asked: ["/auth/v1/admin/generate_link"], slots: 1 }, "the reset stayed away");
      await query("UPDATE auth.users SET recovery_token=$2, recovery_sent_at=now() WHERE id=$1", [account.user, recovery]);
      assert.equal(await describeRecoveryHash(recovery, "recovery"), "ready");
      assert.equal((await completePasswordReset({ tokenHash: recovery, type: "recovery", password: NEXT, confirm: NEXT })).ok, true);
      noProvider();
    } else {
      const { answer, sent } = await ask(account.email);
      assert.deepEqual(sent, [account.email], "the reset stayed away");
      assert.equal(await describeReset(answer.token!), "ready");
      assert.deepEqual(await resetPassword(answer.token!, NEXT, NEXT), { ok: true, othersEnded: true });
    }
    assert.equal(await verifyPassword(account.email, NEXT), account.user);
    assert.deepEqual(await lineOf(account.user), connected);
    assert.equal((await state(account.user)).sessions, 0);
  }
});

test("PLT-81-AC11 a code that was sent and never entered proves nothing", async t => refused(t, await withCode(false)));

test("PLT-81-AC11 a code proves the address of then, for that account only", async t => {
  const account = await withCode(), proved = account.email, now = address();
  await query("UPDATE auth.users SET email=$2 WHERE id=$1", [account.user, now]);
  await refused(t, { user: account.user, email: now });
  noProvider();
  // Another account has the proved address now.
  const other = await accountOf((await lease()).contact);
  await query("UPDATE auth.users SET email=$2 WHERE id=$1", [other.user, proved]);
  await refused(t, { user: other.user, email: proved });
});

test("PLT-81-AC11 when the codes can't be read, the reset refuses, with the same answers as ever", async t => {
  const logged = t.mock.method(console, "error", () => {});
  const account = await withCode();
  for (const broken of [
    "ALTER TABLE app.plt59_email_codes_away RENAME COLUMN email_hash TO away", // No table of this name: 42P01.
    // The table is there, and reading it fails.
    "CREATE VIEW app.plt59_email_codes AS SELECT user_id, consumed_at, (1/(length(away)-64))::text AS email_hash FROM app.plt59_email_codes_away",
  ]) {
    if (broken.startsWith("ALTER")) await query("ALTER TABLE app.plt59_email_codes RENAME TO plt59_email_codes_away");
    await query(broken);
    noProvider();
    logged.mock.resetCalls();
    await refused(t, account);
    // One line for a link of the provider, and nothing in it that names the person or the link.
    const recovery = randomUUID();
    await query("UPDATE auth.users SET recovery_token=$2, recovery_sent_at=now() WHERE id=$1", [account.user, recovery]);
    logged.mock.resetCalls();
    assert.equal(await describeRecoveryHash(recovery, "recovery"), "expired");
    assert.equal(logged.mock.callCount(), 1, "the log says so");
    const line = JSON.stringify(logged.mock.calls[0].arguments);
    for (const secret of [recovery, account.user, account.email]) assert.ok(!line.includes(secret));
  }
  await query("DROP VIEW app.plt59_email_codes");
  await query("ALTER TABLE app.plt59_email_codes_away RENAME COLUMN away TO email_hash");
  await query("ALTER TABLE app.plt59_email_codes_away RENAME TO plt59_email_codes");
  noProvider();
  assert.deepEqual((await ask(account.email)).sent, [account.email]);
});

test("PLT-81-AC11 the link of a reset mail proves the address of an account that had a password, and of no other", async t => {
  const mark = async (user: string) => (await query("SELECT email_hash FROM app.proved_emails WHERE user_id=$1", [user])).rows[0]?.email_hash ?? null;
  const viaProvider = async (account: Account) => {
    const recovery = randomUUID();
    provider(t, account);
    await query("UPDATE auth.users SET recovery_token=$2, recovery_sent_at=now() WHERE id=$1", [account.user, recovery]);
    assert.equal((await completePasswordReset({ tokenHash: recovery, type: "recovery", password: NEXT, confirm: NEXT })).ok, true);
    noProvider();
  };
  const viaUs = async (account: Account) => {
    const { answer } = await ask(account.email);
    assert.equal((await resetPassword(answer.token!, NEXT, NEXT)).ok, true);
  };
  for (const reset of [viaUs, viaProvider]) {
    const account = await withPassword();
    // An account of before the codes: joining has marked nothing.
    await query("DELETE FROM app.proved_emails WHERE user_id=$1", [account.user]);
    assert.equal(await mark(account.user), null);
    await reset(account);
    assert.equal(await mark(account.user), hash(account.email), "the mail reached the address");
    // Its first password: the code has proved the address, and the reset adds nothing.
    const first = await withCode();
    await reset(first);
    assert.equal(await mark(first.user), null);
    // An address that isn't confirmed can still change between the mail and the link.
    const open = await withPassword();
    await query("DELETE FROM app.proved_emails WHERE user_id=$1", [open.user]);
    await query("UPDATE auth.users SET email_confirmed_at=NULL WHERE id=$1", [open.user]);
    await reset(open);
    assert.equal(await mark(open.user), null);
  }
});

test("PLT-81-AC11 a reset token doesn't confirm a company sign-up, whatever it is called, and still resets the password", async t => {
  const account = await withPassword(), recovery = randomUUID(), before = await state(account.user);
  await query("UPDATE auth.users SET recovery_token=$2, recovery_sent_at=now() WHERE id=$1", [account.user, recovery]);
  provider(t, account); asked.length = 0;
  for (const type of ["email", "signup"] as const) {
    assert.deepEqual(await confirmSupabaseTokenHash(recovery, type, meta), { ok: false, error: "expired" }, "a reset token confirmed a sign-up");
  }
  assert.deepEqual(asked, [], "the token is not spent");
  assert.deepEqual(await state(account.user), before);
  assert.equal((await completePasswordReset({ tokenHash: recovery, type: "recovery", password: NEXT, confirm: NEXT })).ok, true);
  noProvider();
  assert.equal(await verifyPassword(account.email, NEXT), account.user);
});

test("PLT-81-AC11 the sign-up mail, a repeated one and one beside a reset mail confirm as before", async t => {
  Object.assign(process.env, { SUPABASE_URL: "https://auth.example.test", SUPABASE_SERVICE_ROLE_KEY: "synthetic", SUPABASE_ANON_KEY: "synthetic" });
  // The provider's own rules: a link of a sign-up writes confirmation_token, one of a reset recovery_token, and "email" finds both.
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(input)).pathname, body = JSON.parse(String(init?.body ?? "{}")), made = randomUUID();
    if (path.endsWith("/generate_link")) {
      let user = await one("SELECT id::text, email_confirmed_at IS NOT NULL AS confirmed FROM auth.users WHERE email=$1", [body.email]);
      if (body.type === "signup" && user?.confirmed) return Response.json({ error_code: "email_exists" }, { status: 422 });
      user ??= await one(`INSERT INTO auth.users(id,email,encrypted_password,raw_user_meta_data,role,aud)
        VALUES(gen_random_uuid(),$1,crypt($2,gen_salt('bf')),'{}','authenticated','authenticated') RETURNING id::text`, [body.email, body.password]);
      await query(body.type === "signup" ? "UPDATE auth.users SET confirmation_token=$2 WHERE id=$1"
        : "UPDATE auth.users SET recovery_token=$2, recovery_sent_at=now() WHERE id=$1", [user.id, made]);
      return Response.json({ id: user.id, email: body.email, hashed_token: made });
    }
    if (path.endsWith("/verify")) {
      const user = await one(`UPDATE auth.users SET email_confirmed_at=coalesce(email_confirmed_at,now()), recovery_token=CASE WHEN recovery_token=$1 THEN '' ELSE recovery_token END,
        confirmation_token=CASE WHEN confirmation_token=$1 THEN '' ELSE confirmation_token END
        WHERE ($2<>'recovery' AND confirmation_token=$1) OR ($2<>'signup' AND recovery_token=$1) RETURNING id::text, email::text`, [body.token_hash, body.type]);
      return user ? Response.json(user) : Response.json({}, { status: 403 });
    }
    return new Response("{}", { status: 404 });
  });
  const tokenOf = async (email: string, column: "confirmation_token" | "recovery_token") => (await one(`SELECT ${column} AS token FROM auth.users WHERE email=$1`, [email])).token as string;
  // What the browser of each sign-up keeps for its confirmation (MGT-159).
  const kept = new Map<string, string | undefined>();
  const signUp = async () => {
    const email = address();
    process.env.MAIL_ALLOWED_RECIPIENTS = email;
    const answer = await startSignup({ email, password, confirm: password, partnerCode: "", origin, meta: { ip: null, ua: null }, consent: true });
    assert.ok(answer.ok && answer.status === "verify" && !("mail" in answer), JSON.stringify(answer));
    kept.set(email, answer.proof);
    return email;
  };
  const confirms = async (token: string, email: string) => (await confirmSupabaseTokenHash(token, "signup", meta, kept.get(email))).ok;

  const once = await signUp(), first = await tokenOf(once, "confirmation_token");
  assert.equal(await confirms(first, once), true);
  assert.equal(await confirms(first, once), false);
  // The address is registered now: no other link is made, and the resend sends nothing.
  assert.deepEqual(await startSignup({ email: once, password: NEXT, confirm: NEXT, partnerCode: "", origin, meta: { ip: null, ua: null }, consent: true }), { ok: false, error: "duplicate" });
  assert.deepEqual(await resendSignup(once, origin), { devToken: null });
  assert.equal(await tokenOf(once, "confirmation_token"), "");

  const twice = await signUp(), old = await tokenOf(twice, "confirmation_token");
  await query("UPDATE signup_verifications SET created_at=now()-interval '10 minutes' WHERE email=$1", [twice]);
  sent.length = 0;
  assert.equal("mail" in await resendSignup(twice, origin), false);
  assert.deepEqual(sent, [twice]);
  const again = await tokenOf(twice, "confirmation_token");
  assert.notEqual(again, old);
  // A reset was asked for in between. Its token is for the reset, the one from the sign-up mail confirms.
  await ask(twice);
  assert.equal(await confirms(await tokenOf(twice, "recovery_token"), twice), false);
  assert.deepEqual([await confirms(old, twice), await confirms(again, twice)], [false, true]);
});

test("PLT-81-AC11 the confirmation step of a company sign-up refuses a link that calls itself another kind, without asking the provider", async t => {
  const account = await withPassword(), before = await state(account.user);
  provider(t, account);
  for (const type of ["recovery", "magiclink", "invite", "email_change", "Recovery "]) {
    const form = new FormData();
    form.set("token_hash", randomUUID());
    form.set("type", type);
    asked.length = 0;
    await assert.rejects(actionConfirmSupabaseHash(form), (error: { digest?: string }) => /^NEXT_REDIRECT;.*;\/signup\/confirm\?expired=1;/.test(error.digest ?? ""), type);
    assert.deepEqual(asked, [], type);
  }
  assert.deepEqual(await state(account.user), before);
});
