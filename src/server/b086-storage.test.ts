import assert from 'node:assert/strict';
import test from 'node:test';
import { screenshotBytes, screenshotMeta } from './b086-storage';
// TEN-53-AC2/6: validation precedes any storage write.
const png = new Uint8Array([137,80,78,71,13,10,26,10,0]);
test('TEN-53-AC2 image metadata and received bytes agree', () => {
  assert.match(screenshotBytes(png, 'image/png', png.length), /^[a-f0-9]{64}$/);
  for (const mime of ['application/pdf','image/svg+xml','text/html','image/gif']) assert.throws(() => screenshotMeta(mime, 9));
  for (const n of [0,-1,5242881,1.5,NaN]) assert.throws(() => screenshotMeta('image/png', n));
  assert.doesNotThrow(() => screenshotMeta('image/webp',5242880));
  assert.throws(() => screenshotBytes(png,'image/jpeg',png.length));
  assert.throws(() => screenshotBytes(png,'image/png',png.length+1));
  assert.throws(() => screenshotBytes(new Uint8Array(),'image/png',0));
  assert.throws(() => screenshotBytes(Buffer.from('%PDF-1.4'),'application/pdf',8));
  const max = new Uint8Array(5242880); max.set(png);
  assert.match(screenshotBytes(max,'image/png',max.length), /^[a-f0-9]{64}$/);
  assert.throws(() => screenshotBytes(new Uint8Array(5242881),'image/png',5242881));
  for (const [mime, bytes] of [['image/jpeg',[255,216,255,224]], ['image/webp',[82,73,70,70,4,0,0,0,87,69,66,80]]] as const)
    assert.match(screenshotBytes(new Uint8Array(bytes),mime,bytes.length), /^[a-f0-9]{64}$/);
});

test('TEN-53-AC6 seal never upserts and verifies independent readback on retries',async()=>{
  const {sealScreenshotObject}=await import('./b086-storage');
  const oldFetch=globalThis.fetch, oldUrl=process.env.SUPABASE_URL, oldKey=process.env.SUPABASE_SERVICE_ROLE_KEY;
  process.env.SUPABASE_URL='https://storage.invalid';process.env.SUPABASE_SERVICE_ROLE_KEY='synthetic-test-only';
  let corrupt=false;const methods:string[]=[];
  globalThis.fetch=async(_input,init)=>{
    methods.push(init?.method ?? '');
    if(init?.method==='POST') { assert.equal((init.headers as Record<string,string>)['x-upsert'],'false');return new Response(null,{status:409}); }
    return new Response(Buffer.from(corrupt?new Uint8Array(png.length):png));
  };
  try{
    await sealScreenshotObject('org/synthetic/payment-reports/synthetic/sealed',png,'image/png',screenshotBytes(png,'image/png',png.length));
    assert.deepEqual(methods,['POST','GET']);corrupt=true;
    await assert.rejects(sealScreenshotObject('org/synthetic/payment-reports/synthetic/sealed',png,'image/png',screenshotBytes(png,'image/png',png.length)));
  }finally{globalThis.fetch=oldFetch;if(oldUrl===undefined)delete process.env.SUPABASE_URL;else process.env.SUPABASE_URL=oldUrl;if(oldKey===undefined)delete process.env.SUPABASE_SERVICE_ROLE_KEY;else process.env.SUPABASE_SERVICE_ROLE_KEY=oldKey;}
});
