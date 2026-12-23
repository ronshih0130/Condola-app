/**
 * A turn reader's counts and its capped list, asked in one statement over one reading of the same matters (PostgreSQL
 * keeps a WITH query that is used twice), so the two can never disagree and the heavy part runs once. The three texts
 * are the reader's own. `rows` keeps the list's order. One row comes back: { counts: [...], rows: [...] }.
 */
export const countsAndRows = (matters: string, counts: string, rows: string) => `${matters}
SELECT (SELECT coalesce(jsonb_agg(to_jsonb(c)), '[]'::jsonb) FROM (${counts}) c) AS counts,
       (SELECT coalesce(jsonb_agg(to_jsonb(r)), '[]'::jsonb) FROM (${rows}) r) AS rows`;
