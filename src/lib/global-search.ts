// B-074 / MGT-139: shared input and response contract, without server dependencies.
export const SEARCH_GROUPS = ["tenants", "properties", "owners", "archived"] as const;
export type SearchGroup = typeof SEARCH_GROUPS[number];
export const SEARCH_PREVIEW_LIMIT = 5;
export const SEARCH_PAGE_LIMIT = 50;
export const SEARCH_QUERY_LIMIT = 80;
export type SearchInput = { q: string; group?: SearchGroup; page?: number };
export type SearchRow = {
  id: string; name: string; href: string; detail: string | null;
  endDate?: string | null; rooms?: number; occupied?: number; propertyCount?: number;
};
export type SearchSection = { group: SearchGroup; total: number; rows: SearchRow[] };
export type SearchResult = { sections: SearchSection[] };
export function normalizeSearch(value: string) {
  return Array.from(value.trim()).slice(0, SEARCH_QUERY_LIMIT).join("");
}
export function searchTerms(value: string, phoneAllowed: boolean) {
  const q = normalizeSearch(value);
  if (Array.from(q).length < 2) return null;
  const digits = q.replace(/[^0-9]/g, "");
  // Only a phone-shaped query with at least four digits can match a phone column.
  // Short unit numbers still legitimately match unit labels, never phone data.
  const phone = phoneAllowed && /^[+0-9 ()-]+$/.test(q) && digits.length >= 4 ? digits : null;
  return { q, phone };
}
export function parseSearchInput(value: unknown): SearchInput | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const input = value as Record<string, unknown>;
  if (Object.keys(input).some(key => !["q", "group", "page"].includes(key)) || typeof input.q !== "string") return null;
  if (input.group !== undefined && !SEARCH_GROUPS.includes(input.group as SearchGroup)) return null;
  if (input.page !== undefined && (!input.group || typeof input.page !== "number" || !Number.isSafeInteger(input.page) || input.page < 1 || input.page > 10000)) return null;
  return { q: normalizeSearch(input.q), group: input.group as SearchGroup | undefined, page: input.page as number | undefined };
}
