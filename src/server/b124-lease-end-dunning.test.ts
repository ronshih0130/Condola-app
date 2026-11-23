// B-124 S1 (MGT-157-AC6): the legacy overdue planner stops automatic reminders once a lease's
// move-out date has passed in the organization's own calendar (Ron 2026-11-22 Q4): still
// reminded on the move-out day, stopped from the next day. The planner reads its own fresh
// org-local date at its call (PR-057 (a)). Pure planner test; nothing is sent.
import { existsSync, readFileSync } from "node:fs";
import assert from "node:assert/strict";
import test from "node:test";
// Imports only exports that exist on base, so this file is a red-on-base proof.
import { planOverdueReminders, type OverdueReminderInput } from "./reminders";

const STOP = "B-124 dunned after lease end:";
const row: OverdueReminderInput = {
  orgId: "org-1", invoiceId: "inv-1", environment: "live", dueDate: "2026-10-30", periodStart: "2026-10-01",
  balanceMinor: 1800000, orgName: "松信管理", contactEmail: null, contactPhone: null,
  settings: {}, propertyName: "府後街", address: "台中市西區府後街38號", unitLabel: "3F", roomLabel: "A",
  tenants: [{ name: "周美玲", email: "tenant@example.com" }], staff: [{ name: "林雅婷", email: "admin@example.com", prefs: {} }],
  origin: "https://app.condola.app", leaseStatus: "active", orgToday: "2026-10-31", orgTimeZone: "Asia/Taipei",
};
// 2026-10-31 12:00 in Taipei.
const AT = new Date("2026-10-31T04:00:00Z");

test("B-124 planner: reminded through the move-out day, stopped from the day after (Ron Q4)", () => {
  assert.equal(planOverdueReminders(row, "2026-10-31", AT).length, 2, "control: no move-out, admin + tenant plan on day 1");
  assert.equal(planOverdueReminders({ ...row, leaseMovedOutOn: "2026-11-15" }, "2026-10-31", AT).length, 2, "future move-out keeps reminders");
  assert.equal(planOverdueReminders({ ...row, leaseMovedOutOn: "2026-10-31" }, "2026-10-31", AT).length, 2, "move-out day keeps reminders");
  assert.deepEqual(planOverdueReminders({ ...row, leaseMovedOutOn: "2026-10-30" }, "2026-10-31", AT), [],
    `${STOP} planner day after move-out`);
});

test("B-124 planner: a call that crosses org-local midnight decides with its own fresh date", () => {
  const onMoveOutDay = { ...row, leaseMovedOutOn: "2026-10-31" };
  // Loaded on 2026-10-31 (orgToday); planned at 23:59:59.9 Taipei: still the move-out day.
  assert.equal(planOverdueReminders(onMoveOutDay, "2026-10-31", new Date("2026-10-31T15:59:59.900Z")).length, 2);
  // Same loaded row, planned at 00:00:00.1 Taipei on 2026-11-01: the day after, stopped.
  assert.deepEqual(planOverdueReminders(onMoveOutDay, "2026-10-31", new Date("2026-10-31T16:00:00.100Z")), [],
    `${STOP} planner after midnight`);
});

test("B-124 planner: time-zone edge, the same instant is the move-out day in one zone and the day after in another", () => {
  const at = new Date("2026-10-31T20:00:00Z"); // 2026-10-31 in Los Angeles, 2026-11-01 in Taipei
  const r = { ...row, leaseMovedOutOn: "2026-10-31" };
  assert.equal(planOverdueReminders({ ...r, orgTimeZone: "America/Los_Angeles" }, "2026-10-31", at).length, 2);
  assert.deepEqual(planOverdueReminders({ ...r, orgTimeZone: "Asia/Taipei", orgToday: "2026-10-31" }, "2026-10-31", at), [],
    `${STOP} planner Taipei edge`);
  // The later of the loaded date and the fresh date wins (a later date can only stop more).
  // Day 1 on the loaded date 2026-11-02 (control first), move-out 2026-11-01 is before it: stopped.
  const later = { ...r, dueDate: "2026-11-01", orgToday: "2026-11-02" };
  assert.equal(planOverdueReminders({ ...later, leaseMovedOutOn: null }, "2026-10-31", at).length, 2);
  assert.deepEqual(planOverdueReminders({ ...later, leaseMovedOutOn: "2026-11-01" }, "2026-10-31", at), [],
    `${STOP} planner later loaded date`);
});

