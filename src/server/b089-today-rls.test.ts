import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
const read = (path: string) => readFileSync(path, 'utf8');
test('TEN-57 AC6/7 r3.1: today retains authenticated RLS and guarded shared notice projection', () => {
 const today = read('src/server/b3-rental-turns.ts');
 assert.match(today, /const transaction = deps.transaction \?\? tx;/);
 assert.doesNotMatch(today, /rentalReadTransaction|\bsvc\b/);
 assert.match(today, /app\.b089_effective_move_out_notices\(\$1,\$2::date\)/);
 const sql = read('supabase/migrations/20261127130000_b089_tenant_intent.sql');
 assert.match(sql, /IF NOT app\.is_member\(p_org\) THEN RETURN; END IF;/);
 assert.match(sql, /GRANT EXECUTE ON FUNCTION app\.b089_effective_move_out_notices\(uuid,date\) TO authenticated;/);
 assert.match(sql, /REVOKE ALL ON FUNCTION app\.b089_effective_move_out_notices\(uuid,date\) FROM PUBLIC,anon,authenticated,service_role;/);
});
