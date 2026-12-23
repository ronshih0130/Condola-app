// PLT-34: the limit on second-step codes, per person, against a disposable local database. Synthetic data; nothing outbound.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { beginMfa, completeSecondFactor, confirmMfa, hashInviteToken, signIn, upsertInvitedUser } from "./auth";
import { query, withClient } from "./db";
import { FlowError } from "./errors";
import { ORG_ID } from "./ids";
import { LOCKOUT_LIMIT } from "./lockout";
import { mintPortalLoginEmail } from "./portal-login";
import { clearSecondStep, releaseSecondStep, reserveSecondStep, secondStepKey, type SecondStep } from "./second-step-limit";
import { resetAndSeed } from "./seed";
import { disposableDbUrl } from "./test-disposable-db";
import { backupCodes, randomBase32, totpCode } from "./totp";
import type { Session } from "./types";

const password = "ValidLocalPass903", meta = { ua: "second-step", ip: null };
const waiting = { ok: false, error: "locked" }, invalid = { ok: false, error: "invalid" };
const env = { url: process.env.SUPABASE_URL, pub: process.env.NEXT_PUBLIC_SUPABASE_URL, demo: process.env.DEMO_MODE };

test.before(async () => {
  disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
  delete process.env.SUPABASE_URL;
  delete process.env.NEXT_PUBLIC_SUPABASE_URL;
  await resetAndSeed();
  process.env.DEMO_MODE = "false";
});
test.after(async () => {
  await query("UPDATE organizations SET settings=settings - 'require_2fa' WHERE id=$1", [ORG_ID]);
  for (const [key, value] of [["SUPABASE_URL", env.url], ["NEXT_PUBLIC_SUPABASE_URL", env.pub], ["DEMO_MODE", env.demo]] as const) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
});

/** A confirmed member of the seeded company, with an authenticator and backup codes unless told otherwise. */
async function person(factor = true) {
  const email = mintPortalLoginEmail(), secret = randomBase32(), codes = backupCodes();
  const id = await withClient(c => upsertInvitedUser(c, email, "Member", password));
  assert.ok(id);
  await query("INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,'manager','active')", [ORG_ID, id]);
  if (factor) await query("INSERT INTO user_mfa(user_id,enabled,totp_secret,backup_code_hashes) VALUES($1,true,$2,$3)",
    [id, secret, codes.map(hashInviteToken)]);
  return { id, email, secret, codes };
}
type Person = Awaited<ReturnType<typeof person>>;

async function open(p: Person, step: SecondStep = "2fa") {
  const result = await signIn(p.email, password, false, { ua: randomUUID(), ip: null });
  assert.ok("step" in result && result.step === step, JSON.stringify(result));
  return result;
}
const wrong = (secret: string) => String((Number(totpCode(secret)) + 500000) % 1000000).padStart(6, "0");
const attempt = (id: string, code: string) => completeSecondFactor(id, code, meta);
const row = async (id: string, step: SecondStep = "2fa") => (await query<{ attempts: number; wait: boolean }>(
  `SELECT attempts, reset_at>now()+interval '14 minutes' AND reset_at<=now()+interval '15 minutes' AS wait
     FROM app.b033_line_limits WHERE key_hash=$1`, [secondStepKey(id, step)])).rows[0];
const elapse = (id: string, step: SecondStep = "2fa") =>
  query("UPDATE app.b033_line_limits SET reset_at=now() WHERE key_hash=$1", [secondStepKey(id, step)]);
const sessions = async (id: string) =>
  (await query<{ n: number }>("SELECT count(*)::int AS n FROM auth_sessions WHERE user_id=$1", [id])).rows[0].n;

