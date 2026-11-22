import assert from "node:assert/strict";
import test from "node:test";
import { todayOverview, type TodayTurns } from "../lib/b3-today";

// B-077 / MGT-142-AC2, AC5, AC8 at the model level. Imports only modules that already exist before B-077, so the
// red-on-base proof runs this exact file on main: there todayOverview ignores turns.snoozes and every assertion
// below fails with its own message. Synthetic fixtures only.
const uid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const turns = {
  payments: { state: "ready", counts: [{ holder: "manager", step: "confirm_payment", count: 1 }], yourTurn: 1, others: [],
    mine: [{ id: uid(1), rule: "P1", holder: "manager", step: "confirm_payment", since: "2026-11-12T00:00:00Z", sinceExact: true, timezone: "Asia/Taipei",
      amountMinor: 1200000, currency: "TWD", paidOn: "2026-11-11", leaseId: uid(2), place: "民生 3F 房間 A", tenantName: "王小明" }] },
  rentals: { state: "ready", counts: { vacant: 1, renewalAsk: 0, earlyVacancy: 0 }, mine: [{ kind: "vacant", targetKind: "unit", targetId: uid(3), propertyId: uid(4),
    place: "復興 88 號", tenantName: null, leaseId: null, date: "2026-11-01", dayNumber: 20, rentMinor: null, rentCurrency: null, reason: null }] },
  overdue: { state: "ready", count: 0, others: [] },
  bank: { state: "ready", count: 3, oldestMonth: "2026-10", since: "2026-10-28" },
  reply: { state: "ready", threads: 2, oldest: "2026-11-20T00:00:00Z" },
  roomUnits: {},
  snoozes: { state: "ready", today: "2026-11-21", matched: [{ key: "bank", until: "2026-11-23" }, { key: `rental:vacant:unit:${uid(3)}`, until: "2026-11-22" },
    { key: `payment:${uid(1)}`, until: "2026-11-22" }, { key: "reply", until: "2026-11-22" }] },
} as unknown as TodayTurns;

test("B-077 overview: matched snoozes collapse and leave the headline; payment reports and 待你回覆 never collapse", () => {
  const view = todayOverview(turns) as { state: string; mineCount: number; counts: { bank: number; vacant: number }; mine: { type: string }[];
    collapsed?: { item: { type: string } }[] };
  assert.equal(view.state, "ready");
  assert.equal(view.mineCount, 2, "MGT-142-AC2 snooze not applied: the headline still counts the matched rows");
  assert.deepEqual(view.mine.map(row => row.type), ["payment", "reply"], "MGT-142-AC2 snooze not applied: matched rows are still listed");
  assert.deepEqual((view.collapsed ?? []).map(x => x.item.type).sort(), ["bank", "rental"], "MGT-142-AC4 snooze not applied: nothing collapsed");
  assert.equal(view.counts.bank, 0, "MGT-142-AC8 snooze not applied: 待對帳 still in the supporting line");
});
