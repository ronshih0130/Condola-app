// person-lock.ts: a connection that goes silent while it holds a person's row, on real PostgreSQL.
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { changePassword, completeSecondFactor, signIn, upsertInvitedUser } from "./auth";
import { fixture, line, meta, password as OLD, setup, staff } from "./b005-s2b-test-fixture";
import { buildStoredConsent } from "./consent";
import { ORG_ID } from "./ids";
import { callbackLineLogin, createLineFlow, lineTransaction, randomProof, sessionOn, startLineLogin } from "./line/login-link";
import { LineError } from "./line/login-token";
import { vendorMatchContextOn, vendorMatchReviewOn } from "./line/vendor-match";
import { lockPersonOn, tryAgain } from "./person-lock";
import { sessionTokenHash } from "./session";
import { confirmSignupToken } from "./signup";
import { signupProof } from "./signup-proof";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import { lineThatGoesSilent } from "./test-silent-line";
import { randomBase32, totpCode } from "./totp";
import type { Session } from "./types";
import { approveVendorSharing, dispatchVendor } from "./vendor-repair";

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

/**
 * Runs this over a line on which one connection goes silent at `silentAt`. Says how long the person's row stayed taken
 * after that. `cut`: the app has no limit of its own here, so the line is cut once the row is free.
 */
async function overSilentLine<T>(userId: string, silentAt: string, run: () => Promise<T>, { cut = false } = {}) {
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
    if (cut) await silent.close();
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

test("a confirmed sign-up on a connection that goes silent: the row is free within the limit, and the same link works next", async () => {
  const email = `silent-${randomUUID()}@local.test`, token = randomUUID(), id = await upsertInvitedUser(db, email, "Person", OLD);
  assert.ok(id);
  await db.query("UPDATE auth.users SET email_confirmed_at=NULL WHERE id=$1", [id]);
  await db.query("INSERT INTO signup_verifications(user_id,email,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')", [id, email, sessionTokenHash(token)]);
  const confirmed = async () => (await db.query("SELECT email_confirmed_at IS NOT NULL AS yes FROM auth.users WHERE id=$1", [id])).rows[0].yes;
  const proof = await signupProof(id);
  const { result, freeAfter } = await overSilentLine(id, "INSERT INTO funnel_events", () => confirmSignupToken(token, meta, proof).catch((error: unknown) => error), { cut: true });
  withinLimit(freeAfter);
  assert.ok(result instanceof Error);
  assert.deepEqual([await confirmed(), await sessions(id)], [false, []]);
  const next = await confirmSignupToken(token, meta, proof);
  assert.ok("token" in next && next.token);
  assert.equal(await confirmed(), true);
});

test("a vendor's sign-in by LINE on a connection that goes silent: at the match and at the review", async () => {
  process.env.BRAND_V2 = "false";
  for (const key of ["line_vendor_portal", "vendor_link", "vendor_account", "vendor_line_match", "vendor_dispatch"]) {
    await db.query("INSERT INTO platform_settings(key,value) VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [key, JSON.stringify({ enabled: true, allowed_org_ids: [ORG_ID] })]);
    await db.query("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object($2::text,true,'brand_v2',true,'brand_v3',true) WHERE id=$1", [ORG_ID, key]);
  }
  const ticket = randomUUID(), secret = "local-login-secret", sub = `U${randomUUID().replaceAll("-", "")}`;
  await db.query(`INSERT INTO maintenance_tickets(id,org_id,property_id,ticket_number,category,title,description,status)
    SELECT $1,$2,id,(SELECT coalesce(max(ticket_number),0)+1 FROM maintenance_tickets WHERE org_id=$2),'plumbing','Title','Description','open'
      FROM properties WHERE org_id=$2 AND archived_at IS NULL ORDER BY id LIMIT 1`, [ticket, ORG_ID]);
  const job = await dispatchVendor(staff, ticket, { vendorName: "Vendor", vendorPhone: "0912111222", vendorTrade: "plumbing", contactWindow: "Monday" }, ORIGIN);
  await approveVendorSharing(staff, ticket, job.jobId, { description: "Approved", attachmentIds: [] });
  const jwt = (nonce: string) => {
    const now = Math.floor(Date.now() / 1000);
    const raw = [{ alg: "HS256" }, { iss: "https://access.line.me", aud: "local-login", sub, iat: now - 1, exp: now + 300, nonce }]
      .map((part) => Buffer.from(JSON.stringify(part)).toString("base64url")).join(".");
    return `${raw}.${createHmac("sha256", secret).update(raw).digest("base64url")}`;
  };
  /** One sign-in by LINE. With an open job it ends on the page where the vendor confirms it. */
  const byLine = async (jobToken?: string) => {
    const proof = { browser: randomProof(), csrf: randomProof() };
    const { flow } = await createLineFlow({ purpose: "login", persona: "vendor", orgId: ORG_ID, vendorMatch: "true", ...(jobToken ? { jobToken } : {}) }, proof);
    const started = await startLineLogin(flow, proof, ORIGIN), url = new URL(started.url);
    const come = () => callbackLineLogin({ flow, state: url.searchParams.get("state")!, code: "local-code", verifier: started.verifier, origin: ORIGIN }, proof,
      async () => ({ secret, identityPepper: "local-identity-pepper", destination: "local-bot" }), async () => jwt(url.searchParams.get("nonce")!), meta, {});
    return { flow, proof, come };
  };
  assert.deepEqual(await (await byLine(new URL(job.url).pathname.slice(3))).come(), { next: "/v/link" });
  const id = (await db.query("SELECT a.user_id FROM app.b026_vendor_accounts a JOIN repair_vendor_jobs j ON j.vendor_contact_id=a.contact_id WHERE j.id=$1", [job.jobId])).rows[0].user_id;

  const again = await byLine();
  const match = await overSilentLine(id, "AS matches,", () => again.come().catch((error: unknown) => error), { cut: true });
  withinLimit(match.freeAfter);
  assert.ok(match.result instanceof LineError);
  assert.deepEqual(await again.come(), { next: "/v/link" }, "nothing was kept, so the same sign-in works next");

  const review = () => lineTransaction(async (c) => {
    const { f } = await vendorMatchContextOn(c, again.flow, again.proof), shown = await vendorMatchReviewOn(c, f, "list");
    await sessionOn(c, randomUUID());
    return shown.jobs.map((one) => one.id);
  });
  const silent = await overSilentLine(id, "SELECT s.id,s.user_id FROM auth_sessions s", () => review().catch((error: unknown) => error), { cut: true });
  withinLimit(silent.freeAfter);
  assert.ok(silent.result instanceof LineError);
  assert.deepEqual([await review(), await sessions(id)], [[job.jobId], []]);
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
