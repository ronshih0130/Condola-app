import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { B065_FONT_ID, B065_GENERATOR_VERSION, StampGenerationError, b065FontLoader, generateVendorStamp } from "./b065-stamp-generator";
import { parseSaveStampInput, parseStampSvg, stampSha256, STAMP_SVG_MAX_BYTES, type StampInputs } from "./b065-stamp";

const kaiPath="public/fonts/LXGWWenKaiTC-Regular-Big5-subset.ttf";
const fallbackPath="public/fonts/DroidSansFallback-subset.ttf";
const original: StampInputs={name:"測試範例",tax_id:"00000000",representative:"測試人員",address:"測試路一段 1 號",phone_e164:"+886200000000"};
const snapshot=(changes:Partial<StampInputs>={})=>({inputs:{...original,...changes},inputsFit:true,inputsSha256:"a".repeat(64)});
const fontReads={kai:0,fallback:0};
const offlineFonts=b065FontLoader(async()=>{fontReads.kai++;return readFileSync(kaiPath);},async()=>{fontReads.fallback++;return readFileSync(fallbackPath);});
const reject=(code:StampGenerationError["code"])=>(err:unknown)=>err instanceof StampGenerationError&&err.code===code;

test("VEN-18 AC6 / PR-040: approved direction-1 geometry, paths-only, exact P1 payload and deterministic bytes with real pinned faces",async()=>{
  const result=await generateVendorStamp(snapshot(),offlineFonts);
  const replay=await generateVendorStamp(snapshot(),offlineFonts);
  assert.deepEqual(result,replay);
  assert.equal(stampSha256(result.svg),"7407fa44a956dce6b3cc0956ac0261884e6563fb66e4787f7d69d6541f474e39");
  assert.equal(result.fontId,B065_FONT_ID);
  assert.equal(result.generatorVersion,B065_GENERATOR_VERSION);
  assert.equal(result.inputsSha256,"a".repeat(64));
  assert.deepEqual(result.fallbackCodepoints,[]);
  assert.equal(parseStampSvg(result.svg),result.svg);
  assert.match(result.svg,/viewBox="0 0 52\.8 29\.75" width="52\.8mm" height="29\.75mm"/);
  assert.equal((result.svg.match(/<rect /g)??[]).length,2);
  assert.equal((result.svg.match(/<path fill="#B31B1B"/g)??[]).length,10);
  assert.equal((result.svg.match(/<path fill="#5A5A5A"/g)??[]).length,1);
  assert.doesNotMatch(result.svg,/<(?:text|image|style|script)\b|href=|測試|00000000|系統產生的印章/);
  assert.ok(Buffer.byteLength(result.svg)<STAMP_SVG_MAX_BYTES);
  assert.deepEqual(parseSaveStampInput({requestId:"015e34c5-34b0-4b33-8bed-1e66a80fef8a",...result}),{requestId:"015e34c5-34b0-4b33-8bed-1e66a80fef8a",...result});
  assert.deepEqual(fontReads,{kai:1,fallback:0});
});

test("PR-040 Q4: optional rows are not fabricated, +886 is a display-only conversion, long name wraps to two lines then refuses rather than clips",async()=>{
  const minimal=await generateVendorStamp(snapshot({tax_id:null,representative:null,address:null,phone_e164:null}),offlineFonts);
  assert.match(minimal.svg,/viewBox="0 0 44\.8 15\.2"/);
  assert.equal((minimal.svg.match(/<path fill="#B31B1B"/g)??[]).length,2);
  const national=await generateVendorStamp(snapshot({phone_e164:"0200000000"}),offlineFonts);
  const international=await generateVendorStamp(snapshot(),offlineFonts);
  assert.equal(national.svg,international.svg);
  const wrapped=await generateVendorStamp(snapshot({name:"測".repeat(20)}),offlineFonts);
  assert.match(wrapped.svg,/viewBox="0 0 52\.8 34\.5"/);
  assert.equal((wrapped.svg.match(/<path fill="#B31B1B"/g)??[]).length,11);
  await assert.rejects(generateVendorStamp(snapshot({name:"測".repeat(100)}),offlineFonts),reject("stamp_layout_limit"));
});

