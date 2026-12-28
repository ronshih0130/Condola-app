import { importErrorDetailsEnabled } from "./import-feature";
import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import test from "node:test";
import { depositNote, firstMonthNote, goneNote, noDepositNote, openingNote, stayNote } from "../i18n/lanes/import-notes";
import { buildXlsx, csvDocument, decodeBytes, readSpreadsheet, SpreadsheetError } from "../lib/spreadsheet";
import { exactDepositMonths } from "../lib/deposit-months";
import { RATE_NOTE } from "../lib/rate-note";
import { FlowError } from "./errors";
import { makeT } from "../i18n";
import { readdirSync, readFileSync } from "node:fs";
import { HMAC_KEY_REF, hashIdNumber, parseIdHmacKey } from "./id-hash";
import { ORG2_ID, ORG_ID } from "./ids";
import { IMPORT_BODY_MAX_BYTES, IMPORT_WRITE_CHUNK, commitImportBatch, dryRunImport, previewImport, readImportBody } from "./import-batch";
import {
  IMPORT_DRY_BATCH,
  IMPORT_FIELDS,
  addOwner,
  importProblemRows,
  issueFields,
  mergeImportErrors,
  IMPORT_FIELD_MAX,
  IMPORT_MAX_ROWS,
  IMPORT_MONEY_MAX,
  IMPORT_PREVIEW_BATCH,
  coerceImportRows,
  emptyIndex,
  ignoredHeaders,
  ignoredNationalIdHeaders,
  importDateIso,
  indexTenantPhone,
  issuePreviewColumns,
  matchColumns,
  missingRequired,
  hasFullFirstMonth,
  hasNoDeposit,
  hasOpenDeposit,
  openingBalanceRows,
  phoneMatchKeys,
  planOne,
  planRows,
  previewBadColumns,
  totalsFromPlans,
  rowHasError,
  tableToRows,
  templateHeaders,
  validateImportRows,
  type ImportRequestRow,
  type SameOwners,
} from "./owner-import";
import type { Session } from "./types";

const BIG5_CSV = Buffer.from(
  "qqul86ZXutkspmGnfSyrzqVEqW2mVyyrzqVEIEVtYWlsLKVYr7KrrLpBLKThp0+h/rzTvGgsqdC4uSyp0KusLKlXvMYspOuvsiyvsqvIqW2mVyyvsqvIuXG43CyvsqvIIEVtYWlsLK+yq8ioraTAw9Kmcri5LLBfr7Kk6Syo7LTBpOksqeOq9yzDuq+ypOksuXG2T6TopqEsqEOr17lxu/kspXi5cbFis+ar17zGLKV4uXGxYrPmqvfDQiy0warspO202iyp46r3tle5TKRXra2t7KZdLLlxu/m2V7lMpFetra3spl0ss8a1+Qq216RKpL20SiyleKVfpaukaqZ3sM+216RKuPQ4uLkstPq41avOpUQsb3duZXIuYmlnNUBleGFtcGxlLmNvbSykwK+yLDJGLEEsLCwxMDAwMCyp46r3r7KryCwwOTEyMDAwMTExLGRlcC5iaWc1QGV4YW1wbGUuY29tLEExMjM0NTY3ODksMjAyNi0xMS0wMSwyMDI3LTEwLTMxLDMwMDAwLDUspMCq7Sw2LDEwMCw0MDAsLCy5cbv5reymXSwKttekSqS9tEospXilX6WrpGqmd7DPttekSrj0OLi5LLT6uNWrzqVELG93bmVyLmJpZzVAZXhhbXBsZS5jb20spMCvsiwyRixCLCwsMTAwMDAsqOy0wa+yq8gsMDkxMjAwMDMzMyxlbmQuYmlnNUBleGFtcGxlLmNvbSxCMTIzNDU2NzgwLDIwMjQtMDEtMDEsMjAyNS0wMS0wMSwyMDAwMCw1LKTAqu0sLCwsLCwsCrbXpEqkvbRKLKV4pV+lq6Rqpnewz7bXpEq49Di4uSy0+rjVq86lRCxvd25lci5iaWc1QGV4YW1wbGUuY29tLKTAr7IsM0YsQSwsLDEwMDAwLKazrsSvsqvILDA5MTIwMDAyMjIsb2suYmlnNUBleGFtcGxlLmNvbSxDMTIzNDU2NzgxLDIwMjYtMTEtMDEsMjAyNy0xMC0zMSwyMDAwMCw1LCwsLCwsLCwK",
  "base64",
);

function blank(line = 2): ImportRequestRow {
  return {
    line,
    propertyName: "",
    address: "",
    ownerName: "",
    ownerEmail: "",
    rentalMode: "",
    unitLabel: "",
    roomLabel: "",
    roomType: "",
    area: "",
    rent: "",
    tenantName: "",
    tenantPhone: "",
    tenantEmail: "",
    startDate: "",
    endDate: "",
    deposit: "",
    dueDay: "",
    electricity: "",
    rate: "",
    billKwh: "",
    billAmount: "",
    depositReason: "",
    rateReason: "",
    notes: "",
  };
}

function lease(overrides: Partial<ImportRequestRow> = {}): ImportRequestRow {
  return {
    ...blank(),
    propertyName: "匯入公寓",
    address: "台北市大安區匯入路8號",
    ownerName: "測試屋主",
    ownerEmail: "owner@example.com",
    rentalMode: "整層",
    unitLabel: "5F",
    rent: "10000",
    tenantName: "有效租客",
    tenantPhone: "0912000222",
    tenantEmail: "ok@example.com",
    startDate: "2026-11-01",
    endDate: "2027-10-31",
    deposit: "20000",
    dueDay: "5",
    ...overrides,
  };
}

test("spreadsheet auto-detects Big5 and round-trips xlsx text", async () => {
  assert.throws(() => new TextDecoder("utf-8", { fatal: true }).decode(BIG5_CSV));
  const decoded = decodeBytes(Uint8Array.from(BIG5_CSV));
  assert.equal(decoded.encoding, "big5");
  assert.match(decoded.text, /屋主姓名/);
  assert.match(decoded.text, /匯入公寓/);
  assert.equal(decoded.text.includes("\u623f\u6771"), false);

  const sheet = await readSpreadsheet("big5.csv", Uint8Array.from(BIG5_CSV));
  assert.equal(sheet.encoding, "big5");
  assert.equal(sheet.rows.length, 4);
  assert.equal(sheet.rows[3][10], "有效租客");

  const utf8 = new TextEncoder().encode("\uFEFF物件名稱,地址\n匯入,台北\n");
  assert.equal(decodeBytes(utf8).encoding, "utf-8");

  await assert.rejects(() => readSpreadsheet("old.xls", Uint8Array.from([0xd0, 0xcf])), (error: unknown) => error instanceof SpreadsheetError && error.code === "xls");

  const source = [templateHeaders("zh-TW"), ["匯入公寓", "台北市大安區匯入路8號", "測試屋主"]];
  const xlsx = await buildXlsx(source);
  const back = await readSpreadsheet("sample.xlsx", xlsx);
  assert.equal(back.encoding, "xlsx");
  assert.deepEqual(back.rows, source);

  const wide = [templateHeaders("zh-TW")];
  for (let i = 1; i <= 500; i += 1) wide.push([`物件${i}`, `地址${i}`, "屋主", "a@example.com", "整層", `U${String(i).padStart(4, "0")}`]);
  const fiveHundred = await readSpreadsheet("five.xlsx", await buildXlsx(wide));
  assert.equal(fiveHundred.rows.length, 501);
  assert.equal(fiveHundred.rows[500][5], "U0500");
  assert.equal(fiveHundred.rows[250][0], "物件250");
});

