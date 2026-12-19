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
  await deliverReminders([plan], {
    claim: async () => "claim",
    complete: async () => assert.fail("unexpected completion"),
    release: async () => assert.fail("suppressed occurrence must remain claimed"),
    preferenceAllowed: async () => { throw new Error("synthetic"); },
    send: async () => assert.fail("preference read failure must stop transport"),
  });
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
