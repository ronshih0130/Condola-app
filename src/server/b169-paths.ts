/** MGT-169 R1-BILL (rent-only pilot): the 帳單預覽 page under the manager money area. Pure helpers, no data access. */
export const BILLS_PATH = "/m/payments/bills";
export const validBillMonth = (value: unknown): value is string =>
  typeof value === "string" && /^(?!0000)\d{4}-(0[1-9]|1[0-2])$/.test(value) && value !== "9999-12";
/** The month before (-1) or after (1). Here, because the page runs in the browser and money-page.ts reads the database. */
export const adjacentBillMonth = (month: string, offset: number) => {
  const at = Number(month.slice(0, 4)) * 12 + Number(month.slice(5)) - 1 + offset;
  return `${String(Math.floor(at / 12)).padStart(4, "0")}-${String(at % 12 + 1).padStart(2, "0")}`;
};
/** After an attempt (tried) the result is read back from the database; the leases whose writer answered
 * rejected_conflict ride along (ids only, at most 200) so their rows can say 「狀態已變更，請重新整理。」. */
export const BILLS_CONFLICT_MAX = 200;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const billsHref = (month: string, tried = false, conflicts: readonly string[] = []) => {
  const ids = conflicts.filter(id => UUID.test(id)).slice(0, BILLS_CONFLICT_MAX);
  return `${BILLS_PATH}?month=${encodeURIComponent(month)}${tried ? "&tried=1" : ""}${ids.length ? `&conflict=${ids.join(",")}` : ""}`;
};
export const parseBillConflicts = (value: unknown): string[] =>
  typeof value === "string" ? [...new Set(value.split(",").filter(id => UUID.test(id)).map(id => id.toLowerCase()))].slice(0, BILLS_CONFLICT_MAX) : [];

/** MGT-169-AC2: a 不通過 reason is required and at most 500 characters, counted as people count them (code points). */
export const REJECT_REASON_MAX = 500;
export const reasonLength = (text: string) => Array.from(text).length;
