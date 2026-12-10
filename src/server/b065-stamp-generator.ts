import * as fontkitModule from "@pdf-lib/fontkit";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { parseStampSvg, STAMP_SVG_MAX_BYTES, type StampArtInput, type StampInputs, type StampPreview } from "./b065-stamp";
import { logStampFailure } from "./b065-stamp-errors";

/**
 * B-065 P2 — approved direction-1 printed receipt stamp (VEN-18-AC6/7, PR-040).
 * Render only the canonical inputs already admitted by the P1 server gateway.
 * This module has no writer, request handler, client-vector input, or issuance side effect.
 */
const RED = "#B31B1B", CAPTION = "#5A5A5A";
const CAPTION_TEXT = "系統產生的印章";
const FONT_PATH = "/fonts/LXGWWenKaiTC-Regular-Big5-subset.ttf";
const KAI_BYTES = 9227388;
const KAI_SHA = "0cf7196012d5d2f1c94e66129d10957aac2d8bec1390cdea202dc8f397994de3";
const FALLBACK_BYTES = 2810796;
const FALLBACK_SHA = "2fad7e4880d165f191bd016b19f132cf302f5641dc2b60ec59bf147cf232130b";
export const B065_FONT_ID = "LXGWWenKaiTC-v1.530-Big5-0cf71960+DroidSansFallback-2fad7e48";
export const B065_GENERATOR_VERSION = "direction1-v1";
type Box = { minX: number; minY: number; maxX: number; maxY: number };
type Command = { command: string; args: number[] };
type Glyph = { id: number; advanceWidth: number; bbox: Box; path: { commands: Command[] } };
type Face = { unitsPerEm: number; hasGlyphForCodePoint(cp: number): boolean; glyphForCodePoint(cp: number): Glyph };
type Fonts = { kai: () => Promise<Face>; fallback: () => Promise<Face> };
type Input = Pick<StampPreview, "inputs" | "inputsSha256" | "inputsFit">;

export class StampGenerationError extends Error {
  constructor(readonly code: "stamp_input_limit" | "stamp_glyph_missing" | "stamp_layout_limit" | "stamp_font_unavailable") {
    super(code); this.name = "StampGenerationError";
  }
}
function inputRows(source: Input) {
  if (!source.inputsFit || !source.inputs || !source.inputsSha256 || !/^[a-f0-9]{64}$/.test(source.inputsSha256)) {
    throw new StampGenerationError("stamp_input_limit");
  }
  const inputs: StampInputs = source.inputs;
  const values = [inputs.name, inputs.tax_id, inputs.representative, inputs.address, inputs.phone_e164];
  let count = 0;
  for (const value of values) {
    if (value === null) continue;
    if (typeof value !== "string" || !value || /[\p{Cc}\p{Co}\p{Cs}\p{Zl}\p{Zp}\u{F0000}-\u{10FFFF}]/u.test(value)) {
      throw new StampGenerationError("stamp_input_limit");
    }
    count += Array.from(value).length;
  }
  if (count > 160 || !inputs.name) throw new StampGenerationError("stamp_input_limit");
  // Display formatting only: preserve the gateway's original digest and all other input bytes.
  const phone = inputs.phone_e164 && /^\+886\d+$/.test(inputs.phone_e164)
    ? "0" + inputs.phone_e164.slice(4) : inputs.phone_e164;
  const rows: Array<[string, string]> = [["名稱", inputs.name]];
  if (inputs.tax_id !== null) rows.push(["統一編號", inputs.tax_id]);
  if (inputs.representative !== null) rows.push(["負責人", inputs.representative]);
  if (inputs.address !== null) rows.push(["地址", inputs.address]);
  if (phone !== null) rows.push(["電話", phone]);
  return rows;
}
function padLabel(s: string) {
  return s.length === 2 ? s[0] + "\u3000" + s[1] : s.length === 3 ? s.split("").join(" ") : s;
}
function parseFace(bytes: Uint8Array, length: number, hash: string): Face {
  let stage: "length" | "hash" | "parse" = "length";
  try {
    if (bytes.length !== length) throw new Error("font length");
    stage = "hash";
    if (createHash("sha256").update(bytes).digest("hex") !== hash) throw new Error("font hash");
    stage = "parse";
    const mod = fontkitModule as unknown as { create?: (bytes: Uint8Array) => Face; default?: { create: (bytes: Uint8Array) => Face } };
    const face = (mod.default ?? mod).create!(bytes);
    if (!Number.isFinite(face.unitsPerEm) || face.unitsPerEm <= 0) throw new Error("invalid units");
    return face;
  } catch (error) {
    logStampFailure("b065_stamp_font", stage, error);
    throw new StampGenerationError("stamp_font_unavailable");
  }
}

