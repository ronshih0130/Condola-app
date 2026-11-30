/** MGT-169 R1-BILL (rent-only pilot): the 帳單預覽 page under the manager money area. Pure helpers, no data access. */
export const BILLS_PATH = "/m/payments/bills";
export const validBillMonth = (value: unknown): value is string =>
  typeof value === "string" && /^(?!0000)\d{4}-(0[1-9]|1[0-2])$/.test(value) && value !== "9999-12";
export const billsHref = (month: string, tried = false) => `${BILLS_PATH}?month=${encodeURIComponent(month)}${tried ? "&tried=1" : ""}`;

/** MGT-169-AC2: a 不通過 reason is required and at most 500 characters, counted as people count them (code points). */
export const REJECT_REASON_MAX = 500;
export const reasonLength = (text: string) => Array.from(text).length;
