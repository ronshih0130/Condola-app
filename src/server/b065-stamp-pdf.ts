import { rgb, type PDFPage } from "pdf-lib";
import { parseStampSvg, stampSha256 } from "./b065-stamp";

/**
 * B065 P2: render frozen generator bytes, not live vendor data or browser vectors.
 * The caller supplies the approved physical PDF box; B067 owns the actual issuance
 * sizing and immutable snapshot selection. No receipt generation/writer here.
 */
type StampBox = { x: number; y: number; width: number; height: number };
type Rect = { x: number; y: number; width: number; height: number; stroke: number };
type Path = { color: "#B31B1B" | "#5A5A5A"; d: string };
const RED = rgb(179/255,27/255,27/255), GRAY = rgb(90/255,90/255,90/255);
const NUM = /^(?:0|[1-9]\d*)(?:\.\d{1,3})?$/;
const COMMAND_ARGS: Readonly<Record<string,number>> = {M:2,L:2,Q:4,C:6,Z:0};

function invalid(): never { throw new Error("stamp_pdf_invalid_art"); }
function number(raw: string) {
  if (!NUM.test(raw)) invalid();
  const n=Number(raw);
  if (!Number.isFinite(n)) invalid();
  return n;
}
/** Validate the output grammar of the P2 generator, not general-purpose SVG. */
function validatePath(d: string, width: number, height: number) {
  let offset=0, open=false, operations=0;
  // Coordinates are absolute; the generator emits exactly one command and space-delimited
  // decimal coordinates at a time. A small 1 mm control-point margin allows actual glyph curves.
  for (const m of d.matchAll(/([MLQCZ])([^MLQCZ]*)/g)) {
    if (m.index!==offset) invalid();
    offset=m.index+m[0].length;
    const op=m[1], raw=m[2];
    const args=raw===""?[]:raw.split(" ");
    if (args.length!==COMMAND_ARGS[op]) invalid();
    if (op==="M") { if(open) invalid();open=true; }
    else if (!open) invalid();
    if (op==="Z") open=false;
    for (let i=0;i<args.length;i++) {
      const token=args[i];
      const value=token.startsWith("-")?-number(token.slice(1)):number(token);
      if (value < -1 || value > (i%2===0?width:height)+1) invalid();
    }
    operations++;
  }
  if (open || !operations || offset!==d.length) invalid();
}
function parseGeneratedStamp(svg:string, expectedSha256:string) {
  if (!/^[a-f0-9]{64}$/.test(expectedSha256) || !parseStampSvg(svg) || stampSha256(svg)!==expectedSha256) invalid();
  const root=/^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="0 0 ([\d.]+) ([\d.]+)" width="([\d.]+)mm" height="([\d.]+)mm">/.exec(svg);
  if (!root) invalid();
  const width=number(root[1]),height=number(root[2]);
  if (root[1]!==root[3] || root[2]!==root[4] || width<=0 || height<=0 || width>100 || height>100)invalid();
  let pos=root[0].length;
  const rects:Rect[]=[];const paths:Path[]=[];
  const elements=/<rect x="([\d.]+)" y="([\d.]+)" width="([\d.]+)" height="([\d.]+)" fill="none" stroke="#B31B1B" stroke-width="([\d.]+)"\/>|<path fill="(#B31B1B|#5A5A5A)" d="([MLQCZ0-9. -]+)"\/>/g;
  elements.lastIndex=pos;
  for(let m=elements.exec(svg);m;m=elements.exec(svg)) {
    if (m.index!==pos)invalid();
    pos=elements.lastIndex;
    if(m[1]!==undefined){
      if(paths.length || rects.length>=2)invalid();
      const [x,y,w,h,stroke]=m.slice(1,6).map(number);
      if(w<=0 || h<=0 || stroke<=0 || stroke>1 || x<stroke/2 || y<stroke/2 || x+w+stroke/2>width || y+h+stroke/2>height)invalid();
      rects.push({x,y,width:w,height:h,stroke});
    } else {
      if(rects.length!==2 || paths.length>20 || paths.some(p=>p.color==="#5A5A5A"))invalid();
      const color=m[6] as Path["color"],d=m[7];
      validatePath(d,width,height);paths.push({color,d});
    }
  }
  if (svg.slice(pos)!=="</svg>" || rects.length!==2 || paths.length<3 || paths.at(-1)?.color!=="#5A5A5A")invalid();
  return {width,height,rects,paths};
}

/** No page mutation happens until the entire specific document and digest have been validated. */
export function drawStampSvg(page: Pick<PDFPage,"drawRectangle"|"drawSvgPath">, svg:string, expectedSha256:string, box:StampBox) {
  const {x,y,width,height}=box;
  if (![x,y,width,height].every(Number.isFinite) || width<=0 || height<=0)throw new Error("stamp_pdf_invalid_box");
  const art=parseGeneratedStamp(svg,expectedSha256);
  const scale=Math.min(width/art.width,height/art.height);
  const actualWidth=art.width*scale,actualHeight=art.height*scale;
  const left=x+(width-actualWidth)/2,top=y+actualHeight;
  if (![scale,actualWidth,actualHeight,left,top].every(Number.isFinite) || scale<=0) throw new Error("stamp_pdf_invalid_box");
  for(const rect of art.rects)page.drawRectangle({
    x:left+rect.x*scale,y:top-(rect.y+rect.height)*scale,
    width:rect.width*scale,height:rect.height*scale,borderColor:RED,borderWidth:rect.stroke*scale,
  });
  for(const path of art.paths)page.drawSvgPath(path.d,{
    x:left,y:top,scale,color:path.color==="#B31B1B"?RED:GRAY,
  });
  return {x:left,y,width:actualWidth,height:actualHeight};
}
