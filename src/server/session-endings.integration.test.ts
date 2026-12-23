// person-lock.ts: every way to a session and every ending of one, at the same moment, on real PostgreSQL.
import assert from "node:assert/strict";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { Client } from "pg";
import { cookieName } from "@/lib/cookie-names";
import {
  acceptInvite, beginMfa, changePassword, completeSecondFactor, confirmMfa, endSession, peekChallenge, resetPassword, revokeOtherSessions,
  revokeSession, SESSION_COOKIE, setMemberActive, signIn, upsertInvitedUser,
} from "./auth";
import { createAccountContextHandlers } from "./b041-account-context";
import { fixture, line, meta, password as OLD, setup, staff } from "./b005-s2b-test-fixture";
import { buildStoredConsent } from "./consent";
import { ORG_ID, ORG2_ID } from "./ids";
import { exchangeLineSession, createLineFlow, randomProof } from "./line/login-link";
import { createLineHandlers, LINE_BROWSER_COOKIE, LINE_CSRF_COOKIE } from "./line/login-routes";
import { hashInviteToken } from "./portal-invite";
import { sessionTokenHash } from "./session";
import { confirmSignupToken } from "./signup";
import { shownTerms } from "./shown-terms";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import { keepConnections } from "./test-kept-connections";
import { backupCodes, randomBase32, totpCode } from "./totp";
import type { Session } from "./types";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const NEW = "Synthetic-Pass-2026!", ORIGIN = "https://app.condola.app";
/** Rounds for each pair. The rounds run one after the other and keep their connections: one for the set-up, four for the app. */
const ROUNDS = 200;
const saved = { ...process.env };
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined, db: Client, restore: (() => Promise<void>) | undefined;
let connections: ReturnType<typeof keepConnections> | undefined;

