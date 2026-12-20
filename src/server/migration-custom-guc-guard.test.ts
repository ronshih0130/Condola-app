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
  const text = sql.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/--[^\n]*/g, "");
  const setClause = new RegExp(String.raw`\bSET\s+(${dotted})\s*(?:=|\bTO\b|\bFROM\s+CURRENT\b)`, "gi");
  const found: string[] = [];
  // Function/procedure options may sit before or after the dollar-quoted body.
  const header = /\bCREATE\s+(?:OR\s+REPLACE\s+)?(?:FUNCTION|PROCEDURE)\b/gi;
  for (let m = header.exec(text); m; m = header.exec(text)) {
    const tag = /\bAS\s+(\$[a-z0-9_]*\$)/gi;
    tag.lastIndex = m.index;
    const open = tag.exec(text);
    if (!open) break;
    const bodyStart = open.index + open[0].length;
    const close = text.indexOf(open[1], bodyStart);
    if (close < 0) break;
    const stop = text.indexOf(";", close + open[1].length);
    const options = text.slice(m.index, open.index) + " " + text.slice(close + open[1].length, stop < 0 ? undefined : stop);
    for (const c of options.matchAll(setClause)) found.push(c[0].replace(/\s+/g, " ").trim());
    header.lastIndex = stop < 0 ? text.length : stop;
  }
  // ALTER FUNCTION/PROCEDURE/ROUTINE/ROLE/USER/DATABASE ... SET custom.name
  for (const c of text.matchAll(new RegExp(String.raw`\bALTER\s+(?:FUNCTION|PROCEDURE|ROUTINE|ROLE|USER|DATABASE)\b[^;]*?\bSET\s+(${dotted})\s*(?:=|\bTO\b|\bFROM\s+CURRENT\b)`, "gi"))) {
    found.push(c[0].replace(/\s+/g, " ").trim());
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
  assert.deepEqual(customGucSetClauses("CREATE FUNCTION f() RETURNS int\nLANGUAGE sql\nSET app.x = ''\nAS $$ SELECT 1 $$;"), ["SET app.x ="]);
  assert.equal(customGucSetClauses("CREATE FUNCTION f() RETURNS int LANGUAGE sql SET app.x = 'v' AS $$ SELECT 1 $$;").length, 1);
  assert.equal(customGucSetClauses("CREATE FUNCTION f() RETURNS int LANGUAGE sql\nSET app.x FROM CURRENT\nAS $$ SELECT 1 $$;").length, 1);
  assert.equal(customGucSetClauses("CREATE FUNCTION f() RETURNS int AS $b2$ SELECT 1 $b2$ LANGUAGE sql SET app.x = 'v';").length, 1);
  assert.equal(customGucSetClauses("ALTER FUNCTION f() SET app.x TO 'y';").length, 1);
  assert.equal(customGucSetClauses("ALTER ROLE r SET app.x = 'y';").length, 1);
  assert.deepEqual(customGucSetClauses("CREATE FUNCTION f() RETURNS int\nSET search_path = pg_catalog, pg_temp\nSET lock_timeout = '5s'\nAS $$ SELECT 1 $$;"), []);
  assert.deepEqual(customGucSetClauses("SET LOCAL app.x = 'y';\nSET app.y =\n 'z';\n-- SET app.z = ''\n/*\nSET app.w = 'v'\n*/"), []);
  assert.deepEqual(customGucSetClauses("CREATE FUNCTION f() RETURNS void LANGUAGE plpgsql AS $$ BEGIN PERFORM set_config('app.x', '', true); EXECUTE 'SET app.y = 1'; END $$;"), []);
});
