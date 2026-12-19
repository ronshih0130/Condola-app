import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { deliverReminders, type ReminderPlan } from "./reminders";

const plan: ReminderPlan = {
  orgId: "00000000-0000-4000-8000-000000000001",
  targetId: "00000000-0000-4000-8000-000000000002",
  kind: "lease_expiry_tenant",
  threshold: 30,
  messages: [{ contactId: "00000000-0000-4000-8000-000000000003", to: "tenant@example.invalid",
    subject: "test", text: "test", html: "test" }],
};

test("PLT-55-AC14 tenant reminder checks action at provider start, fails closed", async () => {
  for (const action of [true, false]) {
    for (const result of [true, false]) {
      const sent: string[] = [];
      let released = false;
      const count = await deliverReminders([plan], {
        claim: async () => "claim",
        complete: async () => {},
        release: async () => { released = true; },
        preferenceAllowed: async (org, contact) => {
          assert.equal(org, plan.orgId);
          assert.equal(contact, plan.messages[0].contactId);
          return action;
        },
        send: async mail => {
          sent.push(mail.to);
          return { ok: true, messageId: "synthetic", provider: "resend" };
        },
      });
      assert.equal(count, action ? 1 : 0, `action=${action}, result=${result}`);
      assert.equal(sent.length, count);
      assert.equal(released, false);
    }
  }
  let releasedOnError = false;
  await deliverReminders([plan], {
    claim: async () => "claim",
    complete: async () => assert.fail("unexpected completion"),
    release: async () => { releasedOnError = true; },
    preferenceAllowed: async () => { throw new Error("synthetic"); },
    send: async () => assert.fail("preference read failure must stop transport"),
  });
  assert.equal(releasedOnError, true);
});

test("PLT-55-AC9/11 migration keeps exact contact and durable suppression", () => {
  const sql = readFileSync("supabase/migrations/20261231188000_notify_switch_gates.sql", "utf8");
  assert.match(sql, /p\.persona=p_persona AND p\.contact_id=p_contact/);
  assert.doesNotMatch(sql, /p\.contact_id=r\.contact_id OR/);
  assert.match(sql, /ADD COLUMN suppression_reason text CHECK \(suppression_reason = 'suppressed_by_preference'\)/);
  assert.match(sql, /a\.email_planned AND a\.suppression_reason IS NULL/);
});

test("PLT-55 legacy tenant reminders recheck after claim and preserve prior accepted recipient", async () => {
  let allowed = true;
  const sent: string[] = [];
  const completed: string[] = [];
  const second = { ...plan.messages[0], contactId: "00000000-0000-4000-8000-000000000004", to: "other@example.invalid" };
  const count = await deliverReminders([{ ...plan, messages: [plan.messages[0], second] }], {
    claim: async () => "claim",
    preferenceAllowed: async () => allowed,
    complete: async (_id, messageId) => { completed.push(messageId); },
    release: async () => assert.fail("accepted evidence must remain recorded"),
    send: async mail => {
      sent.push(mail.to);
      allowed = false;
      return { ok: true, provider: "cloudflare", messageId: "synthetic-accepted" };
    },
  });
  assert.equal(count, 1);
  assert.deepEqual(sent, ["tenant@example.invalid"]);
  assert.deepEqual(completed, ["synthetic-accepted"]);
});

test("PLT-55 legacy tenant reminder queued ON then OFF before provider start", async () => {
  let allowed = true;
  assert.equal(await deliverReminders([plan], {
    claim: async () => { allowed = false; return "claim"; },
    preferenceAllowed: async () => allowed,
    complete: async () => assert.fail("no provider acceptance"),
    release: async () => assert.fail("suppressed occurrence must remain claimed"),
    send: async () => assert.fail("transport must not start"),
  }), 0);
});

test("PLT-55 suppressed primary and failed co-tenant release the shared claim for retry", async () => {
  const second = { ...plan.messages[0], contactId: "00000000-0000-4000-8000-000000000004", to: "other@example.invalid" };
  let claimed = false;
  let fail = true;
  const sent: string[] = [];
  const io = {
    claim: async () => { if (claimed) return null; claimed = true; return "claim"; },
    release: async () => { claimed = false; },
    complete: async () => {},
    preferenceAllowed: async (_org: string, contact: string) => contact === second.contactId,
    send: async (mail: { to: string }) => {
      sent.push(mail.to);
      return fail ? { ok: false as const, skipped: true as const, reason: "synthetic" }
        : { ok: true as const, messageId: "accepted", provider: "cloudflare" as const };
    },
  };
  const plans = [{ ...plan, messages: [plan.messages[0], second] }];
  assert.equal(await deliverReminders(plans, io), 0);
  assert.equal(claimed, false);
  fail = false;
  assert.equal(await deliverReminders(plans, io), 1);
  assert.deepEqual(sent, [second.to, second.to]);
});

test("PLT-55 a claim that delivered to one recipient is completed when a later recipient fails (no duplicate on retry)", async () => {
  const second = { ...plan.messages[0], contactId: "00000000-0000-4000-8000-000000000005", to: "co@example.invalid" };
  const completed: string[] = [];
  let calls = 0;
  const count = await deliverReminders([{ ...plan, messages: [plan.messages[0], second] }], {
    claim: async () => "claim",
    preferenceAllowed: async () => true,
    complete: async (_id, messageId) => { completed.push(messageId); },
    release: async () => assert.fail("a delivered recipient must not be re-sent on retry"),
    send: async () => (++calls === 1
      ? { ok: true, provider: "cloudflare", messageId: "synthetic-first" }
      : { ok: false, provider: "cloudflare", error: "synthetic-failure" }) as never,
  });
  assert.equal(count, 1);
  assert.deepEqual(completed, ["synthetic-first"]);
});
