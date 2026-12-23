import assert from "node:assert/strict";
import * as crypto from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";
import { makeT } from "../i18n";
import { errorText } from "../i18n/errors";
import * as names from "../lib/cookie-names";
import type * as auth from "./auth";
import { FlowError } from "./errors";
import { LOCKOUT_LIMIT, LOCKOUT_MS } from "./lockout";
import * as person from "./person-lock";
import * as limit from "./second-step-limit";
import * as totp from "./totp";
import type { Session } from "./types";

// PLT-34: the second sign-in step has the same limit as the password step, counted per person.
function load<T>(file: string, mocks: Record<string, unknown>): T {
  const { outputText } = ts.transpileModule(readFileSync(new URL(file, import.meta.url), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const exports = {};
  new Function("require", "exports", outputText)((name: string) => mocks[name] ?? {}, exports);
  return exports as T;
}

const meta = { ua: null, ip: null };
const user = crypto.randomUUID(), secret = totp.randomBase32(), handle = crypto.randomUUID();
const wrong = () => String((Number(totp.totpCode(secret)) + 500000) % 1000000).padStart(6, "0");
const session = { userId: user, orgId: crypto.randomUUID() } as Session;

/** The real completion against recorded statements; `open` is the limit's answer. */
function core(open: boolean, purpose: "2fa" | "enroll" = "2fa", invite = true) {
  const steps: string[] = [];
  const challenge = { id: handle, user_id: user, purpose, remember: false, totp_secret: secret, method: invite ? "email" : "line" };
  const run = async (sql: string) => {
    if (/^(BEGIN|COMMIT|ROLLBACK)$/.test(sql)) steps.push(sql);
    if (sql.includes("INSERT INTO app.b033_line_limits")) { steps.push("reserve"); return { rows: open ? [{ attempts: 1 }] : [] }; }
    if (sql.includes("attempts - 1")) steps.push("release");
    if (sql.includes("SET attempts = 0")) steps.push("clear");
    if (sql.includes("SELECT") && sql.includes("FROM auth_challenges")) return { rows: [challenge] };
    if (sql.includes("FROM user_mfa")) { steps.push("factor"); return { rows: [{ totp_secret: secret, backup_code_hashes: [] }] }; }
    if (sql.includes("INSERT INTO auth_sessions")) { steps.push("session"); return { rows: [{ id: handle }] }; }
    if (sql.includes("INSERT INTO user_mfa")) steps.push("enable");
    return { rows: [] };
  };
  const loaded = load<typeof auth>("./auth.ts", {
    "node:crypto": crypto, "./totp": totp, "./second-step-limit": limit, "./person-lock": person, "./errors": { FlowError },
    "./db": { query: run, withClient: (fn: (client: unknown) => unknown) => fn({ query: run }) },
    "./b041-session-context": { pickMintContextOn: async () => null, insertMintContextOn: async () => {} },
    "./audit": { writeAudit: async () => {} },
  });
  return { ...loaded, steps };
}

test("PLT-34 the second step uses the password step's numbers and one deciding statement", async () => {
  const calls: { sql: string; args: unknown[] }[] = [];
  const db = { query: async (sql: string, args: unknown[]) => { calls.push({ sql, args }); return { rows: [] }; } };
  assert.equal(await limit.reserveSecondStep(db as never, user, "2fa"), false);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args, [limit.secondStepKey(user, "2fa"), LOCKOUT_LIMIT, LOCKOUT_MS / 1000]);
  const keys = [limit.secondStepKey(user, "2fa"), limit.secondStepKey(user, "enroll"), limit.secondStepKey(handle, "2fa")];
  assert.equal(new Set(keys).size, 3);
  for (const key of keys) assert.match(key, /^[0-9a-f]{64}$/);
});

test("PLT-34 the attempt is reserved before the transaction; a wrong code keeps it, a right code clears it", async () => {
  const kept = core(true);
  assert.deepEqual(await kept.completeSecondFactor(handle, wrong(), meta), { ok: false, error: "invalid" });
  assert.deepEqual(kept.steps, ["reserve", "BEGIN", "factor", "ROLLBACK"]);
  const cleared = core(true);
  assert.equal((await cleared.completeSecondFactor(handle, totp.totpCode(secret), meta)).ok, true);
  assert.deepEqual(cleared.steps, ["reserve", "BEGIN", "factor", "session", "clear", "COMMIT"]);
  const enrolled = core(true, "enroll");
  assert.equal((await enrolled.completeSecondFactor(handle, totp.totpCode(secret), meta)).ok, true);
  assert.deepEqual(enrolled.steps, ["reserve", "BEGIN", "enable", "session", "clear", "COMMIT"]);
});

test("PLT-34 during the wait a right and a wrong code get the same answer and nothing is read", async () => {
  for (const purpose of ["2fa", "enroll"] as const) {
    for (const code of [wrong(), totp.totpCode(secret)]) {
      const waiting = core(false, purpose);
      assert.deepEqual(await waiting.completeSecondFactor(handle, code, meta), { ok: false, error: "locked" });
      assert.deepEqual(waiting.steps, ["reserve"]);
    }
  }
});

test("PLT-34 a refusal before the code is read gives the reservation back", async () => {
  const refused = core(true, "2fa", false);
  assert.deepEqual(await refused.completeSecondFactor(handle, wrong(), meta), { ok: false, error: "invalid" });
  assert.deepEqual(refused.steps, ["reserve", "BEGIN", "ROLLBACK", "release"]);
});

test("PLT-34 switching the step on in settings follows the same limit", async () => {
  const key = (value: string) => (error: unknown) => error instanceof FlowError && error.key === value;
  const waiting = core(false, "enroll");
  await assert.rejects(waiting.confirmMfa(session, handle, totp.totpCode(secret)), key("errors.secondStepWait"));
  assert.deepEqual(waiting.steps, ["reserve"]);
  const kept = core(true, "enroll");
  await assert.rejects(kept.confirmMfa(session, handle, wrong()), key("errors.authInvalid"));
  assert.deepEqual(kept.steps, ["reserve"]);
  const enabled = core(true, "enroll");
  assert.equal((await enabled.confirmMfa(session, handle, totp.totpCode(secret))).length, 6);
  // Spec-Change: person-lock.ts. Switching the step on holds the person's row, so it runs in a transaction.
  assert.deepEqual(enabled.steps, ["reserve", "BEGIN", "enable", "COMMIT", "clear"]);
});

test("PLT-34 inside a transaction: the attempt is counted between two runs, and the answer is for that person and step only", async () => {
  const steps: string[] = [];
  const count = async (id: string, step: limit.SecondStep) => { steps.push(`count ${id === user ? "user" : "other"} ${step}`); return id === user; };
  const run = (work: (db: never) => unknown) => limit.countingSecondStep(async use => {
    const db = {} as never;
    use(db); steps.push("run");
    return work(db);
  }, count);
  assert.equal(await run(db => limit.secondStepCounted(db, user, "2fa")), true);
  assert.deepEqual(steps.splice(0), ["run", "count user 2fa", "run"]);
  // Between the runs the sign-in can turn out to be somebody else's: their attempt is counted on its own.
  let runs = 0;
  assert.equal(await run(db => limit.secondStepCounted(db, runs++ === 0 ? user : handle, "2fa")), false);
  assert.deepEqual(steps.splice(0), ["run", "count user 2fa", "run", "count other 2fa", "run"]);
  assert.equal(await run(db => [limit.secondStepCounted(db, user, "2fa"), limit.secondStepCounted(db, user, "enroll")].every(Boolean)), true);
  assert.deepEqual(steps.splice(0), ["run", "count user 2fa", "run", "count user enroll", "run"]);
});

test("PLT-34 inside a transaction: when counting fails the code is not read, and without a count nothing answers", async () => {
  let read = false;
  await assert.rejects(limit.countingSecondStep(async use => {
    const db = {} as never;
    use(db); limit.secondStepCounted(db, user, "2fa"); read = true;
  }, async () => { throw new Error("no connection"); }), { message: "no connection" });
  assert.equal(read, false);
  assert.throws(() => limit.secondStepCounted({} as never, user, "2fa"), limit.SecondStepUncounted);
});

test("PLT-34 the person is told to wait, keeps the return path, and sees no remaining count", async () => {
  const actions = load<typeof import("./auth-actions")>("./auth-actions.ts", {
    "next/headers": { headers: async () => new Headers(), cookies: async () => ({ get: () => undefined }) },
    "next/navigation": { redirect: (path: string) => { throw new Error(path); } },
    "@/lib/cookie-names": names, "./public-origin": { sameAppPath: (path: string) => path },
    "./auth": { CHALLENGE_COOKIE: names.CHALLENGE_COOKIE, completeSecondFactor: async () => ({ ok: false, error: "locked" }) },
  });
  const form = new FormData();
  await assert.rejects(actions.actionSecondFactor(form), { message: "/login?error=wait" });
  form.set("next", "/t");
  await assert.rejects(actions.actionSecondFactor(form), { message: "/login?error=wait&next=%2Ft" });
  const t = makeT("zh-TW");
  assert.equal(t("i_portal_invite_locked"), "嘗試次數過多，請 15 分鐘後再試");
  assert.equal(errorText(t, "errors.secondStepWait"), t("i_portal_invite_locked"));
  assert.equal(LOCKOUT_MS, 15 * 60 * 1000);
});
