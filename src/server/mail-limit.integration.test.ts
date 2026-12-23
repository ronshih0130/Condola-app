/** PLT-59 / TEN-60 / OWN-37. Disposable clone, fake transport, real independent transactions. */
import assert from "node:assert/strict";
import test from "node:test";
import { allowTestMail } from "../../tests/mail-env";
import { query, withClient } from "./db";
import { reserveMailRecipients, sendMail, useEmailBinding } from "./mail";
import { MAIL_DAILY_KEY, reserveMailSlot, returnMailSlots, takeMailSlots } from "./mail-limit";
import { formatTaipeiDate } from "./time";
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

test("signings take all their slots or none: the 30th and 31st, two at once, and a new Taipei day", { timeout: 60_000 }, async t => {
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
  process.env.MAIL_DAILY_LIMIT = "30";
  const sent: string[] = [];
  useEmailBinding({ async send({ to }) { sent.push(to); return { messageId: "capture" }; } });
  const until = Date.now() + 3_600_000;
  const used = async (attempts: number, day = "+ interval '1 day'") => query(`INSERT INTO app.b033_line_limits(key_hash,attempts,reset_at)
    VALUES ($1,$2,(date_trunc('day',now() AT TIME ZONE 'Asia/Taipei') ${day}) AT TIME ZONE 'Asia/Taipei')
    ON CONFLICT(key_hash) DO UPDATE SET attempts=EXCLUDED.attempts,reset_at=EXCLUDED.reset_at`, [MAIL_DAILY_KEY, attempts]);
  const count = async () => (await query<{ attempts: number }>("SELECT attempts FROM app.b033_line_limits WHERE key_hash=$1", [MAIL_DAILY_KEY])).rows[0].attempts;
  const pair = () => [first, second].map(to => ({ to, subject: "Test", text: "Test", html: "" }));

  await used(29);
  const refused = pair();
  assert.equal(await reserveMailRecipients(refused, "signing_notice"), "limit");
  assert.equal(await count(), 29, "two slots are never half taken");
  assert.equal((await sendMail(pair()[0], "signing_code")).ok, true, "the 30th");
  assert.equal((await sendMail(pair()[0], "signing_code")).ok, false, "the 31st");
  assert.equal((await sendMail(refused[0], "signing_notice")).ok, false, "a refused reservation holds nothing");
  assert.deepEqual([await count(), sent.length], [30, 1]);

  await used(27);
  const both = await Promise.all([reserveMailRecipients(pair(), "signing_notice"), reserveMailRecipients(pair(), "signing_notice")]);
  assert.deepEqual(both.sort(), ["limit", "ok"]);
  assert.equal(await count(), 29);
  await used(28);
  assert.equal(await reserveMailRecipients(pair(), "signing_notice"), "ok");
  assert.equal(await count(), 30);

  await used(30, ""); // Yesterday's full day ended at today's midnight.
  assert.equal(await reserveMailRecipients(pair(), "signing_notice"), "ok");
  assert.equal(await count(), 2);
  assert.equal(await reserveMailSlot(until, 31), false);
  assert.equal(await reserveMailSlot(until, 0), false);
  assert.equal(await count(), 2);
});

test("slots given back: exact with other senders at work, never below zero, and only on their own day", { timeout: 60_000 }, async t => {
  const clone = await cloneTestDatabase();
  const saved = process.env;
  process.env = { ...saved, HYPERDRIVE_ENABLED: "false", MAIL_DAILY_LIMIT: "30" };
  t.after(async () => { process.env = saved; await clone.cleanup(); });
  await query("DELETE FROM app.b033_line_limits WHERE key_hash=$1", [MAIL_DAILY_KEY]);
  const until = Date.now() + 3_600_000, today = formatTaipeiDate(new Date()), yesterday = formatTaipeiDate(new Date(Date.now() - 86_400_000));
  const count = async () => (await query<{ attempts: number }>("SELECT attempts FROM app.b033_line_limits WHERE key_hash=$1", [MAIL_DAILY_KEY])).rows[0].attempts;
  assert.equal(await takeMailSlots(until, 5), "ok");
  assert.deepEqual(await Promise.all([returnMailSlots(today, 2), takeMailSlots(until, 3), returnMailSlots(today, 1), takeMailSlots(until, 4)]), [undefined, "ok", undefined, "ok"]);
  assert.equal(await count(), 9);
  await returnMailSlots(yesterday, 4);
  await returnMailSlots(today, 10);
  assert.equal(await count(), 9);
  await returnMailSlots(today, 9);
  assert.equal(await count(), 0);
  assert.equal(await takeMailSlots(until, 31), "over");
  assert.equal(await takeMailSlots(until, 30), "ok", "a day given back in full is open again");
  assert.equal(await takeMailSlots(until), "full");
  assert.equal(await count(), 30);
});