test("column match accepts legacy owner headers and ignores a client org id", () => {
  const headers = templateHeaders("zh-TW");
  const mapped = matchColumns(headers);
  for (const field of IMPORT_FIELDS) assert.equal(mapped[field], IMPORT_FIELDS.indexOf(field), field);
  const legacy = matchColumns(["\u623f\u6771\u59d3\u540d", "\u623f\u6771email", "月租金", "戶別"]);
  assert.equal(legacy.ownerName, 0);
  assert.equal(legacy.ownerEmail, 1);
  assert.equal(legacy.rent, 2);
  assert.equal(legacy.unitLabel, 3);
  assert.equal(templateHeaders("zh-TW").join(",").includes("\u623f\u6771"), false);
  assert.equal(templateHeaders("zh-TW").join(",").includes("房客"), false);
  assert.match(templateHeaders("zh-TW").join(","), /屋主姓名/);
  assert.match(templateHeaders("zh-TW").join(","), /租客姓名/);
  assert.equal(templateHeaders("zh-TW").some((header) => header.includes("身分證")), false);
  assert.equal(templateHeaders("en").some((header) => /national id|tenant id/i.test(header)), false);
  assert.equal(IMPORT_FIELDS.includes("tenantId" as (typeof IMPORT_FIELDS)[number]), false);

  const coerced = coerceImportRows([{ orgId: ORG2_ID, propertyName: "只此欄", line: 9, extra: "nope" }]);
  assert.equal(coerced.length, 1);
  assert.equal(coerced[0].propertyName, "只此欄");
  assert.equal(coerced[0].line, 9);
  assert.equal(Object.prototype.hasOwnProperty.call(coerced[0], "orgId"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(coerced[0], "extra"), false);
  assert.equal(IMPORT_MAX_ROWS, 2000);
  assert.equal(IMPORT_DRY_BATCH, 25);
  const withId = coerceImportRows([{ line: 4, propertyName: "甲", tenantId: "A123456789", "租客身分證字號": "B123456789" }]);
  assert.equal(JSON.stringify(withId).includes("A123456789"), false);
  assert.equal(JSON.stringify(withId).includes("B123456789"), false);

  const idHeaders = ["物件名稱", "租客身分證字號", "月租", "National ID"];
  assert.deepEqual(ignoredNationalIdHeaders(idHeaders), ["租客身分證字號", "National ID"]);
  assert.deepEqual(ignoredNationalIdHeaders(["租客姓名", "屋主姓名"]), []);
  // Whatever the import doesn't take is named once; the amounts still owed have a notice of their own.
  assert.deepEqual(ignoredHeaders([...idHeaders, "車位", " 車位 ", "", "期初欠款"]), ["租客身分證字號", "National ID", "車位"]);
  for (const locale of ["zh-TW", "en"] as const) assert.deepEqual(ignoredHeaders(templateHeaders(locale)), [], locale);
  const dropped = tableToRows([idHeaders, ["甲", "A123456789", "10000", "Z999"]], matchColumns(idHeaders));
  assert.equal(JSON.stringify(dropped).includes("A123456789"), false);
  assert.equal(JSON.stringify(dropped).includes("Z999"), false);
  assert.equal(dropped[0].propertyName, "甲");
  assert.equal(dropped[0].rent, "10000");
});

test("a deposit that is not a clean number of months keeps its amount and stores no months", () => {
  // [rent, deposit, months] in minor units. fn_lease_deposit_check refuses months that don't give back the amount.
  const cases: [number, number, number | null][] = [
    [1200000, 2400000, 2], [1200000, 1800000, 1.5], [1200000, 2500000, null], [1200000, 2000000, null],
    [1350000, 2000000, null], [1800000, 3000000, null], [1200000, 0, 0], [0, 0, 0], [0, 100000, null],
  ];
  for (const [rent, deposit, months] of cases) assert.equal(exactDepositMonths(deposit, rent, "TWD"), months, `${rent}/${deposit}`);
  assert.equal(exactDepositMonths(208, 100, "USD"), 2.08);
  assert.equal(exactDepositMonths(1000000, 10000, "TWD"), null, "the months column ends at 99.99");
  assert.equal(exactDepositMonths(100001, 120000, "USD"), null);
});

test("MGT-241-AC6: a price above the average of the Taipower bill is taken without a word; the app keeps its own note, and a reason that was typed stays", () => {
  const read = (over: Partial<ImportRequestRow>) => { const [row] = validateImportRows([lease(over)], "2026-10-21"); return [row.rateReason, row.issues.map((issue) => issue.key)]; };
  const typed = { rate: "6", billKwh: "200", billAmount: "1000" };
  assert.deepEqual(read(typed), [RATE_NOTE, []], "RATE_ASKED_OR_REFUSED");
  assert.deepEqual(read({ ...typed, rateReason: "屋主同意" }), ["屋主同意", []]);
  assert.deepEqual(read({ ...typed, rate: "5" }), [null, []], "the average itself is not above it");
  assert.deepEqual(read({ rate: "6" }), [null, []], "BILL_ASKED_FOR");
});

test("row checks cover deposit cap, ended leases, duplicates, due day, and phone", () => {
  const today = "2026-10-21";
  const over = validateImportRows([lease({ deposit: "30000" })], today)[0];
  assert.ok(over.issues.some((issue) => issue.severity === "error" && issue.key === "im_e_dep" && issue.vars?.v === 3 && issue.vars?.cap === 2));

  const explained = validateImportRows([lease({ deposit: "30000", depositReason: "屋主同意" })], today)[0];
  assert.equal(explained.issues.some((issue) => issue.severity === "error"), false);
  assert.ok(explained.issues.some((issue) => issue.key === "im_w_dep"));

  // The amount decides, not months rounded to two decimals: 20,001 on a rent of 10,000 is above two months.
  const justOver = validateImportRows([lease({ deposit: "20001" })], today)[0];
  assert.ok(justOver.issues.some((issue) => issue.key === "im_e_dep" && issue.vars?.v === 2.01));
  const justOverExplained = validateImportRows([lease({ rent: "12000", deposit: "24050", depositReason: "屋主同意" })], today)[0];
  assert.deepEqual(justOverExplained.issues.filter((issue) => issue.vars?.cap).map((issue) => [issue.key, issue.vars?.v]), [["im_w_dep", 2.01]]);

  const bound = (row: ReturnType<typeof lease>) => validateImportRows([row], today)[0].issues.filter((issue) => issue.key === "im_e_bound").map((issue) => issue.vars?.f);
  assert.deepEqual(bound(lease({ deposit: "15000.4" })), ["押金"]);
  assert.deepEqual(bound(lease({ rent: "10000.25", deposit: "20000" })), ["月租"]);
  assert.deepEqual(bound(lease({ rent: "0", deposit: "1000", depositReason: "屋主同意" })), ["押金"]);
  assert.deepEqual(bound(lease({ rent: "0.004", deposit: "5000", depositReason: "屋主同意" })), ["押金"]);
  assert.deepEqual(bound(lease({ rent: "0", deposit: "0" })), []);
  assert.deepEqual(bound(lease({ rent: "13500", deposit: "20000" })), []);

  const ended = validateImportRows([lease({ startDate: "2024-01-01", endDate: "2025-01-01", unitLabel: "6F" })], today)[0];
  assert.ok(ended.issues.some((issue) => issue.key === "im_e_ended"));

  for (const dueDay of ["0", "32"]) {
    const due = validateImportRows([lease({ dueDay, unitLabel: "7F" })], today)[0];
    assert.ok(due.issues.some((issue) => issue.key === "im_e_due"), dueDay);
  }

  const phone = validateImportRows([lease({ tenantPhone: "123", unitLabel: "8F" })], today)[0];
  assert.ok(phone.issues.some((issue) => issue.key === "im_e_phone"));

  const serial = String(Math.round((Date.UTC(2026, 10, 1) - Date.UTC(1899, 11, 30)) / 86400000));
  const dated = validateImportRows([lease({ startDate: serial, unitLabel: "9F" })], today)[0];
  assert.equal(dated.startDate, "2026-11-01");

  const dup = validateImportRows(
    [lease({ unitLabel: "2F", rentalMode: "分租", roomLabel: "A" }), lease({ line: 3, unitLabel: "2F", rentalMode: "分租", roomLabel: "A" })],
    today,
  );
  assert.ok(dup[1].issues.some((issue) => issue.key === "im_e_dup" && issue.vars?.n === 2));

  const clash = validateImportRows(
    [lease({ propertyName: "同名", address: "台北市甲路1號" }), lease({ line: 3, propertyName: "同名", address: "台北市乙路2號", unitLabel: "6F" })],
    today,
  );
  assert.ok(clash[1].issues.some((issue) => issue.key === "im_e_exists"));

  const whole = validateImportRows([lease({ rentalMode: "整層", roomLabel: "A", unitLabel: "10F" })], today)[0];
  assert.ok(whole.issues.some((issue) => issue.key === "im_e_whole_room"));
});

test("the import takes the words of its own page for the way of renting, with or without spaces", () => {
  const kind = (rentalMode: string, roomLabel = "") => {
    const [parsed] = validateImportRows([lease({ rentalMode, roomLabel, roomType: roomLabel ? "套房" : "" })], "2026-10-21");
    return parsed.issues.some(issue => issue.key === "im_e_type") ? null : parsed.kind;
  };
  for (const word of ["整層", "整層出租", " 整層 出租 ", "整層\u3000出租", "整戶"]) assert.equal(kind(word), "whole_unit", word);
  for (const word of ["分租", "分房出租", "分房 出租 "]) assert.equal(kind(word, "A"), "room", word);
  for (const word of ["", "出租", "整層分租"]) assert.equal(kind(word), null, word);
});

test("MGT-202: a row over days that a recorded move-out date takes is named in the preview", () => {
  const key = (row: ImportRequestRow, taken: ReturnType<typeof emptyIndex>["taken"]) => {
    const [parsed] = validateImportRows([row], "2026-10-21"), index = emptyIndex();
    index.properties.set(parsed.propertyName, { id: "prop-1", addressKey: parsed.addressKey });
    index.units.set(`${parsed.addressKey}\n${parsed.unitLabel}`, { id: "unit-1", propertyId: "prop-1", mode: parsed.kind });
    index.taken = taken;
    const plan = planOne(parsed, index);
    assert.equal(plan.createLease, !plan.blocked);
    return plan.issues.filter(issue => issue.severity === "error").map(issue => [issue.line, issue.key]);
  };
  const days = (over: Partial<ReturnType<typeof emptyIndex>["taken"][number]> = {}) => [{ unitId: "unit-1", roomLabel: null, from: "2025-01-01", to: "2026-11-01", ...over }];
  assert.deepEqual(key(lease(), days()), [[2, "im_e_occupied"]]);
  assert.deepEqual(key(lease(), days({ to: "2026-10-31" })), [], "from the day after");
  assert.deepEqual(key(lease(), days({ unitId: "unit-2" })), []);
  const room = lease({ rentalMode: "分租", roomLabel: "A", roomType: "套房" });
  assert.deepEqual([key(room, days({ roomLabel: "A" })), key(room, days({ roomLabel: "B" })), key(room, days())], [[[2, "im_e_occupied"]], [], [[2, "im_e_occupied"]]]);
});

test("an existing unit, tenant, and lease are reused and counted as already present", () => {
  const [parsed] = validateImportRows([lease()], "2026-10-21");
  const index = emptyIndex();
  index.properties.set(parsed.propertyName, { id: "prop-1", addressKey: parsed.addressKey });
  index.units.set(`${parsed.addressKey}\n${parsed.unitLabel}`, { id: "unit-1", propertyId: "prop-1", mode: "whole_unit" });
  addOwner(index, { id: "owner-1", name: parsed.ownerName, email: parsed.ownerEmail, properties: [] });
  index.tenantsByPhone.set(parsed.phoneE164 ?? "", [{ id: "tenant-1", name: parsed.tenantName ?? "" }]);
  index.leases.push({
    spaceKey: "unit:unit-1",
    start: "2026-11-01",
    end: "2027-10-31",
    phone: parsed.phoneE164,
    idHash: null,
    tenantId: "tenant-1",
    rentMinor: parsed.rentMinor,
    depositMinor: parsed.depositMinor,
    dueDay: parsed.dueDay ?? -1,
  });
  const plan = planOne(parsed, index);
  assert.equal(plan.blocked, false);
  assert.equal(plan.reuseUnit, true);
  assert.equal(plan.reuseTenant, true);
  assert.equal(plan.reuseLease, true);
  assert.equal(plan.createLease, false);
  const totals = totalsFromPlans([plan], "again.xlsx", false);
  assert.equal(totals.duplicateRows, 1);
  assert.equal(totals.created.leases, 0);
  assert.ok(plan.issues.some((issue) => issue.key === "im_row_exists" && issue.severity === "warn"));
  assert.equal(plan.blocked, false);

  const changed = planOne({ ...parsed, rentMinor: parsed.rentMinor + 100 }, index);
  assert.equal(changed.blocked, true);
  assert.equal(changed.reuseLease, false);
  assert.ok(changed.issues.some((issue) => issue.key === "im_e_terms"));

  const other = planOne({ ...parsed, phoneE164: "+886912000333" }, index);
  assert.equal(other.blocked, true);
  assert.ok(other.issues.some((issue) => issue.key === "im_e_occupied"));
});

test("a shared phone is not reused, and full-width numbers, ROC dates, and Excel phones are accepted", () => {
  const [parsed] = validateImportRows([lease()], "2026-10-21");
  const index = emptyIndex();
  const phoneOnly = parsed;
  index.tenantsByPhone.set(parsed.phoneE164 ?? "", [
    { id: "tenant-a", name: "甲" },
    { id: "tenant-b", name: "乙" },
  ]);
  const dup = planOne(phoneOnly, index);
  assert.equal(dup.blocked, true);
  assert.ok(dup.issues.some((issue) => issue.key === "im_e_phone_dup"));

  index.tenantsByPhone.set(parsed.phoneE164 ?? "", [{ id: "tenant-only", name: parsed.tenantName ?? "" }]);
  const unique = planOne(phoneOnly, index);
  assert.equal(unique.blocked, false);
  assert.equal(unique.reuseTenant, true);
  assert.equal(unique.tenantId, "tenant-only");

  index.tenantsByPhone.set(parsed.phoneE164 ?? "", [{ id: "tenant-other", name: "別的租客" }]);
  const wrongName = planOne(phoneOnly, index);
  assert.equal(wrongName.blocked, true);
  assert.equal(wrongName.reuseTenant, false);
  assert.equal(wrongName.createTenant, false);
  const phoneIssue = wrongName.issues.find((issue) => issue.key === "im_e_phone_name");
  assert.ok(phoneIssue);
  assert.equal(phoneIssue?.vars?.n, phoneOnly.line);
  assert.equal(phoneIssue?.vars?.name, "別的租客");

  const trunk = emptyIndex();
  indexTenantPhone(trunk.tenantsByPhone, "+8860912000111", { id: "tenant-trunk", name: "陳美玲" });
  const [trunkRow] = validateImportRows([lease({ tenantName: "別人", tenantPhone: "0912000111", unitLabel: "21F" })], "2026-10-21");
  const trunkPlan = planOne(trunkRow, trunk);
  const trunkIssue = trunkPlan.issues.find((issue) => issue.key === "im_e_phone_name");
  assert.equal(trunkPlan.blocked, true);
  assert.equal(trunkIssue?.vars?.n, trunkRow.line);
  assert.equal(trunkIssue?.vars?.name, "陳美玲");
  assert.deepEqual(phoneMatchKeys("+886912000111").sort(), ["+8860912000111", "+886912000111", "912000111"].sort());
  assert.deepEqual(phoneMatchKeys("+8860912000111").sort(), phoneMatchKeys("+886912000111").sort());
  assert.deepEqual(phoneMatchKeys("+14155552671"), ["+14155552671"]);

  const wide = validateImportRows(
    [lease({ rent: "１２，０００", deposit: "２４，０００", dueDay: "５", startDate: "115/01/05", endDate: "民國116年1月5日", tenantPhone: "９１２０００２２２", unitLabel: "11F" })],
    "2026-10-21",
  )[0];
  assert.equal(wide.issues.some((issue) => issue.severity === "error"), false);
  assert.equal(wide.rentMajor, 12000);
  assert.equal(wide.depositMajor, 24000);
  assert.equal(wide.dueDay, 5);
  assert.equal(wide.startDate, "2026-01-05");
  assert.equal(wide.endDate, "2027-01-05");
  assert.equal(wide.phoneE164, "+886912000222");

  const scientific = validateImportRows([lease({ tenantPhone: "9.12000333E8", unitLabel: "12F" })], "2026-10-21")[0];
  assert.equal(scientific.phoneE164, "+886912000333");
});

test("ROC year 115 is 2026-01-05 for era text, separators, and full-width digits", () => {
  const forms = ["民國115年1月5日", "115年1月5日", "115.01.05", "115-1-5", "民國１１５年１月５日"];
  for (const [index, form] of forms.entries()) {
    const row = validateImportRows([lease({ startDate: form, unitLabel: `R${index}` })], "2026-10-21")[0];
    assert.equal(row.issues.some((issue) => issue.key === "im_e_date"), false, form);
    assert.equal(row.startDate, "2026-01-05", form);
  }
});

test("MGT-185a-AC5: 期初欠款 is no column of the template, and a file that has it is counted, never read or refused", () => {
  for (const locale of ["zh-TW", "en"] as const) assert.equal(templateHeaders(locale).some((header) => /欠款|opening|arrears/i.test(header)), false, locale);
  const amounts = ["5000", "３，５００", "NT$ 1,200", "-500", "約五千", "0", "0.00", "NT$0", " ", "無", "-", "（無）", "無欠款", "已繳清", "結清", "未欠", "零元", "/", "NA", "no"];
  for (const header of ["期初欠款", "期初欠款（元）", "欠款", "Opening balance", "opening arrears", "期初欠款（含電費）", "累計欠款：", "期初欠款*", "租客欠款", "Opening balances NT$", "Arrears to date", "Rent in arrears", "期初欠款（截至日期 10/1）"]) {
    const table = [[...templateHeaders("zh-TW"), header], ...amounts.map((amount, index) => [...IMPORT_FIELDS.map((field) => lease({ unitLabel: `${index + 1}F` })[field]), amount])];
    assert.equal(openingBalanceRows(table), 5, header);
    const rows = tableToRows(table, matchColumns(table[0]));
    assert.equal(rows.some((row) => "opening" in row), false, header);
    assert.deepEqual(validateImportRows(rows, "2026-10-21").flatMap((row) => row.issues.filter((issue) => issue.severity === "error")).filter((issue) => issue.key !== "im_e_phone_dup"), [], header);
  }
  assert.equal(openingBalanceRows([[...templateHeaders("zh-TW")], IMPORT_FIELDS.map((field) => lease()[field])]), 0, "without the column");
  assert.equal(openingBalanceRows([["期初欠款備註", "欠款日期："], ["一月份", "2026-01-01"]]), 0, "a note or a date about a debt is no amount");
  assert.equal(openingBalanceRows([]), 0);
  assert.equal("openingMinor" in totalsFromPlans([], "a.csv", true), false);
});

test("MGT-186-AC8: the note about deposits counts the leases that began before today and have one", () => {
  const started = (over: Partial<ImportRequestRow>) => Number(hasOpenDeposit(validateImportRows([lease({ startDate: "2026-01-01", endDate: "2027-12-31", ...over })], "2026-10-21")[0], "2026-10-21"));
  assert.deepEqual([started({}), started({ startDate: "2026-10-20" }), started({ startDate: "2026-10-21" }), started({ startDate: "2026-11-01" }), started({ deposit: "0" }),
    started({ tenantName: "", tenantPhone: "", tenantEmail: "", startDate: "", endDate: "", deposit: "", dueDay: "" })], [1, 1, 0, 0, 0, 0]);
  assert.deepEqual([depositNote("zh-TW", 2), depositNote("en", 0)], ["2 份已經開始的租約，押金待確認。押金不會列入帳單，租金照常出帳。產生帳單前，請在帳單預覽逐份核對。", ""]);
  assert.match(depositNote("en", 1), /^1 lease has already started\. .* please check this lease in the bill preview\.$/);
});

test("MGT-222-AC7: the note about a missing deposit counts leases whose deposit is empty or 0, started or not, and no vacant room", () => {
  const none = (over: Partial<ImportRequestRow>) => hasNoDeposit(validateImportRows([lease({ startDate: "2026-01-01", endDate: "2027-12-31", ...over })], "2026-10-21")[0]);
  const vacant = { tenantName: "", tenantPhone: "", tenantEmail: "", startDate: "", endDate: "", deposit: "", dueDay: "" };
  assert.deepEqual([none({ deposit: "" }), none({ deposit: "0" }), none({ deposit: "", startDate: "2026-11-01" }), none({}), none(vacant)], [true, true, true, false, false]);
  assert.equal(noDepositNote("zh-TW", []), "");
  assert.equal(noDepositNote("zh-TW", [3, 5]), "2 份租約的押金是空白或 0（檔案第 3、5 列），匯入後會視為沒有押金。如有押金，請先在檔案填上金額，再重新上傳。");
  const eleven = Array.from({ length: 11 }, (_, i) => i + 2);
  assert.match(noDepositNote("zh-TW", eleven), /^11 份租約的押金是空白或 0（檔案第 2、3、4、5、6、7、8、9、10、11 等列），/);
  assert.equal(noDepositNote("en", [7]), "1 lease has no security deposit or a deposit of 0 (row 7 of the file). It will be imported without a deposit. If there is one, please enter the amount in the file first, then upload it again.");
  assert.match(noDepositNote("en", eleven), /^11 leases have no security deposit or a deposit of 0 \(rows 2, .*, 11 and others of the file\)\. They will be imported without a deposit\. /);
});

test("MGT-185a-AC5: the note about a full first month names the leases that start in the import month or later, not on the 1st", () => {
  const full = (startDate: string, rent = "20000") => Number(hasFullFirstMonth(validateImportRows([lease({ startDate, endDate: "2027-12-31", rent, deposit: "0" })], "2026-10-21")[0], "2026-10-21"));
  assert.deepEqual(["2026-09-30", "2026-10-01", "2026-10-02", "2026-10-21", "2026-11-01", "2026-11-15", "2027-01-31"].map((day) => full(day)), [0, 0, 1, 1, 0, 1, 1]);
  assert.equal(full("2026-10-02", "0"), 0);
  assert.equal(firstMonthNote("zh-TW", [3, 7], false), "2 份租約不是從 1 日起租，第一個月會收整月租金。在檔案的第 3、7 列。如要按天數計算，請先清空該列的租客資料、起租日、到期日與押金，只匯入空房，再用「新增租約」建立，並確認已勾選「首月未滿月時按日計算租金」。匯入後無法更改。");
  assert.match(firstMonthNote("zh-TW", Array.from({ length: 12 }, (_, at) => at + 2), false), /^12 份.*第 2、3、4、5、6、7、8、9、10、11 等列。/);
  assert.equal(firstMonthNote("zh-TW", [3], true), "1 份租約不是從 1 日起租，第一個月會收整月租金。匯入後無法改為按天數計算。");
  assert.match(firstMonthNote("en", [3], false), /^1 lease doesn't start on the 1st\. Its first month is billed as a full month\. Row 3 of the file\./);
  assert.equal(firstMonthNote("en", [3, 4], true), "2 leases don't start on the 1st. Their first month is billed as a full month. This can't be changed to charging by day after the import.");
  assert.equal(firstMonthNote("zh-TW", [], false), "");
});

test("MGT-185a-AC5: the note names the rows, before and after the import, and says nothing without any", () => {
  assert.deepEqual([openingNote("zh-TW", 3, false), openingNote("zh-TW", 1, true)], [
    "3 列的「期初欠款」不會匯入。欠款不會出現在租多啦，請另外追蹤。", "1 列的「期初欠款」未匯入。欠款不會出現在租多啦，請另外追蹤。"]);
  assert.deepEqual([[2, false], [2, true], [1, false], [1, true]].map(([rows, done]) => openingNote("en", rows as number, done as boolean)), [
    "Opening balances in 2 rows won't be imported. These debts won't appear in Condola, so please track them separately.",
    "Opening balances in 2 rows weren't imported. These debts won't appear in Condola, so please track them separately.",
    "The opening balance in 1 row won't be imported. This debt won't appear in Condola, so please track it separately.",
    "The opening balance in 1 row wasn't imported. This debt won't appear in Condola, so please track it separately."]);
  assert.equal(openingNote("zh-TW", 0, false) + openingNote("en", 0, true), "");
});

test("a lease date before 1991 is refused, never guessed: a two-digit year reads as an early ROC year", () => {
  // 「26/12/1」 is ROC 26, 1937-12-01; an American 「12/1/26」 is ROC 12, 1923-01-26. 33238 is Excel's 1990-12-31.
  const refused = ["26/12/1", "12/1/26", "民國26年12月1日", "26年12月1日", "79/12/31", "1937/12/1", "1990-12-31", "33238", "0026-12-01"];
  const kept: [string, string][] = [["115/1/5", "2026-01-05"], ["99/3/1", "2010-03-01"], ["80/1/1", "1991-01-01"], ["1991-01-01", "1991-01-01"], ["33239", "1991-01-01"], ["2026/12/1", "2026-12-01"], ["46357", "2026-12-01"]];
  for (const field of ["startDate", "endDate"] as const) {
    for (const typed of refused) {
      const [row] = validateImportRows([lease({ [field]: typed })], "2026-10-21");
      assert.deepEqual(row.issues.filter((issue) => issue.severity === "error"), [{ line: row.line, severity: "error", key: "im_e_date", vars: { v: typed }, fields: [field] }], `${field} ${typed}`);
      assert.equal(row[field], null, `${field} ${typed}`);
      assert.equal(importDateIso(typed), null, typed);
    }
  }
  for (const [typed, iso] of kept) {
    const [row] = validateImportRows([lease({ startDate: typed })], "2026-10-21");
    assert.deepEqual([row.startDate, row.issues.some((issue) => issue.severity === "error"), importDateIso(typed)], [iso, false, iso], typed);
  }
});

test("one blocked row zeroes the commit totals and a dry run still counts the valid rows", () => {
  const rows = validateImportRows(
    [lease({ unitLabel: "1F" }), lease({ line: 3, unitLabel: "2F", deposit: "90000" })],
    "2026-10-21",
  );
  const plans = planRows(rows, emptyIndex());
  const commit = totalsFromPlans(plans, "mix.csv", false);
  assert.equal(plans.some((plan) => plan.blocked), true);
  assert.equal(commit.created.properties, 0);
  assert.equal(commit.created.leases, 0);
  assert.equal(commit.duplicateRows, 0);
  assert.ok(commit.errors.some((issue) => issue.key === "im_e_dep"));
  const dry = totalsFromPlans(plans, "mix.csv", true);
  assert.equal(dry.created.leases, 1);
  assert.ok(dry.errors.some((issue) => issue.key === "im_e_dep"));
});

test("the result counts what was in 租多啦 before the file, not what an earlier row of it made", () => {
  const rows = validateImportRows([lease({ rentalMode: "分租", roomLabel: "A" }), lease({ line: 3, rentalMode: "分租", roomLabel: "B" })], "2026-10-21");
  const inFile = planRows(rows, emptyIndex());
  assert.deepEqual(inFile.map(plan => [plan.blocked, plan.reuseUnit, plan.reuseTenant]), [[false, false, false], [false, true, true]]);
  assert.deepEqual(totalsFromPlans(inFile, "new.csv", false).reused, { units: 0, tenants: 0, leases: 0 });
  // The same home and tenant, both already there: each counts once, however many rows name it.
  const index = emptyIndex();
  planRows(rows, index);
  const kept = (id: string) => id.replace("new-", "");
  for (const unit of index.units.values()) unit.id = kept(unit.id);
  for (const list of index.tenantsByPhone.values()) for (const tenant of list) tenant.id = kept(tenant.id);
  index.leases = index.leases.map(lease => ({ ...lease, inFile: undefined, tenantId: kept(lease.tenantId), spaceKey: kept(lease.spaceKey) }));
  assert.deepEqual(totalsFromPlans(planRows(rows, index), "again.csv", false).reused, { units: 1, tenants: 1, leases: 2 });
});

test("over-long fields and out-of-range amounts are rejected", () => {
  assert.throws(
    () => coerceImportRows([{ propertyName: "x".repeat(IMPORT_FIELD_MAX + 1) }]),
    (error: unknown) => error instanceof FlowError && error.key === "im_e_len",
  );
  const huge = validateImportRows([lease({ rent: String(IMPORT_MONEY_MAX + 1) })], "2026-10-21")[0];
  assert.ok(huge.issues.some((issue) => issue.key === "im_e_bound"));
  assert.equal(huge.issues.some((issue) => issue.key === "im_e_len"), false);
});

test("a comma in the wrong place is refused, never read as another number", () => {
  const read = (field: "rent" | "deposit" | "area" | "rate" | "billKwh" | "billAmount", value: string) => {
    const row = validateImportRows([lease({ rent: "12000", rateReason: "x", [field]: value })], "2026-10-21")[0];
    return { row, issue: row.issues.find((issue) => ["im_e_num", "im_e_group"].includes(issue.key)) };
  };
  for (const wrong of ["12,00", "1,2000", "１２，００", "1,20,000", "12,000,", ",500", "0,5", "12,0 00.5,0", "1234,000", "1,000.5,00"]) {
    const { row, issue } = read("rent", wrong);
    assert.deepEqual([issue?.key, issue?.severity, issue?.vars, row.rentMinor], ["im_e_group", "error", { f: "月租" }, 0], wrong);
    assert.equal(rowHasError(row), true, wrong);
  }
  for (const [right, value] of [["12000", 12000], ["12,000", 12000], ["１２，０００", 12000], ["12，000", 12000], ["12 000", 12000], [" 12, 000 ", 12000],
    ["1,234,567", 1234567], ["12,000.00", 12000], ["12000.0", 12000], ["0", 0], ["1.2e4", 12000]] as const) {
    const { row, issue } = read("rent", right);
    assert.deepEqual([issue, row.rentMajor], [undefined, value], right);
  }
  for (const field of ["deposit", "area", "rate", "billKwh", "billAmount"] as const) {
    assert.equal(read(field, "1,5").issue?.key, "im_e_group", field);
    assert.equal(read(field, "1.5").issue, undefined, field);
    assert.equal(read(field, "").issue, undefined, field);
  }
  assert.deepEqual([read("area", "1,234.50").row.area, read("billKwh", "1,234").issue], [1234.5, undefined]);
  assert.equal(read("rent", "約12,00元").issue?.key, "im_e_num");
  const due = (dueDay: string) => { const [row] = validateImportRows([lease({ dueDay })], "2026-10-21"); return [row.dueDay, row.issues.some((issue) => issue.key === "im_e_due")]; };
  for (const wrong of ["1,5", "1，5", "1,15", "5,"]) assert.deepEqual(due(wrong), [null, true], `${wrong} is no day, never the 15th`);
  for (const right of ["5", "５", " 5 ", "05"]) assert.deepEqual(due(right), [5, false], right);
  // MGT-169: 29, 30 and 31 are the last day of a shorter month, so a lease may have them.
  for (const day of [1, 28, 29, 30, 31]) assert.deepEqual(due(String(day)), [day, false], String(day));
  assert.equal(makeT("zh-TW")("im_e_group", { f: "月租" }), "「月租」的逗號位置不正確，請確認數字，例如 12,000");
});

test("ID hashes match the uploader HMAC and fail closed without a key", () => {
  const number = "A123456789";
  const saved = {
    key: process.env.ID_DOC_HMAC_KEY,
    phase: process.env.NEXT_PHASE,
    demo: process.env.DEMO_MODE,
    nodeEnv: process.env.NODE_ENV,
    condola: process.env.CONDOLA_ENV,
  };
  const restore = () => {
    restoreEnv("ID_DOC_HMAC_KEY", saved.key);
    restoreEnv("NEXT_PHASE", saved.phase);
    restoreEnv("DEMO_MODE", saved.demo);
    restoreEnv("NODE_ENV", saved.nodeEnv);
    restoreEnv("CONDOLA_ENV", saved.condola);
  };
  try {
    process.env.ID_DOC_HMAC_KEY = "22".repeat(32);
    delete process.env.NEXT_PHASE;
    const key = parseIdHmacKey(process.env.ID_DOC_HMAC_KEY);
    assert.ok(key);
    const expected = createHmac("sha256", key).update(`${HMAC_KEY_REF}\n${ORG_ID}\n${number}`).digest("hex");
    assert.equal(hashIdNumber(`  ${number.toLowerCase()} `, ORG_ID), expected);
    assert.notEqual(hashIdNumber(number, ORG_ID), hashIdNumber(number, ORG2_ID));
    assert.notEqual(expected, createHmac("sha256", key).update(`${ORG_ID}\n${number}`).digest("hex"));
    assert.notEqual(expected, createHash("sha256").update(`${HMAC_KEY_REF}\n${ORG_ID}\n${number}`).digest("hex"));

    delete process.env.ID_DOC_HMAC_KEY;
    restoreEnv("NODE_ENV", "production");
    process.env.NEXT_PHASE = "phase-production-build";
    process.env.DEMO_MODE = "true";
    assert.throws(() => hashIdNumber(number, ORG_ID), /ID_DOC_HMAC_KEY is required/);

    restoreEnv("NODE_ENV", "test");
    delete process.env.NEXT_PHASE;
    delete process.env.CONDOLA_ENV;
    process.env.DEMO_MODE = "true";
    const demoKey = createHash("sha256").update("condola-demo-id-hmac").digest();
    const demoExpected = createHmac("sha256", demoKey).update(`${HMAC_KEY_REF}\n${ORG_ID}\n${number}`).digest("hex");
    assert.equal(hashIdNumber(number, ORG_ID), demoExpected);
  } finally {
    restore();
  }
});

function restoreEnv(name: string, value: string | undefined) {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

function adminSession(): Session {
  return {
    userId: "20000000-0000-4000-8000-000000000001",
    sessionId: "import-unit",
    email: "admin@example.com",
    name: "Admin",
    kind: "staff",
    role: "admin",
    orgId: ORG_ID,
    liveOrgId: ORG_ID,
    environment: "live",
    locale: "zh-TW",
    calendar: "gregorian",
    leaseId: null,
  };
}

test("import requests reject a null body, an unknown mode, and a body over the byte cap", async () => {
  const url = "http://local/api/import";
  await assert.rejects(
    () => readImportBody(new Request(url, { method: "POST", body: "null" })),
    (error: unknown) => error instanceof FlowError && error.key === "im_body",
  );
  await assert.rejects(
    () => readImportBody(new Request(url, { method: "POST", body: JSON.stringify({ mode: "wipe", rows: [] }) })),
    (error: unknown) => error instanceof FlowError && error.key === "im_bad_mode",
  );
  const payload = JSON.stringify({ mode: "dry", fileName: "a.csv", rows: [] });
  const lyingLarge = {
    headers: new Headers({ "content-length": String(IMPORT_BODY_MAX_BYTES + 50) }),
    body: streamOf(new TextEncoder().encode(payload)),
  } as Request;
  const accepted = await readImportBody(lyingLarge);
  assert.equal(accepted.mode, "dry");
  assert.equal(accepted.fileName, "a.csv");

  const chunk = new Uint8Array(64 * 1024);
  const parts: Uint8Array[] = [];
  let sent = 0;
  while (sent <= IMPORT_BODY_MAX_BYTES) {
    parts.push(chunk);
    sent += chunk.byteLength;
  }
  const lyingSmall = {
    headers: new Headers({ "content-length": "16" }),
    body: streamOf(...parts),
  } as Request;
  await assert.rejects(
    () => readImportBody(lyingSmall),
    (error: unknown) => error instanceof FlowError && error.key === "im_body",
  );
});

function streamOf(...parts: Uint8Array[]) {
  let index = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index >= parts.length) {
        controller.close();
        return;
      }
      controller.enqueue(parts[index]);
      index += 1;
    },
  });
}

