import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";

// PLT-34; B-041 S-a2.5 "method, MFA, flow and session lineage"; design r3 §3/§4 ("MFA lineage NIT is an activation
// blocker")/§10 (MFA/session). Every redefined function is the newest merged body changed ONLY by the marked B-041
// S-a2.5 lines, the migration adds exactly the two lineage guards, and the server writes lineage where it opens a
// challenge, completes MFA and mints or rotates a LINE session.
const MIGRATION = "20261201090000_b041_sa2_5_lineage.sql";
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
  b041_session_context_guard: { from: "20261130100000_b041_sa2_2_primitives.sql", edits: [[
    "  THEN RAISE EXCEPTION 'identity_conflict' USING ERRCODE='P0033'; END IF;\n END IF;\n",
    "  THEN RAISE EXCEPTION 'identity_conflict' USING ERRCODE='P0033'; END IF;\n"
      + "  -- B-041 S-a2.5: a LINE context sits on its LINE projection with the same proof lineage; no other method ever does.\n"
      + "  IF NEW.auth_method='line' AND NOT EXISTS (SELECT 1 FROM app.b033_line_sessions ls WHERE ls.session_id=NEW.session_id\n"
      + "      AND ls.b041_auth_method='line' AND ls.b041_owner_id=NEW.owner_id AND ls.b041_owner_generation=NEW.owner_generation)\n"
      + "  THEN RAISE EXCEPTION 'identity_conflict' USING ERRCODE='P0033'; END IF;\n"
      + "  IF NEW.auth_method<>'line' AND EXISTS (SELECT 1 FROM app.b033_line_sessions ls WHERE ls.session_id=NEW.session_id)\n"
      + "  THEN RAISE EXCEPTION 'identity_conflict' USING ERRCODE='P0033'; END IF;\n END IF;\n"]] },
  b033_liff_remember: { from: "20261130110000_b041_sa2_3_line_writer_locks.sql", edits: [[
    " INSERT INTO app.b033_line_sessions(session_id,identity_id,flow_id) VALUES(v_session.id,p_identity,p_flow)\n"
      + " ON CONFLICT(session_id) DO UPDATE SET identity_id=excluded.identity_id,flow_id=excluded.flow_id;\n",
    " -- B-041 S-a2.5: the projection carries the flow's proof lineage (app.line_session_lineage_guard checks it).\n"
      + " INSERT INTO app.b033_line_sessions(session_id,identity_id,flow_id,b041_auth_method,b041_owner_id,b041_owner_generation)\n"
      + " VALUES(v_session.id,p_identity,p_flow,CASE WHEN v_flow.b041_owner_id IS NULL THEN NULL ELSE 'line' END,v_flow.b041_owner_id,\n"
      + "  CASE WHEN v_flow.b041_owner_id IS NULL THEN NULL ELSE v_flow.b041_owner_generation END)\n"
      + " ON CONFLICT(session_id) DO UPDATE SET identity_id=excluded.identity_id,flow_id=excluded.flow_id,\n"
      + "  b041_auth_method=excluded.b041_auth_method,b041_owner_id=excluded.b041_owner_id,b041_owner_generation=excluded.b041_owner_generation;\n"]] },
};

