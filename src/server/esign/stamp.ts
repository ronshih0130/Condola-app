import * as fontkitModule from "@pdf-lib/fontkit";
import { PDFDocument, StandardFonts } from "pdf-lib";
import { embedChineseFont } from "../../lib/pdf-font";
import { contractVersionDigest } from "./document";

export type GeneratedContractProof = Readonly<{ body: string; documentDigest: string }>;
const generatedContracts = new WeakSet<GeneratedContractProof>();

/** Proofs cannot be constructed from a caller-supplied body/digest pair. */
export function matchesGeneratedContract(
  proof: GeneratedContractProof | undefined,
  body: string,
  documentDigest: string,
): boolean {
  return !!proof && generatedContracts.has(proof) &&
    proof.body === body && proof.documentDigest === documentDigest;
}

/** Render every body line, then hash exactly the PDF bytes returned for display. */
export async function generateContractPdf(body: string, fontBytes: Uint8Array) {
  if (!body.trim()) throw new Error("Contract body required");
  const pdf = await PDFDocument.create();
  const mod = fontkitModule as unknown as {
    default?: Parameters<typeof pdf.registerFontkit>[0];
  };
  pdf.registerFontkit(mod.default ?? (
    fontkitModule as unknown as Parameters<typeof pdf.registerFontkit>[0]
  ));
  const font = await embedChineseFont(pdf, fontBytes);
  const latin = await pdf.embedFont(StandardFonts.Helvetica);
  const supported = new Set(font.getCharacterSet());
  let page = pdf.addPage([595.28, 841.89]);
  let y = 790;
  for (const line of body.split(/\r?\n/)) {
    let x = 48;
    for (const ch of line) {
      const face = supported.has(ch.codePointAt(0)!) ? font : latin;
      face.encodeText(ch); // Reject missing glyphs rather than silently omit text.
      const width = face.widthOfTextAtSize(ch, 12);
      if (x + width > 547) { x = 48; y -= 20; }
      if (y < 48) { page = pdf.addPage([595.28, 841.89]); y = 790; }
      page.drawText(ch, { x, y, size: 12, font: face });
      x += width;
    }
    y -= 20;
  }
  const bytes = await pdf.save();
  const documentDigest = await contractVersionDigest(bytes);
  const proof: GeneratedContractProof = Object.freeze({ body, documentDigest });
  generatedContracts.add(proof);
  return { bytes, documentDigest, proof };
}

export type SignatureStamp = {
  signerDisplayName: string;
  signedAt: string;
  /** Digest of the exact contract bytes presented to this signer. */
  documentDigest: string;
  /** Required if the name cannot be encoded by Helvetica. */
  fontBytes?: Uint8Array;
};

export function taipeiIso(value: string): string {
  if (!/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/.test(value)) {
    throw new Error("Signing timestamp needs timezone");
  }
  const n = Date.parse(value);
  if (!Number.isFinite(n)) throw new Error("Invalid signing timestamp");
  return new Date(n + 8 * 60 * 60 * 1000).toISOString().replace(/Z$/, "+08:00");
}

/**
 * Appends a signature evidence page; does not alter existing pages.
 * The caller binds the PNG to accepted stroke evidence before calling.
 * Each call hashes its exact input, preventing a stamp from naming other bytes.
 */
