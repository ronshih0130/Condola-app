// MGT-160 / PLT-56 / PLT-81. Given one connection per request, each acceptance
// finishes with its usual answer. A link has one writer for 20 seconds. Waiters
// release their connection between attempts and give up after eight seconds.
// The invitation, contact, tenancy and code are checked again in the transaction.
import { AsyncLocalStorage } from "node:async_hooks";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { blocked, brand, fixture, line, meta, password, pid, setup, type Fixture } from "./b005-s2b-test-fixture";
import { acceptInvite, describeInviteForPage, signIn, upsertInvitedUser } from "./auth";
import { query, withClient } from "./db";
import { ORG_ID, USERS } from "./ids";
import { attemptLocked, noteAttempt } from "./invite-attempts";
import { describeInviteIdentity } from "./invite-identity";
import { joinByCode } from "./join-by-code";
import { askForCode, provedJoin } from "./join-code-test-helper";
import { hashInviteToken, lockPortalContact, newInviteToken, withInviteLock } from "./portal-invite";
import { sessionTokenHash } from "./session";
import { cloneTestDatabase } from "./test-database-clone";

type Request = { open: Set<unknown>; peak: number };
const requests = new AsyncLocalStorage<Request>();
type Method = (this: Client, ...args: unknown[]) => unknown;
const proto = Client.prototype as unknown as Record<"connect" | "end" | "query", Method>;
const { connect, end, query: execute } = proto;
const prior = process.env;
let clone: Awaited<ReturnType<typeof cloneTestDatabase>>;
let cleanup: Awaited<ReturnType<typeof setup>>;

test.before(async () => {
  process.env = { ...prior, HYPERDRIVE_ENABLED: "false", TEAM_INVITES_ORG_ALLOWLIST: ORG_ID,
    ESIGN_ENABLED: "true", ESIGN_EMAIL_SECRET: randomUUID() };
  delete process.env.SUPABASE_URL;
  delete process.env.NEXT_PUBLIC_SUPABASE_URL;
  clone = await cloneTestDatabase();
  cleanup = await setup();
  await brand(true);
  proto.connect = function (...args) {
    const request = requests.getStore();
    if (request) {
      request.peak = Math.max(request.peak, request.open.size + 1);
      if (request.open.size) throw new Error("No second connection available");
      request.open.add(this);
    }
    return connect.apply(this, args);
  };
  proto.end = function (...args) {
    requests.getStore()?.open.delete(this);
    return end.apply(this, args);
  };
});

test.after(async () => {
  Object.assign(proto, { connect, end, query: execute });
  try {
    await cleanup?.();
  } finally {
    process.env = prior;
    await clone?.cleanup();
  }
});

async function oneAtATime<T>(run: () => Promise<T>) {
  const request: Request = { open: new Set(), peak: 0 };
  try {
    return await requests.run(request, run);
  } finally {
    assert.equal(request.peak, 1);
    assert.equal(request.open.size, 0);
  }
}

type Link = Fixture | { token: string; id: string; email: string; kind: "team_member" };
type Kind = Link["kind"];
const label = { tenant: "tenant", owner: "owner", team_member: "colleague" };
async function invitation(kind: Kind): Promise<Link> {
  const email = randomUUID() + "@example.test";
  if (kind !== "team_member") return fixture(kind, email);
  const token = newInviteToken();
  const { rows } = await query<{ id: string }>(
    `INSERT INTO invitations(org_id,kind,role,email,code_hash,expires_at,invited_by)
     VALUES ($1,'team_member','accountant',$2,$3,clock_timestamp()+interval '1 day',$4) RETURNING id`,
    [ORG_ID, email, hashInviteToken(token), USERS.admin]);
  return { token, id: rows[0].id, email, kind };
}

const claimKey = (f: Link) => "accept:" + hashInviteToken(f.token);
const claimGone = async (f: Link) => {
  assert.equal((await query("SELECT 1 FROM portal_invite_attempts WHERE ip=$1", [claimKey(f)])).rowCount, 0);
};

async function ready(kind: Kind) {
  const f = await invitation(kind);
  const proof = await provedJoin(f.token);
  const accept = () => oneAtATime(() => acceptInvite(f.token, "Member", password, password, meta, "", "", true, false, proof));
  return { f, accept };
}

