import assert from "node:assert/strict";
import test from "node:test";
import type { ImportedLeaseFacts, ImportedTerms } from "../../lib/imported-lease-terms";
import { mgt180TermsEdit } from "../../components/v3/m/leases/mgt180-rules";
import { monthList, problemText, termsEffects, toldText } from "./brand-v3-mgt201";

const facts: ImportedLeaseFacts = { rentMinor: 1200000, depositMinor: 2400000, startDate: "2025-05-01", endDate: "2027-04-30", dueDay: 5, version: "v", currency: "TWD",
  depositReason: null, today: "2026-12-22", entryMonth: "2026-10", rentMonths: ["2026-10", "2026-11"], billed: true, billedMonth: "2026-11",
  leftOn: null, plannedMoveOut: null, entryDay: "2026-10-20", depositHeld: true, depositDecides: false, otherLease: false, blocked: null };
const effects = (over: Partial<ImportedLeaseFacts>, next: Partial<ImportedTerms>, fullBill = true) => termsEffects({ facts: { ...facts, ...over }, fullBill }, { ...facts, ...next });

test("MGT-201-AC4: the form names what a save does, and only that", () => {
  assert.deepEqual(effects({}, {}), []);
  assert.deepEqual(effects({}, { dueDay: 10 }), ["新繳租日從 12 月的帳單開始適用。已開立的帳單不會更動。"]);
  assert.deepEqual(effects({ leftOn: "2026-11-20" }, { rentMinor: 1300000 }), ["這份租約之後不會再開立帳單，修改只會更新租約內容。"]);
  // Whole last month, older bills off, or a tenant who has left: no sentence about bills after the end date.
  assert.deepEqual(effects({}, { endDate: "2026-11-30" }, false), []);
  assert.deepEqual(effects({}, { endDate: "2026-11-15" }, false), ["11 月的帳單已依整月開立，不會更動。"]);
  assert.deepEqual(effects({ leftOn: "2027-01-15" }, { endDate: "2027-01-31" }), []);
  assert.deepEqual(effects({ plannedMoveOut: "2027-02-15" }, { endDate: "2027-02-28" }), []);
  // A month before the move-out without a bill can still get one, so "no more bills" isn't said.
  assert.deepEqual(effects({ leftOn: "2026-12-20", rentMonths: ["2026-10", "2026-12"] }, { rentMinor: 1300000 }),
    ["11 月尚未在租多啦開立帳單，如有開立，也會適用。如租金已在其他地方收取，請勿開立。"]);
  const later = { billed: false, rentMonths: [], depositDecides: true };
  assert.deepEqual(effects(later, { startDate: "2027-01-01" }), ["押金會列入第一張帳單。"]);
  assert.deepEqual(effects(later, { startDate: "2027-01-01" }, false), []);
  assert.deepEqual(effects({ ...later, otherLease: true }, { startDate: "2027-01-01" }), []);
  assert.deepEqual(effects({}, { depositMinor: 2000000 }), ["修改押金不會產生或更動帳單。如退還差額給租客，目前尚無法在租多啦記錄。"]);
  assert.deepEqual(effects({ billed: false, rentMonths: [], depositHeld: false, depositDecides: true, startDate: "2027-01-01" }, { startDate: "2026-01-01" }),
    ["起租日早於匯入日，因此押金改為待確認，不會列入帳單。"]);
});

test("MGT-201: months of another year show their year", () => {
  assert.equal(monthList(["2026-11", "2026-12"], "2026"), "11、12");
  assert.equal(monthList(["2026-11", "2026-12", "2027-01"], "2027"), "2026 年 11、12 月、1");
});

// Spec-Change: MGT-202-AC5b — 退租結算 doesn't free the room, so the sentence names the move-out date.
test("MGT-201-AC7: the move-out date is only named when it can be recorded here", () => {
  const problem = { field: "endDate", why: "beforeToday" } as const;
  assert.equal(problemText(problem, facts, false, "", ""), "到期日不能早於今天。");
  assert.equal(problemText(problem, facts, true, "", ""), "到期日不能早於今天。租客已搬離時，請登記搬離日。");
});

test("MGT-201-AC6: the owner is named only when their page shows the change", () => {
  const joined = { tenant: true, owner: true }, notices = true, owner = "屋主也會收到通知，只包含月租、起租日和到期日。";
  assert.ok(toldText({ facts, joined, notices }, { ...facts, rentMinor: 1 }).endsWith(owner));
  assert.ok(!toldText({ facts, joined, notices }, { ...facts, dueDay: 6, depositMinor: 1 }).includes("屋主"));
  assert.ok(!toldText({ facts, joined, notices }, { ...facts, startDate: "2027-01-01" }).includes("屋主"), "not started yet");
  assert.equal(toldText({ facts, joined, notices: false }, { ...facts, rentMinor: 1 }), "系統不會通知租客，請自行告知。");
});

test("MGT-201-AC1: an admin's correction opens 「修改」 on an active imported lease", () => {
  const lease = { status: "active", signed: false, esign: "imported" };
  assert.deepEqual(mgt180TermsEdit(lease), { edit: false, locked: true });
  assert.deepEqual(mgt180TermsEdit({ ...lease, correction: { facts, policy: { regionalEnabled: false, ruleId: null, maxMonths: null, enforcement: null }, paper: false, fullBill: true, notices: true, joined: { tenant: false, owner: false } } }), { edit: true, locked: false });
});
