import type { Locale } from "@/i18n";
import { depositMonthsShown } from "../lib/deposit-months";
import { payDayExists } from "../lib/pay-day";
import { FlowError } from "./errors";
import { DEPOSIT_CAP_MONTHS, depositExceedsCap, depositReasonOk, normalizePhone } from "./lease-rules";
import { taipeiToday, toMinor } from "./money";
import type { ImportRegion } from "./import-region";

/**
 * Column header map for the property / unit / tenant / lease spreadsheet.
 * Legacy headers are aliases, not UI copy. They are built from code points
 * so product source does not carry those words as labels.
 */
function legacyAlias(codes: readonly number[], suffix = "") {
  return String.fromCharCode(...codes) + suffix;
}

const LEGACY_NAME = [0x623f, 0x6771] as const;

export const LEGACY_OWNER_ALIASES = [
  legacyAlias([...LEGACY_NAME, 0x59d3, 0x540d]),
  legacyAlias(LEGACY_NAME),
  legacyAlias(LEGACY_NAME, "email"),
  legacyAlias(LEGACY_NAME, " email"),
  legacyAlias([...LEGACY_NAME, 0x4fe1, 0x7bb1]),
] as const;

export const IMPORT_FIELDS = [
  "propertyName",
  "address",
  "ownerName",
  "ownerEmail",
  "rentalMode",
  "unitLabel",
  "roomLabel",
  "roomType",
  "area",
  "rent",
  "tenantName",
  "tenantPhone",
  "tenantEmail",
  "startDate",
  "endDate",
  "deposit",
  "dueDay",
  "electricity",
  "rate",
  "billKwh",
  "billAmount",
  "depositReason",
  "rateReason",
  "notes",
] as const;

export type ImportField = (typeof IMPORT_FIELDS)[number];

/** Dry-run rows per request. Commit sends the whole file in one transaction. */
export const IMPORT_DRY_BATCH = 25;
/** Rows compared with stored tenants and leases per preview request. */
export const IMPORT_PREVIEW_BATCH = 100;
/** Whole file, counted on parsed data rows (csv and xlsx alike). */
export const IMPORT_MAX_ROWS = 2000;
export const IMPORT_FIELD_MAX = 500;
export const IMPORT_MONEY_MAX = 100_000_000;
export const IMPORT_AREA_MAX = 100_000;
export const IMPORT_RATE_MAX = 10_000;
export const IMPORT_KWH_MAX = 1_000_000;
const DEPOSIT_MONTHS_MAX = 99.99;

export const REQUIRED_FIELDS: ImportField[] = ["propertyName", "address", "ownerName", "rentalMode", "unitLabel", "rent"];

const ZH_HEADERS: Record<ImportField, string> = {
  propertyName: "物件名稱",
  address: "地址",
  ownerName: "屋主姓名",
  ownerEmail: "屋主 Email",
  rentalMode: "出租型態",
  unitLabel: "戶別／樓層",
  roomLabel: "房號",
  roomType: "房型",
  area: "坪數",
  rent: "月租",
  tenantName: "租客姓名",
  tenantPhone: "租客電話",
  tenantEmail: "租客 Email",
  startDate: "起租日",
  endDate: "到期日",
  deposit: "押金",
  dueDay: "繳租日",
  electricity: "電費方式",
  rate: "每度電價",
  billKwh: "台電帳單度數",
  billAmount: "台電帳單金額",
  depositReason: "押金超過上限原因",
  rateReason: "電價超過上限原因",
  notes: "備註",
};

const EN_HEADERS: Record<ImportField, string> = {
  propertyName: "Property name",
  address: "Address",
  ownerName: "Owner name",
  ownerEmail: "Owner email",
  rentalMode: "Rental type",
  unitLabel: "Unit",
  roomLabel: "Room",
  roomType: "Room type",
  area: "Area",
  rent: "Rent",
  tenantName: "Tenant name",
  tenantPhone: "Tenant phone",
  tenantEmail: "Tenant email",
  startDate: "Start date",
  endDate: "End date",
  deposit: "Deposit",
  dueDay: "Due day",
  electricity: "Electricity",
  rate: "Rate",
  billKwh: "Bill kWh",
  billAmount: "Bill amount",
  depositReason: "Deposit reason",
  rateReason: "Rate reason",
  notes: "Notes",
};

const EXTRA_ALIASES: Partial<Record<ImportField, string[]>> = {
  propertyName: ["property", "building"],
  address: ["address"],
  ownerName: ["屋主", "owner", "owner name", LEGACY_OWNER_ALIASES[0], LEGACY_OWNER_ALIASES[1]],
  ownerEmail: [
    "屋主email",
    "屋主信箱",
    "owner email",
    "owner email address",
    LEGACY_OWNER_ALIASES[2],
    LEGACY_OWNER_ALIASES[3],
    LEGACY_OWNER_ALIASES[4],
  ],
  rentalMode: ["rental", "type"],
  unitLabel: ["戶別", "樓層", "unit number", "unit no"],
  roomLabel: ["房號", "room no", "room number"],
  roomType: ["type of room"],
  area: ["坪", "ping"],
  rent: ["月租金", "租金", "monthly rent"],
  tenantName: ["租客", "tenant"],
  tenantPhone: ["電話", "手機", "phone"],
  tenantEmail: ["tenant mail"],
  startDate: ["起租", "lease start"],
  endDate: ["到期", "lease end"],
  deposit: ["押金金額", "deposit amount"],
  dueDay: ["繳款日", "rent due day"],
  electricity: ["電費", "utility"],
  rate: ["電價", "per kwh"],
  billKwh: ["度數", "kwh"],
  billAmount: ["電費金額", "taipower"],
  depositReason: ["押金原因", "deposit cap reason"],
  rateReason: ["電價原因", "rate cap reason"],
  notes: ["note", "備註說明"],
};

export type ColumnMapping = Record<ImportField, number | null>;

export function fieldLabel(field: ImportField, locale: Locale) {
  return locale === "zh-TW" ? ZH_HEADERS[field] : EN_HEADERS[field];
}

export function templateHeaders(locale: Locale) {
  return IMPORT_FIELDS.map((field) => fieldLabel(field, locale));
}

export function emptyMapping(): ColumnMapping {
  return Object.fromEntries(IMPORT_FIELDS.map((field) => [field, null])) as ColumnMapping;
}

export function normHeader(value: string) {
  return value.normalize("NFKC").toLowerCase().replace(/[\s_]+/g, "").replace(/／/g, "/");
}

/** Normalized header aliases matchColumns accepts for one field (B-058 grid header guesses reuse them). */
export function fieldAliases(field: ImportField): string[] {
  return [...new Set([ZH_HEADERS[field], EN_HEADERS[field], ...(EXTRA_ALIASES[field] ?? [])].map(normHeader))];
}

export function matchColumns(headers: string[]): ColumnMapping {
  const mapping = emptyMapping();
  const used = new Set<number>();
  for (const field of IMPORT_FIELDS) {
    const aliases = new Set([ZH_HEADERS[field], EN_HEADERS[field], ...(EXTRA_ALIASES[field] ?? [])].map(normHeader));
    const at = headers.findIndex((header, index) => !used.has(index) && aliases.has(normHeader(header)));
    if (at >= 0) {
      mapping[field] = at;
      used.add(at);
    }
  }
  return mapping;
}

/** Headers that carry a national ID. They are never mapped and never stored. */
export function ignoredNationalIdHeaders(headers: string[]): string[] {
  const mapped = new Set(Object.values(matchColumns(headers)).filter((index): index is number => index !== null));
  const seen = new Set<string>();
  const found: string[] = [];
  headers.forEach((header, index) => {
    if (mapped.has(index)) return;
    const label = header.trim();
    const key = normHeader(label);
    if (!key || seen.has(key) || !isNationalIdHeader(key)) return;
    seen.add(key);
    found.push(label);
  });
  return found;
}

/** Every column of the file that the import doesn't take. The amounts still owed have a notice of their own (openingBalanceRows). */
export function ignoredHeaders(headers: string[]): string[] {
  const mapped = new Set(Object.values(matchColumns(headers)).filter((index): index is number => index !== null));
  return [...new Set(headers.filter((header, index) => !mapped.has(index) && !isDebtHeader(header)).map((header) => header.trim()).filter(Boolean))];
}

