// TEN-60-AC7 / R22-BELL-DOCCHECK: additive event kind, no unrelated reader behavior changes.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
const read = (name: string) => readFileSync(new URL(`../../supabase/migrations/${name}`, import.meta.url), "utf8");
const prior = read("20261124100000_b001_s3_bell.sql");
const next = read("20261124150000_b001_s3_bell_2.sql");
const declaration = (sql: string, name: string) => sql.match(new RegExp(`CREATE OR REPLACE FUNCTION app\\.${name}\\(.*?END \\$function\\$;`, "s"))![0];
const body = (sql: string) => sql.split("AS $function$")[1].split("$function$;")[0];

test("TEN-60-AC7: replaced readers are preflighted against #325 and only admit the additional tenant/owner kind", () => {
  for (const name of ["b028_center_recipient_valid", "b028_center_session"]) {
    const old = declaration(prior, name), changed = declaration(next, name);
    const md5 = createHash("md5").update(body(old)).digest("hex");
    assert.ok(next.includes(`IS DISTINCT FROM '${md5}'`), `missing preflight: ${name}`);
    assert.equal(changed.replaceAll(" IN ('esign_sign_requested','esign_document_checked')", "='esign_sign_requested'"),
      old);
  }
  assert.equal((next.match(/^BEGIN;$/gm) ?? []).length, 1);
  assert.equal((next.match(/^COMMIT;$/gm) ?? []).length, 1);
  assert.match(next, /SET LOCAL lock_timeout='5s';/);
  assert.doesNotMatch(next, /INSERT INTO (?:app\.b028_notification|app\.b033_|public\.(?:notifications|deliveries|email_log))/);
});
