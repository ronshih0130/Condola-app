import assert from "node:assert/strict";
import test from "node:test";
import { ownerNetLedgerCopy } from "../i18n/owner-net-ledger";
import { formatLedgerMinor, ledgerPanelView } from "./owner-net-ledger-presentation";
import { buildSnapshot } from "./owner-net-ledger-rules";

test("formatLedgerMinor keeps integer minor units exact beyond 2^53", () => {
  assert.equal(formatLedgerMinor(BigInt("900719925474099312"), "USD", 2, "en"), "USD 9,007,199,254,740,993.12");
  assert.equal(formatLedgerMinor(BigInt(-150000), "TWD", 2, "zh-TW"), "−NT$1,500");
  assert.equal(formatLedgerMinor(BigInt(5), "JPY", 0, "en"), "JPY 5");
  assert.throws(() => formatLedgerMinor(BigInt(1), "USD", 7, "en"));
});

test("ledgerPanelView marks negative net, direct rent and keeps version 1 first", () => {
  const snapshot = buildSnapshot({ opening: BigInt(0), companyRent: BigInt(1000), directRent: BigInt(500), otherIncome: BigInt(0),
    managementFee: BigInt(100), expenses: BigInt(400), payouts: BigInt(900), prepayDraws: BigInt(0) },
  { currency: "TWD", periodStart: "2028-01-01", periodEnd: "2028-01-31", statementId: "s", calculationFingerprint: "f" });
  const view = ledgerPanelView({
    latest: { id: "v2", version_no: 2, reason: "fix", actor_user_id: "u", actor_role: null, actor_name: null, created_at: "t2", snapshot },
    versions: [{ id: "v2", version_no: 2, reason: "fix", actor_user_id: "u", actor_role: null, actor_name: null, created_at: "t2", snapshot }],
    canRecord: false, deliveries: null, currency: "TWD", minorUnit: 2, timezone: "Asia/Taipei",
    original: { issuedAt: "t1", issuedBy: "林小姐", issuedByRole: "admin" }, staff: false,
  }, { statementId: "s", locale: "zh-TW" });
  assert.equal(view.latest?.negative, true);
  assert.equal(view.latest?.hasDirectRent, true);
  assert.equal(view.latest?.reconciles, true);
  assert.equal(view.latest?.net, "−NT$4");
  assert.deepEqual(view.versions.map((v) => v.versionNo), [1, 2]);
  assert.equal(view.versions[0].actor, "管理員林小姐");
  assert.equal(view.versions[1].actor, null);
  assert.deepEqual(view.versions.map(row => row.actor ?? ownerNetLedgerCopy("zh-TW").staffActor), ["管理員林小姐", "管理方"]);
  const direct = view.latest?.lines.find((l) => l.key === "direct_rent");
  assert.equal(direct?.affectsBalance, false);
});

test("period-net label follows net, not closing (opening 1000 / net -100 and opening -1000 / net +100)", () => {
  const make = (opening: number, payouts: number) => buildSnapshot({ opening: BigInt(opening), companyRent: BigInt(100), directRent: BigInt(0), otherIncome: BigInt(0),
    managementFee: BigInt(0), expenses: BigInt(0), payouts: BigInt(payouts), prepayDraws: BigInt(0) },
  { currency: "USD", periodStart: "2028-01-01", periodEnd: "2028-01-31", statementId: "s", calculationFingerprint: "f" });
  const view = (snapshot: ReturnType<typeof make>, staff = false, locale = "en") => ledgerPanelView({
    latest: { id: "v2", version_no: 2, reason: "r", actor_user_id: "u", actor_role: "accountant", actor_name: "Staff A", created_at: "t", snapshot },
    versions: [{ id: "v2", version_no: 2, reason: "r", actor_user_id: "u", actor_role: "accountant", actor_name: "Staff A", created_at: "t", snapshot }],
    canRecord: false, deliveries: null, currency: "USD", minorUnit: 2, timezone: "Asia/Taipei", original: { issuedAt: "t1", issuedBy: "Staff B", issuedByRole: "manager" }, staff,
  }, { statementId: "s", locale });
  assert.equal(view(make(1000, 200)).latest?.negative, true);
  assert.equal(view(make(-1000, 0)).latest?.negative, false);
  // OWN-38-AC7: only owner labels include the localized role.
  assert.deepEqual(view(make(1000, 200)).versions.map(row => row.actor), ["Property manager Staff B", "Accountant Staff A"]);
  assert.deepEqual(view(make(1000, 200), false, "zh-TW").versions.map(row => row.actor), ["經理Staff B", "會計Staff A"]);
  const v = view(make(1000, 200), true);
  assert.equal(v.versions[0].actor, "Staff B");
  assert.equal(v.versions[1].actor, "Staff A");
  assert.ok(v.versions[1].breakdown, "each later version keeps its own breakdown");
});

