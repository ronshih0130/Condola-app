import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import * as fontkitModule from "@pdf-lib/fontkit";
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFRawStream, StandardFonts, decodePDFRawStream } from "pdf-lib";
import { contractVersionDigest } from "../server/esign/document";
import { generateContractPdf, stampSignature } from "../server/esign/stamp";
import { embedChineseFont, emptyUnusedGlyphs } from "./pdf-font";

// All names, contracts and images here are made up.
type Fontkit = Parameters<PDFDocument["registerFontkit"]>[0];
type ParsedFont = {
  glyphForCodePoint(code: number): { id: number };
  getGlyph(id: number): { _decode(): { components?: { glyphID: number }[] } | null };
};
const fontkit = (fontkitModule as unknown as { default?: Fontkit }).default ?? (fontkitModule as unknown as Fontkit);
const parse = (bytes: Uint8Array) => fontkit.create(bytes) as unknown as ParsedFont;
const load = (name: string) => new Uint8Array(readFileSync(new URL(`../../public/fonts/${name}.ttf`, import.meta.url)));
const DROID = load("DroidSansFallback-subset");
const KAI = load("LXGWWenKaiTC-Regular-Big5-subset");
/** pdf-font.ts doesn't know this type mark, so it embeds the whole font, as every file before it did. */
const UNREADABLE = DROID.slice();
UNREADABLE.set(new TextEncoder().encode("true"));

const png = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII="), (c) => c.charCodeAt(0));

/** Reads a font without the code under test. */
function read(font: Uint8Array) {
  const buffer = Buffer.from(font.buffer, font.byteOffset, font.byteLength);
  const tables = new Map<string, Buffer>();
  for (let i = 0; i < buffer.readUInt16BE(4); i += 1) {
    const at = 12 + 16 * i, start = buffer.readUInt32BE(at + 8);
    tables.set(buffer.toString("latin1", at, at + 4), buffer.subarray(start, start + buffer.readUInt32BE(at + 12)));
  }
  const loca = tables.get("loca")!, glyf = tables.get("glyf")!;
  assert.equal(tables.get("head")!.readInt16BE(50), 1, "both fonts have long offsets");
  return { buffer, tables, count: tables.get("maxp")!.readUInt16BE(4),
    outline: (id: number) => glyf.subarray(loca.readUInt32BE(4 * id), loca.readUInt32BE(4 * id + 4)) };
}
const whole = read(DROID), parsed = parse(DROID);

/** The glyph and all its parts, at any level, as fontkit's own reader finds them. */
function family(font: ParsedFont, id: number, seen = new Set<number>()) {
  if (seen.has(id)) return seen;
  seen.add(id);
  for (const part of font.getGlyph(id)._decode()?.components ?? []) family(font, part.glyphID, seen);
  return seen;
}

for (const [label, bytes] of [["Droid Sans Fallback", DROID], ["LXGW WenKai", KAI]] as const) {
  test(`every glyph of ${label} keeps its outline, all its parts, its id and its width when it's used`, () => {
    const before = read(bytes), font = parse(bytes);
    let composed = 0;
    for (let first = 0; first < before.count; first += 512) {
      const used = Array.from({ length: Math.min(512, before.count - first) }, (_, i) => first + i);
      const kept = new Set([0]);
      for (const id of used) {
        const parts = family(font, id);
        if (parts.size > 1) composed += 1;
        parts.forEach((part) => kept.add(part));
      }
      const after = read(emptyUnusedGlyphs(bytes, used));
      for (let id = 0; id < before.count; id += 1) {
        const outline = after.outline(id);
        if (kept.has(id) ? !outline.equals(before.outline(id)) : outline.length) assert.fail(`glyph ${id}`);
      }
      // The character table (ids) and the metrics (widths) are among the tables that stay byte for byte.
      assert.deepEqual([...after.tables.keys()], [...before.tables.keys()]);
      for (const [tag, table] of before.tables) {
        if (tag === "glyf" || tag === "loca") continue;
        const same = Buffer.from(after.tables.get(tag)!);
        if (tag === "head") table.copy(same, 8, 8, 12); // The checksum of the whole file.
        assert.ok(same.equals(table), tag);
      }
    }
    assert.equal(composed, bytes === DROID ? 19563 : 0);
  });
}