test("the 2000-row cap counts parsed rows for csv and xlsx names", async () => {
  const session = adminSession();
  const many = (count: number) => Array.from({ length: count }, (_, index) => ({ line: index + 2, propertyName: "x" }));
  await assert.rejects(
    () => dryRunImport(session, { fileName: "too-many.csv", rows: many(IMPORT_MAX_ROWS + 1) }),
    (error: unknown) => error instanceof FlowError && error.key === "im_too_many" && error.vars?.max === IMPORT_MAX_ROWS,
  );
  await assert.rejects(
    () => commitImportBatch(session, { fileName: "too-many.xlsx", rows: many(IMPORT_MAX_ROWS + 1) }),
    (error: unknown) => error instanceof FlowError && error.key === "im_too_many" && error.vars?.max === IMPORT_MAX_ROWS,
  );
  await assert.rejects(
    () => dryRunImport(session, { fileName: "batch.csv", rows: many(IMPORT_DRY_BATCH + 1) }),
    (error: unknown) => error instanceof FlowError && error.key === "im_too_many" && error.vars?.max === IMPORT_DRY_BATCH,
  );
  await assert.rejects(
    () => previewImport(session, { fileName: "preview.csv", rows: many(IMPORT_PREVIEW_BATCH + 1) }),
    (error: unknown) => error instanceof FlowError && error.key === "im_too_many" && error.vars?.max === IMPORT_PREVIEW_BATCH,
  );
  const previewBody = await readImportBody(
    new Request("http://local/api/import", { method: "POST", body: JSON.stringify({ mode: "preview", fileName: "a.csv", rows: [] }) }),
  );
  assert.equal(previewBody.mode, "preview");
  assert.equal(coerceImportRows(many(500), IMPORT_MAX_ROWS).length, 500);
  assert.equal(IMPORT_WRITE_CHUNK, 100);
});

