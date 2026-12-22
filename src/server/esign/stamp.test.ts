import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile } from "node:fs/promises";
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFRawStream, decodePDFRawStream } from "pdf-lib";
import { contractVersionDigest } from "./document";
import { stampSignature, taipeiIso } from "./stamp";

function decodeBase64(value: string): Uint8Array {
  return Uint8Array.from(atob(value), (c) => c.charCodeAt(0));
}

// Synthetic single-pixel PNG; no customer data.
const png = decodeBase64(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
);

async function fixture() {
  const doc = await PDFDocument.create();
  doc.addPage();
  return doc.save();
}

test("signature page appends to a loadable PDF and returns the exact output digest", async () => {
  const source = await fixture();
  const before = await contractVersionDigest(source);
  const snapshot = source.slice();
  const result = await stampSignature(source, png, {
    signerDisplayName: "Example Signer",
    signedAt: "2026-10-26T16:30:00Z",
    documentDigest: before,
  });
  const loaded = await PDFDocument.load(result.bytes);
  assert.equal(loaded.getPageCount(), 2);
  assert.equal(result.postSigningDigest, await contractVersionDigest(result.bytes));
  assert.notEqual(result.postSigningDigest, before);
  assert.deepEqual(source, snapshot);
});

test("Taipei stamp time includes date rollover and timezone offset", () => {
  assert.equal(taipeiIso("2026-10-26T16:30:00Z"), "2026-10-27T00:30:00.000+08:00");
  assert.equal(taipeiIso("2026-10-27T00:30:00+08:00"), "2026-10-27T00:30:00.000+08:00");
  assert.throws(() => taipeiIso("2026-10-26"));
  assert.throws(() => taipeiIso("invalid"));
});

test("reject wrong digest, empty name and Chinese name without font bytes", async () => {
  const source = await fixture();
  const input = {
    signerDisplayName: "Example",
    signedAt: "2026-10-26T16:30:00Z",
    documentDigest: await contractVersionDigest(source),
  };
  await assert.rejects(() => stampSignature(source, png, { ...input, documentDigest: "0".repeat(64) }));
  await assert.rejects(() => stampSignature(source, png, { ...input, signerDisplayName: " " }));
  await assert.rejects(
    () => stampSignature(source, png, { ...input, signerDisplayName: "測試簽署人" }),
    /Font bytes required/,
  );
});

// All names, images and contract pages here are synthetic.
test("CJK font embeds successfully and two stamps preserve both signatures and digests", async () => {
  const fontBytes = new Uint8Array(await readFile("public/fonts/DroidSansFallback-subset.ttf"));
  const source = await fixture();
  const before = await contractVersionDigest(source);
  const first = await stampSignature(source, png, {
    signerDisplayName: "屋主", signedAt: "2026-10-26T16:30:00Z",
    documentDigest: before, fontBytes,
  });
  const snapshot = first.bytes.slice();
  const second = await stampSignature(first.bytes, png, {
    signerDisplayName: "租客", signedAt: "2026-10-26T16:31:00Z",
    documentDigest: first.postSigningDigest, fontBytes,
  });
  assert.deepEqual(first.bytes, snapshot);
  assert.equal(first.postSigningDigest, await contractVersionDigest(first.bytes));
  assert.equal(second.postSigningDigest, await contractVersionDigest(second.bytes));
  assert.notEqual(second.postSigningDigest, first.postSigningDigest);
  const pdf = await PDFDocument.load(second.bytes);
  assert.equal(pdf.getPageCount(), 3);
  for (const [index, digest] of [[1, before], [2, first.postSigningDigest]] as const) {
    const page = pdf.getPage(index);
    const contents = page.node.Contents();
    assert.ok(contents instanceof PDFArray);
    const text = Array.from({ length: contents.size() }, (_, i) => {
      const stream = contents.lookup(i, PDFRawStream);
      return new TextDecoder().decode(decodePDFRawStream(stream).decode());
    }).join("\n");
    const hex = Array.from(new TextEncoder().encode(digest), (b) => b.toString(16).padStart(2, "0")).join("");
    assert.ok(text.toLowerCase().includes(hex));
    assert.match(text, /\/[^\s]+ Do/); // Image drawing operation on each signature page.
    const resources = page.node.Resources();
    assert.ok(resources);
    assert.ok(resources.has(PDFName.of("XObject")));
    assert.ok(resources.has(PDFName.of("Font")));
  }
  // Embedded Unicode maps prove both CJK names survive the second save.
  const maps = pdf.context.enumerateIndirectObjects().flatMap(([, object]) => {
    if (!(object instanceof PDFRawStream)) return [];
    const decoded = new TextDecoder().decode(decodePDFRawStream(object).decode());
    return decoded.includes("beginbfchar") || decoded.includes("beginbfrange") ? [decoded.toLowerCase()] : [];
  }).join("\n");
  for (const ch of "屋主租客") assert.ok(maps.includes(ch.codePointAt(0)!.toString(16)), ch);
  await assert.rejects(() => stampSignature(first.bytes, png, {
    signerDisplayName: "租客", signedAt: "2026-10-26T16:31:00Z",
    documentDigest: before, fontBytes,
  }), /digest mismatch/);
});

