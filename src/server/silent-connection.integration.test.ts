// person-lock.ts: a connection that goes silent while it holds a person's row, on real PostgreSQL.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { changePassword, completeSecondFactor, signIn, upsertInvitedUser } from "./auth";
import { fixture, line, meta, password as OLD, setup } from "./b005-s2b-test-fixture";
import { buildStoredConsent } from "./consent";
import { ORG_ID } from "./ids";
import { callbackLineLogin, createLineFlow, randomProof, startLineLogin } from "./line/login-link";
import { lockPersonOn, tryAgain } from "./person-lock";
import { sessionTokenHash } from "./session";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import { lineThatGoesSilent } from "./test-silent-line";
import { randomBase32, totpCode } from "./totp";
import type { Session } from "./types";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const NEW = "Synthetic-Pass-2026!", ORIGIN = "https://app.condola.app";
/** The limit is five seconds. Below: later than that. */
const LIMIT_MS = 5000, PAST_LIMIT_MS = 5700;
const saved = { ...process.env };
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined, db: Client, restore: (() => Promise<void>) | undefined;

test.before(async () => {
  for (const name of ["SUPABASE_URL", "NEXT_PUBLIC_SUPABASE_URL", "SUPABASE_ANON_KEY", "NEXT_PUBLIC_SUPABASE_ANON_KEY"]) process.env[name] = "";
  clone = await cloneTestDatabase();
  db = new Client({ connectionString: clone.url });
  await db.connect();
  restore = await setup();
});
test.after(async () => {
  await restore?.();
  await db?.end();
  await clone?.cleanup();
  process.env = saved;
});

const later = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function device(userId: string) {
  const id = randomUUID();
  await db.query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 day')", [id, userId, sessionTokenHash(randomUUID())]);
  return id;
}
async function person() {
  const email = `silent-${randomUUID()}@local.test`, id = await upsertInvitedUser(db, email, "Member", OLD);
  assert.ok(id);
  await db.query("INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,'manager','active')", [ORG_ID, id]);
  const consent = buildStoredConsent("reconsent");
  await db.query("INSERT INTO consents(user_id,accepted_at,terms_version,privacy_version,source) VALUES($1,now(),$2,$3,'reconsent')", [id, consent.terms_version, consent.privacy_version]);
  return { id, email };
}
const sessions = async (userId: string) => (await db.query<{ id: string }>("SELECT id FROM auth_sessions WHERE user_id=$1 AND revoked_at IS NULL ORDER BY id", [userId])).rows.map((row) => row.id);
const audits = async (userId: string) => (await db.query<{ n: number }>("SELECT count(*)::int AS n FROM audit_log WHERE actor_user_id=$1", [userId])).rows[0].n;
const held = (userId: string) => db.query("SELECT 1 FROM auth.users WHERE id=$1 FOR NO KEY UPDATE NOWAIT", [userId]).then(() => false, (error: { code?: string }) => {
  if (error.code !== "55P03") throw error;
  return true;
});

/** Runs this over a line on which one connection goes silent at `silentAt`. Says how long the person's row stayed taken after that. */
async function overSilentLine<T>(userId: string, silentAt: string, run: () => Promise<T>) {
  const silent = await lineThatGoesSilent(clone!.url, silentAt, { once: true });
  process.env.DATABASE_URL = silent.url;
  try {
    let over = false;
    const work = run().finally(() => { over = true; });
    work.catch(() => {});
    while (!silent.went() && !over) await later(5);
    assert.equal(silent.went(), true, "the statement was sent");
    const from = performance.now();
    assert.equal(await held(userId), true, "the row is taken when the line goes silent");
    while (await held(userId)) {
      assert.ok(performance.now() - from < 10_000, "the row is still taken");
      await later(25);
    }
    const freeAfter = performance.now() - from;
    return { result: await work, freeAfter };
  } finally {
    process.env.DATABASE_URL = clone!.url;
    await silent.close();
  }
}
const withinLimit = (ms: number) => assert.ok(ms > LIMIT_MS - 1000 && ms < LIMIT_MS + 1000, `${Math.round(ms)} ms`);

test("a sign-in on a connection that goes silent: the row is free within the limit, nothing is kept, the next one works", async () => {
  const { id, email } = await person(), before = await audits(id);
  const { result, freeAfter } = await overSilentLine(id, "SELECT EXISTS (SELECT 1 FROM user_mfa", () => signIn(email, OLD, false, meta));
  withinLimit(freeAfter);
  assert.deepEqual(result, { ok: false, error: "unavailable" });
  assert.deepEqual([await sessions(id), await audits(id)], [[], before]);
  assert.equal((await signIn(email, OLD, false, meta)).ok, true);
  assert.equal((await sessions(id)).length, 1);
});

