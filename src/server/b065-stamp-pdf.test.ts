import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { PDFDocument, type PDFPage } from "pdf-lib";
import { b065FontLoader, generateVendorStamp } from "./b065-stamp-generator";
import { drawStampSvg } from "./b065-stamp-pdf";
import { stampSha256 } from "./b065-stamp";

const fonts=b065FontLoader(async()=>readFileSync("public/fonts/LXGWWenKaiTC-Regular-Big5-subset.ttf"),async()=>readFileSync("public/fonts/DroidSansFallback-subset.ttf"));
const input={inputs:{name:"測試範例",tax_id:"00000000",representative:"測試人員",address:"測試路一段 1 號",phone_e164:"+886200000000"},inputsFit:true,inputsSha256:"a".repeat(64)};
const box={x:10,y:20,width:110,height:80};

test("VEN-18 AC6: immutable generator bytes draw two vector frames and every path, centered and bottom-aligned to caller's explicit box",async()=>{
  const art=await generateVendorStamp(input,fonts);
  const rects: Parameters<PDFPage["drawRectangle"]>[0][]=[];
  const paths: Array<{d:string;options:Parameters<PDFPage["drawSvgPath"]>[1]}>=[];
  const page={drawRectangle:(opts: Parameters<PDFPage["drawRectangle"]>[0])=>{rects.push(opts);},drawSvgPath:(d:string,options:Parameters<PDFPage["drawSvgPath"]>[1])=>{paths.push({d,options});}};
  const result=drawStampSvg(page,art.svg,stampSha256(art.svg),box);
  assert.equal(result.width,110);
  assert.equal(result.x,10);
  assert.equal(result.y,20);
  assert.ok(result.height<80);
  assert.equal(rects.length,2);
  assert.equal(paths.length,11);
  assert.equal(paths[0].options?.x,10);
  assert.equal(paths[0].options?.y,20+result.height);
  assert.equal(paths[0].options?.scale,110/52.8);
  assert.deepEqual(paths.map(p=>p.d),Array.from(art.svg.matchAll(/<path fill="[^"]+" d="([^"]+)"\/>/g),m=>m[1]));
});

test("VEN-18: recheck the full artifact digest before drawing; non-generator shape or unsupported path fails without page mutation",async()=>{
  const art=await generateVendorStamp(input,fonts);
  let calls=0;
  const page={drawRectangle:()=>{calls++;},drawSvgPath:()=>{calls++;}};
  assert.throws(()=>drawStampSvg(page,art.svg,"f".repeat(64),box),/stamp_pdf_invalid_art/);
  const invalid=art.svg.replace(/<path fill="#5A5A5A" d="[^"]+"\/>/,"");
  assert.throws(()=>drawStampSvg(page,invalid,stampSha256(invalid),box),/stamp_pdf_invalid_art/);
  assert.throws(()=>drawStampSvg(page,art.svg,stampSha256(art.svg),{...box,width:0}),/stamp_pdf_invalid_box/);
  assert.equal(calls,0);
});

test("PDF rendering uses the actual pinned generator's outline paths, including fallback and two-line long-name cases",async()=>{
  const snapshots=[input,{...input,inputs:{...input.inputs,name:"丂測試丂"}},{...input,inputs:{...input.inputs,name:"測".repeat(20)}}];
  for(const s of snapshots){
    const art=await generateVendorStamp(s,fonts);
    const pdf=await PDFDocument.create();
    const page=pdf.addPage([200,150]);
    drawStampSvg(page,art.svg,stampSha256(art.svg),box);
    const bytes=await pdf.save();
    const parsed=await PDFDocument.load(bytes);
    assert.equal(parsed.getPageCount(),1);
    assert.ok(bytes.length>10000);
  }
});
