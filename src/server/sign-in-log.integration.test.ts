// What the log says about a sign-in: when the sign-in service gives no usable answer, and when a sign-in ends with "please try again".
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { Client } from "pg";
import { completeSecondFactor, signIn, verifyPassword } from "./auth";
import { DEMO_PASSWORD } from "./demo-password";
import { USERS } from "./ids";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import { randomBase32, totpCode } from "./totp";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const saved = { ...process.env }, WRONG = "Synthetic-Wrong-2026!", ANSWER = "synthetic answer text", META = { ip: "192.0.2.7", ua: "synthetic-agent" };
const SERVICE = ["SUPABASE_URL", "NEXT_PUBLIC_SUPABASE_URL", "SUPABASE_ANON_KEY", "NEXT_PUBLIC_SUPABASE_ANON_KEY"];
const OWN_CHECK = "password check: the sign-in service gave no usable answer, the app's own check was used", AGAIN = "sign-in: ended with try again", SAYS = "the log says what happened, in one line";
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined, db: Client, email: string;
let lines: unknown[][] = [];

test.before(async () => {
  for (const name of SERVICE) process.env[name] = "";
  clone = await cloneTestDatabase();
  db = new Client({ connectionString: clone.url });
  await db.connect();
  email = (await db.query<{ email: string }>("SELECT email FROM auth.users WHERE id=$1", [USERS.manager])).rows[0].email;
  for (const method of ["log", "info", "warn", "error"] as const) mock.method(console, method, (...line: unknown[]) => { lines.push(line); });
});
test.after(async () => {
  mock.restoreAll();
  process.env = saved;
  try { await db?.end(); } finally { await clone?.cleanup(); }
});
test.beforeEach(() => { lines = []; });

/** The sign-in service answers like this while `work` runs. */
async function service<T>(answer: () => Response | Promise<Response>, work: () => Promise<T>): Promise<T> {
  process.env.SUPABASE_URL = "http://service.test";
  process.env.SUPABASE_ANON_KEY = "unit-anon";
  const real = global.fetch;
  global.fetch = async () => answer();
  try { return await work(); } finally { global.fetch = real; for (const name of SERVICE) process.env[name] = ""; }
}
const failing = (status: number) => () => Response.json({ message: ANSWER, email, id: USERS.manager }, { status });
/** Everything that was written, and that nothing personal is in it. */
function written() {
  const text = JSON.stringify(lines);
  for (const secret of [email, email.split("@")[0], USERS.manager, DEMO_PASSWORD, WRONG, ANSWER, META.ip, META.ua]) assert.ok(!text.includes(secret), "nothing personal, and no answer text");
  return lines;
}

test("the service answers 500, 429 or not at all: one line with its status, and the same result as without the line", async () => {
  for (const status of [500, 429]) {
    lines = [];
    assert.equal(await service(failing(status), () => verifyPassword(email, DEMO_PASSWORD)), USERS.manager);
    assert.deepEqual(written(), [[OWN_CHECK, { status }]], SAYS);
  }
  lines = [];
  assert.equal(await service(failing(500), () => verifyPassword(email, WRONG)), null);
  assert.deepEqual(written(), [[OWN_CHECK, { status: 500 }]], SAYS);
  lines = [];
  assert.equal(await service(() => { throw new Error(ANSWER); }, () => verifyPassword(email, DEMO_PASSWORD)), USERS.manager);
  assert.deepEqual(written(), [[OWN_CHECK, { status: null }]], SAYS);
});

test("a service that works writes nothing, for the right and for the wrong password", async () => {
  assert.equal(await service(() => Response.json({ user: { id: USERS.manager } }), () => verifyPassword(email, DEMO_PASSWORD)), USERS.manager);
  assert.equal(await service(() => Response.json({ error_code: "invalid_credentials", msg: "Invalid login credentials" }, { status: 400 }), () => verifyPassword(email, WRONG)), null);
  assert.equal(await service(() => Response.json({ error_code: "email_not_confirmed" }, { status: 400 }), () => verifyPassword(email, DEMO_PASSWORD)), "unconfirmed");
  assert.deepEqual(written(), []);
});