export async function stampSignature(
  pdfBytes: Uint8Array,
  signaturePng: Uint8Array,
  input: SignatureStamp,
): Promise<{ bytes: Uint8Array; postSigningDigest: string }> {
  // A pasted tab, line break or invisible mark must not block the last signature.
  const name = input.signerDisplayName.replace(/[\p{Cf}\p{DI}]/gu, "").replace(/[\p{Cc}\s]+/gu, " ").trim();
  if (!name) throw new Error("Invalid signer name");
  if (await contractVersionDigest(pdfBytes) !== input.documentDigest) {
    throw new Error("Document digest mismatch");
  }
  const signedAt = taipeiIso(input.signedAt);
  const pdf = await PDFDocument.load(pdfBytes);
  const latin = await pdf.embedFont(StandardFonts.Helvetica);
  const inLatin = (text: string) => {
    try { latin.encodeText(text); return true; } catch { return false; }
  };
  let glyphs = Array.from(name, (text) => ({ text, font: latin }));
  if (!inLatin(name)) {
    if (!input.fontBytes?.length) throw new Error("Font bytes required for signer name");
    const mod = fontkitModule as unknown as {
      create?: unknown;
      default?: Parameters<typeof pdf.registerFontkit>[0];
    };
    const fontkit = mod.default ?? (
      fontkitModule as unknown as Parameters<typeof pdf.registerFontkit>[0]
    );
    pdf.registerFontkit(fontkit);
    const cjk = await embedChineseFont(pdf, input.fontBytes);
    const supported = new Set(cjk.getCharacterSet());
    supported.delete(0xffff); // Ends the font's character table; it has no glyph.
    // The CJK face has no Latin letters, digits or ASCII punctuation, so a mixed
    // name such as "Ann（代表公司）" needs both faces. A character in neither face
    // must not block the last signature: use its base letter, else a visible 〓.
    // Marks are joined to their letter first; the rest of the name is not normalized,
    // because that would swap some CJK compatibility characters for other forms.
    const fontFor = (text: string) => {
      const points = Array.from(text);
      return points.length === 1 && supported.has(points[0].codePointAt(0)!) ? cjk : inLatin(text) ? latin : null;
    };
    glyphs = Array.from(name.matchAll(/\P{M}\p{M}*|\p{M}+/gu), ([cluster]) => {
      const text = Array.from(cluster).length > 1 ? cluster.normalize("NFC") : cluster;
      const base = Array.from(text === "đ" ? "d" : text === "Đ" ? "D" : text.normalize("NFD"))[0];
      const use = [text, base].find(fontFor);
      return use ? { text: use, font: fontFor(use)! } : { text: "〓", font: cjk };
    });
  }
  const image = await pdf.embedPng(signaturePng);
  const page = pdf.addPage([595.28, 841.89]);
  page.drawText("Signature record", { x: 48, y: 780, size: 18, font: latin });
  page.drawText("Signer:", { x: 48, y: 744, size: 11, font: latin });
  const place = (size: number, top: number, leading: number) => {
    let x = 48, y = top;
    const spots = glyphs.map(({ text, font }) => {
      const advance = font.widthOfTextAtSize(text, size);
      // Adding up widths can pass the edge by a rounding error.
      if (x + advance > 538.01) { x = 48; y -= leading; }
      const spot = { text, options: { x, y, size, font } };
      x += advance;
      return spot;
    });
    return y < 698 ? null : spots;
  };
  // One line at 8 to 14 pt, three lines at 8 pt, or five at 6 or 5 pt (two 200-character names).
  const oneLine = 490 / glyphs.reduce((sum, g) => sum + g.font.widthOfTextAtSize(g.text, 1), 0);
  const spots = place(Math.max(8, Math.min(14, oneLine)), 722, 11) ?? place(6, 730, 8) ?? place(5, 730, 6.5);
  if (!spots) throw new Error("Signer name too long");
  for (const { text, options } of spots) page.drawText(text, options);
  page.drawText(`Signed at: ${signedAt}`, { x: 48, y: 685, size: 11, font: latin });
  page.drawText("Document SHA-256:", { x: 48, y: 651, size: 11, font: latin });
  page.drawText(input.documentDigest, { x: 48, y: 632, size: 9, font: latin });
  const scale = Math.min(480 / image.width, 200 / image.height);
  page.drawImage(image, {
    x: 48,
    y: 380,
    width: image.width * scale,
    height: image.height * scale,
  });
  const bytes = await pdf.save();
  return { bytes, postSigningDigest: await contractVersionDigest(bytes) };
}
