import assert from "node:assert/strict";
import test from "node:test";
import { useEmailBinding } from "./mail";
import { deliverSignupMail } from "./signup-mail";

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

test("staging does not call the binding without an allowlist", async () => {
  const saved = snapshotEnv();
  let sends = 0;
  try {
    applyMailEnv("staging", undefined);
    useEmailBinding({
      async send() {
        sends++;
        return { messageId: "msg-signup-test" };
      },
    });
    const delivered = await deliverSignupMail(probe, "hashed-token", origin);
    assert.equal(sends, 0, "must not send signup mail to probe@example.invalid");
    assert.equal(delivered, false);
  } finally {
    useEmailBinding(undefined);
    restoreEnv(saved);
  }
});

test("production delivery is unaffected by an empty staging allowlist", async () => {
  const saved = snapshotEnv();
  let sends = 0;
  try {
    applyMailEnv("production", "");
    useEmailBinding({
      async send() {
        sends++;
        return { messageId: "msg-signup-test" };
      },
    });
    assert.equal(await deliverSignupMail(probe, "hashed-token", origin), true);
    assert.equal(sends, 1);
  } finally {
    useEmailBinding(undefined);
    restoreEnv(saved);
  }
});

test("staging matches exact addresses after trimming and case folding", async () => {
  const saved = snapshotEnv();
  let sends = 0;
  try {
    applyMailEnv(" StAgInG ", " other@example.com, Owner@example.com , ");
    useEmailBinding({
      async send() {
        sends++;
        return { messageId: "msg-signup-test" };
      },
    });
    assert.equal(await deliverSignupMail(probe, "hashed-token", origin), false);
    assert.equal(await deliverSignupMail("notowner@example.com", "hashed-token", origin), false);
    assert.equal(sends, 0);
    assert.equal(await deliverSignupMail(owner, "hashed-token", origin), true);
    assert.equal(sends, 1);
  } finally {
    useEmailBinding(undefined);
    restoreEnv(saved);
  }
});

test("an explicitly empty staging allowlist rejects the owner fixture", async () => {
  const saved = snapshotEnv();
  let sends = 0;
  try {
    applyMailEnv("staging", "");
    useEmailBinding({
      async send() {
        sends++;
        return { messageId: "msg-signup-test" };
      },
    });
    assert.equal(await deliverSignupMail(owner, "hashed-token", origin), false);
    assert.equal(sends, 0);
  } finally {
    useEmailBinding(undefined);
    restoreEnv(saved);
  }
});
