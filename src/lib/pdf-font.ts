import type { PDFDocument, PDFFont, PDFHexString } from "pdf-lib";

/** The two methods of pdf-lib's font embedder (1.17.1) that `embedChineseFont` wraps. */
type Embedder = { encodeText(text: string): PDFHexString; serializeFont(): Promise<Uint8Array> };

/**
 * Embed a Chinese font without the outlines this document doesn't draw.
 *
 * While drawing, the font is whole, so measuring and `getCharacterSet()` work as
 * always. Every glyph id that is written into the document is noted, and only
 * when the document is saved are the outlines of all others emptied. So a drawn
 * character can't lose its outline. fontkit's own subsetter is no option: it
 * drops Chinese outlines.
 */
export async function embedChineseFont(pdf: PDFDocument, fontBytes: Uint8Array): Promise<PDFFont> {
  const font = await pdf.embedFont(fontBytes, { subset: false });
  const { embedder } = font as unknown as { embedder: Embedder };
  const encode = embedder.encodeText.bind(embedder);
  const drawn = new Set<number>();
  embedder.encodeText = (text) => {
    const codes = encode(text);
    for (const code of codes.asString().match(/.{4}/g) ?? []) {
      const id = parseInt(code, 16);
      if (id === 0) throw new Error("Font has no glyph for a character");
      drawn.add(id);
    }
    return codes;
  };
  embedder.serializeFont = async () => {
    try {
      return emptyUnusedGlyphs(fontBytes, drawn);
    } catch {
      return fontBytes; // A larger file is better than none.
    }
  };
  return font;
}

/**
 * Copy a TrueType font with the outlines of all glyphs emptied except the used
 * ones, their parts and the "missing" glyph 0. Glyph ids, widths, the character
 * table and every other table stay. Throws if the font isn't what it expects.
 */
export function emptyUnusedGlyphs(font: Uint8Array, used: Iterable<number>): Uint8Array {
  const source = readFont(font);
  // A Set hands out what is added during the loop, so parts of parts are kept too.
  const kept = new Set<number>([0, ...used]);
  let glyfLength = 0;
  for (const id of kept) {
    const outline = source.outline(id);
    glyfLength += outline.length;
    for (const part of partsOf(outline)) kept.add(part);
  }

  const glyf = new Uint8Array(glyfLength);
  const loca = new Uint8Array(source.table("loca").length);
  const locaView = new DataView(loca.buffer);
  let end = 0;
  for (let id = 0; id < source.glyphCount; id += 1) {
    if (kept.has(id)) {
      const outline = source.outline(id);
      glyf.set(outline, end);
      end += outline.length;
    }
    if (source.longOffsets) locaView.setUint32(4 * (id + 1), end);
    else locaView.setUint16(2 * (id + 1), end / 2);
  }

  const parts = source.tables.map(({ tag, record, bytes }) => ({
    tag, record, bytes: tag === "glyf" ? glyf : tag === "loca" ? loca : bytes,
  }));
  const directory = 12 + 16 * parts.length;
  const out = new Uint8Array(parts.reduce((sum, { bytes }) => sum + padded(bytes.length), directory));
  const view = new DataView(out.buffer);
  out.set(font.subarray(0, directory));
  let start = directory, head = 0;
  for (const { tag, record, bytes } of parts) {
    out.set(bytes, start);
    if (tag === "head") {
      head = start;
      view.setUint32(head + 8, 0); // The checksum of the file is counted without itself.
    }
    view.setUint32(record + 4, checksum(view, start, bytes.length));
    view.setUint32(record + 8, start);
    view.setUint32(record + 12, bytes.length);
    start += padded(bytes.length);
  }
  view.setUint32(head + 8, 0xb1b0afba - checksum(view, 0, out.length));

  // Read the result back: nothing that is drawn may have become blank.
  const result = readFont(out);
  for (const id of kept) {
    const before = source.outline(id), after = result.outline(id);
    if (before.length !== after.length || before.some((byte, i) => byte !== after[i])) throw new Error("Outline changed");
  }
  return out;
}

const padded = (length: number) => (length + 3) & ~3;

function checksum(view: DataView, start: number, length: number) {
  let sum = 0;
  for (let at = start; at < start + length; at += 4) sum = (sum + view.getUint32(at)) >>> 0;
  return sum;
}

function readFont(font: Uint8Array) {
  const view = new DataView(font.buffer, font.byteOffset, font.byteLength);
  if (view.getUint32(0) !== 0x00010000) throw new Error("Not a TrueType font");
  const tables = Array.from({ length: view.getUint16(4) }, (_, i) => {
    const record = 12 + 16 * i, start = view.getUint32(record + 8), end = start + view.getUint32(record + 12);
    if (end > font.length) throw new Error("Font is cut off");
    return { tag: String.fromCharCode(...font.subarray(record, record + 4)), record, start, bytes: font.subarray(start, end) };
  });
  const find = (tag: string) => {
    const found = tables.find((entry) => entry.tag === tag);
    if (!found) throw new Error(`Font has no ${tag} table`);
    return found;
  };
  const glyphCount = view.getUint16(find("maxp").start + 4);
  const longOffsets = view.getInt16(find("head").start + 50) === 1;
  const glyf = find("glyf").bytes, loca = find("loca");
  if (loca.bytes.length !== (glyphCount + 1) * (longOffsets ? 4 : 2)) throw new Error("Glyph table has the wrong length");
  const offset = (id: number) => longOffsets ? view.getUint32(loca.start + 4 * id) : 2 * view.getUint16(loca.start + 2 * id);
  return {
    tables, glyphCount, longOffsets,
    table: (tag: string) => find(tag).bytes,
    outline(id: number) {
      if (id >= glyphCount) throw new Error("No such glyph");
      const from = offset(id), to = offset(id + 1);
      if (from > to || to > glyf.length) throw new Error("Glyph table is damaged");
      return glyf.subarray(from, to);
    },
  };
}

/** The glyphs a composed glyph is built from. */
function partsOf(outline: Uint8Array): number[] {
  const parts: number[] = [];
  if (!outline.length) return parts;
  const view = new DataView(outline.buffer, outline.byteOffset, outline.byteLength);
  if (view.getInt16(0) >= 0) return parts; // Its own contours.
  let at = 10, flags;
  do {
    flags = view.getUint16(at);
    parts.push(view.getUint16(at + 2));
    // Offsets as words or bytes, then no scale, one, two, or a 2x2 matrix.
    at += 4 + (flags & 0x1 ? 4 : 2) + (flags & 0x8 ? 2 : flags & 0x40 ? 4 : flags & 0x80 ? 8 : 0);
  } while (flags & 0x20);
  return parts;
}
