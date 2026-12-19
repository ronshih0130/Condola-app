import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { ownerReminderPropertyLabel } from "./line/owner-payment-reminder-pushes";

const sql = readFileSync(new URL("../../supabase/migrations/20261231184000_owner_payment_reminders.sql", import.meta.url), "utf8");

test("OPR-AC2 SQL uses elapsed hours and only two stable logical stages", () => {
  assert.match(sql, /stage IN \('reported','day3'\)/);
  assert.match(sql, /UNIQUE\(org_id,report_id,stage\)/);
  assert.match(sql, /reported\+interval '72 hours'/);
  assert.match(sql, /now_at<r.due_at/);
  assert.match(sql, /now_at>=r.reported_at\+interval '72 hours'/);
  assert.doesNotMatch(sql, /interval '3 days'|\bcurrent_date\b/i);
});

test("OPR-AC5 claimed stage requires reconciliation before retry", () => {
  assert.match(sql, /r.state<>'pending'/);
  assert.match(sql, /FOR UPDATE SKIP LOCKED/);
  assert.match(sql, /p_outcome='pre_send_failure' THEN clock_timestamp\(\)\+interval '5 minutes'/);
  assert.match(sql, /q.claim_id=p_claim AND q.state='claimed'/);
});

test("OPR-AC1/AC2 F15: use only a safe property display label", () => {
  assert.equal(ownerReminderPropertyLabel("  Synthetic 5F  "), "Synthetic 5F");
  assert.equal(ownerReminderPropertyLabel("測試公寓 3G"), "測試公寓 3G");
  for (const label of ["Synthetic 000000", "Synthetic A123456789", "Synthetic a223456789",
    "Synthetic person@example.invalid", "Synthetic ０９００００００００", "Synthetic 0900-000-000",
    "Synthetic 000\u200b000", "Synthetic\nproperty", "Synthetic {month}", "https://example.invalid", " "]) {
    assert.equal(ownerReminderPropertyLabel(label), null, "OPR_UNSAFE_PROPERTY: unsafe label must be suppressed");
  }
});