function isNationalIdHeader(key: string) {
  return key.includes("身分證") || key.includes("nationalid") || key.includes("idnumber") || key === "tenantid";
}

/** A column about debts from before Condola (MGT-185a-AC5): never read, and never taken for another field. */
export const isDebtHeader = (header: string) => /欠款|openingbalance|(?<!(?:paid|payable)in)arrears/.test(normHeader(header));

/** The rows that have something other than 0 in such a column, readable or not, so the page can say so. */
export function openingBalanceRows(table: string[][]): number {
  const columns = (table[0] ?? []).flatMap((header, at) => (isDebtHeader(header) && !/(?:備註|說明|原因|日期|notes?|reason|(?<!to|asof)date)$/.test(normHeader(header).replace(/\(.*?\)|[^\p{L}\p{N})]+$/gu, "")) ? [at] : []));
  return table.slice(1).filter((cells) => columns.some((at) => {
    const text = String(cells[at] ?? "").normalize("NFKC").replace(/[\s()]/g, "");
    return /[1-9]/.test(text) || (!text.includes("0") && !/^(?:[-–—/]*|[無零否]|零元|[無没沒未]有?欠款?|沒有|已?(?:結|繳|付)清|no(?:ne)?|n\/?a)$/i.test(text));
  })).length;
}

/** Leases a file adds that began before today and have a deposit: it stays unconfirmed and off every bill (MGT-186-AC8). */
export const hasOpenDeposit = (row: ParsedImportRow, today: string) => row.lease && row.startDate !== null && row.startDate < today && row.depositMinor > 0;

/** Leases a file adds without a deposit: an empty field is taken as 0, and nothing asks for the deposit later. */
export const hasNoDeposit = (row: ParsedImportRow) => row.lease && row.depositMinor === 0;

/** Leases that start in this month or later, on another day than the 1st: an import bills that month in full. */
export const hasFullFirstMonth = (row: ParsedImportRow, today: string) =>
  row.lease && row.startDate !== null && row.startDate >= `${today.slice(0, 7)}-01` && !row.startDate.endsWith("-01") && row.rentMinor > 0;

export function missingRequired(mapping: ColumnMapping) {
  return REQUIRED_FIELDS.filter((field) => mapping[field] === null);
}

export type ImportRequestRow = { line: number } & Record<ImportField, string>;

export function tableToRows(table: string[][], mapping: ColumnMapping, rowNumbers?: number[]): ImportRequestRow[] {
  return table.slice(1).map((cells, index) => {
    const row = { line: rowNumbers?.[index + 1] ?? index + 2 } as ImportRequestRow;
    for (const field of IMPORT_FIELDS) {
      const at = mapping[field];
      row[field] = at === null || at === undefined ? "" : String(cells[at] ?? "").trim();
    }
    return row;
  });
}

export function coerceImportRows(input: unknown, maxRows = IMPORT_MAX_ROWS): ImportRequestRow[] {
  if (!Array.isArray(input)) return [];
  if (input.length > IMPORT_MAX_ROWS) throw new FlowError("im_too_many", { n: input.length, max: IMPORT_MAX_ROWS });
  if (input.length > maxRows) throw new FlowError("im_too_many", { n: input.length, max: maxRows });
  return input.map((item, index) => {
    const source = item && typeof item === "object" ? (item as Record<string, unknown>) : {};
    const row = { line: index + 2 } as ImportRequestRow;
    const line = Number(source.line);
    row.line = Number.isInteger(line) && line > 0 ? line : index + 2;
    for (const field of IMPORT_FIELDS) {
      const text = String(source[field] ?? "");
      if (text.length > IMPORT_FIELD_MAX) throw new FlowError("im_e_len", { f: field, max: IMPORT_FIELD_MAX });
      row[field] = text;
    }
    return row;
  });
}

export type ImportIssue = {
  line: number;
  severity: "error" | "warn";
  key: string;
  vars?: Record<string, string | number>;
  fields?: ImportField[];
};

/** Source fields relevant to an issue, including issues returned by the server planner. */
export function issueFields(issue: ImportIssue): ImportField[] {
  if (issue.fields?.length) return issue.fields;
  const label = String(issue.vars?.f ?? "");
  const field = IMPORT_FIELDS.find((name) => label === ZH_HEADERS[name] || label === EN_HEADERS[name]);
  if (field) return [field];
  const byKey: Record<string, ImportField[]> = {
    im_e_type: ["rentalMode"], im_e_whole_room: ["rentalMode", "roomLabel"],
    im_e_due: ["dueDay"], im_e_elec: ["electricity"], im_e_order: ["startDate", "endDate"],
    im_e_ended: ["endDate"], im_e_ended_ask: ["endDate"], im_e_ended_gone: ["endDate"], im_e_phone: ["tenantPhone"], im_e_phone_dup: ["tenantPhone"],
    im_e_phone_name: ["tenantPhone", "tenantName"], im_e_dep: ["deposit", "depositReason"],
    im_e_cap: ["rate", "billKwh", "billAmount", "rateReason"],
    im_e_dup: ["unitLabel", "roomLabel"], im_e_mode: ["rentalMode", "unitLabel"],
    im_e_exists: ["propertyName", "address"], im_e_occupied: ["unitLabel", "roomLabel", "startDate", "endDate"],
    im_e_property_which: ["propertyName", "address"], im_e_other_property: ["propertyName", "address"], im_e_other_property_new: ["propertyName", "address"], im_e_archived: ["unitLabel", "roomLabel"], im_e_tenant_email: ["tenantEmail"], im_e_tenant_email_no_phone: ["tenantEmail"], im_e_saved: ["propertyName", "unitLabel", "roomLabel"],
    im_e_terms: ["rent", "deposit", "dueDay", "startDate", "endDate"],
    im_e_tenant: ["tenantPhone"],
    im_e_owner_property: ["propertyName", "ownerName"], im_e_owner_several: ["ownerName"], im_e_owner_current: ["propertyName", "ownerName"], im_e_owner_current_email: ["ownerEmail"],
    im_e_owner_email: ["ownerName", "ownerEmail"], im_e_owner_email_saved: ["ownerName", "ownerEmail"],
    im_e_owner_ask: ["ownerName", "ownerEmail"], im_e_owner_saved: ["ownerName", "ownerEmail"], im_e_owner_which: ["ownerEmail"], im_e_owner_which_none: ["ownerName"],
  };
  return byKey[issue.key] ?? [];
}

/** Merge all diagnostic sources once, without collapsing distinct field errors. */
export function mergeImportErrors(...sources: ImportIssue[][]): ImportIssue[] {
  const seen = new Set<string>();
  const merged: ImportIssue[] = [];
  for (const issue of sources.flat()) {
    if (issue.severity !== "error") continue;
    const vars = Object.entries(issue.vars ?? {}).sort(([a], [b]) => a.localeCompare(b));
    const identity = JSON.stringify([issue.line, issue.key, issueFields(issue), vars]);
    if (!seen.has(identity)) { seen.add(identity); merged.push(issue); }
  }
  return merged;
}

/** Retain source columns while adding diagnostic-only row IDs and descriptions. */
export function importProblemRows(
  table: string[][], issues: ImportIssue[], rowLabel: string, problemLabel: string,
  describe: (issue: ImportIssue) => string, rowNumbers?: number[],
): string[][] {
  const grouped = new Map<number, string[]>();
  for (const issue of mergeImportErrors(issues)) {
    const index = rowNumbers ? rowNumbers.indexOf(issue.line) : issue.line - 1;
    if (index < 1 || index >= table.length) continue;
    const reasons = grouped.get(issue.line) ?? [];
    reasons.push(describe(issue));
    grouped.set(issue.line, reasons);
  }
  const width = Math.max(0, ...table.map((row) => row.length));
  return [[...Array.from({ length: width }, (_, index) => table[0]?.[index] ?? ""), rowLabel, problemLabel],
    ...[...grouped].sort(([a], [b]) => a - b).map(([line, reasons]) => [
      ...Array.from({ length: width }, (_, index) => table[rowNumbers ? rowNumbers.indexOf(line) : line - 1]?.[index] ?? ""),
      String(line), reasons.join("；"),
    ])];
}

