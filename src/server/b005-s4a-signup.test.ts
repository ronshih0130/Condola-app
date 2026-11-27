import test from "node:test";
import assert from "node:assert/strict";
import { signupFlagValue, maskSignupEmail, firmContinuation } from "./signup-v3-policy";

test("MGT-159 AC2: absent/malformed flags are OFF", () => {
  for (const value of [null, undefined, true, {}, { enabled: "true" }, { enabled: 1 }]) assert.equal(signupFlagValue(value), false);
  assert.equal(signupFlagValue({ enabled: true }), true);
});
test("MGT-159 AC1: confirmed mid-signup user reenters password enrollment after ON", () => {
  assert.equal(firmContinuation(false, true), "start");
  assert.equal(firmContinuation(false, false), "legacy");
  assert.equal(firmContinuation(true, false), "unavailable");
  assert.equal(firmContinuation(true, true), "v3");
});
test("MGT-161 AC1: waiting email is masked before rendering", () => {
  assert.equal(maskSignupEmail("company@example.test"), "c***@example.test");
  assert.equal(maskSignupEmail("bad"), "***");
});

import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
const read=(path:string)=>readFileSync(path,"utf8");
test("MGT-159 AC2: sandbox insert cannot copy admission; authoritative gate is metadata-independent",()=>{
  const sandbox=read('src/server/sandbox.ts');
  assert.doesNotMatch(sandbox,/signup_admission_state/);
  const sql=read('supabase/migrations/20261127110000_b005_s4a_signup.sql');
  const body=sql.split('CREATE OR REPLACE FUNCTION app.b056_member_paused')[1].split('$$')[1];
  assert.doesNotMatch(body,/b005_signup_cohorts|b005_firm_admissions|app\.is_member/);
  assert.ok(body.indexOf("v_admission = 'pending'")<body.indexOf("f.key = 'pricing_trial'"));
  assert.equal(createHash('md5').update(body).digest('hex'),'a63cb3b96118eb38c4b64bd3a21de396');
});
test("MGT-159 AC1: no auth.users row locks, all enrollment/create callers share the advisory key",()=>{
  const source=read('src/server/signup-admission.ts');
  assert.match(source,/pg_advisory_xact_lock\(hashtextextended\('b005\/signup-user\/'/);
  assert.ok(source.indexOf('await lockSignupUser(client, userId)')<source.indexOf('const members ='));
  assert.match(read('src/server/signup.ts'),/await guardSignupUser\(client, input.userId, input.v3 === true\)/);
});