test("PLT-34 wrong codes add up across new sign-ins, the wait covers right codes, and it opens by itself", async () => {
  const p = await person(), other = await person();
  for (let n = 1; n <= LOCKOUT_LIMIT; n += 1) {
    assert.deepEqual(await attempt((await open(p)).challengeId, wrong(p.secret)), invalid);
    assert.equal((await row(p.id)).attempts, n);
  }
  const next = await open(p);
  assert.deepEqual(await attempt(next.challengeId, totpCode(p.secret)), waiting);
  assert.deepEqual(await attempt(next.challengeId, p.codes[0]), waiting);
  assert.equal(await sessions(p.id), 0);
  assert.deepEqual(await row(p.id), { attempts: LOCKOUT_LIMIT, wait: true });
  // Another person is unaffected.
  assert.equal((await attempt((await open(other)).challengeId, totpCode(other.secret))).ok, true);
  // Neither the challenge nor the backup code was used up by trying during the wait.
  await elapse(p.id);
  assert.equal((await attempt(next.challengeId, p.codes[0])).ok, true);
  assert.equal((await row(p.id)).attempts, 0);
  assert.equal(await sessions(p.id), 1);
});

test("PLT-34 trying during the wait does not extend it, and afterwards a full set of tries is available", async () => {
  const p = await person(), { challengeId } = await open(p);
  for (let n = 0; n < LOCKOUT_LIMIT; n += 1) await attempt(challengeId, wrong(p.secret));
  const until = async () => (await query("SELECT reset_at::text AS at FROM app.b033_line_limits WHERE key_hash=$1", [secondStepKey(p.id, "2fa")])).rows[0].at;
  const before = await until();
  assert.deepEqual(await attempt(challengeId, wrong(p.secret)), waiting);
  assert.equal(await until(), before);
  await elapse(p.id);
  for (let n = 0; n < LOCKOUT_LIMIT; n += 1) assert.deepEqual(await attempt(challengeId, wrong(p.secret)), invalid);
  assert.deepEqual(await attempt(challengeId, wrong(p.secret)), waiting);
});

test("PLT-34 the authenticator and backup codes share one count; a right code clears it", async () => {
  const p = await person(), { challengeId } = await open(p);
  for (const code of [wrong(p.secret), "WRONG-CODE", wrong(p.secret), "WRONG-CODE"]) assert.deepEqual(await attempt(challengeId, code), invalid);
  assert.equal((await row(p.id)).attempts, 4);
  assert.equal((await attempt(challengeId, p.codes[0])).ok, true);
  assert.equal((await row(p.id)).attempts, 0);
  // A used backup code is a wrong code.
  assert.deepEqual(await attempt((await open(p)).challengeId, p.codes[0]), invalid);
  assert.equal((await row(p.id)).attempts, 1);
});

test("PLT-34 simultaneous codes on separate sign-ins: only the allowed number is read", async () => {
  const p = await person();
  const opened = [];
  for (let n = 0; n < LOCKOUT_LIMIT + 5; n += 1) opened.push(await open(p));
  const results = await Promise.all(opened.map(item => attempt(item.challengeId, wrong(p.secret))));
  assert.equal(results.filter(r => !r.ok && r.error === "invalid").length, LOCKOUT_LIMIT);
  assert.equal(results.filter(r => !r.ok && r.error === "locked").length, 5);
  assert.equal((await row(p.id)).attempts, LOCKOUT_LIMIT);
});

test("PLT-34 one place left: of two simultaneous reservations exactly one is granted", async () => {
  const id = randomUUID();
  const reserve = () => withClient(c => reserveSecondStep(c, id, "2fa"));
  for (let n = 1; n < LOCKOUT_LIMIT; n += 1) assert.equal(await reserve(), true);
  assert.deepEqual((await Promise.all([reserve(), reserve()])).sort(), [false, true]);
  await withClient(c => releaseSecondStep(c, id, "2fa"));
  assert.deepEqual([await reserve(), await reserve()], [true, false]);
  await withClient(c => clearSecondStep(c, id, "2fa"));
  await withClient(c => releaseSecondStep(c, id, "2fa"));
  assert.equal((await row(id)).attempts, 0);
});