async function joined(f: Link, token: string) {
  const account = await query<{ id: string }>("SELECT id FROM auth.users WHERE lower(email)=lower($1)", [f.email]);
  assert.equal(account.rowCount, 1);
  const id = account.rows[0].id;
  const team = f.kind === "team_member";
  const bindings = team
    ? await query("SELECT role FROM org_members WHERE user_id=$1 AND org_id=$2 AND status='active'", [id, ORG_ID])
    : await query("SELECT id FROM contacts WHERE user_id=$1 AND org_id=$2", [id, ORG_ID]);
  assert.deepEqual(bindings.rows, team ? [{ role: "accountant" }] : [{ id: f.contact }]);
  assert.deepEqual((await query("SELECT status,accepted_by FROM invitations WHERE id=$1", [f.id])).rows,
    [{ status: "accepted", accepted_by: id }]);
  assert.equal((await query("SELECT 1 FROM app.plt59_email_codes WHERE invitation_id=$1 AND consumed_at IS NOT NULL", [f.id])).rowCount, 1);
  assert.deepEqual((await query("SELECT source FROM consents WHERE user_id=$1", [id])).rows,
    [{ source: team ? "invite" : "portal" }]);
  assert.deepEqual((await query(`SELECT c.active_role,c.org_id,c.auth_method,s.token_hash=$2 AS matches
    FROM auth_sessions s LEFT JOIN app.session_contexts c ON c.session_id=s.id WHERE s.user_id=$1`,
    [id, sessionTokenHash(token)])).rows, [{ active_role: team ? "staff" : f.kind, org_id: ORG_ID, auth_method: "email", matches: true }]);
  await claimGone(f);
}

for (const kind of ["tenant", "owner", "team_member"] as const) {
  test(`PLT-56 PLT-81 a new ${label[kind]} joins and signs in with one connection at a time`, async () => {
    const { f, accept } = await ready(kind);
    const result = await accept();
    assert.ok(result.ok);
    assert.equal(result.kind, kind);
    if (result.kind === "team_member") {
      assert.equal(result.role, "accountant");
      assert.equal("destination" in result, false);
    } else assert.equal(result.destination, kind === "tenant" ? "/t" : "/o/statements");
    await joined(f, result.token);
    assert.ok((await oneAtATime(() => signIn(f.email, password, false, meta))).ok);
  });
}

test("PLT-34 a colleague with a password records consent and starts the required second step", async () => {
  const f = await invitation("team_member");
  const id = await withClient(c => upsertInvitedUser(c, f.email, "Member", password));
  assert.ok(id);
  await query(`UPDATE organizations SET settings=settings || '{"require_2fa":true}'::jsonb WHERE id=$1`, [ORG_ID]);
  try {
    const answer = await oneAtATime(() => acceptInvite(f.token, "Member", password, password, meta, "", "", true));
    assert.ok("step" in answer && answer.step === "enroll");
    assert.equal((await query("SELECT 1 FROM consents WHERE user_id=$1 AND source='invite'", [id])).rowCount, 1);
    assert.equal((await query("SELECT 1 FROM auth_sessions WHERE user_id=$1", [id])).rowCount, 0);
    await claimGone(f);
  } finally {
    await query("UPDATE organizations SET settings=settings-'require_2fa' WHERE id=$1", [ORG_ID]);
  }
});

test("PLT-81 an existing passwordless account gets the company answer and keeps the code", async () => {
  const { f, accept } = await ready("tenant");
  await query(`INSERT INTO auth.users(id,email,raw_user_meta_data,role,aud)
    VALUES(gen_random_uuid(),$1,'{}','authenticated','authenticated')`, [f.email]);
  assert.deepEqual(await accept(), { ok: false, kind: "tenant", error: "company" });
  assert.equal((await query("SELECT 1 FROM app.plt59_email_codes WHERE invitation_id=$1 AND consumed_at IS NULL", [f.id])).rowCount, 1);
  await claimGone(f);
});

