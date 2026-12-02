import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';

// B-135 option (c), hub #293: only the marked INSERT changes are permitted.
const migration = '20261202090000_b135_deposit_custodian.sql';
const dir = 'supabase/migrations';
const sql = readFileSync(`${dir}/${migration}`, 'utf8');
const priorFiles = readdirSync(dir).filter(f => f.endsWith('.sql') && f < migration).sort();
const definitions = (source: string, name: string) =>
  [...source.matchAll(new RegExp(`CREATE(?: OR REPLACE)? FUNCTION app\\.${name}\\([\\s\\S]*?END \\$\\$;`, 'g'))].map(m => m[0]);

const edits = [
  {
    name: 'b011_receipt_write',
    from: '20261127200000_b011_receipt_record_stale.sql',
    before: ' INSERT INTO app.deposit_receipts(org_id,lease_id,receipt_id,revision_no,supersedes_id,received_on,amount_minor,currency,minor_unit,method,proof_file_id,created_by,actor_role,request_id)\n'
      + ' SELECT p_org,p_lease,rid,rn,old.id,day,amount,l.currency,c.minor_unit,p_method,p_proof,a.actor,a.native_role,p_request FROM public.currencies c WHERE c.code=l.currency RETURNING id INTO rowid;',
    after: ' -- B-135 (c): until the custodian setting ships (B-049), stamp owner only on a new receipt.\n'
      + ' INSERT INTO app.deposit_receipts(org_id,lease_id,receipt_id,revision_no,supersedes_id,received_on,amount_minor,currency,minor_unit,method,proof_file_id,created_by,actor_role,request_id,deposit_custodian)\n'
      + ' SELECT p_org,p_lease,rid,rn,old.id,day,amount,l.currency,c.minor_unit,p_method,p_proof,a.actor,a.native_role,p_request,\n'
      + "  CASE WHEN old.id IS NULL THEN 'owner' ELSE old.deposit_custodian END FROM public.currencies c WHERE c.code=l.currency RETURNING id INTO rowid;",
  },
  {
    name: 'b011_receipt_void',
    from: '20261127100000_b011_mgt110_receipts.sql',
    before: ' INSERT INTO app.deposit_receipts(org_id,lease_id,receipt_id,revision_no,supersedes_id,received_on,amount_minor,currency,minor_unit,method,proof_file_id,created_by,actor_role,request_id,event_type,void_reason)\n'
      + " VALUES(p_org,p_lease,p_receipt,rn,old.id,old.received_on,old.amount_minor,old.currency,old.minor_unit,old.method,old.proof_file_id,a.actor,a.native_role,p_request,'void',p_reason) RETURNING id INTO rowid;",
    after: ' -- B-135 (c): preserve the previous revision custodian, including legacy NULL.\n'
      + ' INSERT INTO app.deposit_receipts(org_id,lease_id,receipt_id,revision_no,supersedes_id,received_on,amount_minor,currency,minor_unit,method,proof_file_id,created_by,actor_role,request_id,event_type,void_reason,deposit_custodian)\n'
      + " VALUES(p_org,p_lease,p_receipt,rn,old.id,old.received_on,old.amount_minor,old.currency,old.minor_unit,old.method,old.proof_file_id,a.actor,a.native_role,p_request,'void',p_reason,old.deposit_custodian) RETURNING id INTO rowid;",
  },
];

test('B-135: both redefinitions equal the latest active inserter bodies plus only marked custodian INSERT edits', () => {
  assert.deepEqual([...sql.matchAll(/CREATE OR REPLACE FUNCTION app\.(\w+)/g)].map(m => m[1]), edits.map(e => e.name));
  let remainder = sql;
  for (const { name, from, before, after } of edits) {
    // Discriminate the active 16-argument overload from the fail-closed legacy overload.
    const signatureFilter = (body: string) => name !== 'b011_receipt_write' || body.includes('p_expected_source bigint)');
    let latest: { file: string; body: string } | undefined;
    for (const file of priorFiles) {
      for (const body of definitions(readFileSync(`${dir}/${file}`, 'utf8'), name).filter(signatureFilter)) {
        latest = { file, body };
      }
    }
    assert.ok(latest);
    assert.equal(latest.file, from);
    assert.equal(latest.body.split(before).length, 2, name);
    const expected = latest.body.replace(/^CREATE FUNCTION/, 'CREATE OR REPLACE FUNCTION').replace(before, after);
    assert.deepEqual(definitions(sql, name), [expected], name);
    remainder = remainder.replace(expected, '');
  }
  // No other DDL/DML/ACL changes: CREATE OR REPLACE preserves the owner and grants.
  assert.equal(remainder.replace(/--[^\n]*/g, '').replace(/\s+/g, ' ').trim(),
    "BEGIN; SET LOCAL lock_timeout='5s'; ALTER TABLE app.deposit_receipts ADD COLUMN IF NOT EXISTS deposit_custodian text NULL CHECK (deposit_custodian IN ('owner','company')); COMMIT;");
});
