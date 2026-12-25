// MGT-208: the split of one room's 平均分攤 share by days, and the text of a tenant's part. In the database: even-split-by-days.integration.test.ts.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { j32Copy } from "../i18n/lanes/brand-v3-j32";
import { evenDaysDescription, evenSplitByDays, monthDay, tenantElectricityText } from "./utility-post";

const stay = (from: string, to: string) => ({ from, to });
const split = (bill: number, from: string, to: string, ...stays: { from: string; to: string }[]) => {
  const room = evenSplitByDays("TWD", bill * 100, 1, from, to, stays);
  return room && [room.parts.map((p) => [p.days, p.amountMinor / 100]), room.empty.map((p) => [p.from, p.to, p.days, p.amountMinor / 100]), room.remainderMinor / 100];
};

test("AC1: the three examples of the story", () => {
  assert.deepEqual(split(3000, "2026-11-01", "2026-11-30", stay("2026-11-01", "2026-11-15"), stay("2026-11-16", "2026-11-30")), [[[15, 1500], [15, 1500]], [], 0]);
  assert.deepEqual(split(3000, "2026-11-01", "2026-11-30", stay("2026-11-21", "2026-11-30"), stay("2026-11-01", "2026-11-15")), [[[15, 1500], [10, 1000]], [["2026-11-16", "2026-11-20", 5, 500]], 0]);
  assert.deepEqual(split(6000, "2026-11-01", "2026-12-31", stay("2026-11-01", "2026-11-15"), stay("2026-11-16", "2026-12-31")), [[[15, 1475], [46, 4524]], [], 1]);
});

test("a bill over two months with empty days in the second one", () => {
  assert.deepEqual(split(6000, "2026-11-01", "2026-12-31", stay("2026-11-01", "2026-12-10"), stay("2026-12-20", "2026-12-31")),
    [[[40, 3934], [12, 1180]], [["2026-12-11", "2026-12-19", 9, 885]], 1]);
});

test("one rounding, at the end: six rooms, a bill of 1,000, 20 of 30 days", () => {
  const room = evenSplitByDays("TWD", 100000, 6, "2026-11-01", "2026-11-30", [stay("2026-11-11", "2026-11-30")]);
  assert.deepEqual([room?.parts[0].amountMinor, room?.empty[0].amountMinor, room?.remainderMinor], [11100, 5500, 0], "111, not 110; the room's share is 166");
});

test("one tenant for the whole bill pays the whole share; nobody pays for an empty room", () => {
  assert.deepEqual(split(3001, "2026-11-01", "2026-11-30", stay("2026-11-01", "2026-11-30")), [[[30, 3001]], [], 0]);
  assert.deepEqual(split(3001, "2026-11-01", "2026-11-30"), [[], [["2026-11-01", "2026-11-30", 30, 3001]], 0]);
});

test("parts, empty days and the remainder add up, and every day is counted once", () => {
  let seed = 1208;
  const random = (n: number) => { seed = (seed * 48271) % 2147483647; return seed % n; };
  const day = (n: number) => new Date(Date.UTC(2027, 11, 1 + n)).toISOString().slice(0, 10); // Over 29 February 2028.
  for (let round = 0; round < 3000; round++) {
    const length = 1 + random(100), rooms = 1 + random(9), bill = random(5_000_000), stays = [];
    for (let next = random(12); stays.length < round % 4 && next < length;) {
      const last = Math.min(length - 1, next + random(40));
      stays.push(stay(day(next), day(last)));
      next = last + 1 + random(3) * random(10);
    }
    const room = evenSplitByDays("TWD", bill * 100, rooms, day(0), day(length - 1), stays);
    assert.ok(room);
    const all = [...room.parts, ...room.empty];
    assert.equal(all.reduce((sum, p) => sum + p.amountMinor, 0) + room.remainderMinor, Math.floor(bill / rooms) * 100);
    assert.equal(all.reduce((sum, p) => sum + p.days, 0), length);
    assert.ok(room.remainderMinor >= 0 && room.remainderMinor < all.length * 100);
    for (const p of all) assert.equal(p.amountMinor, Math.floor(bill * p.days / (length * rooms)) * 100);
  }
});

test("days that overlap or lie outside the bill have no split", () => {
  const november = (...stays: { from: string; to: string }[]) => split(3000, "2026-11-01", "2026-11-30", ...stays);
  assert.equal(november(stay("2026-11-01", "2026-11-16"), stay("2026-11-16", "2026-11-30")), null);
  assert.equal(november(stay("2026-10-31", "2026-11-30")), null);
  assert.equal(november(stay("2026-11-01", "2026-12-01")), null);
  assert.equal(november(stay("2026-11-20", "2026-11-10")), null);
  assert.equal(split(3000, "2026-11-30", "2026-11-01"), null);
  assert.equal(evenSplitByDays("TWD", 300050, 1, "2026-11-01", "2026-11-30", []), null, "a bill has whole dollars");
});

test("AC4: the text of a part, in both languages, is the same in the app and in the database", () => {
  assert.equal(monthDay("2026-01-05"), "1/5");
  const text = evenDaysDescription({ from: "2026-11-16", to: "2026-11-30", days: 15 });
  assert.equal(text, "電費（平均分攤，11/16 至 11/30，共 15 天）");
  assert.equal(tenantElectricityText(text, "zh-TW"), text);
  const en = tenantElectricityText(text, "en");
  assert.equal(en, "Electricity (split evenly, 11/16 to 11/30, 15 days)");
  for (const other of ["電費", "電費（平均分攤）", "電費 10 度 × NT$5", "Synthetic note"]) assert.equal(tenantElectricityText(other, "en"), other);
  const sql = readFileSync("supabase/migrations/20261231235855_even_split_by_days.sql", "utf8");
  for (const piece of ["'電費（平均分攤，'", "' 至 '", "'，共 '", "' 天）'"]) assert.ok(sql.includes(piece), piece);
});

test("after registering, a mixed registration names both ways", () => {
  assert.equal(j32Copy("zh-TW").registered.both, "電費已登記。已登記搬離的租客，請在退租結算處理其電費；其他租客的電費會列入下一張帳單。");
  assert.equal(j32Copy("en").registered.both, "Electricity recorded. For tenants whose move-out is recorded, please handle it in the move-out settlement. For all other tenants, it goes on their next bill.");
});