for (const kind of ["tenant", "team_member"] as const) {
  test(`PLT-81 two browsers accept the same ${label[kind]} invitation only once`, async () => {
    const { f, accept } = await ready(kind);
    const results = await Promise.all([accept(), accept()]);
    assert.equal(results.filter(r => r.ok).length, 1);
    const winner = results.find(r => r.ok);
    assert.ok(winner?.ok);
    assert.deepEqual(results.find(r => !r.ok), { ok: false, error: kind === "tenant" ? "used" : "invalid", kind });
    await joined(f, winner.token);
  });
}

test("PLT-81 the same mailed code submitted twice at once is spent once", async () => {
  const f = await invitation("tenant");
  const { hold, code, request, context } = await askForCode(f.token, { password });
  assert.ok(hold && code);
  const submit = () => oneAtATime(() => joinByCode({ ...request, step: "join", code }, { ...context, held: hold }));
  const results = await Promise.all([submit(), submit()]);
  assert.equal(results.filter(r => "accepted" in r).length, 1);
  const winner = results.find(r => "accepted" in r);
  assert.ok(winner && "accepted" in winner && winner.accepted.ok);
  await joined(f, winner.accepted.token);
});

for (const change of ["withdrawn invitation", "ended tenancy"] as const) {
  test(`MGT-160 acceptance stops after the first read for a change in eligibility (${change})`, async () => {
    const { f, accept } = await ready("tenant");
    assert.ok("contact" in f);
    await withClient(async observer => {
      await observer.query("BEGIN");
      await lockPortalContact(observer, f.contact);
      const work = accept();
      try {
        await blocked(await pid(observer), /pg_advisory_xact_lock/);
        if (change === "withdrawn invitation") {
          await observer.query("UPDATE invitations SET status='revoked' WHERE id=$1", [f.id]);
        } else {
          await observer.query("DELETE FROM lease_parties WHERE lease_id=$1 AND contact_id=$2", [f.lease, f.contact]);
        }
        await observer.query("COMMIT");
        assert.deepEqual(await work, { ok: false, error: "invalid", kind: "tenant" });
      } finally {
        await observer.query("ROLLBACK");
        await Promise.allSettled([work]);
      }
    });
    await claimGone(f);
    assert.deepEqual((await query(`SELECT i.status,i.accepted_by,c.user_id,
      (SELECT count(*)::int FROM auth.users WHERE lower(email)=lower($2)) AS accounts,
      (SELECT count(*)::int FROM app.plt59_email_codes WHERE invitation_id=i.id AND consumed_at IS NOT NULL) AS spent
      FROM invitations i JOIN contacts c ON c.id=i.contact_id WHERE i.id=$1`, [f.id, f.email])).rows,
    [{ status: change === "withdrawn invitation" ? "revoked" : "pending", accepted_by: null, user_id: null, accounts: 0, spent: 0 }]);
  });
}

for (const kind of ["tenant", "team_member"] as const) {
  test(`MGT-160 PLT-81 the inner locks admit one ${label[kind]} when both claims are gone`, async () => {
    const { f, accept } = await ready(kind);
    await withClient(async observer => {
      await observer.query("BEGIN");
      if ("contact" in f) await lockPortalContact(observer, f.contact);
      else await observer.query("LOCK TABLE organizations IN EXCLUSIVE MODE");
      const holder = await pid(observer);
      const tasks: ReturnType<typeof accept>[] = [];
      try {
        // Both browsers have passed the initial check and wait for the same business lock.
        for (let i = 1; i <= 2; i++) {
          tasks.push(accept());
          const until = Date.now() + 1000;
          let waiting = 0;
          do {
            const rows = await query(`SELECT pid FROM pg_stat_activity
              WHERE datname=current_database() AND $1=ANY(pg_blocking_pids(pid))`, [holder]);
            waiting = rows.rows.length;
          } while (waiting < i && Date.now() < until);
          assert.equal(waiting, i);
          assert.equal((await query("DELETE FROM portal_invite_attempts WHERE ip=$1", [claimKey(f)])).rowCount, 1);
        }
        await observer.query("COMMIT");
        const results = await Promise.all(tasks);
        const winner = results.find(r => r.ok);
        assert.ok(winner?.ok);
        assert.deepEqual(results.find(r => !r.ok), { ok: false, kind, error: kind === "tenant" ? "invalid" : "errors.teamInviteUnavailable" });
        await joined(f, winner.token);
      } finally {
        await observer.query("ROLLBACK");
        await Promise.allSettled(tasks);
      }
    });
  });
}

