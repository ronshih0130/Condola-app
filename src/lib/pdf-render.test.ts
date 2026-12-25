import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { makeT } from "@/i18n";
import { ownerFeeCopy } from "@/i18n/lanes/brand-v3-owner-fee";
import { pdfContainsAscii } from "@/lib/pdf-text";
import type { PdfDocument } from "@/lib/pdf-document";
import { PdfFontError, renderPdf } from "@/lib/pdf-render";
import { buildLeasePdf, buildStatementPdf, type LeasePdfSource, type StatementPdfSource } from "@/server/pdf-docs";

const HASH = "cd".repeat(32);

test("the client PDF embeds the hash and Traditional Chinese without a server render", async () => {
  const font = readFileSync(new URL("../../public/fonts/DroidSansFallback-subset.ttf", import.meta.url));
  const source: LeasePdfSource = {
    id: "10000000-0000-4000-8000-000000000099",
    orgId: "10000000-0000-4000-8000-000000000001",
    documentSha256: HASH,
    currency: "TWD",
    rentMinor: 1_200_000,
    depositMinor: 2_400_000,
    depositMonths: "2",
    depositOverrideReason: null,
    dueDay: 5,
    rentFrequency: "monthly",
    startDate: "2026-03-01",
    endDate: "2027-02-28",
    place: "信義松仁 3F A",
    tenant: "張雅文",
    ownerName: "陳建宏",
    address: { city: "台北市", district: "信義區", street: "松仁路88號" },
    addressDisplay: "台北市信義區松仁路88號",
    floor: "3",
    roomLabel: "A",
    scope: "partial",
    electricityMethod: null,
    ratePerKwh: null,
    bankName: null,
  };
  const doc = buildLeasePdf(source, makeT("zh-TW"));
  const bytes = await renderPdf(doc, font);
  assert.equal(Buffer.from(bytes.subarray(0, 5)).toString(), "%PDF-");
  assert.equal(pdfContainsAscii(bytes, HASH), true);
  const decoded = (await import("@/lib/pdf-text")).pdfDecoded(bytes).toString("latin1");
  assert.match(decoded, /5C4B/);
  assert.match(decoded, /4E3B/);
  assert.match(decoded, /338F/);
  // □/■ are rectangles (move + line), not missing-glyph question marks.
  assert.ok((decoded.match(/ m\n/g) ?? []).length > 100);
});

test("a statement PDF paints Traditional Chinese instead of blank glyphs", async () => {
  const font = readFileSync(new URL("../../public/fonts/DroidSansFallback-subset.ttf", import.meta.url));
  const source: StatementPdfSource = {
    id: "10000000-0000-4000-8000-000000000088",
    orgId: "10000000-0000-4000-8000-000000000001",
    ownerName: "陳建宏",
    periodStart: "2026-10-01",
    periodEnd: "2026-10-31",
    currency: "TWD",
    opening: 0,
    rent: 0,
    other: 0,
    fee: 0,
    expenses: 277700,
    payouts: 0,
    closing: -277700,
    lines: [{ lineType: "expense", description: "冷氣維修", amount: 277700 }],
    addresses: ["台北市信義區松仁路88號"],
    audience: "owner",
  };
  const bytes = await renderPdf(buildStatementPdf(source, "zh-TW", "gregorian", makeT("zh-TW")), font);
  const dir = mkdtempSync(join(tmpdir(), "stmt-pdf-"));
  const pdf = join(dir, "stmt.pdf");
  writeFileSync(pdf, bytes);
  execFileSync("pdftoppm", ["-r", "72", "-f", "1", "-l", "1", pdf, join(dir, "page")]);
  const dark = darkPixels(readFileSync(join(dir, "page-1.ppm")), 40, 130, 40, 420);
  // A fontkit subset of this face leaves the title band nearly blank (~260 px).
  assert.ok(dark > 800, `title band has ${dark} dark pixels`);
});

test("U+2212 becomes an ASCII hyphen only on the statement PDF", async () => {
  const font = readFileSync(new URL("../../public/fonts/DroidSansFallback-subset.ttf", import.meta.url));
  const other: PdfDocument = {
    filename: "lease.pdf",
    title: "Lease",
    subtitle: "\u2212NT$1",
    blocks: [],
    footerLabel: "",
    footerHash: "",
  };
  await assert.rejects(renderPdf(other, font), (err: unknown) => err instanceof PdfFontError);
  const statement = buildStatementPdf(
    {
      id: "10000000-0000-4000-8000-000000000088",
      orgId: "10000000-0000-4000-8000-000000000001",
      ownerName: "陳建宏",
      periodStart: "2026-10-01",
      periodEnd: "2026-10-31",
      currency: "TWD",
      opening: -100_000,
      rent: 0,
      other: 0,
      fee: 0,
      expenses: 0,
      payouts: 0,
      closing: -100_000,
      lines: [],
      addresses: [],
      audience: "owner",
    },
    "zh-TW",
    "gregorian",
    makeT("zh-TW"),
  );
  const bytes = await renderPdf(statement, font);
  assert.equal(pdfContainsAscii(bytes, "-NT$1,000"), true);
});