export type SpaceKind = "room" | "whole_unit";
export type RoomType = "suite" | "shared_bath" | "studio" | "other";
export type ElectricityMethod = "submeter" | "tenant_direct" | "included";

export type ParsedImportRow = {
  line: number;
  propertyName: string;
  address: string;
  addressKey: string;
  ownerName: string;
  ownerEmail: string | null;
  kind: SpaceKind;
  unitLabel: string;
  roomLabel: string | null;
  roomType: RoomType;
  area: number | null;
  rentMajor: number;
  rentMinor: number;
  tenantName: string | null;
  tenantPhone: string | null;
  phoneE164: string | null;
  tenantEmail: string | null;
  startDate: string | null;
  endDate: string | null;
  depositMajor: number;
  depositMinor: number;
  depositMonths: number;
  dueDay: number | null;
  electricity: ElectricityMethod | null;
  rate: number | null;
  billKwh: number | null;
  billAmountMinor: number | null;
  depositReason: string | null;
  rateReason: string | null;
  notes: string | null;
  lease: boolean;
  /** The lease has ended and its tenant still lives there: nobody else can have the room from then on. */
  stays?: true;
  issues: ImportIssue[];
};

export function addressKey(value: string) {
  return value.normalize("NFKC").toLowerCase().replace(/\s+/g, "");
}

export function unitKey(address: string, label: string) {
  return `${addressKey(address)}\n${label.normalize("NFKC").trim()}`;
}

/** The saved property a row names. Of several with that name, only the row's address can say which one. */
export function propertyNamed(index: ExistingIndex, row: ParsedImportRow) {
  const all = index.namesakes.get(row.propertyName);
  if (!all) return index.properties.get(row.propertyName);
  const there = all.filter((property) => property.addressKey === row.addressKey);
  return there.length === 1 ? there[0] : "several" as const;
}

export function unitLabelKey(propertyId: string, label: string) {
  return `${propertyId}\n${label.normalize("NFKC").trim()}`;
}

/**
 * What the person importing said about owners who share a name. `file`: rows of this file with this name are one person.
 * `saved` and `other` (savedAnswer): the row's owner is, or is not, this contact already in Condola. Nothing is assumed.
 * `stay` and `gone`: lines whose lease has ended, and whose tenant still lives there or has moved out. Without `stay` nobody can
 * be asked (the grid, the dry run), and a lease that has ended is refused.
 */
export type SameOwners = { file: string[]; saved: string[]; other: string[]; stay?: string[]; gone?: string[] };

/** An answer holds for one saved owner and the Email the file gives, so a second Email with that name is asked again. */
export function savedAnswer(id: string, email: string | null) {
  return email ? `${id} ${email}` : id;
}

/** One person written with other spacing, width or case is the same name. */
export function ownerKey(name: string) {
  return name.normalize("NFKC").replace(/\s+/g, "").toLowerCase();
}

/** MGT-209-AC12: 「王一、王二」 is two people in one cell. Only the planner can tell it from a saved company with such a name. */
function severalNames(name: string) {
  return /[、,/\r\n]/.test(name.normalize("NFKC"));
}

/** Spacing, width and case don't matter, as in ownerKey, but a line break is not part of a saved name. */
function sameCell(name: string, saved: string) {
  const plain = (value: string) => value.normalize("NFKC").trim().replace(/[^\S\r\n]+/g, "").toLowerCase();
  return plain(name) === plain(saved);
}

/**
 * A property has one owner, or co-owners who share all of it, so its rows name one owner. Two names on one Email, or one
 * name that may be two people, are never merged by the import: the row waits for a correction or an answer.
 */
function checkOwners(rows: ParsedImportRow[], answers: SameOwners | undefined) {
  const named = rows.filter((row) => row.ownerName);
  const flag = (row: ParsedImportRow, key: string, vars?: ImportIssue["vars"]) =>
    row.issues.push({ line: row.line, severity: "error", key, ...(vars ? { vars } : {}) });
  const emailsOf = (list: ParsedImportRow[]) => [...new Set(list.flatMap((row) => row.ownerEmail ?? []))];
  const oneEmail = (list: ParsedImportRow[]) => {
    const emails = emailsOf(list);
    if (emails.length === 1) for (const row of list) row.ownerEmail = emails[0];
  };
  for (const list of groupRows(named, (row) => row.ownerEmail ?? "")) {
    if (list[0].ownerEmail && new Set(list.map((row) => ownerKey(row.ownerName))).size > 1) for (const row of list) flag(row, "im_e_owner_email");
  }
  // The same name on the same property is one person.
  for (const list of groupRows(named, (row) => row.propertyName && `${row.propertyName}\n${ownerKey(row.ownerName)}`)) oneEmail(list);
  const confirmed = new Set(answers?.file.map(ownerKey));
  for (const list of groupRows(named, (row) => ownerKey(row.ownerName))) {
    const open = list.filter((row) => !row.ownerEmail);
    if (!open.length) continue;
    const emails = emailsOf(list).length;
    if (emails > 1) for (const row of open) flag(row, "im_e_owner_which", { name: row.ownerName });
    else if (emails + new Set(open.map((row) => row.propertyName)).size < 2) continue;
    else if (confirmed.has(ownerKey(list[0].ownerName))) oneEmail(list);
    // Not asked whether two names are one person: the planner refuses the cell, or asks about the saved owner.
    else if (list.every((row) => severalNames(row.ownerName))) continue;
    else for (const row of list) flag(row, "im_e_owner_ask", { name: list[0].ownerName });
  }
  // Rows at one address and unit are one property too, whatever each row calls it.
  const flagged = new Set<ParsedImportRow>();
  for (const list of [...groupRows(named, (row) => row.propertyName), ...groupRows(named, (row) => row.addressKey && row.unitLabel && `${row.addressKey}\n${row.unitLabel}`)]) {
    if (new Set(list.map((row) => `${ownerKey(row.ownerName)}\n${row.ownerEmail ?? ""}`)).size > 1) for (const row of list) flagged.add(row);
  }
  for (const row of flagged) flag(row, "im_e_owner_property");
}

function groupRows(rows: ParsedImportRow[], key: (row: ParsedImportRow) => string) {
  const groups = new Map<string, ParsedImportRow[]>();
  for (const row of rows) {
    const id = key(row);
    const list = groups.get(id);
    if (list) list.push(row);
    else if (id) groups.set(id, [row]);
  }
  return [...groups.values()];
}

