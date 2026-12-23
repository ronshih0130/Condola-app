// MGT-198-AC8h: the owner's sentences, with the examples of the story. Amounts in whole dollars here.
import assert from "node:assert/strict";
import test from "node:test";
import { correctionRow, withCorrectionRow, type CorrectionLine, type CorrectionNote } from "./correction-notes";

const minor = (major: number) => String(major * 100);
type Step = { was: number; now: number; target: number; difference: number; applied?: number; description?: string | null; returned?: number; others?: [string | null, number][] }
  & Partial<Pick<CorrectionNote, "month" | "expense" | "follows" | "byHand" | "readBefore" | "wasOwner" | "nowOwner" | "bill">>;
const line = (step: Step, order: number): CorrectionLine => ({ description: step.description === undefined ? "Synthetic repair" : step.description, amount: minor(step.applied ?? step.difference), due: minor(step.difference), correction: {
  month: step.month ?? "2025-12", expense: step.expense ?? 0, order, follows: step.follows ?? false, was: minor(step.was), now: minor(step.now), wasOwner: step.wasOwner ?? true, nowOwner: step.nowOwner ?? true, readBefore: step.readBefore ?? step.wasOwner ?? true,
  target: minor(step.target), difference: minor(step.difference), returned: minor(step.returned ?? 0), byHand: step.byHand ?? false, property: "Home", unit: "A", company: "Company", bill: step.bill ?? null, others: (step.others ?? []).map(([name, amount]) => ({ name, amount: minor(amount) })) } });
const row = (steps: Step[], locale: "zh-TW" | "en" = "zh-TW") => correctionRow(steps.map(line), "TWD", locale);
const said = (steps: Step[]) => { const r = row(steps); return r && [Number(r.amount) / 100, ...r.notes]; };

test("60,000 typed for 6,000: all deducted, a part, or only 4,000", () => {
  assert.deepEqual(said([{ was: 60000, now: 6000, target: 6000, difference: -54000 }]), [-54000, "更正 12 月的支出：HomeA，Synthetic repair，原為 NT$60,000，應為 NT$6,000。"]);
  assert.deepEqual(said([{ was: 60000, now: 6000, target: 6000, difference: -34000 }]), [-34000, "更正 12 月的支出：HomeA，Synthetic repair，原為 NT$60,000，應為 NT$6,000。12 月的支出合計已扣 NT$40,000，應扣 NT$6,000。"]);
  assert.deepEqual(said([{ was: 60000, now: 6000, target: 4000, difference: 0 }]), [0, "更正 12 月的支出：HomeA，Synthetic repair，原為 NT$60,000，應為 NT$6,000。12 月的支出合計只扣了 NT$4,000，沒有多扣，所以這份報表的金額不變。"]);
  assert.equal(row([{ was: 60000, now: 6000, target: 6000, difference: -54000 }])?.label, "更正之前的支出");
});

test("typed too low: a report that can't take all of it says what it deducts", () => {
  assert.deepEqual(said([{ was: 600, now: 6000, target: 6000, difference: 5400, applied: 1000 }]), [1000, "更正 12 月的支出：HomeA，Synthetic repair，原為 NT$600，應為 NT$6,000。這份報表扣 NT$1,000。"]);
});

test("corrected twice before the next report: one sentence, from the amount last read to the latest; back to the first amount: nothing", () => {
  assert.deepEqual(said([{ was: 6000, now: 9000, target: 9000, difference: 3000 }, { was: 9000, now: 5000, target: 5000, difference: -4000 }]), [-1000, "更正 12 月的支出：HomeA，Synthetic repair，原為 NT$6,000，應為 NT$5,000。"]);
  assert.equal(said([{ was: 6000, now: 9000, target: 9000, difference: 3000 }, { was: 9000, now: 6000, target: 6000, difference: -3000 }]), null);
});

test("another expense takes the freed room, and something was given back before", () => {
  assert.deepEqual(said([{ was: 8000, now: 3000, target: 8000, difference: -2000, others: [["cleaning", 3000]] }]),
    [-2000, "更正 12 月的支出：HomeA，Synthetic repair，原為 NT$8,000，應為 NT$3,000。12 月的支出合計已扣 NT$10,000，應扣 NT$8,000。其中包含「清潔」先前未扣的 NT$3,000。"]);
  assert.deepEqual(said([{ was: 6000, now: 5000, target: 5000, difference: -500, returned: 34000 }])?.[1],
    "更正 12 月的支出：HomeA，Synthetic repair，原為 NT$6,000，應為 NT$5,000。12 月的支出合計已扣 NT$5,500（已減去之前加回的 NT$34,000），應扣 NT$5,000。");
});

