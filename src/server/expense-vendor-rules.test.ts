import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { makeT } from "../i18n";
import { expenseVendors } from "./expense-vendor-rules";
import { vendorLine } from "./vendor-line";

const lines = (...vendors: [name: string, phone: string | null, more?: string][]) => expenseVendors(vendors.map(([name, phone, more = ""], n) => ({ id: `v${n}`, name, phone, more })), (row, name) => `${name}${row.more}`);

test("a name that one vendor has comes without anything about the phone", () => {
  assert.deepEqual(lines(["A", "+886912000111"], ["B", "+886912000111"], ["C", null]), [{ id: "v0", name: "A" }, { id: "v1", name: "B" }, { id: "v2", name: "C" }]);
});

test("two with the same name: the last four digits, or as many as it takes, never the whole number", () => {
  for (const [first, second, shown] of [
    ["+886912000111", "+886912000222", ["A …0111", "A …0222"]],
    ["+886912345678", "+886987345678", ["A …2345678", "A …7345678"]],
    ["+886912335678", "+886912345678", ["A …35678", "A …45678"]],
    // Alike for longer than seven digits: eight would be the whole mobile number, so four, and which one was saved first.
    ["+886912345678", "+886922345678", ["A …5678 (1)", "A …5678 (2)"]], ["+886912345678", "+886912345678", ["A …5678 (1)", "A …5678 (2)"]],
    [null, null, ["A (1)", "A (2)"]], [null, "+886912000222", ["A", "A …0222"]],
    // A number with nothing before its last digits isn't shown at all.
    ["0111", "+886912000111", ["A", "A …00111"]],
  ] as [string | null, string | null, string[]][]) {
    const found = lines(["A", first], ["A", second]);
    assert.deepEqual(found.map(v => v.label), shown);
    for (const phone of [first, second]) if (phone) assert.ok(!JSON.stringify(found).includes(phone.replace("+886", "")) || phone.length < 6, phone);
  }
});

test("three with the same name: every line is another one", () => {
  const found = lines(["A", "+886912000111"], ["A", null], ["A", "+886922000111"], ["A", "+886912000111"], ["A", null]).map(v => v.label);
  assert.equal(new Set(found).size, 5); assert.ok(found.every(line => /^A(?: …\d{4,7})?(?: \(\d\))?$/.test(line!)), found.join());
});

test("the line itself tells two apart when it can: then nothing about the phone; of three, digits only for the two alike", () => {
  assert.deepEqual(lines(["A", "+886912000111", "・water"], ["A", "+886912000222", "・lock"]).map(v => v.label), ["A・water", "A・lock"]);
  assert.deepEqual(lines(["A", "+886912000111", "・water"], ["A", "+886912000222", "・lock"], ["A", "+886912000333", "・lock"], ["A", null, "・water"]).map(v => v.label), ["A …0111・water", "A …0222・lock", "A …0333・lock", "A・water"]);
});

test("what tells two apart stands directly after the name, before the trade and the month", () => {
  assert.deepEqual(lines(["A", null, "・water"], ["A", null, "・water"], ["A", "+886912000111", "・lock"], ["A", "+886912000111", "・lock"]).map(v => v.label), ["A (1)・water", "A (2)・water", "A …0111 (1)・lock", "A …0111 (2)・lock"]);
});

test("both forms of 派工 and the expense take a vendor's line from one place", () => {
  for (const file of ["../components/vendor-dispatch.tsx", "../components/v4/staff-repair.tsx", "./expenses.ts"]) assert.match(readFileSync(new URL(file, import.meta.url), "utf8"), /import \{[^}]*\bvendorLine\b[^}]*\} from "[^"]*server\/vendor-line"|import \{[^}]*\bvendorLine\b[^}]*\} from "\.\/vendor-line"/, file);
  assert.equal(vendorLine({ name: "A", trade: "water", lastOn: "2026-11-03" }, makeT("zh-TW")), "A・水電・上次合作 2026年11月");
  assert.equal(vendorLine({ name: "A", trade: "", lastOn: null }, makeT("zh-TW")), "A");
});