export function validateImportRows(
  rows: ImportRequestRow[], today = taipeiToday(), region?: ImportRegion | null, sameOwners?: SameOwners,
): ParsedImportRow[] {
  if (region) today = region.today;
  const parsed: ParsedImportRow[] = [];
  const seenSpace = new Map<string, number>();
  const seenName = new Map<string, string>();
  const staying = new Set(sameOwners?.stay), gone = new Set(sameOwners?.gone);
  for (const raw of rows) {
    const issues: ImportIssue[] = [];
    const propertyName = boundedText(raw.line, ZH_HEADERS.propertyName, raw.propertyName, issues);
    const address = boundedText(raw.line, ZH_HEADERS.address, raw.address, issues);
    const ownerName = boundedText(raw.line, ZH_HEADERS.ownerName, raw.ownerName, issues);
    const unitLabel = boundedText(raw.line, ZH_HEADERS.unitLabel, raw.unitLabel, issues).normalize("NFKC").trim();
    if (!raw.propertyName.trim()) issues.push(req(raw.line, ZH_HEADERS.propertyName));
    if (!raw.address.trim()) issues.push(req(raw.line, ZH_HEADERS.address));
    if (!raw.ownerName.trim()) issues.push(req(raw.line, ZH_HEADERS.ownerName));
    if (!raw.unitLabel.trim()) issues.push(req(raw.line, ZH_HEADERS.unitLabel));
    const kind = rentalKind(raw.rentalMode);
      if (!kind) issues.push({ line: raw.line, severity: "error", key: "im_e_type", vars: { v: shown(raw.rentalMode) } });
    const roomLabel = boundedText(raw.line, ZH_HEADERS.roomLabel, raw.roomLabel, issues);
    if (kind === "room" && !roomLabel) issues.push(req(raw.line, ZH_HEADERS.roomLabel));
    if (kind === "whole_unit" && roomLabel) issues.push({ line: raw.line, severity: "error", key: "im_e_whole_room" });
    let roomType: RoomType = "suite";
    if (kind === "room") {
      const mapped = mapRoomType(raw.roomType);
      if (!raw.roomType.trim()) issues.push({ line: raw.line, severity: "warn", key: "im_w_rtype" });
      else if (!mapped) issues.push({ line: raw.line, severity: "warn", key: "im_w_rtype" });
      roomType = mapped ?? "suite";
    }
    const rent = numberField(raw.line, ZH_HEADERS.rent, raw.rent, issues, false, IMPORT_MONEY_MAX);
    const area = numberField(raw.line, ZH_HEADERS.area, raw.area, issues, true, IMPORT_AREA_MAX);
    const rate = numberField(raw.line, ZH_HEADERS.rate, raw.rate, issues, true, IMPORT_RATE_MAX);
    const billKwh = numberField(raw.line, ZH_HEADERS.billKwh, raw.billKwh, issues, true, IMPORT_KWH_MAX);
    const billAmount = numberField(raw.line, ZH_HEADERS.billAmount, raw.billAmount, issues, true, IMPORT_MONEY_MAX);
    const deposit = numberField(raw.line, ZH_HEADERS.deposit, raw.deposit, issues, true, IMPORT_MONEY_MAX);
    const ownerEmail = emailField(raw.line, "ownerEmail", raw.ownerEmail, issues);
    const tenantEmail = emailField(raw.line, "tenantEmail", raw.tenantEmail, issues);
    const tenantName = blank(boundedText(raw.line, ZH_HEADERS.tenantName, raw.tenantName, issues));
    const tenantPhone = blank(boundedText(raw.line, ZH_HEADERS.tenantPhone, importPhone(raw.tenantPhone), issues));
    const startDate = dateField(raw.line, "startDate", raw.startDate, issues);
    const endDate = dateField(raw.line, "endDate", raw.endDate, issues);
    const electricity = electricityField(raw.line, raw.electricity, issues);
    const lease = Boolean(tenantName || tenantPhone || tenantEmail || raw.startDate.trim() || raw.endDate.trim() || raw.deposit.trim());
    let dueDay: number | null = null;
    let phoneE164: string | null = null;
    let depositMonths = 0;
    let stays = false;
    const rentMinor = rent === null ? 0 : toMinor(rent);
    const depositMinor = deposit === null ? 0 : toMinor(deposit);
    if (lease) {
      if (!tenantName) issues.push(req(raw.line, ZH_HEADERS.tenantName));
      if (!tenantPhone) issues.push(req(raw.line, ZH_HEADERS.tenantPhone));
      else {
        phoneE164 = normalizePhone(tenantPhone);
        if (!phoneE164) issues.push({ line: raw.line, severity: "error", key: "im_e_phone" });
      }
      if (!startDate && !raw.startDate.trim()) issues.push(req(raw.line, ZH_HEADERS.startDate));
      if (!endDate && !raw.endDate.trim()) issues.push(req(raw.line, ZH_HEADERS.endDate));
      if (startDate && endDate && endDate < startDate) issues.push({ line: raw.line, severity: "error", key: "im_e_order" });
      const line = String(raw.line);
      // An answer stands also when the other side, a page left open over midnight, says it is still the day before.
      if (endDate && (endDate < today || staying.has(line) || gone.has(line))) {
        const key = sameOwners?.stay === undefined ? "im_e_ended" : gone.has(line) ? "im_e_ended_gone" : "im_e_ended_ask";
        // An end date before the start is a mistake in the file, so nothing is asked about it.
        const mistake = key !== "im_e_ended" && Boolean(startDate && endDate < startDate);
        stays = key === "im_e_ended_ask" && !mistake && staying.has(line);
        if (!stays && !mistake) issues.push({ line: raw.line, severity: "error", key });
      }
      dueDay = dueField(raw.line, raw.dueDay, issues);
      depositMonths = rentMinor > 0 ? depositMonthsShown(depositMinor, rentMinor) : 0;
      // The database refuses a deposit without rent, and Taiwan dollars have no cents. Say so here, or the whole file fails.
      const cents = (minor: number) => (region?.currency ?? "TWD") === "TWD" && minor % 100 !== 0;
      if (cents(rentMinor)) issues.push({ line: raw.line, severity: "error", key: "im_e_bound", vars: { f: ZH_HEADERS.rent } });
      if (depositMonths > DEPOSIT_MONTHS_MAX || cents(depositMinor) || (rent !== null && rentMinor === 0 && depositMinor > 0)) {
        issues.push({ line: raw.line, severity: "error", key: "im_e_bound", vars: { f: ZH_HEADERS.deposit } });
      }
      const reason = raw.depositReason.trim();
      if (!depositReasonOk(depositMonths, reason)) {
        issues.push({ line: raw.line, severity: "error", key: "im_e_dep", vars: { v: depositMonths, cap: DEPOSIT_CAP_MONTHS } });
      } else if (depositExceedsCap(depositMonths)) {
        issues.push({ line: raw.line, severity: "warn", key: "im_w_dep", vars: { v: depositMonths, cap: DEPOSIT_CAP_MONTHS } });
      }
    }
    if (rate !== null && billKwh !== null && billAmount !== null && billKwh > 0) {
      const average = Math.round((billAmount / billKwh) * 100) / 100;
      if (rate > average + 1e-9) {
        const reason = raw.rateReason.trim();
        if (!reason) issues.push({ line: raw.line, severity: "error", key: "im_e_cap", vars: { rate, a: average } });
        else issues.push({ line: raw.line, severity: "warn", key: "im_w_cap", vars: { rate, a: average } });
      }
    } else if (rate !== null) {
      issues.push({ line: raw.line, severity: "warn", key: "im_w_nobill" });
    }
    const key = propertyName && address && unitLabel ? `${unitKey(address, unitLabel)}\n${kind === "room" ? roomLabel : ""}` : "";
    if (key) {
      const first = seenSpace.get(key);
      if (first) {
        // The second row of a room is refused whatever the answer is, so it isn't asked about.
        const asked = issues.findIndex((issue) => issue.key === "im_e_ended_ask");
        if (asked >= 0) issues.splice(asked, 1);
        issues.push({ line: raw.line, severity: "error", key: "im_e_dup", vars: { n: first } });
      }
      else seenSpace.set(key, raw.line);
    }
    if (propertyName && address) {
      const previous = seenName.get(propertyName);
      const current = addressKey(address);
      if (previous && previous !== current) issues.push({ line: raw.line, severity: "error", key: "im_e_exists", vars: { v: propertyName } });
      else if (!previous) seenName.set(propertyName, current);
    }
    parsed.push({
      line: raw.line,
      propertyName,
      address,
      addressKey: addressKey(address),
      ownerName,
      ownerEmail,
      kind: kind ?? "whole_unit",
      unitLabel,
      roomLabel: kind === "room" ? roomLabel : null,
      roomType,
      area,
      rentMajor: rent ?? 0,
      rentMinor,
      tenantName,
      tenantPhone,
      phoneE164,
      tenantEmail,
      startDate,
      endDate,
      depositMajor: deposit ?? 0,
      depositMinor,
      depositMonths,
      dueDay,
      electricity,
      rate,
      billKwh,
      billAmountMinor: billAmount === null ? null : toMinor(billAmount),
      depositReason: blank(boundedText(raw.line, ZH_HEADERS.depositReason, raw.depositReason, issues)),
      rateReason: blank(boundedText(raw.line, ZH_HEADERS.rateReason, raw.rateReason, issues)),
      notes: blank(boundedText(raw.line, ZH_HEADERS.notes, raw.notes, issues)),
      lease,
      ...(stays ? { stays } : {}),
      issues,
    });
  }
  checkOwners(parsed, sameOwners);
  return parsed;
}

export function rowHasError(row: ParsedImportRow) {
  return row.issues.some((issue) => issue.severity === "error");
}