test.before(async () => {
  for (const name of ["SUPABASE_URL", "NEXT_PUBLIC_SUPABASE_URL", "SUPABASE_ANON_KEY", "NEXT_PUBLIC_SUPABASE_ANON_KEY"]) process.env[name] = "";
  clone = await cloneTestDatabase();
  db = new Client({ connectionString: clone.url });
  await db.connect();
  // The set-up client is connected already and stays outside; the app borrows from here on.
  const own = db.query.bind(db), end = db.end.bind(db);
  connections = keepConnections(clone.url);
  Object.assign(db, { query: own, end });
  restore = await setup();
  process.env.TEAM_INVITES_ORG_ALLOWLIST = ORG_ID;
  process.env.ESIGN_EMAIL_SECRET = randomBytes(32).toString("hex");
  for (const [key, value] of [["multi_login_context", { enabled: true, allowed_org_ids: [ORG_ID] }],
    ["plt59_line_join", { enabled: true, allowed_org_ids: [ORG_ID], expires_at: "2099-12-31T00:00:00Z" }]] as const) {
    await db.query("INSERT INTO platform_settings(key,value) VALUES($1,$2::jsonb) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [key, JSON.stringify(value)]);
  }
  // When each session was made, and when each ending was committed. The second is written as the last thing before COMMIT.
  await db.query(`
    CREATE TABLE race_made(session_id uuid, at timestamptz);
    CREATE TABLE race_ended(user_id uuid, at timestamptz);
    CREATE FUNCTION race_made() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS
      $$ BEGIN INSERT INTO public.race_made VALUES(NEW.id, clock_timestamp()); RETURN NULL; END $$;
    CREATE FUNCTION race_ended() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS
      $$ BEGIN INSERT INTO public.race_ended VALUES(NEW.user_id, clock_timestamp()); RETURN NULL; END $$;
    CREATE TRIGGER race_made AFTER INSERT ON auth_sessions FOR EACH ROW EXECUTE FUNCTION race_made();
    CREATE CONSTRAINT TRIGGER race_ended AFTER UPDATE ON auth_sessions DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
      WHEN (OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL) EXECUTE FUNCTION race_ended();`);
});
test.after(async () => {
  await restore?.();
  await db?.end();
  await connections?.stop();
  await clone?.cleanup();
  process.env = saved;
});

type Device = { id: string; token: string };
type Person = { id: string; email: string; memberId?: string; here: Device; other: Device; session: (device: Device) => Session };

async function device(userId: string): Promise<Device> {
  const id = randomUUID(), token = randomUUID();
  await db.query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 day')", [id, userId, sessionTokenHash(token)]);
  return { id, token };
}
/** A new person with the old password and two signed-in devices. `works`: an active member of this company. */
async function person(works: string | null = ORG_ID, email = `race-${randomUUID()}@local.test`): Promise<Person> {
  const id = await upsertInvitedUser(db, email, "Member", OLD);
  assert.ok(id);
  const memberId = works ? (await db.query<{ id: string }>(
    "INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,'manager','active') RETURNING id", [works, id])).rows[0].id : undefined;
  const consent = buildStoredConsent("reconsent");
  await db.query("INSERT INTO consents(user_id,accepted_at,terms_version,privacy_version,source) VALUES($1,now(),$2,$3,'reconsent')", [id, consent.terms_version, consent.privacy_version]);
  return { id, email, memberId, here: await device(id), other: await device(id), session: ({ id: sessionId }) => ({ userId: id, sessionId, email, name: "Member",
    kind: "staff", role: "manager", orgId: works ?? ORG_ID, liveOrgId: works ?? ORG_ID, environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null }) };
}
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
async function factor(p: Person) {
  const secret = randomBase32(), codes = backupCodes();
  await db.query("INSERT INTO user_mfa(user_id,totp_secret,enabled,backup_code_hashes,confirmed_at) VALUES($1,$2,true,$3,now())", [p.id, secret, codes.map(digest)]);
  return { secret, codes };
}

/** What the other side of a pair answered: a word for the count, "in" when a session or a second step was given. */
type Answer = string;
type Way = {
  who?: () => Promise<Person>;
  /** Everything before the race; returns the call that takes part in it. */
  ready: (p: Person) => Promise<() => Promise<Answer>>;
  /** False: this way needs no password, so a session made AFTER the ending is right. True: none may be left at all. */
  strict: boolean;
};
const told = (result: object): Answer => "token" in result && result.token || "step" in result && result.step ? "in" : String("error" in result ? result.error : "none");
const lineAnswer = async (run: Promise<object>): Promise<Answer> => run.then(told, (error: { status?: number }) => {
  if (!error.status) throw error;
  return String(error.status);
});
const word = async (run: Promise<unknown>): Promise<Answer> => run.then(() => "in", (error: { key?: string }) => {
  if (!error.key) throw error;
  return error.key;
});

const WAYS: Record<string, Way> = {
  "a sign-in with the password": { strict: true, ready: async p => () => signIn(p.email, OLD, false, meta).then(told) },
  "a sign-in that opens its second step": { strict: true, ready: async p => { await factor(p); return () => signIn(p.email, OLD, false, meta).then(told); } },
  "a sign-in that finishes with an authenticator code": { strict: true, ready: async p => {
    const { secret } = await factor(p), step = await signIn(p.email, OLD, false, meta);
    assert.ok("challengeId" in step && step.challengeId);
    const handle = step.challengeId;
    return () => completeSecondFactor(handle, totpCode(secret), meta).then(told);
  } },
  "a sign-in that finishes with a backup code": { strict: true, ready: async p => {
    const { codes } = await factor(p), step = await signIn(p.email, OLD, false, meta);
    assert.ok("challengeId" in step && step.challengeId);
    const handle = step.challengeId;
    return () => completeSecondFactor(handle, codes[0], meta).then(told);
  } },
  "a sign-in that sets up the second step its company asks for": { strict: true, who: () => person(ORG2_ID), ready: async p => {
    const step = await signIn(p.email, OLD, false, meta);
    assert.ok("challengeId" in step && step.step === "enroll" && step.challengeId);
    const handle = step.challengeId, secret = (await peekChallenge(handle))!.secret!;
    return () => completeSecondFactor(handle, totpCode(secret), meta).then(told);
  } },
  "a confirmed sign-up": { strict: false, who: () => person(null), ready: async p => {
    const token = randomUUID();
    await db.query("INSERT INTO signup_verifications(user_id,email,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')", [p.id, p.email, hashInviteToken(token)]);
    return () => confirmSignupToken(token, meta).then(told);
  } },
  "joining a team by invitation": { strict: true, who: () => person(null), ready: async p => {
    const token = randomUUID();
    await db.query(`INSERT INTO invitations(org_id,kind,role,email,code_hash,expires_at,invited_by)
      VALUES($1,'team_member','manager',$2,$3,now()+interval '1 day',$4)`, [ORG_ID, p.email, hashInviteToken(token), staff.userId]);
    return () => acceptInvite(token, "Member", OLD, OLD, meta, "", "", true).then(told);
  } },
  ...Object.fromEntries((["tenant", "owner"] as const).map(kind => {
    const waiting = new Map<string, Awaited<ReturnType<typeof fixture>>>();
    return [`joining as ${kind} by invitation`, { strict: true,
      who: async () => { const made = await fixture(kind); waiting.set(made.email, made); return person(null, made.email); },
      ready: async (p: Person) => { const own = waiting.get(p.email)!; waiting.delete(p.email); return () => acceptInvite(own.token, "", OLD, "", meta, "", "").then(told); },
    } satisfies Way];
  })),
  "a device that changes company": { strict: true, ready: async p => {
    const { POST } = createAccountContextHandlers({ log: () => {} });
    const request = new Request("http://localhost/api/account/context", { method: "POST", body: JSON.stringify({ id: `staff:${ORG_ID}`, revision: 0 }),
      headers: { "content-type": "application/json", origin: "http://localhost", cookie: `${cookieName(SESSION_COOKIE)}=${p.other.token}` } });
    return () => POST(request).then(answer => answer.status === 200 ? "in" : String(answer.status));
  } },
  "opening a two-step set-up": { strict: true, ready: async p => () => word(beginMfa(p.session(p.other))) },
  "finishing a two-step set-up": { strict: true, ready: async p => {
    const { challengeId, secret } = await beginMfa(p.session(p.other));
    return () => word(confirmMfa(p.session(p.other), challengeId, totpCode(secret)));
  } },
  "another device that signs one device out": { strict: true, ready: async p => {
    const third = await device(p.id);
    await beginMfa(p.session(p.other));
    return () => word(revokeSession(p.id, third.id));
  } },
};

/** LINE: the person has joined by LINE before, or joins now with the password or with a code sent by mail. */
const joining = new Map<string, Awaited<ReturnType<typeof fixture>>>();
const tenant = async () => { const made = await fixture("tenant"); joining.set(made.email, made); return person(null, made.email); };
const joinSwitch = (on: boolean) => db.query("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object('plt59_line_join',$2::boolean) WHERE id=$1", [ORG_ID, on]);
const mails = new Map<string, string>();
const LINE_WAYS: Record<string, Way & { join: boolean }> = {
  "a LINE sign-in": { strict: false, join: false, who: tenant, ready: async p => {
    const invited = joining.get(p.email)!, joined = await line(invited);
    joining.delete(p.email);
    assert.equal(await joined.run(), 200);
    await db.query("UPDATE auth_sessions SET revoked_at=now() WHERE user_id=$1 AND id<>ALL($2::uuid[]) AND revoked_at IS NULL", [p.id, [p.here.id, p.other.id]]);
    const identity = (await db.query("SELECT login_identity_id AS id FROM line_account_links WHERE contact_id=$1", [invited.contact])).rows[0].id;
    const proof = { browser: randomProof(), csrf: randomProof() };
    const flow = await createLineFlow({ purpose: "login", orgId: ORG_ID, persona: "tenant" }, proof, { identityId: identity });
    return () => lineAnswer(exchangeLineSession(flow.flow, proof, joined.jwt(), joined.resolve, meta, {}) as Promise<object>);
  } },
  "joining by LINE with the password": { strict: true, join: false, who: tenant, ready: async p => {
    const joined = await line(joining.get(p.email)!);
    joining.delete(p.email);
    return async () => { const status = await joined.run(); return status === 200 ? "in" : String(status); };
  } },
  "joining by LINE with a code sent by mail": { strict: false, join: true, who: tenant, ready: async p => {
    const invited = joining.get(p.email)!, browser = randomProof(), csrf = randomProof(), secret = "local-login-secret", sub = `U${randomBytes(16).toString("hex")}`;
    joining.delete(p.email);
    await db.query("UPDATE auth.users SET last_sign_in_at=now() WHERE id=$1", [p.id]);
    const handlers = createLineHandlers({ sendJoinMail: async mail => { mails.set(String(mail.to), mail.text); return { ok: true, messageId: "fake", provider: "cloudflare" }; },
      resolveSecret: async () => ({ secret, identityPepper: "local-identity-pepper", destination: "local-bot" }) });
    const jwt = () => {
      const now = Math.floor(Date.now() / 1000);
      const raw = [{ alg: "HS256", typ: "JWT" }, { iss: "https://access.line.me", aud: "local-login", sub, iat: now - 1, exp: now + 300 }].map(part => Buffer.from(JSON.stringify(part)).toString("base64url")).join(".");
      return `${raw}.${createHmac("sha256", secret).update(raw).digest("base64url")}`;
    };
    const call = (path: string, body: object) => new Request(ORIGIN + path, { method: "POST", body: JSON.stringify({ ...body, csrf }), headers: { "Content-Type": "application/json", Origin: ORIGIN,
      Cookie: `${cookieName(LINE_BROWSER_COOKIE)}=${browser}; ${cookieName(LINE_CSRF_COOKIE)}=${csrf}` } });
    const read = async (answer: Response, status = 200) => { assert.equal(answer.status, status, await answer.clone().text()); return answer.json(); };
    const { flow } = await read(await handlers.flows(call("/api/line/flows", { purpose: "invite", inviteToken: invited.token })), 201);
    await read(await handlers.session(call("/api/line/session", { flow, idToken: jwt() })));
    await read(await handlers.accept(call("/api/line/invites/accept", { flow, emailAction: "send" })));
    const emailCode = /驗證碼是 (\d{6})/.exec(mails.get(p.email) ?? "")?.[1];
    assert.ok(emailCode);
    const shown = await shownTerms();
    return () => handlers.accept(call("/api/line/invites/accept", { flow, idToken: jwt(), consentTextKey: "line.binding.v1", emailCode, portalConsent: "true", shownTerms: shown }))
      .then(answer => answer.status === 200 ? "in" : String(answer.status));
  } },
};

type Ending = { run: (p: Person) => Promise<unknown>; keeps: boolean; strict?: boolean };
const ENDINGS: Record<string, Ending> = {
  "changing the password": { keeps: true, run: p => changePassword(p.session(p.here), OLD, NEW, NEW) },
  "resetting the password": { keeps: false, run: async p => {
    const token = randomUUID();
    await db.query("INSERT INTO auth_password_resets(user_id,token_hash,expires_at) VALUES($1,$2,now()+interval '1 hour')", [p.id, sessionTokenHash(token)]);
    assert.equal((await resetPassword(token, NEW, NEW)).ok, true);
  } },
  "signing out the other devices": { keeps: true, strict: false, run: p => revokeOtherSessions(p.id, p.here.id) },
  "signing out": { keeps: false, strict: false, run: p => endSession(p.here.token) },
  "ending the membership": { keeps: false, strict: true, run: p => setMemberActive(staff, p.memberId!, false, true) },
};

const clock = async <T>(run: () => Promise<T>) => { const from = performance.now(); const result = await run(); return [result, performance.now() - from] as const; };
const later = (ms: number) => ms > 0 ? new Promise(resolve => setTimeout(resolve, ms)) : undefined;

/** Runs one pair ROUNDS times, each time with a new person, and moves the two starts against each other. */
async function race(t: TestContext, way: Way, ending: Ending, strict = way.strict) {
  const answers: Record<string, number> = {}, wrong: string[] = [], failed: string[] = [], before = connections!.deadlocks();
  let wayTakes = 20, endTakes = 20;
  for (let mine = 0; mine < ROUNDS; mine += 1) {
    await db.query("DELETE FROM app.b033_line_limits");
    await db.query("DELETE FROM portal_invite_attempts");
    const p = await (way.who ?? person)(), go = await way.ready(p);
    const start = -endTakes + (endTakes + wayTakes) * ((mine * 0.618034) % 1);
    let one: PromiseSettledResult<readonly [Answer, number]>, two: PromiseSettledResult<readonly [unknown, number]>;
    if (mine < 4 || mine % 25 === 0) {
      // In turn: shows that this way works here, and how long both take.
      [one] = await Promise.allSettled([clock(go)]);
      [two] = await Promise.allSettled([clock(() => ending.run(p))]);
      if (one.status === "fulfilled") wayTakes = (wayTakes + one.value[1]) / 2;
      if (two.status === "fulfilled") endTakes = (endTakes + two.value[1]) / 2;
      if (one.status === "rejected" || one.value[0] !== "in") failed.push(`${mine}: alone: ${one.status === "fulfilled" ? one.value[0] : one.reason}`);
    } else {
      [one, two] = await Promise.allSettled([
        (async () => { await later(-start); return clock(go); })(),
        (async () => { await later(start); return clock(() => ending.run(p)); })(),
      ]);
    }
    const answer = one.status === "fulfilled" ? one.value[0] : `failed ${(one.reason as { code?: string }).code ?? one.reason}`;
    answers[answer] = (answers[answer] ?? 0) + 1;
    if (one.status === "rejected") failed.push(`${mine}: ${one.reason}`);
    if (two.status === "rejected") failed.push(`${mine}: the ending: ${(two.reason as { cause?: { code?: string } }).cause?.code ?? two.reason}`);
    const left = (await db.query<{ late: boolean }>(`SELECT coalesce(m.at > (SELECT max(e.at) FROM race_ended e WHERE e.user_id=s.user_id), false) AS late
      FROM auth_sessions s LEFT JOIN race_made m ON m.session_id=s.id WHERE s.user_id=$1 AND s.revoked_at IS NULL AND ($2::uuid IS NULL OR s.id<>$2)`,
      [p.id, ending.keeps ? p.here.id : null])).rows;
    const waiting = (await db.query("SELECT 1 FROM auth_challenges WHERE user_id=$1", [p.id])).rowCount ?? 0;
    if (left.some(session => strict || !session.late) || strict && waiting > 0) wrong.push(`${mine}: ${left.length} sessions, ${waiting} waiting`);
    if (ending.keeps && !(await db.query("SELECT 1 FROM auth_sessions WHERE id=$1 AND revoked_at IS NULL", [p.here.id])).rowCount) wrong.push(`${mine}: this device is signed out`);
  }
  const dead = connections!.deadlocks() - before;
  t.diagnostic(`${ROUNDS} rounds; left behind ${wrong.length}; deadlocks ${dead}; failed ${failed.length}; answers ${JSON.stringify(answers)}`);
  assert.deepEqual({ wrong: wrong.slice(0, 5), deadlocks: dead, failed: failed.slice(0, 5) }, { wrong: [], deadlocks: 0, failed: [] });
}

for (const [name, way] of Object.entries(WAYS)) {
  test(`changing the password and ${name} at the same moment: only this device stays`, async t => {
    if (name.includes("its company asks for")) await db.query(`UPDATE organizations SET settings=settings||'{"require_2fa":true}'::jsonb WHERE id=$1`, [ORG2_ID]);
    try { await race(t, way, ENDINGS["changing the password"]); }
    finally { await db.query("UPDATE organizations SET settings=settings-'require_2fa' WHERE id=$1", [ORG2_ID]); }
  });
}
for (const [name, way] of Object.entries(LINE_WAYS)) {
  test(`changing the password and ${name} at the same moment: a session made before it ends`, async t => {
    await joinSwitch(way.join);
    try { await race(t, way, ENDINGS["changing the password"]); }
    finally { await joinSwitch(false); }
  });
}
for (const [ending, name] of [
  ["resetting the password", "a sign-in with the password"],
  ["signing out the other devices", "a sign-in with the password"],
  ["signing out the other devices", "a sign-in that finishes with an authenticator code"],
  ["signing out the other devices", "a device that changes company"],
  ["signing out", "a sign-in with the password"],
  ["signing out", "a device that changes company"],
  ["ending the membership", "a sign-in with the password"],
] as const) {
  test(`${ending} and ${name} at the same moment: a session made before it ends`, async t => {
    // A sign-in with the password that starts after a sign-out is a new one, and right.
    const strict = ENDINGS[ending].strict ?? true;
    await race(t, WAYS[name], ENDINGS[ending], strict || name !== "a sign-in with the password");
  });
}
