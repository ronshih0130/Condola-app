import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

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