test("PLT-34 the attempt stays counted when the sign-in transaction fails", async () => {
  const p = await person(), { challengeId } = await open(p);
  const name = `second_step_${randomUUID().replaceAll("-", "")}`;
  await query(`CREATE FUNCTION public.${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
    IF NEW.user_id='${p.id}' THEN RAISE EXCEPTION 'test' USING ERRCODE='P0099'; END IF; RETURN NEW; END $$`);
  await query(`CREATE TRIGGER ${name} BEFORE INSERT ON auth_sessions FOR EACH ROW EXECUTE FUNCTION public.${name}()`);
  try {
    await assert.rejects(attempt(challengeId, p.codes[0]), (e: unknown) => (e as { code?: string }).code === "P0099");
  } finally {
    await query(`DROP TRIGGER ${name} ON auth_sessions`);
    await query(`DROP FUNCTION public.${name}()`);
  }
  assert.equal((await row(p.id)).attempts, 1);
  assert.equal((await attempt(challengeId, p.codes[0])).ok, true, "the backup code was not used up");
  assert.equal((await row(p.id)).attempts, 0);
});

test("PLT-34 two submissions of one right code sign in once and leave no count", async () => {
  const p = await person(), { challengeId } = await open(p), code = totpCode(p.secret);
  const results = await Promise.all([attempt(challengeId, code), attempt(challengeId, code)]);
  assert.deepEqual(results.map(r => r.ok).sort(), [false, true]);
  assert.equal(await sessions(p.id), 1);
  assert.equal((await row(p.id)).attempts, 0);
});

test("PLT-34 switching the step on at sign-in waits and reopens, separately from the stored factor", async () => {
  await query(`UPDATE organizations SET settings=settings || '{"require_2fa":true}'::jsonb WHERE id=$1`, [ORG_ID]);
  try {
    const p = await person(false);
    for (let n = 0; n < LOCKOUT_LIMIT; n += 1) {
      const next = await open(p, "enroll");
      assert.ok(next.secret);
      assert.deepEqual(await attempt(next.challengeId, wrong(next.secret)), invalid);
    }
    const last = await open(p, "enroll");
    assert.ok(last.secret);
    assert.deepEqual(await attempt(last.challengeId, totpCode(last.secret)), waiting);
    assert.equal((await query("SELECT 1 FROM user_mfa WHERE user_id=$1", [p.id])).rowCount, 0);
    assert.equal(await row(p.id), undefined);
    await elapse(p.id, "enroll");
    const done = await attempt(last.challengeId, totpCode(last.secret));
    assert.ok(done.ok && done.backupCodes?.length === 6);
    assert.equal((await row(p.id, "enroll")).attempts, 0);
  } finally {
    await query("UPDATE organizations SET settings=settings - 'require_2fa' WHERE id=$1", [ORG_ID]);
  }
});

test("PLT-34 switching the step on in settings waits and reopens", async () => {
  const p = await person(false);
  const sessionId = randomUUID();
  await query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 day')", [sessionId, p.id, randomUUID()]);
  const session = { userId: p.id, email: p.email, orgId: ORG_ID, sessionId } as Session;
  const key = (value: string) => (e: unknown) => e instanceof FlowError && e.key === value;
  for (let n = 0; n < LOCKOUT_LIMIT; n += 1) {
    const started = await beginMfa(session);
    await assert.rejects(confirmMfa(session, started.challengeId, wrong(started.secret)), key("errors.authInvalid"));
  }
  const last = await beginMfa(session);
  await assert.rejects(confirmMfa(session, last.challengeId, totpCode(last.secret)), key("errors.secondStepWait"));
  assert.equal((await query("SELECT 1 FROM user_mfa WHERE user_id=$1", [p.id])).rowCount, 0);
  await elapse(p.id, "enroll");
  assert.equal((await confirmMfa(session, last.challengeId, totpCode(last.secret))).length, 6);
  assert.equal((await row(p.id, "enroll")).attempts, 0);
});