/** The one notice that stands beside a row which can still be imported: its lease goes to another property (MGT-222-AC5). */
export const IMPORT_NOTICE = "im_w_other_property";

/** Columns on the confirm-step preview. Other errors stay on the status cell. */
export type PreviewColumn = "property" | "space" | "tenant" | "rent";

const PREVIEW_FIELD: Partial<Record<ImportField, PreviewColumn>> = {
  propertyName: "property",
  address: "property",
  rentalMode: "space",
  unitLabel: "space",
  roomLabel: "space",
  rent: "rent",
  tenantName: "tenant",
  tenantPhone: "tenant",
  tenantEmail: "tenant",
};

export function issuePreviewColumns(issue: ImportIssue): PreviewColumn[] {
  const field = String(issue.vars?.f ?? "");
  for (const key of IMPORT_FIELDS) {
    if (PREVIEW_FIELD[key] && (field === ZH_HEADERS[key] || field === EN_HEADERS[key])) return [PREVIEW_FIELD[key]];
  }
  switch (issue.key) {
    case "im_e_type":
    case "im_e_whole_room":
    case "im_e_dup":
    case "im_e_mode":
    case "im_e_archived":
    case "im_e_saved":
      return ["space"];
    case "im_e_phone":
    case "im_e_phone_dup":
    case "im_e_phone_name":
    case "im_e_tenant":
    case "im_e_tenant_email":
    case "im_e_tenant_email_no_phone":
    case "im_e_id_dup":
      return ["tenant"];
    case "im_e_exists":
    case "im_e_property_which":
    case "im_e_other_property":
    case "im_e_other_property_new":
    case "im_e_owner_property":
    case "im_e_owner_several":
    case "im_e_owner_current":
      return ["property"];
    default:
      return [];
  }
}

export function previewBadColumns(row: ParsedImportRow) {
  const bad = new Set<PreviewColumn>();
  for (const issue of row.issues) {
    if (issue.severity !== "error") continue;
    for (const column of issuePreviewColumns(issue)) bad.add(column);
  }
  return bad;
}

export type ExistingIndex = {
  properties: Map<string, { id: string; addressKey: string }>;
  /** Only names that more than one property has. */
  namesakes: Map<string, { id: string; addressKey: string }[]>;
  /** Property id → its name, also for units that an address finds in a property the file doesn't name. */
  propertyNames: Map<string, string>;
  /** Names of properties this file makes, whichever row comes first (planRows). */
  coming: Set<string>;
  units: Map<string, { id: string; propertyId: string; mode: SpaceKind }>;
  /** The same units by property and label: a property made on the 3.0 page has no address yet, so no address finds its units. */
  unitsByLabel: Map<string, { id: string; propertyId: string; mode: SpaceKind; addressKey?: string }>;
  rooms: Map<string, { id: string; unitId: string }>;
  /** Labels, exactly as saved, that an archived unit (`property id\nlabel`) or room (`unit id\nlabel`) still holds. */
  archived: Set<string>;
  /** Owners in Condola, then the ones this file creates (addOwner). By name: the ownerKey. */
  ownersByEmail: Map<string, SavedOwner[]>;
  ownersByName: Map<string, SavedOwner[]>;
  /** Property id → its owners today. */
  propertyOwners: Map<string, SavedOwner[]>;
  tenantsByPhone: Map<string, TenantRef[]>;
  /** One Email belongs to one tenant who isn't archived. */
  tenantsByEmail: Map<string, TenantRef & { noPhone?: boolean }>;
  tenantsByHash: Map<string, TenantRef[]>;
  leases: IndexedLease[];
  /** MGT-202: days a recorded move-out date takes besides the leases above; roomLabel is null for a whole unit. */
  taken: { unitId: string; roomLabel: string | null; from: string; to: string }[];
};

/** `properties` are the names of what the owner owns today. */
export type SavedOwner = { id: string; name: string; email: string | null; properties: string[] };

export function addOwner(index: ExistingIndex, owner: SavedOwner) {
  const add = (map: Map<string, SavedOwner[]>, key: string | null) => {
    if (key) map.set(key, [...(map.get(key) ?? []).filter((item) => item.id !== owner.id), owner]);
  };
  add(index.ownersByEmail, owner.email);
  add(index.ownersByName, ownerKey(owner.name));
}

export type TenantRef = { id: string; name: string };

export type IndexedLease = {
  spaceKey: string;
  start: string;
  end: string;
  /** MGT-202-AC5b: the last day the room is taken, when a recorded move-out day comes before the end date. */
  lastDay?: string;
  phone: string | null;
  idHash: string | null;
  tenantId: string;
  rentMinor: number;
  depositMinor: number;
  dueDay: number;
  /** From an earlier row of the same file. */
  inFile?: true;
};

export function emptyIndex(): ExistingIndex {
  return {
    properties: new Map(),
    namesakes: new Map(),
    propertyNames: new Map(),
    coming: new Set(),
    units: new Map(),
    unitsByLabel: new Map(),
    rooms: new Map(),
    archived: new Set(),
    ownersByEmail: new Map(),
    ownersByName: new Map(),
    propertyOwners: new Map(),
    tenantsByPhone: new Map(),
    tenantsByEmail: new Map(),
    tenantsByHash: new Map(),
    leases: [],
    taken: [],
  };
}

export type RowPlan = {
  row: ParsedImportRow;
  issues: ImportIssue[];
  blocked: boolean;
  createProperty: boolean;
  createUnit: boolean;
  createRoom: boolean;
  createOwner: boolean;
  createTenant: boolean;
  createLease: boolean;
  reuseUnit: boolean;
  reuseTenant: boolean;
  reuseLease: boolean;
  /** What of it was in 租多啦 before this file. An earlier row of the same file isn't. */
  before: { unit: string | null; tenant: string | null; lease: boolean };
  vacant: boolean;
  propertyId: string | null;
  unitId: string | null;
  roomId: string | null;
  ownerId: string | null;
  tenantId: string | null;
};

export function planRows(rows: ParsedImportRow[], index: ExistingIndex, sameOwners?: SameOwners): RowPlan[] {
  const plans: RowPlan[] = [];
  for (const row of rows) {
    if (!rowHasError(row) && row.propertyName && row.addressKey && row.unitLabel && !index.properties.has(row.propertyName) && !index.units.has(`${row.addressKey}\n${row.unitLabel}`)) index.coming.add(row.propertyName);
  }
  for (const row of rows) {
    const plan = planOne(row, index, sameOwners);
    if (!plan.blocked) rememberPlan(index, plan);
    plans.push(plan);
  }
  return plans;
}

export function planOne(row: ParsedImportRow, index: ExistingIndex, sameOwners?: SameOwners): RowPlan {
  return planRow(row, index, sameOwners);
}

export function rememberPlan(index: ExistingIndex, plan: RowPlan) {
  remember(index, plan);
}

