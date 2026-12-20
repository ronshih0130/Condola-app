import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import { Client } from "pg";
import { typedAddressDisplay } from "../property-address";
import { disposableDbUrl } from "./test-disposable-db";

const migration = new URL("../../supabase/migrations/20261231195000_property_address_display_backfill.sql", import.meta.url);
const target = disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);

type Address = {
  city?: string | null;
  district?: string | null;
  street?: string | null;
  number?: string;
  postal_code?: string;
};

function expectedDisplay(country: string, address: Address) {
  const city = (address.city ?? "").trim();
  const district = (address.district ?? "").trim();
  const street = (address.street ?? "").trim();
  return country === "TW"
    ? typedAddressDisplay(city, district, street)
    : [street, city, district].filter(Boolean).join(", ");
}

test("property address display backfill repairs missing lines only and is idempotent", async (t) => {
  const db = new Client({ connectionString: target.href });
  await db.connect();
  try {
    await db.query("BEGIN");
    try {
      const org = randomUUID();
      await db.query(
        "INSERT INTO organizations (id, name, country_code, default_currency) VALUES ($1, $2, 'TW', 'TWD')",
        [org, "Address backfill fixture"],
      );

      const cases: { name: string; country: string; address: Address; display: string | null }[] = [
        { name: "TW all parts", country: "TW", address: { city: " 台北市　", district: "\t大安區\n", street: " 信義路 10號 " }, display: null },
        { name: "TW missing district", country: "TW", address: { city: "新北市", street: "中山路2號" }, display: "" },
        { name: "non-TW all parts", country: "US", address: { street: " 12 Main St ", city: "\u00a0Sunnyvale ", district: " CA\ufeff" }, display: "  " },
        { name: "non-TW skip empty middle", country: "US", address: { street: " 3 Oak St ", city: "　", district: " WA " }, display: null },
        { name: "non-TW city only", country: "US", address: { city: " Seattle ", district: null }, display: "\t\n" },
        { name: "existing display", country: "TW", address: { street: "不同地址" }, display: "  Existing address  " },
        { name: "no address parts", country: "TW", address: {}, display: null },
        { name: "blank parts", country: "US", address: { city: "　", district: null, street: "\t " }, display: "" },
        { name: "ignored fields only", country: "TW", address: { number: "10", postal_code: "106" }, display: "\u00a0" },
      ];
      for (const fixture of cases) {
        await db.query(
          `INSERT INTO properties (org_id, name, country_code, currency, timezone, address, address_display)
           VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)`,
          [org, fixture.name, fixture.country, fixture.country === "TW" ? "TWD" : "USD",
            fixture.country === "TW" ? "Asia/Taipei" : "America/Los_Angeles", JSON.stringify(fixture.address), fixture.display],
        );
      }

      const readRows = async () => (await db.query<{ name: string; address_display: string | null }>(
        "SELECT name, address_display FROM properties WHERE org_id = $1 ORDER BY name", [org],
      )).rows;
      const notices: string[] = [];
      db.on("notice", (notice) => {
        if (notice.message?.startsWith("property_address_display_backfill:")) notices.push(notice.message);
      });
      // Replay the migration inside our rollback-only transaction. On the
      // historical base the file is absent, so the data assertion proves red.
      const body = existsSync(migration)
        ? readFileSync(migration, "utf8").replace(/^BEGIN;$/m, "").replace(/^COMMIT;$/m, "")
        : "";
      if (body) await db.query(body);

      await t.test("TW and non-TW formats match the app and skip empty parts", async () => {
        const rows = await readRows();
        for (const fixture of cases.filter((item) => !item.display?.trim() && expectedDisplay(item.country, item.address))) {
          assert.equal(rows.find((row) => row.name === fixture.name)?.address_display,
            expectedDisplay(fixture.country, fixture.address), "ADDRESS_DISPLAY_BACKFILL_MISMATCH: " + fixture.name);
        }
      });

      await t.test("non-blank display and rows without usable parts stay untouched", async () => {
        const rows = await readRows();
        for (const fixture of cases.filter((item) => item.display?.trim() || !expectedDisplay(item.country, item.address))) {
          assert.equal(rows.find((row) => row.name === fixture.name)?.address_display, fixture.display, fixture.name);
        }
      });

      await t.test("second migration run updates zero rows", async () => {
        const firstCount = notices[0]?.match(/^property_address_display_backfill: (\d+) rows updated$/);
        assert.ok(firstCount);
        assert.ok(Number(firstCount[1]) >= 5);
        const before = await readRows();
        await db.query(body);
        assert.deepEqual(notices.slice(1), ["property_address_display_backfill: 0 rows updated"]);
        assert.deepEqual(await readRows(), before);
      });
    } finally {
      await db.query("ROLLBACK");
    }
  } finally {
    await db.end();
  }
});