function isWorkerRuntime() {
  return typeof navigator !== "undefined" && navigator.userAgent === "Cloudflare-Workers";
}

async function fetchKaiAsset(): Promise<Response> {
  // Synchronous context lookup (as in unit-qr-ingress): no dev proxy or
  // network initialization. Missing context is normal in plain Node only.
  let context;
  try { context = getCloudflareContext(); }
  catch (error) { if (isWorkerRuntime()) throw error; }
  if (context) {
    const assets = context.env.ASSETS;
    if (!assets) throw new Error("missing ASSETS");
    // The binding matches only the path in the current version's assets.
    // Never recurse through the public Worker hostname or forward request data.
    return assets.fetch(new Request(new URL(FONT_PATH, "https://assets.local"), { redirect: "manual" }));
  }
  const origin = process.env.APP_URL;
  if (!origin) throw new Error("missing APP_URL");
  const base = new URL(origin);
  if (!["https:", "http:"].includes(base.protocol) || base.username || base.password) throw new Error("invalid APP_URL");
  return fetch(new URL(FONT_PATH, base), { redirect: "manual" });
}

/** Read only the exact, pinned static asset from existing server configuration; never a request URL. */
async function staticKaiBytes(): Promise<Uint8Array> {
  let stage: "fetch" | "length" = "fetch";
  let status: number | undefined;
  try {
    // Workerd supports manual, not error. Reject all non-success statuses without following a redirect.
    const response = await fetchKaiAsset();
    status = response.status;
    if (status !== 200 || !response.body) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error("font response");
    }
    const reader = response.body.getReader();
    const bytes = new Uint8Array(KAI_BYTES);
    let offset = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (offset + value.length > bytes.length) {
          stage = "length";
          throw new Error("font length");
        }
        bytes.set(value, offset); offset += value.length;
      }
    } catch (error) {
      await reader.cancel().catch(() => undefined);
      throw error;
    } finally { reader.releaseLock(); }
    stage = "length";
    if (offset !== bytes.length) throw new Error("font length");
    return bytes;
  } catch (error) {
    logStampFailure("b065_stamp_font", stage, error, status);
    throw new StampGenerationError("stamp_font_unavailable");
  }
}
async function fallbackBytes() {
  try {
    const cjk = (globalThis as { __CONDOLA_FONTS?: { cjk?: ArrayBuffer | Uint8Array } }).__CONDOLA_FONTS?.cjk;
    if (cjk) return cjk instanceof Uint8Array ? cjk : new Uint8Array(cjk);
    // Match existing local Node PDF/watermark practice; Wrangler supplies the bundled Data module.
    return new Uint8Array(await readFile("public/fonts/DroidSansFallback-subset.ttf"));
  } catch (error) {
    logStampFailure("b065_stamp_font", "fallback", error);
    throw new StampGenerationError("stamp_font_unavailable");
  }
}
function memoized(load: () => Promise<Face>) {
  let promise: Promise<Face> | undefined;
  return () => promise ??= load().catch(error => { promise = undefined; throw error; });
}
/** Dependency factory for offline tests or the server. Parsed faces are lazily memoized per isolate. */
export function b065FontLoader(kai: () => Promise<Uint8Array> = staticKaiBytes, fallback: () => Promise<Uint8Array> = fallbackBytes): Fonts {
  return {
    kai: memoized(async () => parseFace(await kai(), KAI_BYTES, KAI_SHA)),
    fallback: memoized(async () => parseFace(await fallback(), FALLBACK_BYTES, FALLBACK_SHA)),
  };
}
const defaultFonts = b065FontLoader();

