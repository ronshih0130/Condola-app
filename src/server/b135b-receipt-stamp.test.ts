import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';

// B-135(b) PR 3, MGT-83-AC6: b011_receipt_write equals its latest active body plus only these marked edits.
const migration = '20261205130000_b135b_receipt_stamp.sql';
const dir = 'supabase/migrations';
const sql = readFileSync(`${dir}/${migration}`, 'utf8');
const priorFiles = readdirSync(dir).filter(f => f.endsWith('.sql') && f < migration).sort();
const definitions = (source: string, name: string) =>
  [...source.matchAll(new RegExp(`CREATE(?: OR REPLACE)? FUNCTION app\\.${name}\\([\\s\\S]*?END \\$\\$;`, 'g'))].map(m => m[0]);

const proofCheck = ` IF p_proof IS NOT NULL AND (proof.id IS NULL OR proof.actor_id<>a.actor OR proof.session_id<>p_session OR proof.status<>'uploaded' OR proof.expires_at<=clock_timestamp()) THEN RETURN '{"status":"not_found"}'; END IF;\n`;
const edits: [string, string][] = [
  [' prior jsonb; answer jsonb;\n', ' prior jsonb; answer jsonb;\n v_custodian text;\n'],
  [proofCheck, proofCheck
    + ' -- B-135(b) MGT-83-AC6: with the custodian setting on, a NEW receipt records the custodian in force now.\n'
    + ' -- Same advisory keys as the setting writers (property, then each primary owner in uuid order), so a\n'
    + ' -- concurrent setting change lands wholly before or after this receipt. Nothing resolvable: refuse, write nothing.\n'
    + ' -- Before the over-receipt check, so nobody confirms an over-receipt and is then refused.\n'
    + ' IF old.id IS NULL AND app.b135b_enabled(p_org,p_live,p_env) THEN\n'
    + "  PERFORM pg_advisory_xact_lock(hashtextextended('b135b/property/'||p_org||'/'||l.property_id,0));\n"
    + "  PERFORM pg_advisory_xact_lock(hashtextextended('b135b/owner/'||p_org||'/'||o.owner_contact_id,0))\n"
    + '   FROM (SELECT DISTINCT po.owner_contact_id FROM public.property_owners po\n'
    + '         WHERE po.org_id=p_org AND po.property_id=l.property_id AND po.is_primary ORDER BY po.owner_contact_id) o;\n'
    + '  SELECT r.custodian INTO v_custodian FROM app.b135_resolve_custodian(p_org,l.property_id,clock_timestamp()) r;\n'
    + `  IF v_custodian IS NULL THEN RETURN '{"status":"custodian_missing"}'::jsonb; END IF;\n`
    + ' END IF;\n'],
  [' -- B-135 (c): until the custodian setting ships (B-049), stamp owner only on a new receipt.\n',
    ' -- B-135 (c)/(b): a new receipt stamps the resolved custodian (flag on) or owner (flag off); a correction keeps its stamp.\n'],
  ["  CASE WHEN old.id IS NULL THEN 'owner' ELSE old.deposit_custodian END FROM public.currencies c",
    "  CASE WHEN old.id IS NULL THEN coalesce(v_custodian,'owner') ELSE old.deposit_custodian END FROM public.currencies c"],
  ["'method',p_method,'sourceRevision',total.revision+1),p_request::text",
    "'method',p_method,'sourceRevision',total.revision+1,\n 'depositCustodian',CASE WHEN old.id IS NULL THEN coalesce(v_custodian,'owner') ELSE old.deposit_custodian END),p_request::text"],
];

test('B-135(b) PR 3: b011_receipt_write = the latest 16-argument body plus only the marked custodian edits', () => {
  assert.deepEqual([...sql.matchAll(/CREATE OR REPLACE FUNCTION app\.(\w+)/g)].map(m => m[1]), ['b011_receipt_write']);
  let latest: { file: string; body: string } | undefined;
  for (const file of priorFiles)
    for (const body of definitions(readFileSync(`${dir}/${file}`, 'utf8'), 'b011_receipt_write').filter(b => b.includes('p_expected_source bigint)')))
      latest = { file, body };
  assert.ok(latest);
  assert.equal(latest.file, '20261202090000_b135_deposit_custodian.sql');
  let expected = latest.body;
  for (const [before, after] of edits) {
    assert.equal(expected.split(before).length, 2, before);
    expected = expected.replace(before, after);
  }
  assert.deepEqual(definitions(sql, 'b011_receipt_write'), [expected]);
  // No other DDL/DML/ACL: CREATE OR REPLACE keeps the owner and grants.
  assert.equal(sql.replace(expected, '').replace(/--[^\n]*/g, '').replace(/\s+/g, ' ').trim(), "BEGIN; SET LOCAL lock_timeout='5s'; COMMIT;");
});

test('B-135(b) PR 3: the refusal comes before the over-receipt check and before any write', () => {
  const body = definitions(sql, 'b011_receipt_write')[0];
  const at = (s: string) => { const i = body.indexOf(s); assert.ok(i > 0, s); return i; };
  const refuse = at('"custodian_missing"');
  assert.ok(refuse > at("prior:=app.b011_replay("));
  assert.ok(refuse < at('candidate:=total.amount'));
  assert.ok(refuse < at('INSERT INTO app.deposit_receipts'));
  assert.ok(refuse < at('INSERT INTO public.audit_log'));
  assert.ok(refuse < at('INSERT INTO app.b011_requests'));
});
