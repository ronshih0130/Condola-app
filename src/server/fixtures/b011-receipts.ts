import { randomUUID } from 'node:crypto';
import type { Client } from 'pg';
/** Spec-Change: PR-097(a). Legacy settlement suites seed a receipt source, never a caller-authoritative deposit.
 * Test-owner fixture only, before service-role admission; the real receipt writers are tested separately.
 * On historical red-on-base databases this leaves the historical contract unchanged.
 */
export async function receiptBackedFixture(db:Client,name:string,input:unknown[],actor:string):Promise<unknown[]> {
 const args=[...input];
 if(!['b011_open','b011_send'].includes(name) || !(await db.query("SELECT to_regclass('app.deposit_receipts') present")).rows[0].present)return args;
 const [org,live,env,, ,lease]=args;
 if(name==='b011_send') {
 const row=(await db.query('SELECT receipt_source_revision FROM app.deposit_settlement_records WHERE org_id=$1 AND lease_id=$2 AND id=$3',[org,lease,args[6]])).rows[0];
 return [...args,row?.receipt_source_revision??'0'];
 }
 const amount=String(args[6]);
 if(!/^(0|[1-9][0-9]{0,15})$/.test(amount)||BigInt(amount)>BigInt('1000000000000000'))return args;
 if(amount!=='0' && (await db.query('SELECT app.b011_enabled($1,$2,$3) enabled',[org,live,env])).rows[0].enabled) {
 const id=randomUUID();
 await db.query(`WITH receipt AS (
 INSERT INTO app.deposit_receipts(id,org_id,lease_id,receipt_id,revision_no,received_on,amount_minor,currency,minor_unit,created_by,actor_role,request_id)
 SELECT $4,$1,$2,$4,1,'2026-11-26',$3,l.currency,c.minor_unit,$5,'admin',$6
 FROM public.leases l JOIN public.currencies c ON c.code=l.currency WHERE l.org_id=$1 AND l.id=$2
 AND NOT EXISTS(SELECT 1 FROM app.deposit_receipt_state WHERE org_id=$1 AND lease_id=$2) RETURNING *)
 INSERT INTO app.deposit_receipt_heads SELECT org_id,lease_id,receipt_id,id FROM receipt`,[org,lease,amount,id,actor,randomUUID()]);
 await db.query(`INSERT INTO app.deposit_receipt_state SELECT $1,$2,1 WHERE EXISTS(SELECT 1 FROM app.deposit_receipt_heads WHERE org_id=$1 AND lease_id=$2) ON CONFLICT DO NOTHING`,[org,lease]);
 }
 args[6]=null;return args;
}
export async function clearReceiptFixtures(db:Client) {
 if(!(await db.query("SELECT to_regclass('app.deposit_receipts') present")).rows[0].present)return;
 const tables=['deposit_receipt_heads','deposit_receipts','deposit_receipt_state','b011_receipt_proofs'];
 for(const t of tables)await db.query(`ALTER TABLE app.${t} DISABLE TRIGGER USER`);
 for(const t of tables)await db.query(`DELETE FROM app.${t}`);
 for(const t of tables)await db.query(`ALTER TABLE app.${t} ENABLE TRIGGER USER`);
}