test("MGT-213-AC6: a deduction has a minus sign in the panel exactly where the report beside it has one", () => {
  const make = (calculationPolicy?: string) => buildSnapshot({ opening: BigInt(0), companyRent: BigInt(100000), directRent: BigInt(0), otherIncome: BigInt(0),
    managementFee: BigInt(6000), expenses: BigInt(4000), payouts: BigInt(0), prepayDraws: BigInt(0) },
  { currency: "TWD", periodStart: "2028-01-01", periodEnd: "2028-01-31", statementId: "s", calculationFingerprint: "f", calculationPolicy });
  const amounts = (policy: string | undefined, headings: boolean) => {
    const snapshot = make(policy), lines = [{ line_type: "rent", amount: "100000", description: "rent" }, { line_type: "management_fee", amount: "6000", description: "fee" }];
    const view = ledgerPanelView({ latest: null, versions: [{ id: "v2", version_no: 2, reason: "r", actor_user_id: "u", actor_role: null, actor_name: null, created_at: "t", snapshot, lines }],
      canRecord: false, deliveries: null, currency: "TWD", minorUnit: 2, timezone: "Asia/Taipei", original: { issuedAt: "t", issuedBy: null, issuedByRole: null, snapshot, lines }, staff: true,
    } as unknown as Parameters<typeof ledgerPanelView>[0], { statementId: "s", locale: "zh-TW", headings });
    return view.versions.map(version => [version.breakdown?.lines.find(line => line.key === "management_fee")?.amount, version.items?.map(item => item.amount)]);
  };
  const signed = ["\u2212NT$60", ["NT$1,000", "\u2212NT$60"]], plain = ["NT$60", ["NT$1,000", "NT$60"]];
  for (const policy of [undefined, "calc-s1-v1"]) {
    assert.deepEqual(amounts(policy, false), [plain, plain], "2.0 keeps the look of an older calculation");
    assert.deepEqual(amounts(policy, true), [signed, signed]);
  }
  for (const headings of [false, true]) assert.deepEqual(amounts("calc-s3-v1", headings), [signed, signed]);
});

test("MGT-218-AC3 with MGT-213-AC6: in the versions of a report the owner's part of a split cost has its words and its minus sign in one line", () => {
  const snapshot = buildSnapshot({ opening: BigInt(0), companyRent: BigInt(2000000), directRent: BigInt(0), otherIncome: BigInt(0),
    managementFee: BigInt(0), expenses: BigInt(280000), payouts: BigInt(0), prepayDraws: BigInt(0) },
  { currency: "TWD", periodStart: "2028-01-01", periodEnd: "2028-01-31", statementId: "s", calculationFingerprint: "f", calculationPolicy: "calc-s3-v1" });
  const whole = { line_type: "expense", amount: "180000", description: "Repair B" }, before = [{ line_type: "expense", amount: "100000", description: "Repair A" }, whole];
  for (const [locale, name] of [["zh-TW", "Repair A（屋主負擔部分）"], ["en", "Repair A (owner's part)"]]) {
    const view = ledgerPanelView({ latest: null, versions: [{ id: "v2", version_no: 2, reason: "r", actor_user_id: "u", actor_role: null, actor_name: null, created_at: "t", snapshot,
      lines: [{ ...before[0], ownerPart: true }, whole] }], canRecord: false, deliveries: null, currency: "TWD", minorUnit: 2, timezone: "Asia/Taipei",
      original: { issuedAt: "t", issuedBy: null, issuedByRole: null, snapshot, lines: before }, staff: true } as unknown as Parameters<typeof ledgerPanelView>[0], { statementId: "s", locale });
    assert.deepEqual(view.versions.map(version => version.items?.map(item => [item.label, item.amount])),
      [[["Repair A", "\u2212NT$1,000"], ["Repair B", "\u2212NT$1,800"]], [[name, "\u2212NT$1,000"], ["Repair B", "\u2212NT$1,800"]]], "the first version was issued before and has no such fact");
  }
});

test("MGT-243: each version names both parts of its own fee and what came back; 2.0 keeps the stored name", () => {
  const lines = [{ line_type: "management_fee", amount: "76300", description: "Synthetic name" }];
  const feeTerms = { feeKind: "hybrid", feeHybridMode: "fixed_plus_percent", feePercentBp: "500", feeFixedMinor: "50000" };
  const labels = (headings: boolean) => ledgerPanelView({ latest: null, versions: [{ id: "v2", version_no: 2, reason: "r", actor_user_id: "u", actor_role: null, actor_name: null, created_at: "t",
    lines, feeTerms: { ...feeTerms, feeReturned: "30000" } }], canRecord: false, deliveries: null, currency: "TWD", minorUnit: 2, timezone: "Asia/Taipei",
    original: { issuedAt: "t", issuedBy: null, issuedByRole: null, lines, feeTerms }, staff: false,
  } as unknown as Parameters<typeof ledgerPanelView>[0], { statementId: "s", locale: "zh-TW", headings }).versions.map(version => version.items?.[0].label);
  assert.deepEqual(labels(true), ["已確認租金的 5%，加每月固定 NT$500", "已確認租金的 5%，加每月固定 NT$500，減去退租結算更正後退回的 NT$300"]);
  assert.deepEqual(labels(false), ["Synthetic name", "Synthetic name"]);
});