test("the checksums of the smaller font are right", () => {
  const { buffer } = read(emptyUnusedGlyphs(DROID, [parsed.glyphForCodePoint("測".codePointAt(0)!).id]));
  const sum = (from: number, to: number) => {
    let total = 0;
    for (let at = from; at < to; at += 4) total = (total + buffer.readUInt32BE(at)) >>> 0;
    return total;
  };
  assert.equal(sum(0, buffer.length), 0xb1b0afba);
  for (let i = 0; i < buffer.readUInt16BE(4); i += 1) {
    const at = 12 + 16 * i, start = buffer.readUInt32BE(at + 8), tag = buffer.toString("latin1", at, at + 4);
    if (tag !== "head") assert.equal(sum(start, start + ((buffer.readUInt32BE(at + 12) + 3) & ~3)), buffer.readUInt32BE(at + 4), tag);
  }
});

test("a font that isn't as expected is refused, and the file then gets the whole font", async (t) => {
  const composed = Array.from({ length: whole.count }, (_, id) => id).find((id) => whole.outline(id).length && whole.outline(id).readInt16BE(0) < 0)!;
  const change = (edit: (font: ReturnType<typeof read>) => void) => {
    const font = DROID.slice();
    edit(read(font));
    return font;
  };
  for (const [label, font, message] of [
    ["another format", UNREADABLE, /Not a TrueType font/],
    ["a short file", DROID.subarray(0, DROID.length - 1000), /cut off/],
    ["a very short file", DROID.subarray(0, 6), RangeError],
    ["no outlines", change((f) => f.buffer.write("glyx", f.buffer.indexOf("glyf"))), /no glyf table/],
    ["another number of glyphs", change((f) => f.tables.get("maxp")!.writeUInt16BE(whole.count - 1, 4)), /wrong length/],
    ["offsets out of order", change((f) => f.tables.get("loca")!.writeUInt32BE(0xffffff00, 4 * composed)), /damaged/],
    ["short offsets", change((f) => f.tables.get("head")!.writeInt16BE(0, 50)), /short offsets/],
    ["a part that doesn't exist", change((f) => f.outline(composed).writeUInt16BE(0xffff, 12)), /No such glyph/],
  ] as [string, Uint8Array, RegExp | typeof RangeError][]) {
    assert.throws(() => emptyUnusedGlyphs(font, [composed]), message, label);
  }
  const loop = change((f) => f.outline(composed).writeUInt16BE(composed, 12));
  assert.ok(read(emptyUnusedGlyphs(loop, [composed])).outline(composed).length, "a glyph that names itself ends");

  const said = t.mock.method(console, "error", () => {});
  const { documentDigest, bytes } = await generateContractPdf("測試合約", UNREADABLE);
  assert.deepEqual(said.mock.calls.map((call) => call.arguments), [["[pdf_font] the whole font is embedded:", "Not a TrueType font"]]);
  said.mock.restore();
  assert.equal(documentDigest, await contractVersionDigest(bytes));
  assert.equal((await readBack(bytes)).text, "測試合約");
  assert.deepEqual((await readBack(bytes)).programs.map((file) => file.length), [DROID.length]);
});

test("a character that no font has is an error, not an empty space", async () => {
  const pdf = await PDFDocument.create();
  pdf.registerFontkit(fontkit);
  const font = await embedChineseFont(pdf, DROID);
  for (const text of ["😀", "測試𠮷", "Ann", "\uffff"]) assert.throws(() => font.encodeText(text), /no glyph/);
  for (const text of ["測試😀", "測試\uffff"]) await assert.rejects(() => generateContractPdf(text, DROID));
});

/**
 * The text of a finished file, and the fonts inside it. Every glyph id in the
 * page streams is looked up in the font of that page, and its outline there must
 * be the one of our whole font.
 */
