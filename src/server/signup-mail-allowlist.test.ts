import assert from "node:assert/strict";
import test from "node:test";
import { useEmailBinding as setEmailBinding } from "./mail";
import { deliverSignupMail } from "./signup-mail";

// Spec-Change: hub BUILD-ORDER B-133 / DECISIONS 2026-12-01 10:52 PT (Ron: 「以後 Staging 我覺得不需要加任何限制吧」).
// The staging-only STAGING_MAIL_ALLOWLIST gate is removed: staging signup mail goes to any address, like production.

const origin = "https://staging.condola.app";
const probe = "probe@example.invalid";
const owner = "owner@example.com";

const ENV_KEYS = ["CONDOLA_ENV", "STAGING_MAIL_ALLOWLIST", "MAIL_PROVIDER"] as const;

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
  if (allowlist === undefined) delete process.env.STAGING_MAIL_ALLOWLIST;
  else process.env.STAGING_MAIL_ALLOWLIST = allowlist;
}

async function sendsFor(env: string, allowlist: string | undefined, addresses: string[]) {
  const saved = snapshotEnv();
  let sends = 0;
  try {
    applyMailEnv(env, allowlist);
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

test("B-133: staging sends signup mail to any address with no allowlist set", async () => {
  const { sends, results } = await sendsFor("staging", undefined, [probe, owner]);
  assert.deepEqual(results, [true, true]);
  assert.equal(sends, 2);
});

test("B-133: a leftover STAGING_MAIL_ALLOWLIST value no longer restricts staging (empty or listing other addresses)", async () => {
  for (const allowlist of ["", " other@example.com, someone@example.com "]) {
    const { sends, results } = await sendsFor(" StAgInG ", allowlist, [owner]);
    assert.deepEqual(results, [true], allowlist);
    assert.equal(sends, 1, allowlist);
  }
});

test("production delivery is unchanged", async () => {
  const { sends, results } = await sendsFor("production", "", [probe]);
  assert.deepEqual(results, [true]);
  assert.equal(sends, 1);
});
