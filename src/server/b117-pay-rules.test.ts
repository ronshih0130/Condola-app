import assert from "node:assert/strict";
import test from "node:test";
import { payHistoryLines, payMonthFacts, type PayMonthRow } from "./b090-tenant-pay-rules";

// B-117 TEN-53-AC9a red-on-base proof. Imports only modules that exist on the base, so the run is red on base for the
// reason this PR fixes: one withdrawn or replaced report made payMonthFacts answer null, i.e. the 繳款 page "unavailable".
test("TEN-53-AC9a: the reader accepts withdrawn/replaced rows (no more \"unavailable\"), still refuses unknown statuses", () => {
  const row = (over: Partial<PayMonthRow> = {}): PayMonthRow => ({ ym: "2026-11", n: 2, currencies: 1, counted: "0", any_submitted: false, any_confirmed: false,
    newest_status: "withdrawn", newest_amount: "1850000", currency: "TWD", newest_reason: null, newest_live_status: null, newest_live_amount: null, ...over });
  const r = { id: "w", status: "withdrawn", amount: "1850000", currency: "TWD", paid_on: "2026-11-15", rejected_reason: null, ym: "2026-11" };
  const out = payMonthFacts([row()], [r, { ...r, id: "x", status: "replaced", paid_on: "2026-11-14" }]);
  assert.ok(out, "a withdrawn report no longer blanks 繳款");
  assert.deepEqual(out![0].reports.map(x => x.status), ["withdrawn", "replaced"]);
  assert.equal(out![0].newestLiveStatus, null);
  assert.deepEqual(payMonthFacts([row({ newest_live_status: "rejected", newest_live_amount: "1000" })], [])![0].newestLiveStatus, "rejected");
  assert.deepEqual(payHistoryLines(out!).map(l => [l.status, l.amountMinor]), [["none", null]], "never counted, no month-level 已撤回");
  for (const bad of [row({ newest_status: "deleted" }), row({ newest_live_status: "withdrawn", newest_live_amount: "1" }), row({ newest_status: "confirmed", newest_live_status: null })])
    assert.equal(payMonthFacts([bad], []), null, JSON.stringify(bad));
});

