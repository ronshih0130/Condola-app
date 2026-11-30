import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";

// PLT-34; B-041 S-a2.3; design r3 §3/§8.2. Every redefined LINE gateway is the newest merged body
// changed ONLY by the B-041 edits below, and no provider-identity lock other than the canonical
// app.lock_line_owner remains in any latest SQL body or server source.
const MIGRATION = "20261130110000_b041_sa2_3_line_writer_locks.sql";
const dir = "supabase/migrations";
const files = readdirSync(dir).filter(f => f.endsWith(".sql")).sort();
const sql = readFileSync(`${dir}/${MIGRATION}`, "utf8");
const definition = (source: string, name: string) =>
  new RegExp(`CREATE(?: OR REPLACE)? FUNCTION app\\.${name}\\([\\s\\S]*?END \\$\\$;`).exec(source)?.[0];
function latestBefore(name: string) {
  let found: [string, string] | undefined;
  for (const file of files.filter(f => f < MIGRATION)) {
    const body = definition(readFileSync(`${dir}/${file}`, "utf8"), name);
    if (body) found = [file, body];
  }
  assert.ok(found, name);
  return found;
}
const EDITS: Record<string, { from: string; edits: [string, string][] }> = {
  b033_link: { from: "20261107050000_b033_line_login_link.sql", edits: [[
    " PERFORM pg_advisory_xact_lock(hashtextextended(f.line_channel_id::text||p_hash,33));\n",
    " -- B-041 S-a2.3: the one canonical provider/hash lock, then the owner gate (no owner row: unchanged).\n PERFORM app.lock_line_owner('line',p_hash);\n PERFORM app.line_owner_gate('line',p_hash,p_user,f.b041_owner_id,f.b041_owner_generation);\n"]] },
  b101_match: { from: "20261121120000_mgt136_line_relink_event.sql", edits: [
    [" -- Serialize B101 across channels as well as the B033 identity lock.\n PERFORM pg_advisory_xact_lock(hashtextextended(f.verified_hash,101));\n PERFORM pg_advisory_xact_lock(hashtextextended(f.line_channel_id::text||f.verified_hash,33));\n",
      " -- B-041 S-a2.3: one canonical provider/hash lock serializes B101 and B033 across channels.\n PERFORM app.lock_line_owner('line',f.verified_hash);\n"],
    [" THEN RAISE EXCEPTION 'identity_conflict' USING ERRCODE='P0033'; END IF;\n IF i.id IS NULL THEN\n",
      " THEN RAISE EXCEPTION 'identity_conflict' USING ERRCODE='P0033'; END IF;\n -- B-041 S-a2.3: an adopted identity needs its exact active owner before any mutation (no owner row: unchanged).\n PERFORM app.line_owner_gate('line',f.verified_hash,actor,f.b041_owner_id,f.b041_owner_generation);\n IF i.id IS NULL THEN\n"]] },
  b101_review: { from: "20261115180000_b101_vendor_line_match.sql", edits: [[
    " PERFORM pg_advisory_xact_lock(hashtextextended(f.line_channel_id::text||f.verified_hash,33));\n",
    " -- B-041 S-a2.3: the one canonical provider/hash lock.\n PERFORM app.lock_line_owner('line',f.verified_hash);\n"]] },
  b033_liff_remember: { from: "20261128120000_line_one_liff.sql", edits: [
    ["  RAISE EXCEPTION 'not_found' USING ERRCODE='P0033'; END IF;\n SELECT s.* INTO v_session",
      "  RAISE EXCEPTION 'not_found' USING ERRCODE='P0033'; END IF;\n -- B-041 S-a2.3: projection writer under the canonical provider/hash lock.\n PERFORM app.lock_line_owner('line',v_flow.verified_hash);\n SELECT s.* INTO v_session"],
    [" INSERT INTO app.b033_liff_preferences(identity_id,org_id,persona,show_switch)\n",
      " -- B-041 S-a2.3: an adopted identity needs its exact active owner (no owner row: unchanged).\n PERFORM app.line_owner_gate('line',v_flow.verified_hash,v_session.user_id,v_flow.b041_owner_id,v_flow.b041_owner_generation);\n INSERT INTO app.b033_liff_preferences(identity_id,org_id,persona,show_switch)\n"]] },
};

test("B-041 S-a2.3 redefinitions = newest merged body + exactly the B-041 lock/gate edits", () => {
  assert.deepEqual([...sql.matchAll(/CREATE OR REPLACE FUNCTION app\.(\w+)/g)].map(m => m[1]), Object.keys(EDITS));
  assert.deepEqual([...sql.matchAll(/CREATE FUNCTION app\.(\w+)/g)].map(m => m[1]), ["line_owner_gate", "line_link_owner_guard"]);
  for (const [name, { from, edits }] of Object.entries(EDITS)) {
    const [file, body] = latestBefore(name);
    assert.equal(file, from, `${name}: rebuilt from the newest merged definition`);
    assert.ok(sql.includes(`-- ${name}: rebuilt from ${from}`), name);
    let expected = body;
    for (const [before, after] of edits) {
      assert.equal(expected.split(before).length, 2, `${name}: edit anchor appears exactly once`);
      expected = expected.replace(before, after);
    }
    assert.equal(definition(sql, name), expected.replace(/^CREATE FUNCTION/, "CREATE OR REPLACE FUNCTION"), name);
  }
  assert.doesNotMatch(sql, /\b(?:GRANT|ALTER TABLE|DROP|INSERT INTO public\.platform_settings)\b/);
});

test("B-041 S-a2.3: no provider-identity lock other than app.lock_line_owner remains (latest SQL bodies and server source)", () => {
  const latest = new Map<string, string>();
  for (const file of files) {
    const source = readFileSync(`${dir}/${file}`, "utf8");
    // SQL-language bodies end at a bare "$$;", plpgsql ones at "END $$;".
    for (const m of source.matchAll(/CREATE(?: OR REPLACE)? FUNCTION app\.(\w+)\([\s\S]*?(?:END \$\$;|\n\$\$;)/g)) latest.set(m[1], m[0]);
  }
  const old = /hashtextextended\([^;]*(?:verified_hash|p_hash)[^;]*,\s*(?:33|101)\)/;
  assert.deepEqual([...latest].filter(([, body]) => old.test(body)).map(([name]) => name), []);
  const ts = ["src/server/line/vendor-scope.ts", "src/server/line/vendor-job-routes.ts"];
  for (const path of ts) {
    const source = readFileSync(path, "utf8");
    assert.doesNotMatch(source, /hashtextextended/, path);
    assert.match(source, /SELECT app\.lock_line_owner\('line',\$1\)", \[(?:f|row)\.verified_hash\]/, path);
  }
});