const attempts = async (key: string) => (await query(
  `SELECT failed_count,locked_until::text AS until,updated_at::text AS updated
   FROM portal_invite_attempts WHERE ip=$1`, [key])).rows[0];

test("PLT-56 ten wrong passwords close the link after five, together or in sequence", async () => {
  const ip = "192.0.2.19";
  const links = [await invitation("tenant"), await invitation("tenant")];
  for (const f of links) {
    await withClient(c => upsertInvitedUser(c, f.email, "Member", password));
    const wrong = () => oneAtATime(() => acceptInvite(f.token, "", "OtherPassword903", "", { ...meta, ip }, "", "", false, true));
    const answers: Awaited<ReturnType<typeof wrong>>[] = [];
    if (f === links[0]) {
      for (let i = 0; i < 10; i++) {
        answers.push(await wrong());
        await claimGone(f);
      }
    } else answers.push(...await Promise.all(Array.from({ length: 10 }, wrong)));
    const errors = answers.map(r => r.ok ? "joined" : r.error);
    assert.deepEqual(f === links[0] ? errors : errors.sort(),
      ["auth", "auth", "auth", "auth", "auth", "locked", "locked", "locked", "locked", "locked"]);
    assert.equal((await attempts("token:" + hashInviteToken(f.token))).failed_count, 5);
    assert.equal((await describeInviteForPage(f.token, { ip })).view.state, "locked");
    await claimGone(f);
  }
  assert.equal((await attempts(ip)).failed_count, 10);
  assert.equal(await attemptLocked(ip), false);
});

test("PLT-56 ten simultaneous failures on two links share one address count", async () => {
  const ip = "192.0.2.20";
  const links = [await invitation("tenant"), await invitation("tenant")];
  const results = await Promise.all(links.flatMap(f => Array.from({ length: 5 }, () =>
    oneAtATime(() => acceptInvite(f.token, "", password, "", { ...meta, ip }, "", "", false, true)))));
  assert.ok(results.every(r => !r.ok && r.error === "auth"));
  assert.equal((await attempts(ip)).failed_count, 10);
  for (const f of links) {
    assert.equal((await attempts("token:" + hashInviteToken(f.token))).failed_count, 5);
    await claimGone(f);
  }
});

test("PLT-56 concurrent notes count once each, keep a running lock and restart after expiry", async () => {
  for (const [count, limit] of [[10, 20], [5, 5]]) {
    const key = randomUUID();
    const note = () => oneAtATime(() => noteAttempt(key, limit));
    await Promise.all(Array.from({ length: count }, note));
    const row = await attempts(key);
    assert.equal(row.failed_count, count);
    assert.equal(await attemptLocked(key), count === limit);
    if (count === limit) {
      await note();
      assert.deepEqual(await attempts(key), row);
      await query("UPDATE portal_invite_attempts SET locked_until=clock_timestamp()-interval '1 second' WHERE ip=$1", [key]);
      await note();
      const next = await attempts(key);
      assert.equal(next.failed_count, 1);
      assert.equal(next.until, null);
    }
  }
});

test("PLT-56 the page, identity and LINE link stay open during a 20 second claim", async () => {
  const f = await fixture("tenant", randomUUID() + "@example.test");
  await oneAtATime(() => withInviteLock(f.token, async () => {
    const row = await query(`SELECT locked_until > clock_timestamp() AS active,
      locked_until - updated_at BETWEEN interval '19.9 seconds' AND interval '20.1 seconds' AS duration
      FROM portal_invite_attempts WHERE ip=$1`, [claimKey(f)]);
    assert.deepEqual(row.rows, [{ active: true, duration: true }]);
    assert.equal((await describeInviteForPage(f.token, meta)).view.state, "ready");
    assert.equal((await describeInviteIdentity(f.token, "tenant", meta))?.role, "tenant");
    assert.ok((await line(f)).flow);
  }));
  await claimGone(f);
});