test("B-124 planner: an unusable time zone stops only leases with a move-out date (fail closed)", () => {
  assert.deepEqual(planOverdueReminders({ ...row, orgTimeZone: "Not/AZone", leaseMovedOutOn: "2026-12-31" }, "2026-10-31", AT), []);
  assert.equal(planOverdueReminders({ ...row, orgTimeZone: "Not/AZone" }, "2026-10-31", AT).length, 2);
});

test("B-124 planner: holdover (end date passed, no move-out) keeps reminders; the old call shape still works (Ron Q6)", () => {
  assert.equal(planOverdueReminders(row, "2026-10-31").length, 2, "no `at`: unchanged behaviour");
  assert.deepEqual(planOverdueReminders({ ...row, leaseMovedOutOn: "2026-10-30" }, "2026-10-31"), [],
    `${STOP} planner without at uses orgToday`);
  assert.equal(planOverdueReminders({ ...row, leaseMovedOutOn: "2026-10-31" }, "2026-10-31").length, 2);
  for (const leaseStatus of ["ended", "terminated", "cancelled"]) {
    assert.deepEqual(planOverdueReminders({ ...row, leaseStatus }, "2026-10-31", AT), []);
  }
});

const FIX_A = new URL("../../supabase/migrations/20261123100000_b124_s1_fail_closed_defaults.sql", import.meta.url);
const FIX_B = new URL("../../supabase/migrations/20261123100001_b124_s2_stop_guard_tx.sql", import.meta.url);

test("B-124 S1 fix-forward: default-drift is fail-closed and b028/b037 use the caller date (red on base)", () => {
  assert.equal(existsSync(FIX_A), true, "B-124 S1 fix-forward missing (red on base before this PR)");
  const sql = readFileSync(FIX_A, "utf8");
  assert.match(sql, /pg_get_function_arguments\(p\.oid\)/, "full argument list (including defaults) is not pinned");
  assert.match(sql, /pg_get_expr\(p\.proargdefaults, 0\)/, "argument defaults must be pinned with pg_get_expr(..., 0)");
  assert.doesNotMatch(sql, /pg_get_expr\(p\.proargdefaults, p\.oid\)/, "pg_get_expr(proargdefaults, function oid) is always empty");
  assert.match(sql, /'new_cond', 'greatest\(\(p_instant AT TIME ZONE organization\.timezone\)::date, \(clock_timestamp\(\) AT TIME ZONE organization\.timezone\)::date\)'/);
  assert.match(sql, /'new_cond', 'greatest\(\(p_instant AT TIME ZONE v_tz\)::date, \(SELECT \(clock_timestamp\(\) AT TIME ZONE z\.name\)::date FROM pg_catalog\.pg_timezone_names z WHERE z\.name=v_tz\)\)'/);
  assert.match(sql, /'old_cond', 'greatest\(e\.local_date, \(clock_timestamp\(\) AT TIME ZONE organization\.timezone\)::date\)'/);
  assert.match(sql, /'old_cond', 'greatest\(e\.local_date, \(SELECT \(clock_timestamp\(\) AT TIME ZONE z\.name\)::date FROM pg_catalog\.pg_timezone_names z WHERE z\.name=v_tz\)\)'/);
  assert.match(sql, /MGT-157-AC6/);
  assert.match(sql, /CAP-M-09/);
});

test("B-124 S2 fix-forward: void / written_off require a same-transaction stop row (red on base)", () => {
  assert.equal(existsSync(FIX_B), true, "B-124 S2 fix-forward missing (red on base before this PR)");
  const sql = readFileSync(FIX_B, "utf8");
  assert.match(sql, /app\.b124_invoice_stops/);
  assert.match(sql, /txid_current\(\)/);
  assert.doesNotMatch(sql, /current_user NOT IN \('authenticated','anon','service_role'\)/);
  assert.match(sql, /Bill status locked/);
  assert.match(sql, /Bill stop unavailable/);
  assert.match(sql, /MGT-157-AC6/);
  assert.match(sql, /CAP-M-09/);
});