test("VEN-18 AC7: exact fallback records one sorted code point for multiple occurrences; absent from both refuses",async()=>{
  const result=await generateVendorStamp(snapshot({name:"丂測試丂"}),offlineFonts);
  assert.deepEqual(result.fallbackCodepoints,[19970]);
  assert.equal(parseStampSvg(result.svg),result.svg);
  assert.equal(fontReads.fallback,1);
  await assert.rejects(generateVendorStamp(snapshot({name:"😀測試"}),offlineFonts),reject("stamp_glyph_missing"));
  assert.equal(fontReads.fallback,1);
});

test("S4: malformed, over-budget, control/separator/private-use and missing-name inputs refuse before either font read",async()=>{
  let reads=0;
  const unread=b065FontLoader(async()=>{reads++;throw new Error("font must not read");},async()=>{reads++;throw new Error("font must not read");});
  for(const input of [
    {...snapshot(),inputsFit:false},
    {...snapshot(),inputsSha256:null},
    {...snapshot(),inputsSha256:"not-a-sha"},
    {...snapshot(),inputs:null},
    snapshot({name:null}),
    snapshot({name:""}),
    snapshot({name:"測".repeat(161)}),
    snapshot({name:"測\n試"}),
    snapshot({name:"測\u2028試"}),
    snapshot({name:"測\uE000試"}),
    snapshot({name:"測\u{F0000}試"}),
    snapshot({name:"測\uD800試"}),
  ]) await assert.rejects(generateVendorStamp(input,unread),reject("stamp_input_limit"));
  assert.equal(reads,0);
});

test("pinned face loader rejects incorrect bytes and retries on next independent request; parallel previews share one parse",async()=>{
  let loads=0;
  const fonts=b065FontLoader(async()=>{loads++;return loads===1?new Uint8Array(1):readFileSync(kaiPath);},async()=>readFileSync(fallbackPath));
  await assert.rejects(generateVendorStamp(snapshot(),fonts),reject("stamp_font_unavailable"));
  const [a,b]=await Promise.all([generateVendorStamp(snapshot(),fonts),generateVendorStamp(snapshot(),fonts)]);
  assert.equal(loads,2);
  assert.equal(a.svg,b.svg);
});

test("static primary uses configured server asset, no redirects, exact byte limit and pinned hash, no external call in test",async(t)=>{
  const old=process.env.APP_URL;
  process.env.APP_URL="https://example.invalid";
  t.after(()=>{if(old===undefined)delete process.env.APP_URL;else process.env.APP_URL=old;});
  let requests=0;
  const bytes=readFileSync(kaiPath);
  t.mock.method(globalThis,"fetch",async (url:URL,options:RequestInit)=>{
    requests++;
    assert.equal(url.href,"https://example.invalid/fonts/LXGWWenKaiTC-Regular-Big5-subset.ttf");
    assert.equal(options.redirect,"manual"); // Workerd rejects "error"; do not follow any redirect.
    if(requests===1)return new Response(null,{status:302,headers:{Location:"https://example.invalid/other"}});
    if(requests===2)return new Response(new Uint8Array(bytes.length+1));
    return new Response(new Uint8Array(bytes));
  });
  const fonts=b065FontLoader();
  await assert.rejects(generateVendorStamp(snapshot(),fonts),reject("stamp_font_unavailable"));
  assert.equal(requests,1,"redirect refused before retry");
  await assert.rejects(generateVendorStamp(snapshot(),fonts),reject("stamp_font_unavailable"));
  const result=await generateVendorStamp(snapshot(),fonts);
  assert.equal(stampSha256(result.svg),"7407fa44a956dce6b3cc0956ac0261884e6563fb66e4787f7d69d6541f474e39");
  assert.equal(requests,3);
});
