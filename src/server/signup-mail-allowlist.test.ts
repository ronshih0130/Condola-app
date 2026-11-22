import assert from "node:assert/strict";
import test from "node:test";
import { useEmailBinding } from "./mail";
import { deliverSignupMail } from "./signup-mail";

const origin = "https://staging.condola.app";
const probe = "probe@example.invalid";
const owner = "owner@example.com";

async function withRecordingBinding(
  env: string,
  allowlist: string | undefined,
  run: (sendCount: () => number) => Promise<void>,
) {
  const keys = ["CONDOLA_ENV", "STAGING_MAIL_ALLOWLIST", "MAIL_PROVIDER"] as const;
  const saved = keys.map((key) => [key, process.env[key]] as const);
  let sends = 0;
  try {
    process.env.CONDOLA_ENV = env;
    process.env.MAIL_PROVIDER = "cloudflare";
    if (allowlist === undefined) delete process.env.STAGING_MAIL_ALLOWLIST;
    else process.env.STAGING_MAIL_ALLOWLIST = allowlist;

    useEmailBinding({
      async send() {
        sends++;
        return { messageId: "msg-signup-test" };
      },
    });
    await run(() => sends);
  } finally {
    useEmailBinding(undefined);
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test("staging does not call the binding without an allowlist", async () => {
  await withRecordingBinding("staging", undefined, async (sendCount) => {
    const delivered = await deliverSignupMail(probe, "hashed-token", origin);
    assert.equal(sendCount(), 0, "must not send signup mail to probe@example.invalid");
    assert.equal(delivered, false);
  });
});

test("production delivery is unaffected by an empty staging allowlist", async () => {
  await withRecordingBinding("production", "", async (sendCount) => {
    assert.equal(await deliverSignupMail(probe, "hashed-token", origin), true);
    assert.equal(sendCount(), 1);
  });
});

test("staging matches exact addresses after trimming and case folding", async () => {
  await withRecordingBinding(" StAgInG ", " other@example.com, Owner@example.com , ", async (sendCount) => {
    assert.equal(await deliverSignupMail(probe, "hashed-token", origin), false);
    assert.equal(await deliverSignupMail("notowner@example.com", "hashed-token", origin), false);
    assert.equal(sendCount(), 0);
    assert.equal(await deliverSignupMail(owner, "hashed-token", origin), true);
    assert.equal(sendCount(), 1);
  });
});

test("an explicitly empty staging allowlist rejects the owner fixture", async () => {
  await withRecordingBinding("staging", "", async (sendCount) => {
    assert.equal(await deliverSignupMail(owner, "hashed-token", origin), false);
    assert.equal(sendCount(), 0);
  });
});
