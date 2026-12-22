import assert from "node:assert/strict";
import test from "node:test";
import { useEmailBinding as setEmailBinding } from "./mail";
import { deliverSignupMail } from "./signup-mail";

// Spec-Change: docs/STAGING.md:94-98 — signup verification is production-only, even for listed recipients.

const origin = "https://staging.condola.app";
const probe = "probe@example.invalid";
const owner = "owner@example.com";

const ENV_KEYS = ["CONDOLA_ENV", "STAGING_MAIL_ALLOWLIST", "MAIL_ALLOWED_RECIPIENTS", "MAIL_ALLOWED_UNTIL", "MAIL_DAILY_LIMIT", "MAIL_PROVIDER"] as const;

function snapshotEnv() {
  return ENV_KEYS.map((key) => [key, process.env[key]] as const);
}

function restoreEnv(saved: ReturnType<typeof snapshotEnv>) {
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

function applyMailEnv(env: string, allowlist: string | undefined) {
  process.env.CONDOLA_ENV = env;
  process.env.MAIL_PROVIDER = "cloudflare";
  process.env.MAIL_ALLOWED_UNTIL = new Date(Date.now() + 3_600_000).toISOString();
  process.env.MAIL_DAILY_LIMIT = "10";
  if (allowlist === undefined) delete process.env.STAGING_MAIL_ALLOWLIST;
  else process.env.STAGING_MAIL_ALLOWLIST = allowlist;
}

async function sendsFor(env: string, allowlist: string | undefined, addresses: string[], permitted?: string) {
  const saved = snapshotEnv();
  let sends = 0;
  try {
    applyMailEnv(env, allowlist);
    if (permitted === undefined) delete process.env.MAIL_ALLOWED_RECIPIENTS;
    else process.env.MAIL_ALLOWED_RECIPIENTS = permitted;
    setEmailBinding({
      async send() {
        sends++;
        return { messageId: "msg-signup-test" };
      },
    });
    const results = [];
    for (const address of addresses) results.push(await deliverSignupMail(address, "hashed-token", origin));
    return { sends, results };
  } finally {
    setEmailBinding(undefined);
    restoreEnv(saved);
  }
}

test("staging signup is refused even when listed, production still sends", async () => {
  const denied = await sendsFor("staging", undefined, [probe, owner]);
  assert.deepEqual(denied.results, [false, false]);
  assert.equal(denied.sends, 0);
  const listed = await sendsFor("staging", undefined, [probe, owner], [probe, owner].join(","));
  assert.deepEqual(listed.results, [false, false]);
  assert.equal(listed.sends, 0);
  const { sends, results } = await sendsFor("production", undefined, [probe, owner]);
  assert.deepEqual(results, [true, true]);
  assert.equal(sends, 2);
});

test("B-133: a leftover STAGING_MAIL_ALLOWLIST cannot affect the signup kind restriction", async () => {
  for (const allowlist of ["", " other@example.com, someone@example.com "]) {
    const denied = await sendsFor(" StAgInG ", allowlist, [owner], owner);
    assert.deepEqual(denied.results, [false], allowlist);
    assert.equal(denied.sends, 0, allowlist);
    const { sends, results } = await sendsFor("production", allowlist, [owner]);
    assert.deepEqual(results, [true], allowlist);
    assert.equal(sends, 1, allowlist);
  }
});

test("production delivery is unchanged", async () => {
  const { sends, results } = await sendsFor("production", "", [probe]);
  assert.deepEqual(results, [true]);
  assert.equal(sends, 1);
});