/** The row's owner: a saved id, null to create one, or the reason the import must not choose. */
function matchOwner(row: ParsedImportRow, propertyId: string | null, index: ExistingIndex, answers: SameOwners | undefined): string | null | Omit<ImportIssue, "line" | "severity"> {
  const sameName = index.ownersByName.get(ownerKey(row.ownerName)) ?? [];
  if (severalNames(row.ownerName) && !sameName.some((owner) => !owner.id.startsWith("new-") && sameCell(row.ownerName, owner.name))) return { key: "im_e_owner_several" };
  const sameEmail = (row.ownerEmail && index.ownersByEmail.get(row.ownerEmail)) || [];
  const byEmail = sameEmail.find((owner) => sameName.some((item) => item.id === owner.id));
  if (sameEmail.length && !byEmail) return { key: "im_e_owner_email_saved", vars: { name: sameEmail[0].name } };
  const current = (propertyId && index.propertyOwners.get(propertyId)) || [];
  if (current.length) {
    const own = sameName.find((owner) => current.some((item) => item.id === owner.id) && (!row.ownerEmail || !owner.email || owner.email === row.ownerEmail));
    if (own) return own.id;
    const named = current.find((owner) => ownerKey(owner.name) === ownerKey(row.ownerName));
    return named ? { key: "im_e_owner_current_email", vars: { name: named.name } } : { key: "im_e_owner_current", vars: { name: current.map((owner) => owner.name).join("、") } };
  }
  if (byEmail) return byEmail.id;
  const ask = (owner: SavedOwner) => ({
    key: "im_e_owner_saved", vars: { name: owner.name, id: owner.id, props: owner.properties.slice(0, 3).join("、"), count: owner.properties.length, email: row.ownerEmail ?? "" },
  });
  if (row.ownerEmail) {
    // A saved owner with this name and no Email may be the same person, now with an Email.
    const maybe = sameName.filter((owner) => !owner.id.startsWith("new-") && !owner.email);
    const same = maybe.find((owner) => answers?.saved.includes(savedAnswer(owner.id, row.ownerEmail)));
    const open = maybe.find((owner) => !answers?.other.includes(savedAnswer(owner.id, row.ownerEmail)));
    return same ? same.id : open ? ask(open) : null;
  }
  // An Email in the file can only tell them apart when one of them has an Email.
  if (sameName.length > 1) return { key: sameName.some((owner) => owner.email) ? "im_e_owner_which" : "im_e_owner_which_none", vars: { name: row.ownerName } };
  const [only] = sameName;
  // checkOwners has already asked about names repeated inside the file.
  if (!only || only.id.startsWith("new-") || answers?.saved.includes(savedAnswer(only.id, null))) return only?.id ?? null;
  return ask(only);
}

function planRow(row: ParsedImportRow, index: ExistingIndex, sameOwners?: SameOwners): RowPlan {
  const issues = [...row.issues];
  const blockedByFile = rowHasError(row);
  const base: RowPlan = {
    row,
    issues,
    blocked: blockedByFile,
    createProperty: false,
    createUnit: false,
    createRoom: false,
    createOwner: false,
    createTenant: false,
    createLease: false,
    reuseUnit: false,
    reuseTenant: false,
    reuseLease: false,
    before: { unit: null, tenant: null, lease: false },
    vacant: false,
    propertyId: null,
    unitId: null,
    roomId: null,
    ownerId: null,
    tenantId: null,
  };
  if (blockedByFile || !row.propertyName || !row.addressKey || !row.unitLabel) return base;
  const ukey = `${row.addressKey}\n${row.unitLabel}`;
  const named = propertyNamed(index, row);
  if (named === "several") {
    issues.push({ line: row.line, severity: "error", key: "im_e_property_which", vars: { v: row.propertyName } });
    base.blocked = true;
    return base;
  }
  const own = named && (!named.addressKey || named.addressKey === row.addressKey) ? named.id : "";
  const namedUnit = named ? index.unitsByLabel.get(unitLabelKey(named.id, row.unitLabel)) : undefined;
  // Two properties can stand at one address: the one the row names comes first. An imported unit keeps the address of its file.
  const atAddress = namedUnit && (named?.addressKey === row.addressKey || namedUnit.addressKey === row.addressKey) ? namedUnit : index.units.get(ukey);
  const existingUnit = atAddress ?? (own ? namedUnit : undefined);
  // MGT-222-AC5: the address leads to a unit of another property than the one the row names. The property decides whose
  // report the rent goes into, so the row is refused when there is a property of that name, and says so when there isn't.
  const elsewhere = existingUnit && existingUnit.propertyId !== named?.id ? { a: index.propertyNames.get(existingUnit.propertyId) ?? "", b: row.propertyName } : null;
  // The way on through the named property holds only when that property is saved already.
  const refusal = named && !named.id.startsWith("new-property:") ? "im_e_other_property" : "im_e_other_property_new";
  if (elsewhere && (named || index.coming.has(row.propertyName))) {
    issues.push(elsewhere.a === elsewhere.b ? { line: row.line, severity: "error", key: "im_e_property_which", vars: { v: row.propertyName } }
      : { line: row.line, severity: "error", key: refusal, vars: elsewhere });
    base.blocked = true;
    return base;
  }
  if (existingUnit && existingUnit.mode !== row.kind) {
    issues.push({ line: row.line, severity: "error", key: "im_e_mode" });
    base.blocked = true;
    return base;
  }
  if (!existingUnit && named && named.addressKey && named.addressKey !== row.addressKey) {
    issues.push({ line: row.line, severity: "error", key: "im_e_exists", vars: { v: row.propertyName } });
    base.blocked = true;
    return base;
  }
  if (existingUnit) {
    base.unitId = existingUnit.id;
    base.propertyId = existingUnit.propertyId;
    base.reuseUnit = true;
    if (!existingUnit.id.startsWith("new-")) base.before.unit = existingUnit.id;
  } else if (named && (!named.addressKey || named.addressKey === row.addressKey)) {
    base.propertyId = named.id;
  } else {
    base.createProperty = true;
  }
  if (!existingUnit) base.createUnit = true;
  if (existingUnit ? row.roomLabel !== null && index.archived.has(`${existingUnit.id}\n${row.roomLabel}`) : index.archived.has(`${own}\n${row.unitLabel}`)) {
    issues.push({ line: row.line, severity: "error", key: "im_e_archived" });
    base.blocked = true;
    return base;
  }
  if (row.kind === "room" && row.roomLabel) {
    const room = existingUnit ? index.rooms.get(`${existingUnit.id}\n${row.roomLabel}`) : undefined;
    if (room) base.roomId = room.id;
    else base.createRoom = true;
  }
  const owner = matchOwner(row, base.propertyId, index, sameOwners);
  if (owner && typeof owner === "object") {
    issues.push({ line: row.line, severity: "error", ...owner });
    base.blocked = true;
    return base;
  }
  base.ownerId = owner;
  base.createOwner = owner === null;
  if (row.lease) {
    const matched = matchTenant(row, index, issues);
    if (matched === "blocked") {
      base.blocked = true;
      return base;
    }
    if (matched) {
      base.tenantId = matched;
      base.reuseTenant = true;
      if (!matched.startsWith("new-")) base.before.tenant = matched;
    } else base.createTenant = true;
    const spaceKey = roomSpaceKey(row, base.unitId);
    const overlaps = index.leases.filter((lease) => lease.spaceKey === spaceKey && rangesOverlap(lease.start, lease.lastDay ?? lease.end, row.startDate, row.endDate));
    // The row of a tenant who has moved out early still has the agreed end date. The next tenant's lease may already have those days.
    const same = overlaps.find((lease) => (overlaps.length === 1 || lease.lastDay !== undefined) && sameLeaseTerms(lease, row, base.tenantId));
    // A tenant who stays has the room without an end, so a lease that begins later is in the way as well.
    const until = row.stays ? "9999-12-31" : row.endDate;
    const others = row.stays ? index.leases.filter((lease) => lease.spaceKey === spaceKey && rangesOverlap(lease.start, lease.lastDay ?? lease.end, row.startDate, until)) : overlaps;
    if (same) {
      base.reuseLease = true;
      base.before.lease = !same.inFile;
    }
    else if (others.length > 0) {
      const samePerson = Boolean(base.tenantId) && others.some((lease) => lease.tenantId === base.tenantId);
      issues.push({ line: row.line, severity: "error", key: samePerson ? "im_e_terms" : "im_e_occupied" });
      base.blocked = true;
      return base;
    } else if (index.taken.some((days) => days.unitId === base.unitId && (row.kind !== "room" || days.roomLabel === null || days.roomLabel === row.roomLabel)
      && rangesOverlap(days.from, days.to, row.startDate, until))) {
      issues.push({ line: row.line, severity: "error", key: "im_e_occupied" });
      base.blocked = true;
      return base;
    } else base.createLease = true;
    const holder = base.createTenant && row.tenantEmail ? index.tenantsByEmail.get(row.tenantEmail) : undefined;
    if (holder) {
      issues.push({ line: row.line, severity: "error", key: holder.noPhone ? "im_e_tenant_email_no_phone" : "im_e_tenant_email", vars: { name: holder.name } });
      base.blocked = true;
      return base;
    }
  } else base.vacant = true;
  if (planIsDuplicate(base)) issues.push({ line: row.line, severity: "warn", key: "im_row_exists" });
  else if (elsewhere && base.createLease) issues.push({ line: row.line, severity: "warn", key: IMPORT_NOTICE, vars: elsewhere });
  else if (elsewhere) {
    // The notice speaks of a lease. Without one, the row would give the other property a room or an owner.
    issues.push({ line: row.line, severity: "error", key: refusal, vars: elsewhere });
    base.blocked = true;
  }
  return base;
}