async function readBack(bytes: Uint8Array) {
  const pdf = await PDFDocument.load(bytes);
  const decode = (stream: unknown) => {
    assert.ok(stream instanceof PDFRawStream);
    return Buffer.from(decodePDFRawStream(stream).decode());
  };
  const programs: Buffer[] = [], names: string[] = [];
  let text = "";
  // pdf-lib names a font anew for every text it draws; the objects behind the names are few.
  const faces = new Map<PDFDict, { program: ReturnType<typeof read>; characters: Map<string, string> } | null>();
  for (const page of pdf.getPages()) {
    const contents = page.node.Contents(), dicts = page.node.Resources()?.lookupMaybe(PDFName.of("Font"), PDFDict);
    if (!(contents instanceof PDFArray) || !dicts) continue;
    let face: PDFDict | undefined;
    const code = Array.from({ length: contents.size() }, (_, i) => decode(contents.lookup(i)).toString("latin1")).join("\n");
    for (const [, name, hex] of code.matchAll(/\/(\S+) [\d.]+ Tf|<([0-9A-Fa-f]+)> Tj/g)) {
      if (name) {
        const dict: PDFDict = face = dicts.lookup(PDFName.of(name), PDFDict), map = dict.lookup(PDFName.of("ToUnicode"));
        if (faces.has(dict)) continue;
        if (!map) { faces.set(dict, null); continue; }
        const descendant = dict.lookup(PDFName.of("DescendantFonts"), PDFArray).lookup(0, PDFDict);
        const descriptor = descendant.lookup(PDFName.of("FontDescriptor"), PDFDict);
        const file = decode(descriptor.lookup(PDFName.of("FontFile2")));
        programs.push(file);
        const called = [dict.lookup(PDFName.of("BaseFont"), PDFName), descendant.lookup(PDFName.of("BaseFont"), PDFName),
          descriptor.lookup(PDFName.of("FontName"), PDFName)].map((part) => part.asString());
        assert.equal(new Set(called).size, 1, "one name in all three places");
        names.push(called[0].slice(1));
        faces.set(dict, { program: read(file), characters: new Map(Array.from(decode(map).toString("latin1").matchAll(/<([0-9A-F]{4})> <([0-9A-F]+)>/gi),
          ([, id, unicode]) => [id.toUpperCase(), Buffer.from(unicode, "hex").swap16().toString("utf16le")])) });
        continue;
      }
      const cjk = faces.get(face!);
      if (!cjk) { text += Buffer.from(hex, "hex").toString("latin1"); continue; }
      for (const id of hex.toUpperCase().match(/.{4}/g)!) {
        const character: string | undefined = cjk.characters.get(id);
        assert.ok(character, "drawn, but not readable");
        assert.equal(parseInt(id, 16), parsed.glyphForCodePoint(character.codePointAt(0)!).id);
        for (const part of family(parsed, parseInt(id, 16))) {
          assert.ok(cjk.program.outline(part).equals(whole.outline(part)), `${character} has lost its outline`);
        }
        text += character;
      }
    }
  }
  return { text, programs, names };
}

const CONTRACT = ("住宅租賃契約書\n第一條 租賃標的：臺北市測試路１２３號５樓，含冷氣、熱水器、洗衣機。\n第二條 租金每月新臺幣二萬五千元整，"
  + "押金二個月，應於每月五日前匯款。\n第三條 承租人應以善良管理人之注意保管房屋。\nLease 2027-01-01 to 2027-12-31, NT$25,000.\n").repeat(12);
const sign = async (pdf: Uint8Array, signerDisplayName: string, fontBytes = DROID) => (await stampSignature(pdf, png, {
  signerDisplayName, signedAt: "2026-12-24T10:00:00Z", documentDigest: await contractVersionDigest(pdf), fontBytes,
})).bytes;

test("a contract and its signature pages are small, and every character reads back with its outline", async () => {
  const contract = await generateContractPdf(CONTRACT, DROID);
  assert.equal((await readBack(contract.bytes)).text, CONTRACT.replaceAll("\n", ""));
  assert.ok(contract.bytes.length < 300_000, `contract ${contract.bytes.length}`);
  let pdf = contract.bytes;
  for (const [name, drawn] of [
    ["測試租客甲"], ["Ann（代表公司）"], ["堃喆犇淼龘"], ["測試𠮷\uffff", "測試〓〓"], ["Ann Lee"],
  ] as [string, string?][]) {
    const digest = await contractVersionDigest(pdf), signed = await sign(pdf, name);
    assert.ok(signed.length - pdf.length < 200_000, `${name} ${signed.length - pdf.length}`);
    pdf = signed;
    assert.ok((await readBack(pdf)).text.endsWith(
      `Signature recordSigner:${drawn ?? name}Signed at: 2026-12-24T18:00:00.000+08:00Document SHA-256:${digest}`));
  }
  assert.ok((await readBack(pdf)).text.startsWith(CONTRACT.replaceAll("\n", "")));
  assert.equal(contract.documentDigest, await contractVersionDigest(contract.bytes));
});

