// Hosted Postgres (Supabase) runs migrations as a non-superuser `postgres`. Attaching a
// custom (dotted) parameter to a function or role with a SET clause needs superuser or
// GRANT SET ON PARAMETER there, and fails with 42501 at apply time even though local
// and CI clusters (superuser) accept it. pkg-rel-1220 pin 27 stopped on staging this way.
// Use set_config(name, value, true) inside the body instead.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";

const dir = new URL("../../supabase/migrations/", import.meta.url);
const dotted = String.raw`"?[a-z_][a-z0-9_$]*"?\."?[a-z_][a-z0-9_$]*"?`;

export function customGucSetClauses(sql: string): string[] {
  const text = sql.replace(/--[^\n]*/g, "");
  const found: string[] = [];
  // A function attribute clause is a SET line that does not end its statement.
  for (const line of text.split("\n")) {
    const m = line.match(new RegExp(String.raw`^\s*SET\s+(?!LOCAL\b|SESSION\b)(${dotted})\s*(=|\bTO\b)`, "i"));
    if (m && !/;\s*$/.test(line)) found.push(line.trim());
  }
  // ALTER FUNCTION/PROCEDURE/ROUTINE/ROLE/DATABASE ... SET custom.name
  for (const m of text.matchAll(new RegExp(String.raw`\bALTER\s+(FUNCTION|PROCEDURE|ROUTINE|ROLE|USER|DATABASE)\b[^;]*?\bSET\s+(${dotted})`, "gi"))) {
    found.push(m[0].replace(/\s+/g, " ").trim());
  }
  return found;
}

test("migrations never attach a custom parameter through a SET clause (42501 on hosted Postgres)", () => {
  const offenders: string[] = [];
  for (const file of readdirSync(dir).filter(f => f.endsWith(".sql")).sort()) {
    for (const clause of customGucSetClauses(readFileSync(new URL(file, dir), "utf8"))) offenders.push(`${file}: ${clause}`);
  }
  assert.deepEqual(offenders, [], "use set_config(name, value, true) in the body instead");
});

test("the custom-parameter SET guard recognizes function, ALTER and session forms", () => {
  assert.deepEqual(customGucSetClauses("CREATE FUNCTION f() RETURNS int\nLANGUAGE sql\nSET app.x = ''\nAS $$ SELECT 1 $$;"), ["SET app.x = ''"]);
  assert.equal(customGucSetClauses("ALTER FUNCTION f() SET app.x TO 'y';").length, 1);
  assert.equal(customGucSetClauses("ALTER ROLE r SET app.x = 'y';").length, 1);
  assert.deepEqual(customGucSetClauses("CREATE FUNCTION f() RETURNS int\nSET search_path = pg_catalog, pg_temp\nSET lock_timeout = '5s'\nAS $$ SELECT 1 $$;"), []);
  assert.deepEqual(customGucSetClauses("SET LOCAL app.x = 'y';\nSET app.y = 'z';\n-- SET app.z = ''"), []);
});