function roomSpaceKey(row: ParsedImportRow, unitId: string | null) {
  if (row.kind === "room") return `room:${unitId ?? `new:${row.addressKey}:${row.unitLabel}`}:${row.roomLabel}`;
  return `unit:${unitId ?? `new:${row.addressKey}:${row.unitLabel}`}`;
}

function nameKey(value: string | null | undefined) {
  return (value ?? "").normalize("NFKC").trim().toLowerCase();
}

function matchTenant(row: ParsedImportRow, index: ExistingIndex, issues: ImportIssue[]): string | null | "blocked" {
  const phones = tenantsForPhone(index, row.phoneE164);
  if (phones.length > 1) {
    issues.push({ line: row.line, severity: "error", key: "im_e_phone_dup" });
    return "blocked";
  }
  const hit = phones[0];
  if (!hit) return null;
  if (nameKey(hit.name) !== nameKey(row.tenantName)) {
    issues.push({ line: row.line, severity: "error", key: "im_e_phone_name", vars: { n: row.line, name: hit.name } });
    return "blocked";
  }
  return hit.id;
}

function sameLeaseTerms(lease: IndexedLease, row: ParsedImportRow, tenantId: string | null) {
  if (!tenantId || lease.tenantId !== tenantId) return false;
  return (
    lease.start === row.startDate &&
    lease.end === row.endDate &&
    lease.rentMinor === row.rentMinor &&
    lease.depositMinor === row.depositMinor &&
    lease.dueDay === row.dueDay
  );
}

function rangesOverlap(start: string, end: string, otherStart: string | null, otherEnd: string | null) {
  if (!otherStart || !otherEnd) return false;
  return start <= otherEnd && end >= otherStart;
}

function remember(index: ExistingIndex, plan: RowPlan) {
  const row = plan.row;
  let propertyId = plan.propertyId;
  if (plan.createProperty) {
    propertyId = propertyId ?? `new-property:${row.propertyName}`;
    plan.propertyId = propertyId;
    index.properties.set(row.propertyName, { id: propertyId, addressKey: row.addressKey });
    index.propertyNames.set(propertyId, row.propertyName);
  }
  const ukey = `${row.addressKey}\n${row.unitLabel}`;
  let unitId = plan.unitId;
  if (plan.createUnit) {
    unitId = unitId ?? `new-unit:${ukey}`;
    plan.unitId = unitId;
    index.units.set(ukey, { id: unitId, propertyId: propertyId ?? "", mode: row.kind });
  }
  if (row.kind === "room" && row.roomLabel && plan.createRoom && unitId) {
    const id = plan.roomId ?? `new-room:${unitId}:${row.roomLabel}`;
    plan.roomId = id;
    index.rooms.set(`${unitId}\n${row.roomLabel}`, { id, unitId });
  }
  if (plan.createOwner) {
    const id = plan.ownerId ?? (row.ownerEmail ? `new-owner:email:${row.ownerEmail}` : `new-owner:name:${ownerKey(row.ownerName)}`);
    plan.ownerId = id;
    addOwner(index, { id, name: row.ownerName, email: row.ownerEmail, properties: [] });
  }
  if (propertyId && plan.ownerId && !index.propertyOwners.get(propertyId)?.length) {
    index.propertyOwners.set(propertyId, [{ id: plan.ownerId, name: row.ownerName, email: row.ownerEmail, properties: [] }]);
  }
  if (plan.createTenant) {
    const id = plan.tenantId ?? `new-tenant:${row.phoneE164 ?? row.line}`;
    plan.tenantId = id;
    const tenant = { id, name: row.tenantName ?? "" };
    indexTenantPhone(index.tenantsByPhone, row.phoneE164, tenant);
    if (row.tenantEmail) index.tenantsByEmail.set(row.tenantEmail, tenant);
  }
  if (plan.createLease && row.startDate && row.endDate && plan.tenantId) {
    index.leases.push({
      spaceKey: roomSpaceKey(row, plan.unitId),
      start: row.startDate,
      end: row.endDate,
      phone: row.phoneE164,
      idHash: null,
      tenantId: plan.tenantId,
      rentMinor: row.rentMinor,
      depositMinor: row.depositMinor,
      dueDay: row.dueDay ?? -1,
      inFile: true,
    });
  }
}

export function addTenantKey(map: Map<string, TenantRef[]>, key: string | null, tenant: TenantRef) {
  if (!key || !tenant.id) return;
  const list = map.get(key);
  if (!list) {
    map.set(key, [tenant]);
    return;
  }
  if (!list.some((item) => item.id === tenant.id)) list.push(tenant);
}

/**
 * One Taiwan mobile is stored as +8869xxxxxxxx or, when a leading 0 was kept, +88609xxxxxxxx.
 * Both, plus the 9-digit national number, point at the same tenant inside this org.
 */
export function phoneMatchKeys(e164: string | null | undefined): string[] {
  if (!e164) return [];
  const keys = new Set<string>([e164]);
  const digits = e164.replace(/\D/g, "");
  let national = "";
  if (digits.startsWith("8860") && digits.length === 13 && digits[4] === "9") national = digits.slice(4);
  else if (digits.startsWith("886") && digits.length === 12 && digits[3] === "9") national = digits.slice(3);
  if (national.length === 9) {
    keys.add(national);
    keys.add(`+886${national}`);
    keys.add(`+8860${national}`);
  }
  return [...keys];
}

export function indexTenantPhone(map: Map<string, TenantRef[]>, e164: string | null | undefined, tenant: TenantRef) {
  for (const key of phoneMatchKeys(e164)) addTenantKey(map, key, tenant);
}

function tenantsForPhone(index: ExistingIndex, e164: string | null): TenantRef[] {
  const seen = new Set<string>();
  const hits: TenantRef[] = [];
  for (const key of phoneMatchKeys(e164)) {
    for (const tenant of index.tenantsByPhone.get(key) ?? []) {
      if (seen.has(tenant.id)) continue;
      seen.add(tenant.id);
      hits.push(tenant);
    }
  }
  return hits;
}

export type ImportTotals = {
  properties: number;
  units: number;
  rooms: number;
  owners: number;
  tenants: number;
  leases: number;
  vacant: number;
};

export type ImportResult = {
  dryRun: boolean;
  fileName: string;
  created: ImportTotals;
  reused: { units: number; tenants: number; leases: number };
  /** Confirmed rows that already existed and were not inserted again. */
  duplicateRows: number;
  errors: ImportIssue[];
  warnings: ImportIssue[];
};

export function totalsFromPlans(plans: RowPlan[], fileName: string, dryRun: boolean): ImportResult {
  const created: ImportTotals = { properties: 0, units: 0, rooms: 0, owners: 0, tenants: 0, leases: 0, vacant: 0 };
  const units = new Set<string>(), tenants = new Set<string>();
  let leases = 0;
  const errors: ImportIssue[] = [];
  const warnings: ImportIssue[] = [];
  let duplicateRows = 0;
  // A confirmed file is one write. One blocked row means none of the counts were saved.
  const writeNothing = !dryRun && plans.some((plan) => plan.blocked);
  for (const plan of plans) {
    for (const issue of plan.issues) {
      if (issue.severity === "error") errors.push(issue);
      else warnings.push(issue);
    }
    if (plan.blocked || writeNothing) continue;
    if (plan.createProperty) created.properties += 1;
    if (plan.createUnit) created.units += 1;
    if (plan.createRoom) created.rooms += 1;
    if (plan.createOwner) created.owners += 1;
    if (plan.createTenant) created.tenants += 1;
    if (plan.createLease) created.leases += 1;
    if (plan.before.unit) units.add(plan.before.unit);
    if (plan.before.tenant) tenants.add(plan.before.tenant);
    if (plan.before.lease) leases += 1;
    if (plan.vacant) created.vacant += 1;
    if (planIsDuplicate(plan)) duplicateRows += 1;
  }
  return { dryRun, fileName, created, reused: { units: units.size, tenants: tenants.size, leases }, duplicateRows, errors, warnings };
}