test("a drawn glyph has its outline in its own page's font, also after the file is loaded and signed again", async () => {
  const first = await sign((await generateContractPdf("租賃契約", DROID)).bytes, "測試屋主");
  // This pass knows nothing of the glyphs that were noted before the file was stored.
  const { programs } = await readBack(await sign(first, "堃喆"));
  assert.equal(programs.length, 3);
  (await readBack(first)).programs.forEach((file, i) => assert.ok(file.equals(programs[i]), "a stored font has changed"));
  // The new font couldn't stand in for the stored ones: it lacks their characters.
  const has = (file: Buffer, character: string) => read(file).outline(parsed.glyphForCodePoint(character.codePointAt(0)!).id).length > 0;
  assert.deepEqual(programs.map((file) => [..."租屋堃"].map((character) => has(file, character))),
    [[true, false, false], [false, true, false], [false, false, true]]);

  // The check itself: a file with one drawn glyph emptied doesn't pass it.
  for (const lost of "租賃契約") {
    const pdf = await PDFDocument.create();
    pdf.registerFontkit(fontkit);
    const others = [..."租賃契約"].filter((character) => character !== lost).map((character) => parsed.glyphForCodePoint(character.codePointAt(0)!).id);
    pdf.addPage().drawText("租賃契約", { font: await pdf.embedFont(emptyUnusedGlyphs(DROID, others), { subset: false }) });
    await assert.rejects(readBack(await pdf.save()), new RegExp(`${lost} has lost its outline`));
  }
});

test("every small font in a contract has its own name, marked as a subset, also when the signers' names are equally long", async () => {
  const signers = ["王小明", "陳大文", "林美玲"];
  let pdf = (await generateContractPdf("住宅租賃契約書\n甲方將房屋出租予乙方龘鑫", DROID)).bytes;
  for (const [i, signer] of signers.entries()) {
    pdf = await sign(pdf, signer);
    const { names, programs, text } = await readBack(pdf); // Each character with its outline in its own page's font.
    assert.ok(text.includes(`Signer:${signer}Signed at`));
    assert.equal(names.length, i + 2);
    assert.equal(new Set(names).size, names.length, names.join());
    assert.equal(new Set(programs.map((file) => file.toString("latin1"))).size, names.length, "the fonts are different ones");
    for (const name of names) assert.match(name, /^[A-Z]{6}\+DroidSansFallback$/);
  }
  // The name comes from the drawn glyphs alone: the same for the same ones, in whatever order they are drawn.
  const named = async (text: string, fontBytes: Uint8Array) => {
    const file = await PDFDocument.create();
    file.registerFontkit(fontkit);
    file.addPage().drawText(text, { font: await embedChineseFont(file, fontBytes) });
    return (await readBack(await file.save())).names[0];
  };
  assert.equal(await named("王小明", DROID), await named("明小王王", DROID));
  assert.notEqual(await named("王小明", DROID), await named("王小", DROID));
  assert.match(await named("王小明", UNREADABLE), /^DroidSansFallback-\d+$/, "the whole font has no tag");
});

test("the other font is named the same way", async () => {
  const pdf = await PDFDocument.create();
  pdf.registerFontkit(fontkit);
  const font = await embedChineseFont(pdf, KAI);
  pdf.addPage().drawText("測試印章", { font });
  const saved = await PDFDocument.load(await pdf.save());
  const names = saved.context.enumerateIndirectObjects().flatMap(([, object]) => object instanceof PDFDict
    ? ["BaseFont", "FontName"].flatMap((key) => object.lookupMaybe(PDFName.of(key), PDFName)?.asString() ?? []) : []);
  assert.equal(names.length, 3);
  assert.equal(new Set(names).size, 1);
  assert.match(names[0], /^\/[A-Z]{6}\+LXGWWenKaiTC-Regular$/);
});

test("a contract begun with the whole font is finished with the small one, and the other way round", async () => {
  for (const [first, second] of [[UNREADABLE, DROID], [DROID, UNREADABLE]]) {
    const { bytes, documentDigest } = await generateContractPdf("測試合約", first);
    const snapshot = bytes.slice();
    const signed = await sign(await sign(bytes, "測試屋主", first), "測試租客", second);
    const { text, programs } = await readBack(signed);
    assert.ok(text.startsWith("測試合約") && text.includes(`Signer:測試屋主`) && text.includes("Signer:測試租客") && text.includes(documentDigest));
    assert.equal(programs.filter((file) => file.length === DROID.length).length, first === UNREADABLE ? 2 : 1);
    assert.deepEqual(bytes, snapshot);
    assert.equal(await contractVersionDigest(bytes), documentDigest);
  }
});

test("the fonts of an uploaded contract stay as they were", async () => {
  const upload = await PDFDocument.create();
  upload.registerFontkit(fontkit);
  const page = upload.addPage();
  page.drawText("Lease", { font: await upload.embedFont(StandardFonts.Helvetica), y: 100 });
  page.drawText("上傳的合約", { font: await upload.embedFont(DROID, { subset: false }) });
  const { text, programs } = await readBack(await sign(await upload.save(), "測試租客"));
  assert.ok(text.startsWith("Lease上傳的合約Signature record") && text.includes("Signer:測試租客"));
  assert.equal(programs[0].length, DROID.length);
  assert.ok(programs[1].length < 600_000);
});