type Outline = { glyph: Glyph; upem: number };
type Measured = { text: string; size: number; left: number; width: number; top: number; bottom: number };
class Layout {
  private readonly glyphs = new Map<number, Outline>();
  readonly fallback = new Set<number>();
  constructor(private readonly kai: Face, private readonly fallbackFace: Face | null) {}
  outline(cp: number): Outline {
    const cached = this.glyphs.get(cp);
    if (cached) return cached;
    const face = this.kai.hasGlyphForCodePoint(cp) ? this.kai : this.fallbackFace;
    if (!face || !face.hasGlyphForCodePoint(cp)) throw new StampGenerationError("stamp_glyph_missing");
    const glyph = face.glyphForCodePoint(cp);
    if (!glyph.id || !Number.isFinite(glyph.advanceWidth) || glyph.advanceWidth < 0) throw new StampGenerationError("stamp_glyph_missing");
    if (face !== this.kai) this.fallback.add(cp);
    const outline = { glyph, upem: face.unitsPerEm };
    this.glyphs.set(cp, outline);
    return outline;
  }
  measure(text: string, size: number): Measured {
    let pen = 0, left = 0, right = 0, top = 0, bottom = 0;
    for (const ch of text) {
      const { glyph, upem } = this.outline(ch.codePointAt(0)!);
      const scale = size / upem;
      if (glyph.path.commands.length) {
        const { minX, minY, maxX, maxY } = glyph.bbox;
        if (![minX,minY,maxX,maxY].every(Number.isFinite)) throw new StampGenerationError("stamp_font_unavailable");
        left = Math.min(left, pen + minX * scale);
        right = Math.max(right, pen + maxX * scale);
        top = Math.max(top, maxY * scale);
        bottom = Math.min(bottom, minY * scale);
      }
      pen += glyph.advanceWidth * scale;
    }
    return { text, size, left, width: Math.max(pen,right) - left, top, bottom };
  }
  path(line: Measured, left: number, baseline: number): string {
    let pen = left - line.left;
    const pieces: string[] = [];
    for (const ch of line.text) {
      const { glyph, upem } = this.outline(ch.codePointAt(0)!);
      const scale = line.size / upem;
      for (const cmd of glyph.path.commands) {
        const op = COMMANDS[cmd.command];
        if (!op || cmd.args.length !== op[1]) throw new StampGenerationError("stamp_font_unavailable");
        pieces.push(op[0] + cmd.args.map((n,i) => f(i % 2 === 0 ? pen + n * scale : baseline - n * scale)).join(" "));
      }
      pen += glyph.advanceWidth * scale;
    }
    return pieces.join("");
  }
}
const COMMANDS: Readonly<Record<string, readonly [string,number]>> = {
  moveTo:["M",2], lineTo:["L",2], quadraticCurveTo:["Q",4], bezierCurveTo:["C",6], closePath:["Z",0],
};
function f(n: number) {
  if (!Number.isFinite(n)) throw new StampGenerationError("stamp_font_unavailable");
  const rounded = Math.round(n*1000)/1000;
  return Object.is(rounded,-0) ? "0" : String(rounded);
}
function fit(layout: Layout, text: string, size: number, max: number): Measured[] {
  for (const shrink of [0,0.25,0.5,0.75]) {
    const line = layout.measure(text,size-shrink);
    if (line.width <= max) return [line];
  }
  // Template: prefer a natural break near midpoint; refuse any row that cannot fit both lines.
  const chars = Array.from(text);
  const midpoint = Math.ceil(chars.length/2);
  const cuts = Array.from({length:chars.length-1},(_,i)=>i+1).sort((a,b) => {
    const natural = (i:number)=>/[市區路段街號樓司行廠店]/u.test(chars[i-1]) && Math.abs(i-midpoint)<=3 ? 0 : 1;
    return natural(a)-natural(b) || Math.abs(a-midpoint)-Math.abs(b-midpoint) || a-b;
  });
  for (const cut of cuts) {
    const lines=[layout.measure(chars.slice(0,cut).join(""),size-0.35),layout.measure(chars.slice(cut).join(""),size-0.35)];
    if (lines.every(line=>line.width<=max)) return lines;
  }
  throw new StampGenerationError("stamp_layout_limit");
}
function render(layout: Layout, rows: Array<[string,string]>) {
  const nameOnly=rows.length===1, padX=2.6, padY=nameOnly?2.8:2.2;
  const rowH=nameOnly?6:4.35, maxVal=nameOnly?28:36, gap=1.6;
  const labels=rows.map(([label])=>layout.measure(padLabel(label),2.5));
  const labelW=Math.max(layout.measure("統一編號",2.5).width,...labels.map(label=>label.width));
  const prepared=rows.map(([label,value],i)=>{
    const lines=fit(layout,value,nameOnly?4.2:label==="名稱"?3.4:3.15,maxVal);
    return { label:labels[i], lines, height:lines.length*rowH+(lines.length>1?0.4:0) };
  });
  const width=padX*2+labelW+gap+maxVal;
  const boxHeight=padY*2+prepared.reduce((s,row)=>s+row.height,0);
  const height=boxHeight+3.6;
  let used=0;
  const parts:string[]=[];
  const add=(part:string)=>{used+=part.length; if(used>STAMP_SVG_MAX_BYTES)throw new StampGenerationError("stamp_layout_limit");parts.push(part);};
  const rect=(inset:number, stroke:number)=>`<rect x="${f(inset)}" y="${f(inset)}" width="${f(width-2*inset)}" height="${f(boxHeight-2*inset)}" fill="none" stroke="${RED}" stroke-width="${f(stroke)}"/>`;
  add(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${f(width)} ${f(height)}" width="${f(width)}mm" height="${f(height)}mm">`);
  add(rect(0.35,0.42)); add(rect(1.25,0.26));
  const path=(line:Measured,left:number,baseline:number,color:string,top:number,bottom:number)=>{
    if (baseline-line.top<top || baseline-line.bottom>bottom) throw new StampGenerationError("stamp_layout_limit");
    const d=layout.path(line,left,baseline);
    if(d)add(`<path fill="${color}" d="${d}"/>`);
  };
  let y=padY+0.35;
  for(const row of prepared){
    const size=row.lines[0].size;
    const base=y+(row.height+size)/2-0.15-(row.lines.length-1)*(size+0.55)/2;
    // Template labels use the first baseline; both their and each value's true outline remain inside this row.
    path(row.label,padX+0.2,base,RED,y,y+row.height);
    for (let i=0;i<row.lines.length;i++) {
      const line=row.lines[i], baseline=base+i*(size+0.55);
      if(i>0 && baseline-line.top < base+(i-1)*(size+0.55)-row.lines[i-1].bottom) throw new StampGenerationError("stamp_layout_limit");
      path(line,padX+labelW+gap,baseline,RED,y,y+row.height);
    }
    y+=row.height;
  }
  const caption=layout.measure(CAPTION_TEXT,2.1);
  if(caption.width>width)throw new StampGenerationError("stamp_layout_limit");
  path(caption,(width-caption.width)/2,boxHeight+2.6,CAPTION,boxHeight,height);
  add("</svg>");
  const svg=parts.join("");
  if (!parseStampSvg(svg)) throw new StampGenerationError("stamp_layout_limit");
  return svg;
}

/** No writes. Generate the exact bytes to be held by existing P1 save/consent operations. */
export async function generateVendorStamp(source: Input, fonts: Fonts = defaultFonts): Promise<StampArtInput> {
  const rows=inputRows(source); // bound/refuse before first font read
  const kai=await fonts.kai();
  const text=rows.map(([label,value])=>padLabel(label)+value).join("")+"統一編號"+CAPTION_TEXT;
  const missing=Array.from(text).some(ch=>!kai.hasGlyphForCodePoint(ch.codePointAt(0)!));
  const layout=new Layout(kai,missing?await fonts.fallback():null);
  const svg=render(layout,rows);
  const fallbackCodepoints=[...layout.fallback].sort((a,b)=>a-b);
  if(fallbackCodepoints.length>160)throw new StampGenerationError("stamp_layout_limit");
  return { svg, inputsSha256:source.inputsSha256!, fontId:B065_FONT_ID, generatorVersion:B065_GENERATOR_VERSION, fallbackCodepoints };
}