test("a confirmed import is one transaction and the screen posts it once", () => {
  const source = readFileSync(new URL("./import-batch.ts", import.meta.url), "utf8");
  const wizard = readFileSync(new URL("../components/import-wizard.tsx", import.meta.url), "utf8");
  const route = readFileSync(new URL("../app/api/import/route.ts", import.meta.url), "utf8");
  const zh = JSON.parse(readFileSync(new URL("../i18n/zh-TW.json", import.meta.url), "utf8")) as Record<string, string>;
  assert.equal(source.match(/await tx\(/g)?.length, 3);
  const commitStart = source.indexOf("export async function commitImportBatch");
  const commitFn = source.slice(commitStart);
  assert.equal(commitFn.match(/await tx\(/g)?.length, 1);
  assert.match(source, /IMPORT_WRITE_CHUNK/);
  assert.match(source, /statement_timeout/);
  assert.match(source, /relaxStatementTimeout/);
  assert.match(source, /phoneMatchKeys/);
  assert.doesNotMatch(source, /normalize\(coalesce/);
  assert.doesNotMatch(source, /NFKC\)/);
  // Spec-Change: savepoints only find which rows the database refused. That function always throws afterwards, so no part of a file is ever kept.
  const from = source.indexOf("async function writeRows"), finder = source.slice(from, source.indexOf("function materializeIds"));
  assert.doesNotMatch(source.replace(finder, ""), /SAVEPOINT/);
  assert.doesNotMatch(finder.slice(finder.indexOf("if (all) {")), /\breturn\b/);
  assert.match(finder, /if \(all\) \{[\s\S]*if \(!named\) throw all\.error;\s*throw new RowsRefused\(plans\);\s*\}\s*await client\.query\("RELEASE SAVEPOINT import_rows"\);\s*\}\s*$/);
  assert.doesNotMatch(source, /IMPORT_COMMIT_BATCH/);
  assert.equal(wizard.match(/postImport\("commit"/g)?.length, 1);
  assert.match(wizard, /import-ignored-id/);
  // MGT-222-AC5: a row whose lease goes to another property is shown wherever it is in the file, with the sentence.
  assert.match(wizard, /viewed\.filter\(\(row, at\) => at < PREVIEW_ROWS \|\| rowHasError\(row\) \|\| row\.issues\.some\(\(issue\) => issue\.key === IMPORT_NOTICE\)\)/);
  assert.match(wizard, /t\(notice\.key, notice\.vars\)/);
  assert.match(wizard, /im_progress_n/);
  assert.match(wizard, /previewDone/);
  assert.match(wizard, /im_checking/);
  assert.match(wizard, /importableCount > 0/);
  assert.match(wizard, /previewDone && importableCount === 0/);
  assert.match(wizard, /t\("im_nothing"\)/);
  assert.match(wizard, /importableCount > 0 \? t\("im_run", \{ n: importableCount \}\) : t\("im_run_empty"\)/);
  assert.doesNotMatch(wizard, /t\("im_run", \{ n: 0 \}\)/);
  assert.doesNotMatch(wizard, /匯入 0 筆/);
  assert.match(wizard, /im_none/);
  assert.match(wizard, /import-retry/);
  assert.match(wizard, /claimFormSubmit\(submitGuard\)/);
  assert.match(wizard, /releaseFormSubmit\(submitGuard\)/);
  assert.match(wizard, /disabled=\{busy/);
  assert.match(route, /console\.error\("import failed"/);
  assert.match(route, /application\/x-ndjson/);
  assert.equal(zh.im_progress_n, "已處理 {done}／{total} 筆");
  assert.equal(zh.im_none, "沒有任何資料匯入");
  assert.equal(zh.im_nothing, "沒有可匯入的資料");
  assert.equal(zh.im_run_empty, "匯入");
  assert.equal(zh.im_run, "匯入 {n} 筆");
  assert.equal(zh.im_run_empty.includes("0"), false);
  assert.equal(zh.im_retry, "再試一次");
  assert.match(zh.im_e_phone_name, /\{n\}/);
  assert.match(zh.im_e_phone_name, /\{name\}/);
});

test("active-unit billing counts include imported leases", () => {
  const sandbox = readFileSync(new URL("./sandbox.ts", import.meta.url), "utf8");
  const partners = readFileSync(new URL("./partners.ts", import.meta.url), "utf8");
  assert.match(sandbox, /countActiveUnits[\s\S]*BILLABLE_ACTIVE_LEASE/);
  assert.match(partners, /requestUpgrade[\s\S]*BILLABLE_ACTIVE_LEASE/);
  const billing = readFileSync(new URL("./billing.ts", import.meta.url), "utf8");
  assert.match(billing, /esign_status = 'imported'/);
});

test("error CSV cells neutralize formula injection", () => {
  const csv = csvDocument([["=cmd", "+1", "-2", "@x", "\tok", "safe"]]);
  assert.match(csv, /'=cmd/);
  assert.match(csv, /'\+1/);
  assert.match(csv, /'-2/);
  assert.match(csv, /'@x/);
  assert.match(csv, /'\tok/);
  assert.equal(/^[=+\-@\t\r]/m.test(csv.replace(/^\uFEFF/, "")), false);
});

test("confirm preview highlights the blank rent cell and keeps valid rows", () => {
  const rows = validateImportRows([
    lease({ line: 2, rent: "" }),
    lease({ line: 3, unitLabel: "6F", tenantName: "另一租客", tenantPhone: "0912000333", tenantEmail: "b@example.com" }),
  ]);
  assert.equal(rowHasError(rows[0]), true);
  assert.equal(rowHasError(rows[1]), false);
  assert.equal(previewBadColumns(rows[0]).has("rent"), true);
  assert.equal(previewBadColumns(rows[1]).size, 0);
  const rentIssue = rows[0].issues.find((issue) => issue.key === "im_e_req" && issue.vars?.f === "月租");
  assert.ok(rentIssue);
  assert.deepEqual(issuePreviewColumns(rentIssue), ["rent"]);
});

test("bulk import migration is additive and idempotent", () => {
  const sql = readFileSync(new URL("../../supabase/migrations/20261026130000_bulk_import.sql", import.meta.url), "utf8");
  const code = sql.replace(/--.*$/gm, "");
  assert.match(sql, /20261026130000/);
  const names = readdirSync(new URL("../../supabase/migrations/", import.meta.url))
    .filter((name) => name.endsWith(".sql"))
    .sort();
  const bulk = names.find((name) => name.includes("bulk_import"));
  assert.equal(bulk, "20261026130000_bulk_import.sql");
  assert.ok(names.includes("20261026120000_email_log.sql"));
  assert.ok(names.includes("20261026100000_country_room_door.sql"));
  assert.ok(bulk && bulk > "20261026120000_email_log.sql");
  assert.match(code, /ADD COLUMN IF NOT EXISTS address_key/);
  assert.match(code, /ADD COLUMN IF NOT EXISTS import_address_key/);
  assert.match(code, /ADD COLUMN IF NOT EXISTS id_number_hash/);
  assert.match(code, /ADD COLUMN IF NOT EXISTS electricity_included/);
  assert.match(code, /ADD VALUE IF NOT EXISTS 'imported'/);
  assert.match(code, /CREATE OR REPLACE FUNCTION/);
  assert.match(code, /IF NOT EXISTS \(/);
  assert.equal(code.match(/SECURITY DEFINER/g)?.length, 1);
  assert.match(code, /FUNCTION public\.condola_sync_unit_address_keys\(\)\s+RETURNS trigger\s+LANGUAGE plpgsql\s+SECURITY DEFINER\s+SET search_path = pg_catalog, public/);
  assert.match(code, /FUNCTION public\.condola_property_address_key\(display text\)\s+RETURNS text\s+LANGUAGE sql\s+IMMUTABLE\s+SET search_path = pg_catalog/);
  assert.match(code, /FUNCTION public\.condola_set_property_address_key\(\)\s+RETURNS trigger\s+LANGUAGE plpgsql\s+SET search_path = pg_catalog, public/);
  assert.match(code, /FUNCTION public\.condola_set_unit_import_address_key\(\)\s+RETURNS trigger\s+LANGUAGE plpgsql\s+SET search_path = pg_catalog, public/);
  assert.match(code, /REVOKE EXECUTE ON FUNCTION public\.condola_sync_unit_address_keys\(\) FROM PUBLIC, anon, authenticated/);
  assert.match(code, /REVOKE EXECUTE ON FUNCTION public\.condola_set_property_address_key\(\), public\.condola_set_unit_import_address_key\(\) FROM PUBLIC, anon, authenticated/);
  assert.match(code, /REVOKE EXECUTE ON FUNCTION public\.condola_property_address_key\(text\) FROM PUBLIC, anon/);
  assert.match(code, /GRANT EXECUTE ON FUNCTION public\.condola_property_address_key\(text\) TO authenticated, service_role/);
  const keyRevokeAt = code.indexOf("REVOKE EXECUTE ON FUNCTION public.condola_property_address_key(text) FROM PUBLIC, anon");
  const keyGrantAt = code.indexOf("GRANT EXECUTE ON FUNCTION public.condola_property_address_key(text) TO authenticated, service_role");
  assert.ok(keyGrantAt > keyRevokeAt);
  const functions = [
    "public.condola_property_address_key(text)",
    "public.condola_set_property_address_key()",
    "public.condola_set_unit_import_address_key()",
    "public.condola_sync_unit_address_keys()",
  ];
  const execute = new Map(functions.map((fn) => [fn, new Set(["public", "anon", "authenticated", "service_role"])]));
  for (const match of code.matchAll(/\b(REVOKE|GRANT) EXECUTE ON FUNCTION\s+([\s\S]*?)\s+(FROM|TO)\s+([^;]+)/g)) {
    const names = match[2].split(",").map((name) => name.trim());
    const roles = match[4].split(",").map((role) => role.trim().toLowerCase());
    for (const name of names) {
      const held = execute.get(name);
      assert.ok(held, name);
      for (const role of roles) {
        if (match[1] === "REVOKE") held.delete(role);
        else held.add(role);
      }
    }
  }
  for (const fn of functions) {
    const held = execute.get(fn);
    assert.ok(held);
    for (const role of ["public", "anon"]) {
      assert.equal(held.has(role), false, `has_function_privilege('${role}', '${fn}', 'EXECUTE')`);
    }
    assert.equal(
      held.has("authenticated"),
      fn === "public.condola_property_address_key(text)",
      `has_function_privilege('authenticated', '${fn}', 'EXECUTE')`,
    );
  }
  assert.equal(execute.get("public.condola_property_address_key(text)")?.has("service_role"), true);
  assert.match(code, /WHERE p\.id = NEW\.property_id\s+AND p\.org_id = NEW\.org_id/);
  assert.match(code, /WHERE property_id = NEW\.id\s+AND org_id = NEW\.org_id/);
  assert.match(code, /SET address_key = public\.condola_property_address_key\(address_display\)/);
  assert.match(code, /SET import_address_key = coalesce\(p\.address_key, public\.condola_property_address_key\(p\.address_display\)\)/);
  assert.match(code, /DISABLE TRIGGER trg_properties_updated_at/);
  assert.match(code, /ENABLE TRIGGER trg_properties_updated_at/);
  assert.match(code, /DISABLE TRIGGER trg_units_updated_at/);
  assert.match(code, /ENABLE TRIGGER trg_units_updated_at/);
  assert.doesNotMatch(code, /\bDROP\b/i);
  assert.doesNotMatch(code, /\bUNIQUE\b/i);
  assert.doesNotMatch(code, /SET NOT NULL/i);
  assert.doesNotMatch(code, /ADD COLUMN[^;]*\bNOT NULL\b/i);
  assert.doesNotMatch(code, /ADD CONSTRAINT/i);
});

test("zh-TW import copy uses 屋主 and 租客", () => {
  const zh = JSON.parse(readFileSync(new URL("../i18n/zh-TW.json", import.meta.url), "utf8")) as Record<string, string>;
  const keys = Object.keys(zh).filter((key) => key.startsWith("im_"));
  assert.ok(keys.length > 40);
  for (const key of keys) {
    assert.equal(zh[key].includes("\u623f\u6771"), false, key);
    assert.equal(zh[key].includes("房客"), false, key);
  }
  assert.match(zh.im_title, /匯入/);
  assert.match(zh.im_e_dep, /押金/);
  assert.match(zh.im_dry_h, /尚未寫入/);
});


test("import diagnostics preserve source lines, distinct date fields and all error sources", () => {
  const invalid = lease({ line: 7, startDate: "bad", endDate: "bad", unitLabel: "7F" });
  const parsed = validateImportRows([invalid], "2026-10-21")[0];
  const dates = parsed.issues.filter((issue) => issue.key === "im_e_date");
  assert.deepEqual(dates.map(issueFields), [["startDate"], ["endDate"]]);
  const server = { line: 7, severity: "error" as const, key: "im_e_mode" };
  const later = { line: 9, severity: "error" as const, key: "im_e_due" };
  const combined = mergeImportErrors(dates, [dates[0], server], [server, later]);
  assert.equal(combined.length, 4);
  assert.deepEqual(issueFields(server), ["rentalMode", "unitLabel"]);
  const table = [["Start", "End", "Other"], ["valid", "valid", "v"], [], [], [], [], ["bad", "bad", "kept"], [], ["source"]];
  const result = importProblemRows(table, combined, "Source row", "Problem", (issue) => `${issueFields(issue).join("/")}:${issue.key}`);
  assert.deepEqual(result[0], ["Start", "End", "Other", "Source row", "Problem"]);
  assert.deepEqual(result[1], ["bad", "bad", "kept", "7", "startDate:im_e_date；endDate:im_e_date；rentalMode/unitLabel:im_e_mode"]);
  assert.deepEqual(result[2], ["source", "", "", "9", "dueDay:im_e_due"]);
  const remapped = matchColumns([...templateHeaders("en"), "Source row", "Problem"]);
  assert.equal(remapped.startDate, IMPORT_FIELDS.indexOf("startDate"));
});


test("import detail flag requires explicit global and organization opt-ins", () => {
  assert.equal(importErrorDetailsEnabled(undefined, { import_error_details: true }), false);
  assert.equal(importErrorDetailsEnabled("false", { import_error_details: true }), false);
  assert.equal(importErrorDetailsEnabled(true, { import_error_details: true }), false);
  assert.equal(importErrorDetailsEnabled("true", undefined), false);
  assert.equal(importErrorDetailsEnabled("true", {}), false);
  assert.equal(importErrorDetailsEnabled("true", { import_error_details: false }), false);
  assert.equal(importErrorDetailsEnabled("true", { import_error_details: "true" }), false);
  assert.equal(importErrorDetailsEnabled("true", { import_error_details: true }), true);
});

// A minimal stored ZIP lets the actual XLSX reader inspect row metadata.
function testXlsx(sheet: string, shared?: string): Uint8Array {
  const parts = [["xl/worksheets/sheet1.xml", sheet], ...(shared === undefined ? [] : [["xl/sharedStrings.xml", shared]])];
  const locals: Buffer[] = [], centrals: Buffer[] = [];
  let offset = 0;
  for (const [file, xml] of parts) {
    const name = Buffer.from(file), data = Buffer.from(xml), local = Buffer.alloc(30), central = Buffer.alloc(46);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(name.length, 26);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt32LE(data.length, 20); central.writeUInt32LE(data.length, 24); central.writeUInt16LE(name.length, 28); central.writeUInt32LE(offset, 42);
    locals.push(local, name, data); centrals.push(central, name); offset += local.length + name.length + data.length;
  }
  const directory = Buffer.concat(centrals), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(parts.length, 8); end.writeUInt16LE(parts.length, 10);
  end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

// MGT-186-AC1: openpyxl writes every character outside ASCII as its number; other programs only the rare ones.
const inlineCell = (text: string) => testXlsx(`<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>${text}</t></is></c></row></sheetData></worksheet>`);
const oneCell = async (text: string) => (await readSpreadsheet("one.xlsx", inlineCell(text))).rows[0][0];

test("an xlsx whose text is written as character codes reads like any other: every column is found and every value is whole", async () => {
  const headers = templateHeaders("zh-TW"), values = headers.map((header, at) => at === 0 ? "青田街 <A&B> 公寓" : at === 1 ? "林𡘙𠮷" : `${header}值`);
  const codes = (text: string, hex: boolean) => Array.from(text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;"), (char) => {
    const code = char.codePointAt(0)!;
    return code < 128 ? char : hex ? `&#x${code.toString(16)};` : `&#${code};`;
  }).join("");
  for (const hex of [false, true]) {
    const texts = [...headers, ...values].map((text) => codes(text, hex));
    const cells = (row: number, from: number) => headers.map((_, at) => `<c r="${String.fromCharCode(65 + Math.floor(at / 26) - 1).replace("@", "")}${String.fromCharCode(65 + at % 26)}${row}" t="s"><v>${from + at}</v></c>`).join("");
    const shared = `<sst>${texts.map((text) => `<si><t>${text}</t></si>`).join("")}</sst>`;
    assert.ok(Array.from(shared).every((char) => char.codePointAt(0)! < 128), "nothing but ASCII in the file");
    const read = await readSpreadsheet("openpyxl.xlsx", testXlsx(`<worksheet><sheetData><row r="1">${cells(1, 0)}</row><row r="2">${cells(2, headers.length)}</row></sheetData></worksheet>`, shared));
    assert.deepEqual(read.rows, [headers, values]);
    assert.deepEqual(missingRequired(matchColumns(read.rows[0])), []);
  }
});

test("a name with a single coded character is whole, also above U+FFFF, and a text that only looks like a code is left as it is", async () => {
  assert.equal(await oneCell("林&#22531;明"), "林堃明");
  assert.equal(await oneCell("林&#x5803;明"), "林堃明");
  assert.equal(await oneCell("林&#134681;明"), "林𠸙明");
  assert.equal(await oneCell("林&#x20BB7;明"), "林𠮷明");
  // The file says the characters &#29289; here: read once, never twice.
  assert.equal(await oneCell("&amp;#29289;"), "&#29289;");
  assert.equal(await oneCell("&#38;#29289;"), "&#29289;");
  assert.equal(await oneCell("&#38;lt;"), "&lt;");
  assert.equal(await oneCell("&amp;lt;&lt;&gt;&quot;&apos;&amp;"), "&lt;<>\"'&");
});

test("a code that is no character refuses the file: the name is never read without it", async () => {
  for (const code of ["&#0;", "&#x0;", "&#xD800;", "&#57343;", "&#x110000;", "&#99999999999999999999;", "&#;", "&#x;", "&#abc;", "&#xZZ;", "&#-5;", "&#22531", "&#22531明;", "&#X5803;", "&#1;", "&#xFFFF;"]) {
    const refused = (error: unknown) => error instanceof SpreadsheetError && error.code === "xlsx";
    await assert.rejects(readSpreadsheet("inline.xlsx", inlineCell(`林${code}明`)), refused, code);
    await assert.rejects(readSpreadsheet("shared.xlsx", testXlsx('<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c></row></sheetData></worksheet>', `<sst><si><t>林${code}明</t></si></sst>`)), refused, code);
  }
});

test("real CSV and XLSX readers preserve source records through validation and error export", async () => {
  const headers = templateHeaders("en");
  const source = lease({ startDate: "bad", endDate: "bad" });
  const values = IMPORT_FIELDS.map((field) => source[field]);
  const csv = `${csvDocument([headers])}\n${csvDocument([values]).replace(/^\uFEFF/, "")}`;
  const sheet = await readSpreadsheet("input.csv", new TextEncoder().encode(csv));
  assert.deepEqual(sheet.rowNumbers, [1, 3]);
  assert.equal(tableToRows(sheet.rows, matchColumns(sheet.rows[0]))[0].line, 2);
  const parsed = validateImportRows(tableToRows(sheet.rows, matchColumns(sheet.rows[0]), sheet.rowNumbers), "2026-10-21");
  assert.equal(parsed[0].line, 3);
  const result = importProblemRows(sheet.rows, parsed[0].issues, "source", "problem", (issue) => issueFields(issue).join("/"), sheet.rowNumbers);
  assert.equal(result[1][headers.length], "3");
  assert.equal(result[1][0], values[0]);
  assert.match(result[1].at(-1)!, /startDate.*endDate/);
  const multiline = await readSpreadsheet("quoted.csv", new TextEncoder().encode('header\n"a\nb"\n\nvalue\n'));
  assert.deepEqual(multiline.rowNumbers, [1, 2, 4]); // Logical records, not physical text lines.
  const xlsx = await buildXlsx([headers, [], [], [], [], [], values]);
  const x = await readSpreadsheet("sparse.xlsx", xlsx);
  assert.deepEqual(x.rowNumbers, [1, 7]);
  const xParsed = validateImportRows(tableToRows(x.rows, matchColumns(x.rows[0]), x.rowNumbers), "2026-10-21");
  assert.equal(xParsed[0].line, 7);
  assert.equal(importProblemRows(x.rows, xParsed[0].issues, "source", "problem", (i) => i.key, x.rowNumbers)[1][headers.length], "7");
  await assert.rejects(readSpreadsheet("hostile.xlsx", testXlsx('<worksheet><row r="999999999"><c r="A999999999" t="inlineStr"><is><t>x</t></is></c></row></worksheet>')), (error: unknown) => error instanceof SpreadsheetError && error.code === "xlsx");
  const spaced = await readSpreadsheet("spaced.xlsx", testXlsx('<worksheet><row r = "7"><c r="A7" t="inlineStr"><is><t>x</t></is></c></row></worksheet>'));
  assert.deepEqual(spaced.rowNumbers, [7]);
  for (const row of ['r="-1"', 'r="bad"', 'r = ""']) {
    await assert.rejects(readSpreadsheet("invalid.xlsx", testXlsx(`<worksheet><row ${row}><c r="A1" t="inlineStr"><is><t>x</t></is></c></row></worksheet>`)), (error: unknown) => error instanceof SpreadsheetError && error.code === "xlsx");
  }
});

test("a lease past its end date is asked about where someone can answer: yes brings it in as it is, no leaves the row out", () => {
  const today = "2026-12-26", none = { file: [], saved: [], other: [] };
  const row = (over: Partial<ImportRequestRow> = {}): ImportRequestRow => ({ line: 2, propertyName: "河岸大樓", address: "台北市大安區河岸路1號", ownerName: "王大明", ownerEmail: "", rentalMode: "整層", unitLabel: "2F", roomLabel: "", roomType: "", area: "",
    rent: "20000", tenantName: "合成租客", tenantPhone: "0912000331", tenantEmail: "", startDate: "2024-01-01", endDate: "2025-12-31", deposit: "0", dueDay: "5", electricity: "", rate: "", billKwh: "", billAmount: "", depositReason: "", rateReason: "", notes: "", ...over });
  const errors = (over: Partial<ImportRequestRow>, answers?: SameOwners) => validateImportRows([row(over)], today, null, answers)[0].issues.filter((issue) => issue.severity === "error").map((issue) => issue.key);
  // Nobody to ask: the grid, the dry run and a tab from before this change.
  for (const answers of [undefined, none]) assert.deepEqual(errors({}, answers), ["im_e_ended"]);
  assert.deepEqual(errors({}, { ...none, stay: [] }), ["im_e_ended_ask"]);
  assert.deepEqual(errors({}, { ...none, stay: ["3"] }), ["im_e_ended_ask"], "the answer for another row");
  assert.deepEqual(errors({}, { ...none, stay: ["2"] }), []);
  assert.deepEqual(errors({}, { ...none, stay: [], gone: ["2"] }), ["im_e_ended_gone"]);
  assert.deepEqual(errors({ endDate: today }, { ...none, stay: [] }), [], "the last day itself hasn't passed");
  assert.deepEqual(errors({ startDate: "2026-01-01" }, { ...none, stay: [] }), ["im_e_order"], "a mistake in the dates isn't a question");
  assert.deepEqual(issueFields({ line: 2, severity: "error", key: "im_e_ended_ask" }), ["endDate"]);

  const [stays] = validateImportRows([row()], today, null, { ...none, stay: ["2"] });
  assert.deepEqual([stays.stays, stays.endDate], [true, "2025-12-31"]);
  assert.equal("stays" in validateImportRows([row({ endDate: "2027-12-31" })], today, null, { ...none, stay: [] })[0], false);
  // A page left open over midnight was asked by the server: the answer holds although its own day is behind.
  assert.deepEqual(errors({ endDate: today }, { ...none, stay: [], gone: ["2"] }), ["im_e_ended_gone"]);
  assert.equal(validateImportRows([row({ endDate: today })], today, null, { ...none, stay: ["2"] })[0].stays, true);
  // The next tenant first, the former one second: the second row is refused either way, so nothing is asked.
  const two = validateImportRows([row({ endDate: "2027-12-31" }), row({ line: 3 })], today, null, { ...none, stay: [] });
  assert.deepEqual(two.map((item) => item.issues.filter((issue) => issue.severity === "error").map((issue) => issue.key)), [[], ["im_e_dup"]]);

  // Someone else has the room from a later day: both can't be true.
  const later = (over: object = {}) => {
    const index = emptyIndex();
    index.properties.set("河岸大樓", { id: "prop-1", addressKey: stays.addressKey });
    index.propertyNames.set("prop-1", "河岸大樓");
    index.units.set(`${stays.addressKey}\n2F`, { id: "unit-1", propertyId: "prop-1", mode: "whole_unit" });
    index.leases.push({ spaceKey: "unit:unit-1", start: "2026-03-01", end: "2027-02-28", phone: null, idHash: null, tenantId: "someone", rentMinor: 1, depositMinor: 0, dueDay: 5, ...over });
    return planRows([{ ...stays, issues: [] }], index)[0];
  };
  assert.deepEqual(later().issues.filter((issue) => issue.severity === "error").map((issue) => issue.key), ["im_e_occupied"]);
  assert.equal(later({ start: "2020-01-01", end: "2023-12-31" }).createLease, true, "a lease before it is not in the way");
});

test("the last look before the import names the leases past their end date and the rows left out with their rooms", () => {
  assert.deepEqual([stayNote("zh-TW", [], false), goneNote("en", [], true)], ["", ""]);
  assert.equal(stayNote("zh-TW", [3, 7], false), "2 份租約的到期日已過，租客仍住在這裡（在檔案的第 3、7 列）。會依檔案中的到期日匯入，並繼續產生房租帳單，直到登記搬離日。");
  assert.match(stayNote("zh-TW", [3], true), /已依檔案中的到期日匯入，會繼續產生房租帳單，直到登記搬離日。$/);
  assert.equal(goneNote("zh-TW", [4], false), "1 列的租客已搬離（在檔案的第 4 列），不會匯入，也不會新增房間。");
  assert.equal(goneNote("zh-TW", [4], true), "1 列的租客已搬離（在檔案的第 4 列），沒有匯入，也沒有新增房間。");
  assert.match(goneNote("en", [4, 5], false), /^In 2 rows the tenant has moved out \(rows 4, 5 of the file\)\. They won't be imported, and no room is added for them\.$/);
  assert.match(stayNote("en", [4], false), /^1 lease has passed its end date and its tenant still lives there \(row 4 of the file\)\. It will be imported/);
  assert.match(goneNote("zh-TW", Array.from({ length: 12 }, (_, at) => at + 2), false), /^12 列的租客已搬離（在檔案的第 2、3、4、5、6、7、8、9、10、11 等列）/);
});

test("the request carries who still lives there, and never who has moved out", async () => {
  const read = async (sameOwners: unknown) => (await readImportBody(new Request("http://localhost/api/import", { method: "POST", body: JSON.stringify({ mode: "commit", fileName: "a.csv", rows: [], sameOwners }) }))).sameOwners;
  assert.deepEqual(await read({ file: [], saved: [], other: [], stay: ["2"], gone: ["3"] }), { file: [], saved: [], other: [], stay: ["2"] });
  assert.deepEqual(await read({ file: [], saved: [], other: [] }), { file: [], saved: [], other: [] });
  for (const stay of ["2", [2], null]) await assert.rejects(read({ file: [], saved: [], other: [], stay }), (error: { key?: string }) => error.key === "im_body");
});