test("a second step on a connection that goes silent leaves the step open, and the same step works next", async () => {
  const { id, email } = await person(), secret = randomBase32();
  await db.query("INSERT INTO user_mfa(user_id,totp_secret,enabled,backup_code_hashes,confirmed_at) VALUES($1,$2,true,'{}',now())", [id, secret]);
  const step = await signIn(email, OLD, false, meta);
  assert.ok("challengeId" in step && step.challengeId);
  const handle = step.challengeId;
  const { result, freeAfter } = await overSilentLine(id, "DELETE FROM auth_challenges WHERE id", () => completeSecondFactor(handle, totpCode(secret), meta));
  withinLimit(freeAfter);
  assert.deepEqual(result, { ok: false, error: "unavailable" });
  assert.deepEqual(await sessions(id), []);
  assert.equal((await completeSecondFactor(handle, totpCode(secret), meta)).ok, true);
});

test("a password change on a connection that goes silent ends the other devices on a new connection", async () => {
  const { id, email } = await person(), here = await device(id);
  await device(id);
  const session: Session = { userId: id, sessionId: here, email, name: "Member", kind: "staff", role: "manager", orgId: ORG_ID, liveOrgId: ORG_ID,
    environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null };
  const { freeAfter } = await overSilentLine(id, "UPDATE auth_sessions SET revoked_at", () => changePassword(session, OLD, NEW, NEW));
  withinLimit(freeAfter);
  assert.deepEqual(await sessions(id), [here]);
  assert.equal((await signIn(email, OLD, false, meta)).ok, false);
  assert.equal((await signIn(email, NEW, false, meta)).ok, true);
  await changePassword(session, NEW, OLD, OLD);
  assert.deepEqual(await sessions(id), [here]);
});

test("the limit belongs to the transaction: the connection has its own value again after it", async () => {
  const { id } = await person(), client = new Client({ connectionString: clone!.url });
  await client.connect();
  const limit = async () => (await client.query("SHOW idle_in_transaction_session_timeout")).rows[0].idle_in_transaction_session_timeout;
  try {
    for (const own of [await limit(), "77s"]) {
      await client.query("SELECT set_config('idle_in_transaction_session_timeout',$1,false)", [own]);
      for (const end of ["COMMIT", "ROLLBACK"]) {
        await client.query("BEGIN");
        await lockPersonOn(client, id);
        assert.equal(await limit(), "5s");
        await client.query(end);
        assert.equal(await limit(), own === "77s" ? "77s" : own, end);
      }
    }
  } finally { await client.end(); }
});

test("a transaction that asks nothing for longer than the limit is ended, and says \"please try again\"", async () => {
  const { id } = await person(), own = await device(id), client = new Client({ connectionString: clone!.url });
  client.on("error", () => {});
  await client.connect();
  await client.query("BEGIN");
  await lockPersonOn(client, id);
  await client.query("UPDATE auth_sessions SET revoked_at=now() WHERE id=$1", [own]);
  await later(PAST_LIMIT_MS);
  for (const statement of ["SELECT 1", "COMMIT"]) await assert.rejects(client.query(statement), (error) => tryAgain(error));
  await client.end();
  assert.deepEqual([await held(id), await sessions(id)], [false, [own]]);
});

test("a LINE sign-in takes the person's row after LINE has answered, so a slow answer doesn't end it", async () => {
  const invited = await fixture("tenant"), joined = await line(invited);
  assert.equal(await joined.run(), 200);
  const link = (await db.query("SELECT l.login_identity_id AS id, c.user_id FROM line_account_links l JOIN contacts c ON c.id=l.contact_id WHERE l.contact_id=$1", [invited.contact])).rows[0];
  await db.query("UPDATE auth_sessions SET revoked_at=now() WHERE user_id=$1", [link.user_id]);
  const proof = { browser: randomProof(), csrf: randomProof() };
  const { flow } = await createLineFlow({ purpose: "login", orgId: ORG_ID, persona: "tenant" }, proof, { identityId: link.id });
  const started = await startLineLogin(flow, proof, ORIGIN), url = new URL(started.url), taken: boolean[] = [];
  const slowly = async <T>(answer: T) => {
    for (let part = 0; part < 6; part += 1) { taken.push(await held(link.user_id)); await later(PAST_LIMIT_MS / 6); }
    return answer;
  };
  const result = await callbackLineLogin({ flow, state: url.searchParams.get("state")!, code: "local-code", verifier: started.verifier, origin: ORIGIN },
    proof, async () => slowly(await joined.resolve()), async () => slowly(joined.jwt(url.searchParams.get("nonce")!)), meta, {});
  assert.ok("token" in result && result.token);
  assert.deepEqual(new Set(taken), new Set([false]));
  assert.equal(taken.length, 12);
  assert.equal((await sessions(link.user_id)).length, 1);
});
