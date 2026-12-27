import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import test from "node:test";
import type { Client } from "pg";

const SELF="src/server/esign/line-source-guard.test.ts";
const WRITER="src/server/esign/line-identity.ts";
function normalized(source:string){return source.replace(/\\["']/g,"'").replace(/\/\*[\s\S]*?\*\//g," ").replace(/--[^\n]*/g," ");}
const ROLE=/\bset\s+(?:session\s+authorization|(?:(?:local|session)\s+)?role)\b[^;\n"`]*|\bset_config\s*\(\s*['"]role['"][^;\n`]*\)/gi;
export function prohibitedLineWriter(source: string, dedicated: boolean, seed=false) {
  const flat=normalized(source);
  const call=/\b(?:app\s*\.\s*)?b001s3line_(?:start|claim|record|outcome|consume|purge)\s*["']?\s*\(/i;
  return (!dedicated && (/app\.b001s3line_ctx/i.test(source) || call.test(flat) || new RegExp(ROLE.source,'i').test(flat)))
    || (!seed && /\bsession_replication_role\b/i.test(flat));
}
function files(dir:string):string[]{return readdirSync(dir,{withFileTypes:true}).flatMap(e=>e.isDirectory()?files(`${dir}/${e.name}`):[`${dir}/${e.name}`]);}
test("S3ALINE-AUTH-5-SOURCE-GUARD: src and scripts restrict writer capabilities",()=>{
  const violations= [...files('src'),...files('scripts')].filter(p=>p!==SELF && /\.(?:[cm]?[jt]sx?|sh|sql|py)$/.test(p))
    .filter(p=>{
      const source=readFileSync(p,'utf8'),flat=normalized(source);
      if(p===WRITER && /\bsession_replication_role\b/i.test(flat))return true;
      if(p!==WRITER && /app\.b001s3line_ctx/i.test(source))return true;
      const roles=flat.match(ROLE)??[];
      const replication=p==='src/server/seed.ts'?[]:flat.match(/[^\n]*\bsession_replication_role\b[^\n]*/gi)??[];
      const bypass=[...roles,...replication];
      // Exact pre-existing role SQL only; additions/changes fail. No exception for marker/helper calls.
      if(p!==WRITER && bypass.length && createHash('sha256').update(JSON.stringify(bypass)).digest('hex')!==LEGACY_ROLE_SQL[p])return true;
      return prohibitedLineWriter(flat.replace(ROLE,'').replace(/[^\n]*\bsession_replication_role\b[^\n]*/gi,''),p===WRITER,p==='src/server/seed.ts');
    });
  assert.deepEqual(violations,[]);
});
// MGT-245: neither the entry below nor the one in b017-non-feature-boundaries.json covers the text of this statement, which runs as the
// connection's owner. So its exact text is pinned here. A change to it goes to the CoS first, with the new fingerprint (CoS 2026-12-26).
test("MGT-245: the one statement of prepaid-rent-plan.ts that runs as the connection's owner is the one that was read",()=>{
  const found=[...readFileSync("src/server/prepaid-rent-plan.ts","utf8").matchAll(/const PLAN_SQL = `([^`]*)`;/g)];
  assert.equal(found.length,1);
  assert.doesNotMatch(found[0][1],/\$\{/,"nothing is put into the text");
  assert.equal(createHash("sha256").update(found[0][1]).digest("hex"),"d2b161f49e33d4d55008eb918998ed88398bfb8e93f53bb816f7f74978dd469f");
});
test("S3ALINE-AUTH-5-SOURCE-GUARD catches all SQL call forms and role/marker bypasses",()=>{
  for(const sql of ['SET ROLE postgres','SET LOCAL ROLE service_role','SET SESSION AUTHORIZATION postgres',"SELECT set_config('role','postgres',true)",'app.b001s3line_ctx'])
    assert.equal(prohibitedLineWriter(sql,false),true,sql);
  for(const name of ['start','claim','record','outcome','consume','purge'])
    for(const sql of [`SELECT app.b001s3line_${name}(`,`PERFORM app.b001s3line_${name}(`,`SELECT f.* FROM app.b001s3line_${name}(`,`SELECT * FROM "app"."b001s3line_${name}"(`])
      assert.equal(prohibitedLineWriter(sql,false),true,sql);
  assert.equal(prohibitedLineWriter('SELECT app.b001s3line_start(',true),false);
  assert.equal(prohibitedLineWriter('session_replication_role',true),true);
  assert.equal(prohibitedLineWriter('session_replication_role',false,true),false);
});
/** Attack SQL is centralized in the scanner's only excluded module. */
export async function asApiRole(c:Client,role:'service_role'|'anon'|'authenticated'){
  await c.query(`SET LOCAL ROLE ${role}`);
}
export async function assertMarkerCleared(c:Client){
  const marker=(await c.query("SELECT current_setting('app.b001s3line_ctx',true) marker")).rows[0].marker;
  assert.ok(marker===null||marker==='','helpers clear their transaction-local marker');
}
export async function markerAttack(c:Client,user:string){
  await c.query("SELECT set_config('app.b001s3line_ctx',txid_current()::text,true)");
  await c.query('DELETE FROM app.b033_line_flows WHERE esign_signer_id=$1',[user]);
}
export async function helperAttack(c:Client,s:{orgId:string;userId:string;sessionId:string;kind:string},caseId:string,versionId:string){
  const h='a'.repeat(64);
  const f=(await c.query('SELECT app.b001s3line_start($1,$2,$3,$4,$5,$6,$7,$7,$7,$7,$7,$7) id',[s.orgId,s.userId,s.sessionId,caseId,versionId,s.kind,h])).rows[0];
  await c.query('SELECT * FROM app.b001s3line_claim($1,$2,$3,$4,$5,$5,$5,$5,$5)',[s.orgId,s.userId,s.sessionId,s.kind,h]);
  await c.query("SELECT app.b001s3line_record($1,$2,$3,$4,$5,date_trunc('second',clock_timestamp()),clock_timestamp())",[f.id,s.orgId,s.userId,s.sessionId,h]);
  await c.query(`WITH moment AS MATERIALIZED (SELECT clock_timestamp() t) UPDATE esign_signers SET identity_method='line',email_step_state='completed',email_step_at=moment.t,
    state=state || jsonb_build_object('status','pending_review','identity',jsonb_build_object('method','line','result','completed','attempts',1,'at',moment.t)) FROM moment WHERE version_id=$1 AND id=$2`,[versionId,s.userId]);
}

test('S3ALINE-AUTH-4 migration keeps row locks without single-shot table NOWAIT',()=>{
 const sql=readFileSync('supabase/migrations/20261124190000_b001_s3a_line.sql','utf8');
 for(const name of ['gate','context']){
   const body=sql.split(`CREATE FUNCTION app.b001s3line_${name}(`)[1].split('END $$;')[0];
   assert.doesNotMatch(body,/LOCK\s+TABLE[^;]*NOWAIT/i);
   assert.match(body,/FOR SHARE NOWAIT/);
 }
});

test('S3ALINE-AUTH-5 hosted migration preserves ownership and grants',()=>{
 const sql=readFileSync('supabase/migrations/20261124190000_b001_s3a_line.sql','utf8');
 assert.doesNotMatch(sql,/CREATE ROLE|ALTER TABLE[^;]*OWNER TO/i);
 assert.doesNotMatch(sql,/(?:GRANT|REVOKE)[^;]*ON app\.b033_line_flows/i);
 for(const name of ['start','claim','record','outcome','consume','purge']){
   const body=sql.split(`CREATE FUNCTION app.b001s3line_${name}(`)[1].split('END $$;')[0];
   assert.match(body,/set_config\('app.b001s3line_ctx', txid_current\(\)::text, true\)/);
   assert.match(body,/set_config\('app.b001s3line_ctx', '', true\)/);
 }
});

const LEGACY_ROLE_SQL:Record<string,string> = {
  // Privacy F uses one transaction-local role statement for disposable DB consent visibility and denial checks.
  "src/server/privacy-f.integration.test.ts": "60c20cf966c91a64e63f5adb8360b19806f884080f0e8d0b8328684dd66a274b",
  // Spec-Change: CALC-S1 / MGT-62. Only the fixed local role pair around the
  // admitted offset insert, and anon/authenticated/anon in disposable DB probes.
  "src/server/statement-offset-history.ts": "9492786ff92dcb275485b728f5437e3790a400899e2966dcf21de06220da0ec2",
  "src/server/calc1-statement.integration.test.ts": "504ef7d4e80b63cd6b6a4e88f1daba489e43c8cb904853be953e338b3705a234",
  // CALC-S1 mocked client checks only, including restoration after an incomplete insert.
  "src/server/calc-s1-writer.test.ts": "5e933332001bb337ba1ba762838f4d12aa477d8d49edfac0147b4448fde16da3",
  // Spec-Change: CoS ruling C / STMT-V1a — fixed local role pair for the admitted, private
  // opening SELECT and its mocked role-restoration assertions only; no LINE capability.
  "src/server/statement-opening.ts": "6b349e2e0d79d23e298efb6942a63dd9c56d36fc954a6f720c764c8bb1609242",
  "src/server/stmt-v1a-opening.test.ts": "068e474b87d0bde6a571452f37d92a949f64c8545183e56602e974ece01a0d33",
  // MGT-176: disposable DB access and denial fixtures only. Spec-Change (CoS 12/09): adds one SET LOCAL ROLE
  // authenticated before the SECURITY DEFINER attribution probe, which must still fail to change the permanent log.
  "src/server/mgt176-payee.integration.test.ts": "3e4d46af1086f82c5b76a1669f482b888ca33a7642176c87ce62e61846d79a4a",
  // Spec-Change: MGT-172 — exact anon admission and existing round 7 disposable elapsed-deadline fixture.
  "src/server/mgt172-room-invite.integration.test.ts": "d7bd8bbe27be7e83001c5e4c54637337a2b0482208ac8538bedcd8915f933fc0",
  // J3.2 C (MGT-169-AC6 amended, Gemini r1A A3): exact transaction-local role statements around the private decision hook.
  "src/server/j32-c-deposit.ts": "8ebd75f222943c9969484d20aa55c5290dea938953ed5d552c55d41133d36c2c",
  // Spec-Change: MGT-245 (CoS 2026-12-26, yes to this one entry): one read-only statement, the bill plan of one lease, as the connection's owner; then back to authenticated.
  "src/server/prepaid-rent-plan.ts": "9492786ff92dcb275485b728f5437e3790a400899e2966dcf21de06220da0ec2",
  // Gemini r1B MINOR 1: exact role SQL assertions on a mocked Client; no database writer.
  "src/server/j32-c-deposit.test.ts": "52698fd21733774dfdc8ac0f3b91cb0833d3382e02fcf5c4146ca9150345490f",
  // Bill-level 看紀錄: one transaction-local session_replication_role line that writes a pre-audit invoice (audit_log is append-only); local disposable DB only.
  "src/server/j32-bill-history.integration.test.ts": "683cb9d9ea3bd35ad505b81cf1d7fde2169f034d6c430f145542cd73d814ee28",
  "src/server/mgt131-handover-schedule.integration.test.ts": "d7db027a270ecaa646b54cb26bb89a17cf7ed41455808bb8a294597623f18d20", // MGT-131-AC9 disposable tests; B-071 adds one RESET/SET LOCAL ROLE pair around the renewal producer fixture
  // Spec-Change: B-071 renewal S1 (MGT-130-AC6). The save adapter elevates to service_role only for the narrow
  // b071 prepare/record gateways on the SAME createLease transaction and returns to authenticated (db.ts svcOn pattern).
  "src/server/b071-renewal-save.ts": "2b4a07784d0abd78375ecd9f0eef6c709a65ec8c241a58fed8260fb9b8074d6b",
  "src/server/b071-renewal.integration.test.ts": "7482cede85012ee82a8ac479153e6f91e732b8c14c3bc130f0b71a5bef73d730", // disposable-DB fixtures
  "src/server/b071-renewal.test.ts": "b3d1676996b1c3e0dd2c403939c5f63f3dc7eeca63965bf76c22cb11b435cf62", // static adapter-shape assertion
  "src/server/r34-handover-schedule-fixtures.ts": "4fe9ea4fb74a075ed9d6ff8ec6f9bc8b689f1dab3bc04e55014a84e45a3fd478", // MGT-131-AC9 disposable test roles only.
  "src/server/b011-mgt110-receipts.integration.test.ts": "13152d24dd13d43d490d235288c80713df3aef17dbdbffa7c95711b220e3a3fb", // PR-097(a): integration-only service role admission.
  "src/server/b135-deposit-custodian.integration.test.ts": "13152d24dd13d43d490d235288c80713df3aef17dbdbffa7c95711b220e3a3fb", // B-135 option (c), hub #293: exact disposable-DB service role admission only.
  "src/server/b135b-custodian-settings.integration.test.ts": "1fdf19df5a91fe9ac8bc328afa6fd5996dd235354b255bdbaae65812847dbbc2", // B-135(b) storage: disposable-DB service_role command calls and the anon/authenticated/service_role table and EXECUTE denial probes only.
  "src/server/b089-ten-intent.integration.test.ts": "f04ca34fb9ae51dbbe74ee9224e8f7857a5eab8da63a3dda707564bfec34a244",
  // MGT-159 AC2: exact disposable owner/role admission ACL probes; no LINE writer.
  "src/server/b005-s4a-signup.integration.test.ts": "ed6d02d7872cb6eab3051f6e0223e07b360f9a4a2f4e185d4e130712ec3e84a6", // + review-fix probes: service_role trigger probe; replica role only to plant an inconsistent fixture the deferred check must catch
  // TEN-53 fix round 1: exact disposable-DB role fixtures; no LINE writer capability.
  "src/server/b086-screenshot-red.integration.test.ts": "13152d24dd13d43d490d235288c80713df3aef17dbdbffa7c95711b220e3a3fb",
  "src/server/b086-screenshots.integration.test.ts": "542ff34da521dc5c23b4ced37008991e08b44ad5f4d98ba7dec6525da9ae3ddc",
  "scripts/check-function-privileges.sh": "21084c8da6506f148816c5b19e20b8456746dd15231985c2ab671a1bd0b03ca5",
  "src/app/api/owner-repair-decision/request-id.test.ts": "f7d1444ed857cee6c9d32a2106ad12ec1b5ab9ac2957c13c580e740ff16431a0",
  "src/app/api/vendor-job/http-retry-fixture.ts": "f7d1444ed857cee6c9d32a2106ad12ec1b5ab9ac2957c13c580e740ff16431a0",
  "src/i18n/errors.test.ts": "e8a1c1c446e882a66b016d797750981a0898adc2e9153e55db5515c987395f2f",
  "src/lib/idv.test.ts": "134ef4eed9f19a4e3db04519495894748910228e0705fefc07f5e97cc5ea970f",
  "src/server/archived-lease-signed-pdf.integration.test.ts": "4f35dbdf92a9d3ebfbb0e7ca8e6d79cb2020d59feee3bf6e8c801fbcf35f634e",
  "src/server/auth.ts": "8c4e9ebeb77f51c7073d91e38ee80be4cf946301325b83d6b0a5851f19c47450",
  "src/server/b001-s3-bell-2.integration.test.ts": "8b649d528fc30b040951b1a3a357948bc3eef428d6aebf437e79e4f276f3f751",
  "src/server/b001-s3-bell.integration.test.ts": "6aa45896b1897ad7e7f66623b0f044add7a0b4321b39d1b75ad009d441d63a1c",
  "src/server/b001-s3-brand-flags.integration.test.ts": "baf137f0ff07fb8eddcea6c24c324fe239200aab8f99a499e2a15e975c4201eb",
  "src/server/b001-s3b-paper.integration.test.ts": "442fc4a3bb6aae6af8d8c5cf2dae3119bc6ab477f087bb2ee16017eb1445d92f",
  "src/server/b001-s3b-red.integration.test.ts": "c2820a5a7455274b35560ad6ace41ccc0b67a91595ab90b5cf5fe3cd735276ee",
  "src/server/b001-s3b-void-red.integration.test.ts": "f7d1444ed857cee6c9d32a2106ad12ec1b5ab9ac2957c13c580e740ff16431a0",
  "src/server/b001-s3b-void.integration.test.ts": "9a850d6f82dbeacaa25fb0a85d4f61463bcf9e63629ab9a34677f58440eb09dd",
  "src/server/b004-paper-delivery.integration.test.ts": "60c20cf966c91a64e63f5adb8360b19806f884080f0e8d0b8328684dd66a274b",
  // B-005 S2b (#348): lease_parties role-column updates and SET LOCAL ROLE service_role for grant checks; test-only.
  "src/server/b005-s2b-lock-order.integration.test.ts": "80d8de1901330277d97ee2b991323b60186eda8292210a4e8b537386ff3be4e9",
  // B-005 S2b (#348): UPDATE lease_parties SET role=… (party role column, not a role switch); test-only.
  "src/server/b005-s2b-web-eligibility.integration.test.ts": "c43d8de7d92dc595c024d32a68d4fcff8cc113cfd68e502fe45a30d2f7097276",
  "src/server/b007-deposit.integration.test.ts": "18dc6f63d5ffa75030c64d06dc85dddf392286d86f0e8fb325c99221670f27ad",
  "src/server/b008-monthly-rent.integration.test.ts": "af0088fd11055f1c228d6baacf7d3925787c017b58d4082360192e31526b8cd5",
  "src/server/b010-lock-order.integration.test.ts": "f7d1444ed857cee6c9d32a2106ad12ec1b5ab9ac2957c13c580e740ff16431a0",
  "src/server/b010-payment-decisions.integration.test.ts": "5e379753b4a5db5d96dff15769e2b1100a4ce731a4fb321ce956a7b4121b3c34",
  "src/server/b014-owner-net-ledger.integration.test.ts": "6f3269649f6c7cf7aead03d598921699ec57461e4ec04d09f2dac387bb287a1c",
  "src/server/b017-custom-role-governance.integration.test.ts": "de47993c035d8b98d1038ca657b6f9d7f795a25d76fe7179197f5f546091e6dd",
  "src/server/b017-custom-role-governance.ts": "662fec3701aa1475a4dd59260df9fa71570457ebce18f85855118e619bc6da13",
  "src/server/b017-entrypoints.test.ts": "b3d1676996b1c3e0dd2c403939c5f63f3dc7eeca63965bf76c22cb11b435cf62",
  "src/server/b019-tenant-thread.integration.test.ts": "6f3269649f6c7cf7aead03d598921699ec57461e4ec04d09f2dac387bb287a1c",
  "src/server/b020-tenant-account.integration.test.ts": "de86117af62788415ef663a1f44255bc1d0f78d7155a46e77348f8a790f2d6b5",
  "src/server/b022-owner-replies.integration.test.ts": "c0d95da5fd979eb36550a419fcd3960d14a450b482525c508009350d1d16921e",
  "src/server/b025-document-integrity.integration.test.ts": "65bcce6f00b739bb743a1bf849270cca3f2b1477643f20e658550793b5e2cf38",
  "src/server/b025-vendor-document-gate.integration.test.ts": "60c20cf966c91a64e63f5adb8360b19806f884080f0e8d0b8328684dd66a274b",
  "src/server/b026-closed-job-readonly.integration.test.ts": "43a3cdf5bd0ca1e2472e4c9c6642e147d108efefccea11c0c27152491583c283",
  "src/server/b026-vendor-accounts.integration.test.ts": "65e45988edef92adf36aad2f9d2f82bb420cfefd3a7d3760c878af775b3f3b60",
  "src/server/b026-vendor-estimates.integration.test.ts": "2b7b8265f2a04f570ea81ce1239396525f0a0f2d263bed3d5e4b186824c5ceb0",
  "src/server/b027-partner-consent-gate.integration.test.ts": "f497662516ca137c1ce378c3015e5980446b61022dad3ee267f2cf905868b854",
  "src/server/b027-partner-controls.integration.test.ts": "60c20cf966c91a64e63f5adb8360b19806f884080f0e8d0b8328684dd66a274b",
  "src/server/b028-delivery-claims.integration.test.ts": "0e542909371a20301d01891755f5133878572b20a46a3b748134b84e674efe4b",
  "src/server/b028-parent-lock-measurement.integration.test.ts": "f7d1444ed857cee6c9d32a2106ad12ec1b5ab9ac2957c13c580e740ff16431a0",
  "src/server/b028-repair-integrity.integration.test.ts": "f7d1444ed857cee6c9d32a2106ad12ec1b5ab9ac2957c13c580e740ff16431a0",
  "src/server/b029-usage-events.integration.test.ts": "60c20cf966c91a64e63f5adb8360b19806f884080f0e8d0b8328684dd66a274b",
  "src/server/b030-usage-subscription.integration.test.ts": "60c20cf966c91a64e63f5adb8360b19806f884080f0e8d0b8328684dd66a274b",
  "src/server/b031-upload-recovery.integration.test.ts": "aa3f03f96a083f40fb3a340c0a0b07e6a6057401cf8122dcf909ffc0f3258b9d",
  "src/server/b033-line-foundation.integration.test.ts": "61f5ebd4dfd27f6bb94fdc18a09afa7b96c8380b0cd06da24cb95cbdb4cb516e",
  "src/server/b033-line-login-link.integration.test.ts": "7241311cc47e91c2230107856ead8b72585522c2ac22cf21a2f4d5cc28ed9750",
  "src/server/b038-line-repair-pushes.integration.test.ts": "60c20cf966c91a64e63f5adb8360b19806f884080f0e8d0b8328684dd66a274b",
  "src/server/b042-today-home-schema.integration.test.ts": "6b213a704419991002758ce521aed941df01ad49e4b74f0dec8f73a3e5df0abc",
  "src/server/b056-c0-legacy.integration.test.ts": "eb924c18fb8d39c30de40dafaa34b058139ddfadcc1f9b55970c0b7ff363d275",
  "src/server/b056-pause.integration.test.ts": "60c20cf966c91a64e63f5adb8360b19806f884080f0e8d0b8328684dd66a274b",
  "src/server/b056-trial-flow.integration.test.ts": "800764e72d4be09355abfc915a9c487950bc270656ff4a83fd33f601643e5178",
  "src/server/b056-trial-schema.integration.test.ts": "f7d1444ed857cee6c9d32a2106ad12ec1b5ab9ac2957c13c580e740ff16431a0",
  "src/server/b057-s4.integration.test.ts": "800764e72d4be09355abfc915a9c487950bc270656ff4a83fd33f601643e5178",
  "src/server/b059-maint-unit-assign.integration.test.ts": "3feeb8b2f88c12a65608cf28f52b321b40e57e63631f2fe41d19e77e294946a1",
  "src/server/b064-center-destinations.integration.test.ts": "43a3cdf5bd0ca1e2472e4c9c6642e147d108efefccea11c0c27152491583c283",
  "src/server/b065-stamp.integration.test.ts": "60c20cf966c91a64e63f5adb8360b19806f884080f0e8d0b8328684dd66a274b",
  "src/server/b065-vendor-activation.integration.test.ts": "5f1da6b04edf21062174bbf63c7052dcfa740ebedd5c360ebd36c2bd7b2fb9f8",
  "src/server/b073-owner-view.ts": "baf137f0ff07fb8eddcea6c24c324fe239200aab8f99a499e2a15e975c4201eb",
  "src/server/b076-record-history.integration.test.ts": "60c20cf966c91a64e63f5adb8360b19806f884080f0e8d0b8328684dd66a274b",
  "src/server/b076a-phone-history.integration.test.ts": "a7fef4d9634637776e428ebca1e301e79ca3f27cba297644efd380ce701e9cba",
  "src/server/b088-visit-sql.integration.test.ts": "f7d1444ed857cee6c9d32a2106ad12ec1b5ab9ac2957c13c580e740ff16431a0",
  "src/server/b088-visit.integration.test.ts": "1876b603cd65f0df70d91bc4049522f80f51da1bd37435299d8c557c971077f7",
  "src/server/b088-visit.ts": "baf137f0ff07fb8eddcea6c24c324fe239200aab8f99a499e2a15e975c4201eb",
  "src/server/b090-flag-off-sql-parity.test.ts": "33aceabf4c98acc2e268b73df1df797f71cd1ff55d4c9e2d183f95cece1a7276",
  "src/server/b091-owner-rules.integration.test.ts": "f497662516ca137c1ce378c3015e5980446b61022dad3ee267f2cf905868b854",
  "src/server/b092-owner-unit.integration.test.ts": "f7d1444ed857cee6c9d32a2106ad12ec1b5ab9ac2957c13c580e740ff16431a0",
  "src/server/b092-owner-units.integration.test.ts": "f7d1444ed857cee6c9d32a2106ad12ec1b5ab9ac2957c13c580e740ff16431a0",
  "src/server/b093-owner-decided.integration.test.ts": "494bac6e883f80c39e78bc631982938b715da1fe942df43ba61d33ca11157137",
  "src/server/b095-vendor-visit.integration.test.ts": "f7d1444ed857cee6c9d32a2106ad12ec1b5ab9ac2957c13c580e740ff16431a0",
  "src/server/b097-vendor-close.integration.test.ts": "27baa1b1c02b347d069884246209ab241a654643d100ca544b135c72fa049092",
  "src/server/b101-vendor-line-match.integration.test.ts": "60c20cf966c91a64e63f5adb8360b19806f884080f0e8d0b8328684dd66a274b",
  "src/server/b104-vendor-b013-access.integration.test.ts": "e5825d364dfa2734234a2fc406df24214b14b754fe45a40d65cf42db699881f3",
  "src/server/b105-vendor-case.integration.test.ts": "60c20cf966c91a64e63f5adb8360b19806f884080f0e8d0b8328684dd66a274b",
  "src/server/b109-shared-meter.integration.test.ts": "60c20cf966c91a64e63f5adb8360b19806f884080f0e8d0b8328684dd66a274b",
  "src/server/b109b-run-split.test.ts": "daa64d487c2ee0dae3fc3d41682b073e003e674415b37d94d8edc740be1d0fde",
  "src/server/b109b-run-split.ts": "baf137f0ff07fb8eddcea6c24c324fe239200aab8f99a499e2a15e975c4201eb",
  "src/server/b109b-shared-meter-bills.integration.test.ts": "0a9259b4f98c93428c0213ab87daefed94638e24c99e430357e5b8f9de203e30",
  "src/server/b112-vendor-address.integration.test.ts": "60c20cf966c91a64e63f5adb8360b19806f884080f0e8d0b8328684dd66a274b",
  "src/server/b117-money-lines.ts": "baf137f0ff07fb8eddcea6c24c324fe239200aab8f99a499e2a15e975c4201eb",
  "src/server/b117-report-change.integration.test.ts": "1c9d868d2c2bcd4196595dc928211457f7af9a2e4646aaa4fe8388b4246d46d3",
  // UPDATE … SET role='maintenance' (a membership column, not a role switch); pinned as merged from main with B-120 (#340).
  "src/server/b120-handoff.integration.test.ts": "c3f37b624e2f974292cd315c4d73b4bcdc3b6809d645279274d972eff738e7cb",
  "src/server/b124-bill-stop.integration.test.ts": "43712cd867f3be5219a0edd732ba989e353f095a5415b550c450c7081a882b5c",
  "src/server/b3-bank-month.integration.test.ts": "0908f260c58c4174f7235160814d8c269542af1e29e98aa0961740e37bf885e6",
  "src/server/b3-income-report.integration.test.ts": "dcddc6a384d000a88f11367404a1ac56a8b8c5087828afe29b5f8e7a0c1d367e",
  "src/server/b3-money-month.integration.test.ts": "f3a66c0e91b8ef901924ac37d632ee1e17ec38db90f12321b4b2dc96a3302784",
  "src/server/b3-overdue-turns.integration.test.ts": "de07e2a97e38e0868c7afa2fbdb61de94a9ffbe4d97e25363ae5df5d716b8219",
  "src/server/b3-payment-turns.integration.test.ts": "7df94ae64614a0e60ee3cc47d05a441ad1badc0542f53b7eab24ee6998a35cea",
  "src/server/b3-property.integration.test.ts": "dcddc6a384d000a88f11367404a1ac56a8b8c5087828afe29b5f8e7a0c1d367e",
  "src/server/b3-rental-turns.integration.test.ts": "dcddc6a384d000a88f11367404a1ac56a8b8c5087828afe29b5f8e7a0c1d367e",
  "src/server/b3-tenant-one.integration.test.ts": "dcddc6a384d000a88f11367404a1ac56a8b8c5087828afe29b5f8e7a0c1d367e",
  "src/server/b3-tenants.integration.test.ts": "dcddc6a384d000a88f11367404a1ac56a8b8c5087828afe29b5f8e7a0c1d367e",
  "src/server/bank-matching.integration.test.ts": "7736c01c35fcb3a6c786aee97158da6e803df640503552cdf8b35b9e2a3fa2e0",
  // Spec-Change: center owner-direct round 3; test-only role projection and restoration checks.
  "src/server/center-owner-direct.integration.test.ts": "713bcef06853d9c88bf3a47c67d9e9edd19ee27426ed7b5481ad2f3c9ea4f0c3",
  "src/server/consents.integration.test.ts": "00c6e721c64b4f85ead653faad9c893db0f6ca974de8d39d9c8a2416686f099f",
  "src/server/db.ts": "713bcef06853d9c88bf3a47c67d9e9edd19ee27426ed7b5481ad2f3c9ea4f0c3",
  "src/server/deposit-settlement-red.integration.test.ts": "43a3cdf5bd0ca1e2472e4c9c6642e147d108efefccea11c0c27152491583c283",
  "src/server/deposit-settlement-s1b-red.integration.test.ts": "f7d1444ed857cee6c9d32a2106ad12ec1b5ab9ac2957c13c580e740ff16431a0",
  "src/server/deposit-settlement-s1b.integration.test.ts": "f7d1444ed857cee6c9d32a2106ad12ec1b5ab9ac2957c13c580e740ff16431a0",
  // B-011 S1c (#349): SET LOCAL ROLE service_role for a grant check; test-only.
  "src/server/deposit-settlement-s1c-red.integration.test.ts": "f7d1444ed857cee6c9d32a2106ad12ec1b5ab9ac2957c13c580e740ff16431a0",
  // B-011 S1c (#349): service_role grant checks, lease_parties role-column updates, session_replication_role only in fixture cleanup; test-only.
  "src/server/deposit-settlement-s1c.integration.test.ts": "7b96298a56054a54ab4ffd6a4bff1a5780bb54e211a1e32a9deb5a1520e80ca4",
  "src/server/deposit-settlement.integration.test.ts": "43a3cdf5bd0ca1e2472e4c9c6642e147d108efefccea11c0c27152491583c283",
  // MGT-172: exact transaction-local flag/receipt role pairs, no LINE writer calls.
  "src/server/domain.ts": "95b2e7adc262d680a69bd448f2b9265a389e033434de467e92ee5fc862deb559",
  "src/server/esign/b001-s2-item12-esign-rls.integration.test.ts": "8b649d528fc30b040951b1a3a357948bc3eef428d6aebf437e79e4f276f3f751",
  "src/server/esign/b001-s3a-30day.integration.test.ts": "f7d1444ed857cee6c9d32a2106ad12ec1b5ab9ac2957c13c580e740ff16431a0",
  "src/server/esign/b001-s3a-esign.integration.test.ts": "a6b5409ec6f12c06f1c60a2e957963bfd5fca3ebfa7f72ee657c8d3631459bd9",
  "src/server/esign/b001-s3a-line-red.integration.test.ts": "090e50056dccc11e0bf95e4cedee5104c189d1f66da7bf84ccab00162be6b158",
  // S3a-mail red test (#344): session_replication_role only to forge a fixture row; test-only.
  "src/server/esign/b001-s3a-mail-red.integration.test.ts": "4b8ea3f1d110e0b26240a7b72d288688f882baf443410c361bde2f98c7418a53",
  "src/server/esign/b001-s3a-red.integration.test.ts": "3df66f2982b4cc071bf4359bec87cb1462baf2cea6307b5bccbe1b7b0336f57f",
  "src/server/esign/b001-s3a30-red.integration.test.ts": "f7d1444ed857cee6c9d32a2106ad12ec1b5ab9ac2957c13c580e740ff16431a0",
  "src/server/esign/esign-privileges.integration.test.ts": "f497662516ca137c1ce378c3015e5980446b61022dad3ee267f2cf905868b854",
  "src/server/esign/esign-retention.integration.test.ts": "60c20cf966c91a64e63f5adb8360b19806f884080f0e8d0b8328684dd66a274b",
  "src/server/esign/esign-void-actor.integration.test.ts": "d06f9410c410f9b2d2b7d6102ff6c994949f2366db849847459793acfd963b1f",
  "src/server/esign/esign.integration.test.ts": "4157204c6f7cecf42f78243923a16a8cd62c7a687cade3bcf5ecb4925034e7c8",
  "src/server/first-period.integration.test.ts": "e45a3b9b1c98bba37ae1ec5558db783d0837cded5c11854a78e7aac92bc376a4",
  "src/server/function-org-guard.integration.test.ts": "cabac842965cf18282968165d5ee583d93f87cfe8acfdb41da152cce83906c1c",
  "src/server/handover.integration.test.ts": "41bb8cc2c3081a1ac1e3985aa9202c287cffd90ff28b11a4f42ada32be733678",
  "src/server/helper-execute.integration.test.ts": "de86117af62788415ef663a1f44255bc1d0f78d7155a46e77348f8a790f2d6b5",
  "src/server/id-docs.integration.test.ts": "f7d1444ed857cee6c9d32a2106ad12ec1b5ab9ac2957c13c580e740ff16431a0",
  "src/server/id-migration.integration.test.ts": "a5f185e8d143ff2bf7ac200a5bb46e9ce6ae5f5d0376e3633d73f9d0ace9455d",
  "src/server/id-purge-guard.test.ts": "ff0b111a07e81e915e9b2d476cff2068e8adfaf0767bdf87b825f8dff0a6b31b",
  "src/server/id-purge-historical.integration.test.ts": "e008f9e1949fcc6904783e9c4263b92061142b2deb3a7e049942711d1dbe8f37",
  "src/server/id-purge.integration.test.ts": "607db69bd897a7b7268c11df4a1271a5fee9c6ce57b5849891b7cfe66ea2a487",
  "src/server/income-expense.integration.test.ts": "6f3269649f6c7cf7aead03d598921699ec57461e4ec04d09f2dac387bb287a1c",
  "src/server/lpq21-sequence-grants.integration.test.ts": "dc75fcf5daa6ad225439d0b6bd6c0c0f0437a673083741d257748606ed88922d",
  "src/server/mf3-deposit-topup.integration.test.ts": "5f1da6b04edf21062174bbf63c7052dcfa740ebedd5c360ebd36c2bd7b2fb9f8",
  "src/server/monthly-rent-preview.integration.test.ts": "aea8fe594104670f4b100998fa723ff995b5ba75e5fe89570a0f0d953c6f47f5",
  "src/server/monthly-rent-writer.ts": "6f3269649f6c7cf7aead03d598921699ec57461e4ec04d09f2dac387bb287a1c",
  "src/server/move-in-preview.integration.test.ts": "08e8b65a5b2227e6b67d984f6da3b5b7d0b30165a2df7d0b4bde7863b630b138",
  "src/server/move-out-notice.test.ts": "6f3269649f6c7cf7aead03d598921699ec57461e4ec04d09f2dac387bb287a1c",
  "src/server/move-out-notice.ts": "baf137f0ff07fb8eddcea6c24c324fe239200aab8f99a499e2a15e975c4201eb",
  "src/server/notification-center-busy.integration.test.ts": "f48735067c16350781348246b83a6c7ce9a9a802215ebfbeaca4fb15dbc521fd",
  "src/server/notification-center-seed.integration.test.ts": "f98e8ac2ce869d382e5fb9e928e992c1b1ec40ca7b41175c01793c08c099e29f",
  "src/server/notification-center.integration.test.ts": "8e6d857d324417b0c2ce0d4955b1a6135809dbb69e9cbba0bd3d544886c9d7e4",
  "src/server/notification-center.ts": "43a3cdf5bd0ca1e2472e4c9c6642e147d108efefccea11c0c27152491583c283",
  "src/server/notification-event-families.integration.test.ts": "6ddf4995af3542011e8fac4e9ed6197e43b2b15a70c7a4883bc97c67d85aec0d",
  "src/server/notification-event-producers.ts": "713bcef06853d9c88bf3a47c67d9e9edd19ee27426ed7b5481ad2f3c9ea4f0c3",
  "src/server/org-scope-rpc.integration.test.ts": "60c20cf966c91a64e63f5adb8360b19806f884080f0e8d0b8328684dd66a274b",
  "src/server/paper-lease-versions.integration.test.ts": "74fdd88fe9758709015022240ba90cfb22076a2c65d1003c7278546acfc8b54a",
  "src/server/partner-consent.integration.test.ts": "11a7a7c8a5260d31391ca9daaaff5181bf85529187fed03bdd167a1d5e27ed80",
  "src/server/partner-consent.ts": "f7d1444ed857cee6c9d32a2106ad12ec1b5ab9ac2957c13c580e740ff16431a0",
  "src/server/payee-gateway.integration.test.ts": "7d6d1aa4891ec01cc58ca82b251d11d6e969980b1371ca951877f2652d0cbaa2",
  "src/server/payee.ts": "f7d1444ed857cee6c9d32a2106ad12ec1b5ab9ac2957c13c580e740ff16431a0",
  "src/server/payment-center-events.integration.test.ts": "437a68e32e1e07830e60a9a4d189aeee2e69a66b34e0ee4e14d70d833cd6c30c",
  // Spec-Change: center owner-direct fix (CoS 12/09), round 3: leave() restores only the captured entry role
  // in finally (including on denials). Against main this adds only the captured-role restore
  // `SET LOCAL ROLE service_role` (owner-confirm path); no product code enters a role the caller did not have.
  "src/server/payment-center-events.ts": "713bcef06853d9c88bf3a47c67d9e9edd19ee27426ed7b5481ad2f3c9ea4f0c3",
  // Test-only: asserts (as strings) that the center gate restores the captured authenticated role.
  "src/server/payment-center-roles.test.ts": "de86117af62788415ef663a1f44255bc1d0f78d7155a46e77348f8a790f2d6b5",
  "src/server/payment-result-events.ts": "6f3269649f6c7cf7aead03d598921699ec57461e4ec04d09f2dac387bb287a1c",
  "src/server/payment-result-flow.integration.test.ts": "6f3269649f6c7cf7aead03d598921699ec57461e4ec04d09f2dac387bb287a1c",
  "src/server/payment-result-guard.integration.test.ts": "5fba438a35787c61ca8dc05582feff77ad03d8a74ab2077548187317642bfc7c",
  "src/server/payment-result-utility-locks.integration.test.ts": "43a3cdf5bd0ca1e2472e4c9c6642e147d108efefccea11c0c27152491583c283",
  "src/server/period-due-components.ts": "6f3269649f6c7cf7aead03d598921699ec57461e4ec04d09f2dac387bb287a1c",
  // S3a-mail (#344): SET LOCAL ROLE authenticated/service_role to test invite RLS and purge grants; test-only.
  "src/server/portal-invite-role.test.ts": "35455b23423d7382ba2ff57af894e894db39309673704691b12ed891fab74048",
  "src/server/portal-invite.integration.test.ts": "a6ba83325ba1f1470b98395d622d83a530d1913bc403ebc1d31ed3f582bf1c70",
  "src/server/portal-invite.test.ts": "e8a1c1c446e882a66b016d797750981a0898adc2e9153e55db5515c987395f2f",
  "src/server/portal-invite.ts": "2493eb99ce7779475541b015a25d2282dbd04e54a3cdbfe466e636c428ef7ec3",
  "src/server/pr026-anon-grants.integration.test.ts": "dcddc6a384d000a88f11367404a1ac56a8b8c5087828afe29b5f8e7a0c1d367e",
  "src/server/pr029-default-privileges.integration.test.ts": "0e30349e6b4bcf6b689dca638e23ffe88943a0a2d365e1223179c06db89bca72",
  "src/server/prop04-consent-records.integration.test.ts": "65bcce6f00b739bb743a1bf849270cca3f2b1477643f20e658550793b5e2cf38",
  "src/server/prop05-flag-audit.integration.test.ts": "f7d1444ed857cee6c9d32a2106ad12ec1b5ab9ac2957c13c580e740ff16431a0",
  "src/server/prop06-recipient-channels.integration.test.ts": "6f3269649f6c7cf7aead03d598921699ec57461e4ec04d09f2dac387bb287a1c",
  "src/server/prop07-usage-source-ids.integration.test.ts": "60c20cf966c91a64e63f5adb8360b19806f884080f0e8d0b8328684dd66a274b",
  "src/server/record-archive-admission.integration.test.ts": "2bb6f5af30979d0c635465a24653db8b4ef859a08023201cd1639db38c4e9e7c",
  "src/server/reminder-foundation.integration.test.ts": "49abceb86b59d7895373f53144b65e61f4dd872ed0844d2272c2a1507f8b56ef",
  "src/server/repair-approval-reads.integration.test.ts": "84513a8683422e6ab9fb39dff9c70acd7c6a1e4cdef865570ffbf8fd3449c7af",
  "src/server/repair-approval.integration.test.ts": "60c20cf966c91a64e63f5adb8360b19806f884080f0e8d0b8328684dd66a274b",
  "src/server/repair-owner-default.integration.test.ts": "13152d24dd13d43d490d235288c80713df3aef17dbdbffa7c95711b220e3a3fb",
  "src/server/repair-owner-override.integration.test.ts": "13152d24dd13d43d490d235288c80713df3aef17dbdbffa7c95711b220e3a3fb",
  "src/server/repair-owner-override.ts": "13152d24dd13d43d490d235288c80713df3aef17dbdbffa7c95711b220e3a3fb",
  "src/server/repair-owner-policy.integration.test.ts": "60c20cf966c91a64e63f5adb8360b19806f884080f0e8d0b8328684dd66a274b",
  "src/server/repair-owner-policy.ts": "f8976a6c23b60aecaf7039b6f5578af4808789d71f78b9d95ef9065cff7033a8",
  "src/server/rls.test.ts": "e51ff88b42495dbb605f4aea28e8d8a45ed0688a72b0e76179d2518cc8502cf6",
  "src/server/rpc-exposure.test.ts": "b98b587e55980d39fa6a36c54848f7539ce5f8aec67f5b7ea8248f9b506502c3",
  "src/server/s3-b026-photo-refs.integration.test.ts": "f7d1444ed857cee6c9d32a2106ad12ec1b5ab9ac2957c13c580e740ff16431a0",
  "src/server/s3-lock-bounds.integration.test.ts": "43a3cdf5bd0ca1e2472e4c9c6642e147d108efefccea11c0c27152491583c283",
  "src/server/s3-portal-invite-takeover.integration.test.ts": "9bcbed2c4ccf87d9108c1ca8246ca1d7e7d8575252acca0c29c4528ae22dd4c5",
  "src/server/sandbox-rls.test.ts": "13818dc93acbab30622c12c88cee45c659e997a43101e855c305b2145772b5cd",
  "src/server/session-identity.integration.test.ts": "af0088fd11055f1c228d6baacf7d3925787c017b58d4082360192e31526b8cd5",
  "src/server/staff-profile.integration.test.ts": "c14b610cfe06419407dff141ea693a0e4d23c07b834e22976c11da549780c99a",
  "src/server/staff-profile.ts": "13152d24dd13d43d490d235288c80713df3aef17dbdbffa7c95711b220e3a3fb",
  "src/server/staging-config.test.ts": "c0b1d629ee5702c4bbbc7d7fa23205a9c244fce031485156cb6b04c61afd0dc5",
  "src/server/statement-preview.integration.test.ts": "6f3269649f6c7cf7aead03d598921699ec57461e4ec04d09f2dac387bb287a1c",
  "src/server/team-invite-allowlist.test.ts": "577cc8ec5e7e0dee6ed7958895448e120001c5db23f1405341fe283bed8d0874",
  "src/server/team-invite-link.integration.test.ts": "e2ef438ab53ff955528ca1022cc805fdb5cf2096809e1eaf63526599ba71fc85",
  "src/server/tenant-directory-edit.integration.test.ts": "f1b0f41bfac5c6500a3bed76fc7caf96e6bc4db02ac16071607248f1c68eeda2",
  "src/server/tenant-directory-edit.ts": "090e50056dccc11e0bf95e4cedee5104c189d1f66da7bf84ccab00162be6b158",
  "src/server/tenant-directory.integration.test.ts": "81cc4d48267738f30238e21e69a70e6c82079419b7cd8c698cbedc2e3ab9ac3a",
  "src/server/tenant-history-signed-route.integration.test.ts": "49740a6527fb02dbaaf9fa2e5ec0dde00164aac44fa168a586de599977e87d92",
  "src/server/tenant-lease-history.integration.test.ts": "a6ee5fc6351925bd8fce1f7067f7d9b86952ef5f9554ac601d79c3da510098e7",
  "src/server/tenant-payment-history.ts": "2b4a07784d0abd78375ecd9f0eef6c709a65ec8c241a58fed8260fb9b8074d6b",
  "src/server/tenant-signed-pdf-download-audit.integration.test.ts": "237dddd8c2693246d2134ef3be4b521197c94a7ae11e3650f2c3c28aff869ad6",
  "src/server/tenant-signed-pdf-route.integration.test.ts": "49740a6527fb02dbaaf9fa2e5ec0dde00164aac44fa168a586de599977e87d92",
  "src/server/tenant-signed-pdf.integration.test.ts": "88bbceae9a0cb5d7a6f199e90e00eab3df4f8ad3092f4e45eccd7de7ee68cc0c",
  // PLT-34: one expected authenticated role statement in the fake-client trace.
  "src/server/tx-wrapper.test.ts": "6f3269649f6c7cf7aead03d598921699ec57461e4ec04d09f2dac387bb287a1c",
  "src/server/usage-events.test.ts": "562b01f324010ddd6624ca6826ca60d16eba39a3199c737d7b48cf973eaa9601",
  "src/server/usage-events.ts": "89c2cd2e8bd02316159f9d2197918297613195b3490ef890d341b57b33dc5849",
  "src/server/utility-migration.integration.test.ts": "6f3269649f6c7cf7aead03d598921699ec57461e4ec04d09f2dac387bb287a1c",
  "src/server/vendor-batch-migration.integration.test.ts": "038010d3129e3b44a3663f93c3e4e3133cc5f99eddebe0cc06f68b5a5cd00702",
  "src/server/vendor-batch.integration.test.ts": "fc72dfbcc8195ed5fecc8d4ea91b1b401608107c5227496c5367a287debe2696",
  "src/server/vendor-repair.integration.test.ts": "f7d1444ed857cee6c9d32a2106ad12ec1b5ab9ac2957c13c580e740ff16431a0"
};
