export const IMPORT_DEPOSITS_PATH = "/m/leases/deposits";
export const IMPORT_DEPOSITS_API = "/api/import-deposit-list";
export const DEPOSIT_GROUP_SIZE = 5;

export type Keeper = "company" | "owner";
export type DepositBlock = "noKeeper" | "onBill" | "earlierLease" | "amountLimit" | "partRecorded";
export type DepositRow = {
  leaseId: string;
  propertyId: string;
  place: string;
  tenant: string | null;
  start: string;
  currency: string;
  amountMinor: string;
  paidMinor: string;
  keeper: Keeper | null;
  block: DepositBlock | null;
};
export type DepositEntry = {
  leaseId: string;
  requestId: string;
  receivedOn: string;
  /** The date is the lease's start date as the page showed it. */ fromStart: boolean;
  amountMinor: string;
  keeper: Keeper;
};
export const depositOutcomes = [
  "saved", "alreadyRecorded", "changed", "startChanged", "onBill", "noKeeper", "earlierLease", "invalidDate", "notAllowed", "unavailable",
] as const;
export type DepositOutcome = typeof depositOutcomes[number];
export type DepositResult = { leaseId: string; status: DepositOutcome };

export const depositAnswerUnknown = (status: DepositOutcome | "unknown" | "unsent") =>
  status === "unknown" || status === "unavailable";

export function depositDateAllowed(value: string, today: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith("0") || value > today) return false;
  const date = new Date(value + "T00:00:00.000Z");
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

export function chosenDepositDate(start: string, today: string, mode: "" | "start" | "one", common: string) {
  if (mode === "start") return depositDateAllowed(start, today) ? start : "";
  return mode === "one" ? common : "";
}

export function depositBlock(keeper: Keeper | null, onBill: boolean, earlier: boolean): DepositBlock | null {
  if (!keeper) return "noKeeper";
  if (onBill) return "onBill";
  return earlier ? "earlierLease" : null;
}

export const depositLeaseHref = (id: string) => `/m/leases/${id}?tab=deposit`;
export const depositBlockHref = (row: DepositRow) => row.block === "noKeeper"
  ? `/m/properties/${row.propertyId}/financial` : depositLeaseHref(row.leaseId);

export function depositSummary(rows: readonly DepositRow[]) {
  const totals = new Map<string, bigint>();
  let company = 0, owner = 0;
  for (const row of rows) {
    totals.set(row.currency, (totals.get(row.currency) ?? BigInt(0)) + BigInt(row.amountMinor));
    if (row.keeper === "company") company++;
    if (row.keeper === "owner") owner++;
  }
  return { count: rows.length, totals, company, owner };
}

export function depositGroups<T>(entries: readonly T[]) {
  const groups: T[][] = [];
  for (let offset = 0; offset < entries.length; offset += DEPOSIT_GROUP_SIZE) {
    groups.push(entries.slice(offset, offset + DEPOSIT_GROUP_SIZE));
  }
  return groups;
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const depositAmountAllowed = (value: unknown): value is string =>
  typeof value === "string" && /^[1-9][0-9]{0,15}$/.test(value) && BigInt(value) <= BigInt("1000000000000000");

export function parseDepositGroup(input: unknown): DepositEntry[] | null {
  if (!Array.isArray(input) || input.length === 0 || input.length > DEPOSIT_GROUP_SIZE) return null;
  const entries: DepositEntry[] = [];
  for (const item of input) {
    if (!item || typeof item !== "object" || Object.keys(item).length !== 6) return null;
    const { leaseId, requestId, receivedOn, fromStart, amountMinor, keeper } = item;
    if (typeof leaseId !== "string" || !uuid.test(leaseId) || typeof requestId !== "string" || !uuid.test(requestId) ||
        typeof receivedOn !== "string" || receivedOn.length > 10 || typeof fromStart !== "boolean" || !depositAmountAllowed(amountMinor) ||
        (keeper !== "owner" && keeper !== "company")) return null;
    entries.push({ leaseId: leaseId.toLowerCase(), requestId: requestId.toLowerCase(), receivedOn, fromStart, amountMinor, keeper });
  }
  if (new Set(entries.map(row => row.leaseId)).size !== entries.length ||
      new Set(entries.map(row => row.requestId)).size !== entries.length) return null;
  return entries;
}

export type DepositIds = Record<string, { date: string; id: string }>;
export const depositStorageKey = (orgId: string) => `import-deposit-list:${orgId}`;

export function readDepositIds(raw: string | null): DepositIds {
  try {
    const value: unknown = JSON.parse(raw ?? "{}");
    if (!value || typeof value !== "object") return {};
    return Object.fromEntries(Object.entries(value).filter(([key, entry]) => uuid.test(key) &&
      typeof entry?.id === "string" && uuid.test(entry.id) &&
      typeof entry?.date === "string" && depositDateAllowed(entry.date, "9999-12-31")));
  } catch {
    return {};
  }
}

export function depositRequestId(ids: DepositIds, leaseId: string, date: string, create: () => string) {
  const prior = ids[leaseId];
  if (prior?.date === date) return prior.id;
  const id = create();
  ids[leaseId] = { date, id };
  return id;
}
