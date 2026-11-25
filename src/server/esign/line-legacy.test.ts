import assert from 'node:assert/strict';
import test from 'node:test';
import type { Client } from 'pg';
import { createLineFlow, lineSessionOn, flowOn,verifyFlowOn,sessionFromFlowOn,type LineFlow } from '../line/login-link';
import { finishVendorFlowOn } from '../line/vendor-scope';
import { vendorMatchContextOn,vendorMatchReviewOn } from '../line/vendor-match';
const flow={kind:'esign_identity'} as LineFlow;
test('S3ALINE-AUTH-6 direct shared B033 readers refuse e-sign kind before channel/admission/provider/session/binding writes',async()=>{
  const calls:string[]=[];
  const c={query:async(sql:string)=>{calls.push(sql);if(sql.startsWith('SELECT * FROM app.b033_line_flows'))return {rows:[flow]};throw new Error('side effect');}} as unknown as Client;
  const noDb={query:async()=>{throw new Error('side effect');}} as unknown as Client;
  const noSecret=async()=>{throw new Error('provider');};
  const denied=(work:Promise<unknown>)=>assert.rejects(work,{message:'not_found'});
  await denied(flowOn(c,'synthetic',{browser:'synthetic',csrf:'synthetic'}));
  await denied(vendorMatchContextOn(c,'synthetic',{browser:'synthetic',csrf:'synthetic'}));
  assert.equal(calls.length,2);
  await denied(verifyFlowOn(noDb,flow,'synthetic',noSecret,true));
  await denied(lineSessionOn(noDb,flow,"u","i",{} as never));
  await denied(sessionFromFlowOn(noDb,flow,{} as never,{}));
  await denied(finishVendorFlowOn(noDb,flow));
  await denied(vendorMatchReviewOn(noDb,flow,'list'));
  await denied(createLineFlow({purpose:'esign_identity'} as never,{browser:'synthetic',csrf:'synthetic'}));
});

test('S3ALINE-AUTH-6 all flow-loading adapters declare an e-sign refusal (including vendor bootstrap/job)',async()=>{
  const {readFileSync}=await import('node:fs');
  for(const path of ['login-link.ts','vendor-match.ts','vendor-job-routes.ts','bootstrap.ts']){
    const source=readFileSync(`src/server/line/${path}`,'utf8');
    assert.match(source,/(?:f|row)\.kind === "esign_identity"/,path);
  }
});