const streamText = (object: unknown) => {
  assert.ok(object instanceof PDFRawStream);
  return new TextDecoder().decode(decodePDFRawStream(object).decode());
};

/** Every drawn text of the last page with its place, decoded with each font's own map. */
async function drawnText(bytes: Uint8Array) {
  const pdf = await PDFDocument.load(bytes);
  const page = pdf.getPage(pdf.getPageCount() - 1), contents = page.node.Contents();
  assert.ok(contents instanceof PDFArray);
  const code = Array.from({ length: contents.size() }, (_, i) => streamText(contents.lookup(i))).join("\n");
  const fonts = page.node.Resources()!.lookup(PDFName.of("Font"), PDFDict);
  const maps = new Map<string, Map<string, string>>();
  const spots: { text: string; x: number; y: number; size: number }[] = [];
  let face = "", size = 0, x = 0, y = 0;
  const add = (text: string) => spots.push({ text, x, y, size });
  for (const [, name, points, left, base, hex] of code.matchAll(
    /\/(\S+) ([\d.]+) Tf|1 0 0 1 ([\d.]+) ([\d.]+) Tm|<([0-9A-Fa-f]+)> Tj/g)) {
    if (name) { face = name; size = Number(points); continue; }
    if (left) { x = Number(left); y = Number(base); continue; }
    const unicode = fonts.lookup(PDFName.of(face), PDFDict).lookup(PDFName.of("ToUnicode"));
    if (!unicode) { add(Buffer.from(hex, "hex").toString("latin1")); continue; }
    if (!maps.has(face)) maps.set(face, new Map(Array.from(streamText(unicode).matchAll(/<([0-9A-F]{4})> <([0-9A-F]+)>/gi),
      ([, glyph, text]) => [glyph.toUpperCase(), Buffer.from(text, "hex").swap16().toString("utf16le")])));
    add(hex.toUpperCase().match(/.{4}/g)!.map((glyph) => maps.get(face)!.get(glyph) ?? "?").join(""));
  }
  return spots;
}

for (const [label, signerDisplayName, drawn] of [
  ["a Latin name representing a company", "Ann Lee（代表測試公司）"],
  ["a company with letters, digits and a space", "測試人（代表ABC 123租賃）"],
  ["accented Latin next to Chinese", "Zoë 測試"],
  ["letters neither font has", "Nguyễn Đức（代表測試公司）", "Nguyen Duc（代表測試公司）"],
  ["an emoji", "測試🙂", "測試〓"],
  ["separate accents", "Jose\u0301（代表測試公司）", "José（代表測試公司）"],
  ["a tab, a line break and a hidden direction mark", "Ann\tLee\n\u202e（代表測試\r公司）", "Ann Lee （代表測試 公司）"],
  ["a long company name on more than one line", "Ann（代表" + "測".repeat(80) + "）"],
  ["a name that fills one line exactly", "華".repeat(34) + "WW高"],
  ["an invisible joiner after an accent", "Jose\u0301\u034f（代表測試公司）", "José（代表測試公司）"],
  ["the widest characters at full length", "王".repeat(200) + "（代表" + "@".repeat(200) + "）"],
  ["the longest names sign-up allows", "王".repeat(200) + "（代表" + "測".repeat(200) + "）"],
] as [string, string, string?][]) test("MGT-158-AC15 signature page prints " + label, async () => {
  const fontBytes = new Uint8Array(await readFile("public/fonts/DroidSansFallback-subset.ttf"));
  const source = await fixture();
  const { bytes } = await stampSignature(source, png, {
    signerDisplayName, signedAt: "2026-10-26T16:30:00Z", documentDigest: await contractVersionDigest(source), fontBytes,
  });
  const spots = await drawnText(bytes);
  const name = spots.slice(spots.findIndex((s) => s.text === "Signer:") + 1, spots.findIndex((s) => s.text.startsWith("Signed at:")));
  assert.equal(name.map((s) => s.text).join(""), drawn ?? signerDisplayName);
  name.forEach((spot, i) => {
    const next = name[i + 1];
    assert.ok(spot.x >= 48 && spot.x < 547 && spot.y >= 698 && spot.y <= 730, "inside the name area");
    if (next?.y === spot.y) assert.ok(next.x - spot.x > spot.size * 0.2, "letters do not overlap");
    else if (next) assert.ok(next.x === 48 && spot.y - next.y >= spot.size, "lines do not overlap");
  });
});

test("a name of only invisible characters is refused, not printed blank", async () => {
  const source = await fixture();
  const documentDigest = await contractVersionDigest(source);
  for (const signerDisplayName of ["\u200d\u2060", " \t\n"]) {
    await assert.rejects(() => stampSignature(source, png, { signerDisplayName, signedAt: "2026-10-26T16:30:00Z", documentDigest }),
      /Invalid signer name/);
  }
});
