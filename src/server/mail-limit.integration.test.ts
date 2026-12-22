/** PLT-59 / TEN-60 / OWN-37. Disposable clone, fake transport, real independent transactions. */
import assert from "node:assert/strict";
import test from "node:test";
import { allowTestMail } from "../../tests/mail-env";
import { query, withClient } from "./db";
import { sendMail, useEmailBinding } from "./mail";
import { MAIL_DAILY_KEY } from "./mail-limit";
import { cloneTestDatabase } from "./test-database-clone";

test("a rolled-back caller and two concurrent senders share the last Taipei slot", { timeout: 60_000 }, async t => {
  const clone = await cloneTestDatabase();
  const saved = process.env;
  process.env = { ...saved, MAIL_PROVIDER: "cloudflare", HYPERDRIVE_ENABLED: "false" };
  t.after(async () => {
    useEmailBinding(undefined);
    process.env = saved;
    await clone.cleanup();
  });
  const first = "first@example.invalid", second = "second@example.invalid";
  allowTestMail(t, first, second);
  process.env.MAIL_DAILY_LIMIT = "2";
  const message = { to: first, subject: "Test", text: "Test", html: "" };
  const current = async () => (await query<{ attempts: number; midnight: boolean }>(
    `SELECT attempts, reset_at = ((date_trunc('day', now() AT TIME ZONE 'Asia/Taipei')
       + interval '1 day') AT TIME ZONE 'Asia/Taipei') AS midnight
       FROM app.b033_line_limits WHERE key_hash=$1`, [MAIL_DAILY_KEY])).rows[0];
  // Start at yesterday's cap. Leave any unrelated LINE buckets in the clone untouched.
  await query(`INSERT INTO app.b033_line_limits(key_hash,attempts,reset_at)
    VALUES ($1,2,date_trunc('day',now() AT TIME ZONE 'Asia/Taipei') AT TIME ZONE 'Asia/Taipei')
    ON CONFLICT(key_hash) DO UPDATE SET attempts=2,reset_at=EXCLUDED.reset_at`, [MAIL_DAILY_KEY]);
  const seen: number[] = [];
  useEmailBinding({ async send() {
    seen.push((await current()).attempts); // must already be committed on another connection
    return seen.length === 1 ? { rejected: true } : { messageId: "capture" };
  } });
  await withClient(async caller => {
    await caller.query("BEGIN");
    try {
      const failed = await sendMail(message, "signing_code");
      assert.deepEqual(failed, { ok: false, skipped: true, reason: "cloudflare rejected", outcome: "rejected" });
    } finally {
      await caller.query("ROLLBACK");
    }
  });
  assert.deepEqual(await current(), { attempts: 1, midnight: true });
  const results = await Promise.all([
    sendMail(message, "signing_notice"),
    sendMail({ ...message, to: second }, "signing_code"),
  ]);
  assert.equal(results.filter(r => r.ok).length, 1);
  assert.equal(results.filter(r => !r.ok && r.skipped && r.outcome === "rejected").length, 1);
  assert.equal((await sendMail(message, "joining_code")).ok, false);
  assert.deepEqual(seen, [1, 2]);
  assert.deepEqual(await current(), { attempts: 2, midnight: true });
});