test("PLT-56 a late finish leaves the next writer's claim in place", async () => {
  const f = await invitation("owner");
  await oneAtATime(() => withInviteLock(f.token, async () => {
    await query("UPDATE portal_invite_attempts SET locked_until=clock_timestamp()-interval '1 second' WHERE ip=$1", [claimKey(f)]);
    // Move the second writer's mark by one microsecond.
    await withInviteLock(f.token, async () => {
      await query("UPDATE portal_invite_attempts SET locked_until=locked_until+interval '1 microsecond' WHERE ip=$1", [claimKey(f)]);
    });
    assert.ok(await attempts(claimKey(f)));
  }));
  assert.ok(await attempts(claimKey(f)));
  await query("DELETE FROM portal_invite_attempts WHERE ip=$1", [claimKey(f)]);
});

test("PLT-56 an abandoned claim times out and the next press after expiry succeeds", async () => {
  const { f, accept } = await ready("tenant");
  await query("INSERT INTO portal_invite_attempts(ip,locked_until) VALUES($1,clock_timestamp()+interval '20 seconds')", [claimKey(f)]);
  const before = await attempts(claimKey(f));
  // Each returned connection accounts for four seconds of the retry budget.
  // PostgreSQL still sees a live claim throughout both attempts.
  let elapsed = 0;
  const release = proto.end;
  const original = Object.getOwnPropertyDescriptor(performance, "now");
  Object.defineProperty(performance, "now", { configurable: true, value: () => elapsed });
  proto.end = function (...args) {
    if (requests.getStore()) elapsed += 4000;
    return release.apply(this, args);
  };
  try {
    assert.deepEqual(await accept(), { ok: false, error: "timeout", kind: "unknown" });
    assert.equal(elapsed, 8000);
  } finally {
    proto.end = release;
    if (original) Object.defineProperty(performance, "now", original);
    else Reflect.deleteProperty(performance, "now");
  }
  assert.deepEqual(await attempts(claimKey(f)), before);
  await query("UPDATE portal_invite_attempts SET locked_until=clock_timestamp()-interval '1 second' WHERE ip=$1", [claimKey(f)]);
  const result = await accept();
  assert.ok(result.ok);
  await joined(f, result.token);
});

test("PLT-56 each refusal and a thrown error release the claim", async () => {
  const { f, accept } = await ready("team_member");
  for (const [pass, confirm, consent, error] of [
    [password, password, false, "consent"], [password, "", true, "mismatch"],
    ["short", "short", true, "weak"], [password, password, true, "required"],
  ] as const) {
    const result = await oneAtATime(() => acceptInvite(f.token, "", pass, confirm, meta, "", "", consent));
    assert.deepEqual(result, { ok: false, error, kind: f.kind });
    await claimGone(f);
  }
  await assert.rejects(oneAtATime(() => withInviteLock(f.token, async () => {
    assert.ok(await attempts(claimKey(f)));
    throw new Error("Acceptance interrupted");
  })), /Acceptance interrupted/);
  await claimGone(f);
  assert.ok((await accept()).ok);
  await claimGone(f);
});

test("PLT-56 a failed removal logs no link details and returns the signed-in answer", async t => {
  const { f, accept } = await ready("owner");
  const logs: unknown[][] = [];
  t.mock.method(console, "error", (...args: unknown[]) => logs.push(args));
  proto.query = function (...args) {
    if (requests.getStore() && /^DELETE FROM portal_invite_attempts/i.test(String(args[0]).trim()) &&
        Array.isArray(args[1]) && args[1][0] === claimKey(f)) {
      return Promise.reject(new Error("Removal interrupted"));
    }
    return execute.apply(this, args);
  };
  try {
    const result = await accept();
    assert.ok(result.ok && result.kind === "owner" && result.destination === "/o/statements");
    assert.ok(await attempts(claimKey(f)));
    assert.equal(logs.length, 1);
    assert.ok(!JSON.stringify(logs).includes(f.token) && !JSON.stringify(logs).includes(hashInviteToken(f.token)));
    await query("DELETE FROM portal_invite_attempts WHERE ip=$1", [claimKey(f)]);
    await joined(f, result.token);
  } finally {
    proto.query = execute;
  }
});