/** Somebody else is changing this account while `work` runs. */
async function busy<T>(work: () => Promise<T>): Promise<T> {
  await db.query("BEGIN");
  try {
    await db.query("SELECT 1 FROM auth.users WHERE id=$1 FOR NO KEY UPDATE", [USERS.manager]);
    return await work();
  } finally { await db.query("ROLLBACK"); }
}

test("a sign-in that ends with try again writes one line that says so; one that works writes nothing", async () => {
  const at = () => signIn(email, DEMO_PASSWORD, false, META);
  assert.deepEqual(await busy(at), { ok: false, error: "unavailable" });
  assert.deepEqual(written(), [[AGAIN, { reason: "account busy" }]], SAYS);
  lines = [];
  assert.equal((await at()).ok, true);
  assert.deepEqual(written(), []);
});

/** The sign-in waits for this account; then `act` happens, and whoever held the account lets it go. */
async function whileWaiting<T>(work: () => Promise<T>, act: (waiting: number) => Promise<unknown>): Promise<T> {
  await db.query("BEGIN");
  let result: Promise<T> | undefined;
  try {
    await db.query("SELECT 1 FROM auth.users WHERE id=$1 FOR NO KEY UPDATE", [USERS.manager]);
    result = work();
    let waiting: number | undefined;
    for (let i = 0; waiting === undefined && i < 500; i++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      // Not pg_stat_activity: a transaction keeps the first list it reads, so a connection opened after that would never be seen.
      waiting = (await db.query<{ pid: number }>("SELECT pid FROM pg_locks WHERE NOT granted AND pg_backend_pid()=ANY(pg_blocking_pids(pid))")).rows[0]?.pid;
    }
    assert.ok(waiting !== undefined, "the sign-in waits");
    await act(waiting);
  } finally { await db.query("COMMIT"); }
  return result;
}
const cut = (waiting: number) => db.query("SELECT pg_terminate_backend($1)", [waiting]);

test("the line names what happened: the password changed meanwhile, or the connection was lost", async () => {
  const at = () => signIn(email, DEMO_PASSWORD, false, META);
  // The same password stored anew: it isn't the one that was checked any more.
  assert.deepEqual(await whileWaiting(at, () => db.query("UPDATE auth.users SET encrypted_password=crypt($2,gen_salt('bf')) WHERE id=$1", [USERS.manager, DEMO_PASSWORD])), { ok: false, error: "unavailable" });
  assert.deepEqual(written(), [[AGAIN, { reason: "changed meanwhile" }]], SAYS);
  lines = [];
  assert.deepEqual(await whileWaiting(at, cut), { ok: false, error: "unavailable" });
  assert.deepEqual(written(), [[AGAIN, { reason: "connection lost" }]], SAYS);
  lines = [];
  assert.equal((await at()).ok, true);
  assert.deepEqual(written(), []);
});

test("the second step says it the same way", async () => {
  const seed = randomBase32(); // drawn anew in every run
  await db.query("INSERT INTO user_mfa(user_id,totp_secret,enabled,confirmed_at) VALUES($1,$2,true,now()) ON CONFLICT(user_id) DO UPDATE SET totp_secret=excluded.totp_secret,enabled=true", [USERS.manager, seed]);
  const first = await signIn(email, DEMO_PASSWORD, false, META);
  assert.ok(!first.ok && "challengeId" in first);
  lines = [];
  const code = () => completeSecondFactor(first.challengeId, totpCode(seed), META);
  for (const [reason, during] of [["account busy", () => busy(code)], ["connection lost", () => whileWaiting(code, cut)]] as const) {
    lines = [];
    const result = await during();
    assert.deepEqual([result.ok, "error" in result && result.error], [false, "unavailable"], reason);
    assert.deepEqual(written(), [[AGAIN, { reason }]], SAYS);
  }
});