function darkPixels(ppm: Buffer, y0: number, y1: number, x0: number, x1: number) {
  assert.equal(ppm.subarray(0, 3).toString("ascii"), "P6\n");
  let offset = 3;
  const token = () => {
    const start = offset;
    while (ppm[offset] !== 0x20 && ppm[offset] !== 0x0a && ppm[offset] !== 0x0d) offset += 1;
    const value = ppm.subarray(start, offset).toString("ascii");
    while (ppm[offset] === 0x20 || ppm[offset] === 0x0a || ppm[offset] === 0x0d) offset += 1;
    return value;
  };
  const width = Number(token());
  const height = Number(token());
  assert.equal(Number(token()), 255);
  const pixels = ppm.subarray(offset);
  let dark = 0;
  const yStop = Math.min(height, y1);
  const xStop = Math.min(width, x1);
  for (let y = y0; y < yStop; y += 1) {
    for (let x = x0; x < xStop; x += 1) {
      const i = (y * width + x) * 3;
      if (pixels[i]! < 180 && pixels[i + 1]! < 180 && pixels[i + 2]! < 180) dark += 1;
    }
  }
  return dark;
}

test("a glyph missing from the font rejects the PDF", async () => {
  const font = readFileSync(new URL("../../public/fonts/DroidSansFallback-subset.ttf", import.meta.url));
  const doc = buildLeasePdf(
    {
      id: "10000000-0000-4000-8000-000000000099",
      orgId: "10000000-0000-4000-8000-000000000001",
      documentSha256: HASH,
      currency: "TWD",
      rentMinor: 0,
      depositMinor: 0,
      depositMonths: null,
      depositOverrideReason: null,
      dueDay: 1,
      rentFrequency: "monthly",
      startDate: "2026-03-01",
      endDate: null,
      place: "信義松仁",
      tenant: "",
      ownerName: null,
      address: null,
      addressDisplay: "",
      floor: null,
      roomLabel: null,
      scope: "whole",
      electricityMethod: null,
      ratePerKwh: null,
      bankName: null,
    },
    makeT("zh-TW"),
  );
  await assert.rejects(renderPdf({ ...doc, subtitle: "😀" }, font), (err: unknown) => {
    assert.ok(err instanceof PdfFontError);
    assert.equal(err.name, "PdfFontError");
    assert.equal(err.missing.includes("😀"), true);
    return true;
  });
});

test("MGT-60-AC1 / RD-03: S3 PDF renders gross collections, non-cash use and signed transfers in order", async () => {
  const font = readFileSync(new URL("../../public/fonts/DroidSansFallback-subset.ttf", import.meta.url));
  for (const locale of ["zh-TW", "en"] as const) {
    const t = makeT(locale);
    // Draws are still reserved in storage. Exercise the layout with a nonzero fixture.
    const doc = buildStatementPdf({
      id:"s", orgId:"org", ownerName:"Owner", periodStart:"2095-01-01", periodEnd:"2095-01-31",
      calculationPolicy:"calc-s3-v1", currency:"TWD", opening:200, rent:0, other:50000, directRent:300,
      fee:0, expenses:50000, prepayDraws:400, payouts:-100, closing:300, lines:[], addresses:[], audience:"owner",
    },locale,"gregorian",t);
    const bytes = await renderPdf(doc,font);
    const text = execFileSync("pdftotext",["-layout","-","-"],{input:bytes,encoding:"utf8"}).replace(/\s+/g,"");
    const keys = ["i_opening","i_charge_rent","i_stmt_collected_charges","i_stmt_direct_rent","i_fee",
      "i_stmt_advances","i_stmt_prepay_draws","i_payouts","i_stmt_payable_closing"];
    // Spec-Change: MGT-213-AC6 (2026-12-24) — advances are deducted, and a transfer that came back adds.
    const values = ["NT$2","NT$0","NT$500","NT$3","NT$0","-NT$500","NT$4","NT$1","NT$3"];
    assert.ok(text.includes(keys.map((key,i)=>t(key).replace(/\s+/g,"")+values[i]).join("")),text);
  }
});

test("MGT-213-AC5: the PDF has the reason under a limited fee, before the next group, in both languages", async () => {
  const font = readFileSync(new URL("../../public/fonts/DroidSansFallback-subset.ttf", import.meta.url));
  for (const locale of ["zh-TW", "en"] as const) {
    const t = makeT(locale), fee = ownerFeeCopy(locale);
    const doc = buildStatementPdf({
      id:"s", orgId:"org", ownerName:"Owner", periodStart:"2095-01-01", periodEnd:"2095-01-31", headings:true, feeKind:"fixed", feeLimited:true,
      calculationPolicy:"calc-s3-v1", currency:"TWD", opening:0, rent:60000, other:0, directRent:0, fee:60000, expenses:-5000, prepayDraws:0, payouts:0, closing:5000,
      lines:[{lineType:"rent",description:"Home",amount:60000},{lineType:"management_fee",description:"fee",amount:60000},{lineType:"expense",description:"Synthetic",amount:-5000}], addresses:[], audience:"owner",
    },locale,"gregorian",t);
    const text = execFileSync("pdftotext",["-layout","-","-"],{input:await renderPdf(doc,font),encoding:"utf8"}).replace(/\s+/g,"");
    // Spec-Change: MGT-213-AC6 (2026-12-24) — the fee has a minus sign.
    const expected = [t("i_fee"),fee.fixed,"-NT$600",fee.limited,t("i_stmt_advances"),"Synthetic"].join("").replace(/\s+/g,"");
    assert.ok(text.includes(expected),text);
  }
});