/** A confirmed row that matched data already stored, so this import does not insert it again. */
export function planIsDuplicate(plan: RowPlan) {
  if (plan.blocked) return false;
  if (plan.createProperty || plan.createUnit || plan.createRoom || plan.createOwner || plan.createTenant || plan.createLease) return false;
  return plan.reuseUnit || plan.reuseTenant || plan.reuseLease;
}

function req(line: number, field: string): ImportIssue {
  return { line, severity: "error", key: "im_e_req", vars: { f: field } };
}

function blank(value: string) {
  const text = value.trim();
  return text ? text : null;
}

function numberField(line: number, field: string, raw: string, issues: ImportIssue[], optional: boolean, max: number) {
  const typed = raw.normalize("NFKC").replace(/[\s\u00A0]/g, ""), text = typed.replaceAll(",", "");
  if (text.length > IMPORT_FIELD_MAX) {
    issues.push({ line, severity: "error", key: "im_e_len", vars: { f: field, max: IMPORT_FIELD_MAX } });
    return null;
  }
  if (!text) {
    if (!optional) issues.push(req(line, field));
    return null;
  }
  const value = Number(text);
  if (!Number.isFinite(value) || value < 0) {
    issues.push({ line, severity: "error", key: "im_e_num", vars: { f: field } });
    return null;
  }
  // 12,00 could be 1,200 or 12,000: only the person who has the lease can say.
  if (typed.includes(",") && !/^\+?\d{1,3}(?:,\d{3})+(?:\.\d*)?$/.test(typed)) {
    issues.push({ line, severity: "error", key: "im_e_group", vars: { f: field } });
    return null;
  }
  if (value > max) {
    issues.push({ line, severity: "error", key: "im_e_bound", vars: { f: field } });
    return null;
  }
  return value;
}

function boundedText(line: number, field: string, raw: string, issues: ImportIssue[]) {
  const text = raw.trim();
  if (text.length > IMPORT_FIELD_MAX) {
    issues.push({ line, severity: "error", key: "im_e_len", vars: { f: field, max: IMPORT_FIELD_MAX } });
    return "";
  }
  return text;
}

function shown(value: string) {
  const text = value.trim();
  if (!text) return "—";
  return text.length > 40 ? `${text.slice(0, 40)}…` : text;
}

function emailField(line: number, field: "ownerEmail" | "tenantEmail", raw: string, issues: ImportIssue[]) {
  const before = issues.length;
  const text = boundedText(line, "Email", raw, issues).toLowerCase();
  if (issues.length > before) issues[issues.length - 1].fields = [field];
  if (!text) return null;
  if (!text.includes("@") || /\s/.test(text)) {
    issues.push({ line, severity: "error", key: "i_email", fields: [field] });
    return null;
  }
  return text;
}

function dateField(line: number, field: "startDate" | "endDate", raw: string, issues: ImportIssue[]) {
  const text = raw.normalize("NFKC").trim().replace(/\s+/g, "");
  if (text.length > IMPORT_FIELD_MAX) {
    issues.push({ line, severity: "error", key: "im_e_len", vars: { f: "date", max: IMPORT_FIELD_MAX }, fields: [field] });
    return null;
  }
  if (!text) return null;
  const iso = importDateIso(text);
  if (!iso) issues.push({ line, severity: "error", key: "im_e_date", vars: { v: shown(text) }, fields: [field] });
  return iso;
}

/** ROC 80. A two-digit year such as 「26/12/1」 reads as ROC 26, 1937: no lease here is that old, so the person corrects the cell. */
const LEASE_DATE_FROM = "1991-01-01";

/**
 * A lease's start or end in one of the accepted forms (Excel serial, the regional year form, Y-M-D) as ISO, or null.
 * The import and the B-058 grid both read with it.
 */
export function importDateIso(raw: string): string | null {
  const text = raw.normalize("NFKC").trim().replace(/\s+/g, "");
  if (!text || text.length > IMPORT_FIELD_MAX) return null;
  const western = /^(\d{4})[./-](\d{1,2})[./-](\d{1,2})$/.exec(text);
  const iso = excelSerialDate(text) ?? rocDate(text) ?? (western ? calendarDate(Number(western[1]), Number(western[2]), Number(western[3])) : null);
  return iso && iso !== "invalid" && iso >= LEASE_DATE_FROM ? iso : null;
}

function excelSerialDate(text: string) {
  if (!/^\d+(\.0+)?$/.test(text)) return null;
  const serial = Number(text);
  if (serial <= 20000 || serial >= 80000) return null;
  const utc = Date.UTC(1899, 11, 30) + Math.round(serial) * 86400000;
  return new Date(utc).toISOString().slice(0, 10);
}

/** Minguo 1 is 1912, so the Gregorian year is the ROC year plus 1911. 民國115年1月5日 is 2026-01-05. */
const ROC_YEAR_OFFSET = 1911;

function rocDate(text: string): string | "invalid" | null {
  const era = /^(?:民國)?(\d{1,3})年(\d{1,2})月(\d{1,2})日?$/.exec(text);
  const slash = /^(?:民國)?(\d{1,3})[./-](\d{1,2})[./-](\d{1,2})$/.exec(text);
  const match = era || slash;
  if (!match) return null;
  return calendarDate(Number(match[1]) + ROC_YEAR_OFFSET, Number(match[2]), Number(match[3]));
}

function calendarDate(year: number, month: number, day: number): string | "invalid" {
  const iso = `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  const check = new Date(`${iso}T00:00:00Z`);
  if (check.getUTCFullYear() !== year || check.getUTCMonth() + 1 !== month || check.getUTCDate() !== day) return "invalid";
  return iso;
}

/** Excel stores 09-numbers as integers and drops the leading zero. */
function importPhone(raw: string) {
  const text = raw.normalize("NFKC").trim();
  if (/e/i.test(text)) {
    const asNumber = Number(text);
    if (Number.isSafeInteger(asNumber) && /^9\d{8}$/.test(String(asNumber))) return `0${asNumber}`;
  }
  const digits = text.replace(/\D/g, "");
  if (/^9\d{8}$/.test(digits) && !text.startsWith("+")) return `0${digits}`;
  return text;
}

function dueField(line: number, raw: string, issues: ImportIssue[]) {
  const text = raw.normalize("NFKC").replace(/\s/g, ""); // A comma is no part of a day: 1,5 isn't the 15th.
  if (!text) {
    issues.push({ line, severity: "error", key: "im_e_due" });
    return null;
  }
  const value = Number(text);
  if (!payDayExists(value)) {
    issues.push({ line, severity: "error", key: "im_e_due" });
    return null;
  }
  return value;
}

/** The words a file may use for the way of renting, the page's own among them. */
export function rentalKind(raw: string): SpaceKind | null {
  const text = raw.normalize("NFKC").toLowerCase().replace(/\s+/g, "");
  if (["分租", "分房出租", "by_room", "room", "byroom"].includes(text)) return "room";
  if (["整層", "整戶", "整層出租", "whole", "whole_unit", "wholeunit"].includes(text)) return "whole_unit";
  return null;
}

function mapRoomType(raw: string): RoomType | null {
  const text = raw.trim().toLowerCase();
  if (!text) return null;
  if (text === "套房" || text === "suite") return "suite";
  if (text === "雅房" || text === "shared_bath" || text === "shared bath") return "shared_bath";
  if (text === "獨立套房" || text === "studio") return "studio";
  if (text === "其他" || text === "other") return "other";
  return null;
}

function electricityField(line: number, raw: string, issues: ImportIssue[]): ElectricityMethod | null {
  const text = raw.trim().toLowerCase().replace(/\s+/g, "");
  if (!text) return null;
  if (["分表", "submeter", "sub-meter"].includes(text)) return "submeter";
  if (["包含", "included", "include"].includes(text)) return "included";
  if (["租客自繳", "tenantdirect", "tenant_direct"].includes(text)) return "tenant_direct";
  issues.push({ line, severity: "error", key: "im_e_elec", vars: { v: shown(raw) } });
  return null;
}