test("B-041 S-a2.5 redefinitions = newest merged body + exactly the marked lineage edits; two new guards, nothing else", () => {
  assert.deepEqual([...sql.matchAll(/CREATE OR REPLACE FUNCTION app\.(\w+)/g)].map(m => m[1]), Object.keys(EDITS));
  assert.deepEqual([...sql.matchAll(/CREATE FUNCTION app\.(\w+)/g)].map(m => m[1]), ["auth_challenge_lineage_guard", "line_session_lineage_guard"]);
  assert.deepEqual([...sql.matchAll(/CREATE TRIGGER (\w+) BEFORE INSERT OR UPDATE ON ([\w.]+)/g)].map(m => [m[1], m[2]]),
    [["auth_challenge_lineage_guard", "public.auth_challenges"], ["line_session_lineage_guard", "app.b033_line_sessions"]]);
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
  // No grant, flag, table or data change: only trigger functions with every client EXECUTE revoked.
  assert.doesNotMatch(sql, /\b(?:GRANT|ALTER TABLE|DROP|INSERT INTO public\.platform_settings|UPDATE public\.|DELETE FROM)\b/);
  for (const name of ["auth_challenge_lineage_guard", "line_session_lineage_guard"]) {
    assert.match(sql, new RegExp(`REVOKE ALL ON FUNCTION app\\.${name}\\(\\) FROM PUBLIC,anon,authenticated,service_role;`), name);
    assert.match(definition(sql, name)!, /SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s'/, name);
  }
});

test("B-041 S-a2.5 server lineage: Email challenges say email, MFA completion is one transaction, LINE never reuses an Email session", () => {
  const auth = readFileSync("src/server/auth.ts", "utf8"), line = readFileSync("src/server/line/login-link.ts", "utf8");
  // Challenge provenance is written when the challenge opens; the Email sign-in path passes its (Email) lineage.
  assert.match(auth, /INSERT INTO auth_challenges \(user_id, purpose, remember, totp_secret, expires_at, b041_auth_method, b041_owner_id, b041_owner_generation, b041_flow_id\)/);
  // Spec-Change: person-lock.ts. The challenge also carries what the sign-in relied on, compared under the person's row.
  assert.equal(auth.match(/openChallenge\(userId, "(?:2fa|enroll)", remember, (?:undefined|secret), challengeLineage\(context\), context\)/g)?.length, 2);
  // completeSecondFactor: no autocommit query() and no separately committed createSession/writeAudit.
  const complete = auth.slice(auth.indexOf("export async function completeSecondFactor"), auth.indexOf("async function sandboxOnlyAccount"));
  assert.match(complete, /client\.query\("BEGIN"\)/);
  assert.doesNotMatch(complete, /\bawait query\(|createSession\(|consumeBackup\(|loadChallenge\(/);
  assert.match(complete, /FOR UPDATE OF c|challengeOn\(client, challengeId, true\)/);
  assert.equal(complete.match(/writeAudit\([^;]*, client\)/g)?.length, 2);
  // LINE: the old unconditional same-user reuse is gone; reuse needs a LINE projection with matching lineage.
  assert.doesNotMatch(line, /if \(existing\) \{\n  if \(f\.entry_unified\) await rememberLineSessionOn/);
  assert.match(line, /if \(current\?\.reusable\) \{/);
  assert.doesNotMatch(line, /INSERT INTO app\.b033_line_sessions\(session_id,identity_id,flow_id\)\n  SELECT/);
});

test("B-041 S-a2.5 r1: the challenge guard binds to the flow's own LINE lineage; LINE MFA completion revalidates the portal link", () => {
  const guard = definition(sql, "auth_challenge_lineage_guard")!;
  // Finding 2: the flow's stamped method/owner/generation are read and must equal the challenge's (NULL fails closed).
  assert.match(guard, /SELECT verified_hash,kind,b041_auth_method,b041_owner_id,b041_owner_generation INTO f FROM app\.b033_line_flows/);
  assert.match(guard, /f\.b041_auth_method IS DISTINCT FROM 'line'\n   OR f\.b041_owner_id IS NULL OR f\.b041_owner_generation IS NULL\n   OR f\.b041_owner_id<>NEW\.b041_owner_id OR f\.b041_owner_generation<>NEW\.b041_owner_generation/);
  const auth = readFileSync("src/server/auth.ts", "utf8");
  const complete = auth.slice(auth.indexOf("export async function completeSecondFactor"), auth.indexOf("async function sandboxOnlyAccount"));
  // ...and the binding is rechecked at completion, before and after the challenge lock.
  assert.equal(complete.match(/flowProvesChallenge\((?:peek|challenge)\)/g)?.length, 2);
  // Finding 1: the flow's company/persona portal link, live and mapped to the principal, under FOR SHARE, after the identity.
  const identityAt = complete.indexOf("FROM app.b033_line_identities"), linkAt = complete.indexOf("FROM line_account_links l");
  assert.ok(identityAt > 0 && linkAt > identityAt, "identity row before link row (the unlink order)");
  assert.match(complete, /l\.status='linked' AND l\.unlinked_at IS NULL AND app\.b033_contact_user\(l\.org_id,l\.contact_id,l\.persona\)=\$4::uuid FOR SHARE/);
});
