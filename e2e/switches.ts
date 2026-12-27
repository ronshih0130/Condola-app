import { test } from "@playwright/test";
import { Client } from "pg";
import { disposableDbUrl } from "../src/server/test-disposable-db";

/**
 * Puts these platform switches back to what they were before this file, also when a test fails.
 * The nightly runs all files in one database, and the demo reset keeps `platform_settings`; it does put the company's own flags back.
 */
export function keepSwitches(...keys: string[]) {
  let before: { key: string; value: string; description: string | null }[] | undefined;
  const db = async <T>(run: (client: Client) => Promise<T>) => {
    const client = new Client({ connectionString: disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE).href });
    await client.connect();
    try { return await run(client); } finally { await client.end(); }
  };
  test.beforeAll(async () => {
    before = await db(async (c) => (await c.query("SELECT key,value::text,description FROM platform_settings WHERE key=ANY($1::text[])", [keys])).rows);
  });
  test.afterAll(async () => {
    if (!before) return;
    const rows = before;
    await db(async (c) => {
      await c.query("DELETE FROM platform_settings WHERE key=ANY($1::text[]) AND NOT key=ANY($2::text[])", [keys, rows.map((row) => row.key)]);
      for (const row of rows) await c.query("INSERT INTO platform_settings(key,value,description) VALUES($1,$2::jsonb,$3) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value,description=EXCLUDED.description", [row.key, row.value, row.description]);
    });
  });
}