test("another payer, with and without a Taipower bill", () => {
  const bill: [string, string] = ["2025-11-01", "2025-12-31"];
  assert.deepEqual(said([{ was: 3000, now: 3000, nowOwner: false, target: 0, difference: -3000 }]), [-3000, "更正 12 月的支出：HomeA，Synthetic repair NT$3,000，由Company負擔，不應扣除。"]);
  assert.deepEqual(said([{ was: 3000, now: 0, target: 0, difference: -3000, bill, nowOwner: false }]), [-3000, "更正HomeA的台電帳單（11/1至12/31）：帳單由你繳納，不應扣除 NT$3,000。"]);
  assert.deepEqual(said([{ was: 3000, wasOwner: false, now: 3000, target: 3000, difference: 3000, bill }]), [3000, "更正HomeA的台電帳單（11/1至12/31）：NT$3,000 由Company先繳，之前沒有扣除。"]);
  assert.deepEqual(said([{ was: 3000, now: 2000, target: 2000, difference: -1000, bill }]), [-1000, "更正HomeA的台電帳單（11/1至12/31）：原為 NT$3,000，應為 NT$2,000。"]);
  // An ordinary expense that the owner bears after all: the right amount, also when it changed in the same step or once more before the report.
  const charged = "更正 12 月的支出：HomeA，Synthetic repair NT$2,000，由你負擔，之前沒有扣除。";
  assert.deepEqual(said([{ was: 2000, wasOwner: false, now: 2000, target: 2000, difference: 2000 }]), [2000, charged]);
  assert.deepEqual(said([{ was: 3000, wasOwner: false, now: 2000, target: 2000, difference: 2000 }]), [2000, charged]);
  assert.deepEqual(said([{ was: 3000, wasOwner: false, now: 4000, target: 4000, difference: 4000 }, { was: 4000, now: 2000, target: 2000, difference: -2000 }]), [2000, charged]);
  assert.deepEqual(said([{ was: 3000, wasOwner: false, now: 2000, target: 2000, difference: 2000, applied: 500 }]), [500, `${charged}這份報表扣 NT$500。`]);
  assert.deepEqual(row([{ was: 3000, wasOwner: false, now: 2000, target: 2000, difference: 2000 }], "en")?.notes, ["Correction of a December expense: Home A, Synthetic repair, NT$2,000. You bear it, and it wasn't deducted before."]);
  // The owner has read that it isn't theirs, and now it is again.
  const again = { was: 6000, wasOwner: false, now: 6000, target: 6000, difference: 6000, readBefore: true };
  assert.deepEqual(said([again]), [6000, "更正 12 月的支出：HomeA，Synthetic repair NT$6,000，改回由你負擔。"]);
  assert.deepEqual(said([{ ...again, bill }]), [6000, "更正HomeA的台電帳單（11/1至12/31）：改回由Company先繳 NT$6,000。"]);
  assert.deepEqual([...row([again], "en")!.notes, ...row([{ ...again, bill }], "en")!.notes], ["Correction of a December expense: Home A, Synthetic repair, NT$6,000. You bear it after all.",
    "Correction of the Taipower bill for Home A (Nov 1, 2025 to Dec 31, 2025): Company paid NT$6,000 first after all."]);
  // December had room for 4,000 only.
  assert.deepEqual(said([{ ...again, target: 4000, difference: 4000, returned: 4000 }]), [4000, "更正 12 月的支出：HomeA，Synthetic repair NT$6,000，改回由你負擔。12 月的支出合計已扣 NT$0（已減去之前加回的 NT$4,000），應扣 NT$4,000。"]);
  // Some of it was returned by staff themselves.
  const byHand = { ...again, target: 4000, difference: 4000, returned: 4000, byHand: true };
  assert.deepEqual(said([byHand]), [4000, "更正 12 月的支出：HomeA，Synthetic repair NT$6,000，改回由你負擔。12 月的支出合計已扣 NT$0（已減去之前退還的 NT$4,000），應扣 NT$4,000。"]);
  assert.match(row([byHand], "en")!.notes[0], /NT\$0 deducted in total \(after the NT\$4,000 already returned\); it should have been NT\$4,000\.$/);
  // Moved away and back before the next report.
  assert.equal(said([{ was: 6000, now: 6000, nowOwner: false, target: 0, difference: -6000 }, again]), null);
  // Between amounts the company bears, the owner has nothing to read.
  assert.equal(said([{ was: 3000, now: 2000, wasOwner: false, nowOwner: false, target: 0, difference: 0 }]), null);
});

test("AC8k: after a new version its own sentence stands instead of the one with the old and the right amount", () => {
  assert.deepEqual(said([{ was: 60000, now: 6000, follows: true, target: 6000, difference: -3000 }]), [-3000, "12 月的報表更正後，支出合計已扣 NT$9,000，應扣 NT$6,000，因此加回 NT$3,000。"]);
});

test("several expenses and months: a sentence for each, and one for the month", () => {
  assert.deepEqual(said([{ was: 9000, now: 1000, expense: 0, target: 6000, difference: -4000 }, { was: 7000, now: 5000, expense: 1, target: 6000, difference: 0, description: null }, { was: 500, now: 100, expense: 2, month: "2025-11", target: 100, difference: -400 }]), [-4400,
    "更正 12 月的支出：HomeA，Synthetic repair，原為 NT$9,000，應為 NT$1,000。", "更正 12 月的支出：HomeA，租客（已隱藏），原為 NT$7,000，應為 NT$5,000。", "12 月的支出合計已扣 NT$10,000，應扣 NT$6,000。",
    "更正 11 月的支出：HomeA，Synthetic repair，原為 NT$500，應為 NT$100。"]);
});

test("English, and a list without headings", () => {
  const steps = [{ was: 60000, now: 6000, target: 6000, difference: -34000 }];
  assert.deepEqual(row(steps, "en"), { label: "Correction of earlier expenses", amount: minor(-34000), notes: ["Correction of a December expense: Home A, Synthetic repair, was NT$60,000, should be NT$6,000. Expenses for December: NT$40,000 deducted in total; it should have been NT$6,000."] });
  const rent = { description: "Home", amount: "100" };
  assert.deepEqual(withCorrectionRow([rent, ...steps.map(line)], "TWD", "zh-TW").map((x) => [x.description, x.amount, x.notes?.length]), [["Home", "100", undefined], ["更正之前的支出", minor(-34000), 1]]);
  assert.deepEqual(withCorrectionRow([rent], "TWD", "zh-TW"), [rent]);
});
