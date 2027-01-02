// By hand only, never in CI: compares the invitation page of an older version (base) with this one (head), brand_v3 OFF, on two servers.
// Start: seed a disposable local database with `B005S1_FIXTURES=<file> npx tsx e2e/b005-s1-accept-fixtures.ts`, run both versions on
// loopback against it (Postgres log_statement=all), set B005S1_BASE_URL, B005S1_HEAD_URL, B005S1_PG_LOG and B005S1_FIXTURES, then
// `npx playwright test --config e2e/b005-s1-accept-private-playwright.config.ts`.
// Same `.auth-wrap` markup, same SQL statement sequences (only the two brand-flag columns may differ), same mounted v2 LINE button.
// No outbound: every LINE request is intercepted in the browser; the dev servers have no channel credentials.
import { readFileSync, statSync } from "node:fs";
import { expect, test, type Page } from "@playwright/test";
import { Client } from "pg";
import { lineButtonStates } from "./b005-s1-accept-fixtures";

const BASE = process.env.B005S1_BASE_URL!;
const HEAD = process.env.B005S1_HEAD_URL!;
const LOG = process.env.B005S1_PG_LOG!;
const fx = JSON.parse(readFileSync(process.env.B005S1_FIXTURES!, "utf8")) as { revoked: string; tenant: string; owner: string; invalid: string; org: string };
const FRAGMENT = ", o.feature_flags -> 'brand_v2' AS brand_v2, o.feature_flags -> 'brand_v3' AS brand_v3";
let db: Client;
let markId = 0;

test.beforeAll(async () => { db = new Client({ connectionString: process.env.DATABASE_URL }); await db.connect(); });
test.afterAll(async () => { await db.end(); });

async function mark() {
  const id = `b005s1-mark-${++markId}`;
  await db.query(`SELECT '${id}'`);
  return id;
}
/** Statements logged between two markers, normalized; parameters (DETAIL lines) and the allowed fragment removed. */
function statementsBetween(from: string, to: string, offset: number) {
  // offset is a byte size (statSync); slice the bytes, not the decoded string (multi-byte seed text shifts it).
  const text = readFileSync(LOG).subarray(offset).toString("utf8");
  const entries: string[] = [];
  for (const line of text.split("\n")) {
    if (/^\d{4}-\d\d-\d\d /.test(line)) entries.push(line);
    else if (line.startsWith("\t") && entries.length) entries[entries.length - 1] += " " + line.trim();
  }
  const start = entries.findIndex((entry) => entry.includes(`'${from}'`));
  const end = entries.findIndex((entry) => entry.includes(`'${to}'`));
  return entries.slice(start + 1, end)
    .map((entry) => /LOG: {2}(?:statement|execute [^:]+): (.*)$/.exec(entry)?.[1])
    .filter((sql): sql is string => Boolean(sql))
    .map((sql) => sql.replace(/\s+/g, " ").trim().split(FRAGMENT).join(""));
}
async function capture(page: Page, origin: string, token: string) {
  await page.goto(`${origin}/accept/${token}`); // warm-up (dev compile)
  const offset = statSync(LOG).size;
  const from = await mark();
  await page.goto(`${origin}/accept/${token}`, { waitUntil: "networkidle" });
  const to = await mark();
  await page.waitForTimeout(300);
  const html = await page.locator(".auth-wrap").evaluate((node) => node.outerHTML);
  return { html, sql: statementsBetween(from, to, offset) };
}
test("Phase A — brand_v3 OFF: base and head serve identical /accept pages, SQL and mounted v2 LINE button", async ({ page }) => {
  for (const [name, token] of [["tenant", fx.tenant], ["owner", fx.owner], ["revoked", fx.revoked], ["invalid", fx.invalid]] as const) {
    const base = await capture(page, BASE, token);
    const head = await capture(page, HEAD, token);
    expect(head.html, `${name} markup`).toBe(base.html);
    expect(head.sql, `${name} SQL sequence`).toEqual(base.sql);
    expect(head.sql.length, `${name} SQL captured`).toBeGreaterThan(0);
    console.log(`B005S1-PARITY ${name}: markup equal (${head.html.length} chars), SQL equal (${head.sql.length} statements)`);
  }
  const observed: Record<string, string[]> = {};
  for (const [label, origin] of [["base", BASE], ["head", HEAD]] as const) {
    await page.goto(`${origin}/accept/${fx.tenant}`, { waitUntil: "networkidle" });
    observed[label] = await lineButtonStates(page, page.getByRole("button", { name: "綁定 LINE" }), page.getByText("請重新登入或開啟邀請。"));
  }
  expect(observed.head).toEqual(observed.base);
  console.log(`B005S1-PARITY v2 LINE button: ${observed.head.join(", ")}`);
});
