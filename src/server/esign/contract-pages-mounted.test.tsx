import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test, { after, before } from "node:test";
import fontkit from "@pdf-lib/fontkit";
import { build } from "esbuild";
import jpeg from "jpeg-js";
import { PDFDict, PDFDocument, PDFName, PDFRawStream, type PDFRef, PDFString, rgb } from "pdf-lib";
import { webkit, type Browser, type Page } from "playwright";
import * as licences from "../../../scripts/third-party-licenses.mjs";
import { brandRoot } from "../../lib/brand-root";
import { generateContractPdf } from "./stamp";
import { appReact, launchMountedBrowser, mountedBrowserAvailable } from "../mounted-browser";

// The reading step of signing (MGT-158-AC6, TEN-60, OWN-37) with the real component, the real pdf.js files as the build delivers
// them, and real PDF pages, in a browser that has no PDF viewer. Only the server actions, the router and the page address are stand-ins.
const NEXT = "已閱讀，下一步", REGION = '[aria-label="閱讀租約內容"]';
const source = `
  import React from "react";
  import { createRoot } from "react-dom/client";
  import { SignerV3 } from "./src/components/esign-signer-v3";
  import { EsignReview } from "./src/components/esign-review";
  import * as words from "./src/i18n/lanes/esign";
  const query = new URLSearchParams(location.search), pages = Number(query.get("pages")), caseId = query.get("case"), party = query.get("party");
  window.calls = [];
  let view = { caseId, versionId: "version", leaseId: "lease", company: "安居物業", timezone: "Asia/Taipei", place: "信義路 2 樓",
    maskedEmail: "c***@example.com", versionStatus: "sent", digest: "digest", status: "pending_review", identityMethods: ["email"],
    signBy: "2026-12-31T16:00:00.000Z", halted: null, expired: false, pages, secondsUntilResend: 0, resendsLeftToday: 5, documentCheckPending: false,
    challenge: null, identityFailed: false, identityAvailable: { email: true, line: false }, tenantName: null };
  const ok = { ok: true, leaseId: "lease" };
  const actions = { email: async () => ok, sign: async () => ok,
    step: async form => { window.calls.push(form.get("step") + ":" + form.get("caseId") + ":" + form.get("versionId")); view = { ...view, status: "pending_signature" }; return ok; } };
  const root = createRoot(document.getElementById("root"));
  window.refresh = () => root.render(party ? <SignerV3 view={view} party={party} actions={actions} paper={query.has("paper")} />
    : <section className="card pad"><EsignReview caseId={caseId} versionId="version" pages={pages} locale="en" tooOld={words.tooOldText?.("en", view.company)} /></section>);
  window.leave = () => root.unmount();
  window.refresh();
`;

const LINE = "第一條　出租人將房屋出租給承租人居住使用，承租人應於每月五日前支付租金給出租人。";
const FONT = "public/fonts/DroidSansFallback-subset.ttf";
/** A page as the app itself writes a contract: 12 points, with the font as the app embeds it: only the outlines it draws. */
const contract = async () => PDFDocument.load((await generateContractPdf(Array(34).fill(LINE).join("\n"), readFileSync(FONT))).bytes);
/** The same words in white. */
async function whiteWords() {
  const doc = await PDFDocument.create(); doc.registerFontkit(fontkit);
  doc.addPage([595, 842]).drawText(LINE, { x: 48, y: 700, size: 12, font: await doc.embedFont(readFileSync(FONT)), color: rgb(1, 1, 1) });
  return doc;
}
/** 租 on the left and 約 on the right, in a font the file names but does not contain, as older office programs write it. */
async function chineseWithoutFont() {
  const doc = await PDFDocument.create(), page = doc.addPage([595, 842]), { context } = doc;
  const descriptor = context.register(context.obj({ Type: "FontDescriptor", FontName: "PMingLiU", Flags: 6, FontBBox: [0, -200, 1000, 900], ItalicAngle: 0, Ascent: 800, Descent: -200, CapHeight: 700, StemV: 80 }));
  const inner = context.register(context.obj({ Type: "Font", Subtype: "CIDFontType2", BaseFont: "PMingLiU", DW: 1000, FontDescriptor: descriptor,
    CIDSystemInfo: { Registry: PDFString.of("Adobe"), Ordering: PDFString.of("CNS1"), Supplement: 0 } }));
  page.node.setFontDictionary(PDFName.of("F1"), context.register(context.obj({ Type: "Font", Subtype: "Type0", BaseFont: "PMingLiU", Encoding: "UniCNS-UCS2-H", DescendantFonts: [inner] })));
  page.node.addContentStream(context.register(context.stream("BT /F1 200 Tf 50 400 Td <79DF> Tj 250 0 Td <7D04> Tj ET")));
  return doc;
}
/** A scan: the page is one JPEG and nothing else. `keep` is the part of the picture's bytes that is really in the file. */
async function scan(keep = 1) {
  const width = 620, height = 877, data = Buffer.alloc(width * height * 4, 255);
  for (let y = 60; y < height - 60; y++) for (let x = 60; x < width - 60; x++) if (y % 24 < 10 && x % 16 < 11) data.fill(20, (y * width + x) * 4, (y * width + x) * 4 + 3);
  const picture = jpeg.encode({ width, height, data }, 60).data, doc = await PDFDocument.create(), page = doc.addPage([595, 842]);
  const image = doc.context.register(PDFRawStream.of(doc.context.obj({ Type: "XObject", Subtype: "Image", Width: width, Height: height, ColorSpace: "DeviceRGB", BitsPerComponent: 8, Filter: "DCTDecode" }),
    picture.subarray(0, Math.floor(picture.length * keep))));
  page.node.setXObject(PDFName.of("Im1"), image);
  page.node.addContentStream(doc.context.register(doc.context.stream("q 595 0 0 842 0 0 cm /Im1 Do Q")));
  return doc;
}
/** A page whose font file is damaged. */
async function damagedFont() {
  const saved = await contract();
  for (const [, object] of saved.context.enumerateIndirectObjects()) {
    const file = object instanceof PDFDict ? object.get(PDFName.of("FontFile2")) ?? object.get(PDFName.of("FontFile3")) : null;
    if (file) saved.context.assign(file as PDFRef, saved.context.stream("this is not a font file, only some words that take its place"));
  }
  return saved;
}
/** A contract whose map from the codes on the page to the letters of its font is damaged halfway: some letters are left. */
async function damagedMap() {
  const saved = await contract(), { context } = saved;
  const map = context.register(context.stream("begincmap 1 begincodespacerange <0000> <FFFF> endcodespacerange 1 begincidrange <0000> <0FFF> 0 endcidrange 1 begincidrange <1000> 34 0 endcidrange endcmap",
    { Type: "CMap", CMapName: "X", CIDSystemInfo: { Registry: PDFString.of("Adobe"), Ordering: PDFString.of("Identity"), Supplement: 0 } }));
  for (const [, object] of context.enumerateIndirectObjects()) if (object instanceof PDFDict && object.get(PDFName.of("Subtype"))?.toString() === "/Type0") object.set(PDFName.of("Encoding"), map);
  return saved;
}
/** The file with one object that can no longer be found. */
async function without(doc: PDFDocument, lost: PDFRef) {
  const text = Buffer.from(await doc.save({ useObjectStreams: false })).toString("latin1"), changed = text.replace(`\n${lost.objectNumber} 0 obj`, `\n${lost.objectNumber} 1 obj`);
  assert.notEqual(changed, text);
  return new Uint8Array(Buffer.from(changed, "latin1"));
}
/** A stamp on a contract that is damaged in the file. */
async function lostStamp() {
  const doc = await contract(), { context } = doc, look = context.register(context.stream("0 0 200 40 re f", { Type: "XObject", Subtype: "Form", BBox: [0, 0, 200, 40] }));
  const stamp = context.register(context.obj({ Type: "Annot", Subtype: "Stamp", Rect: [60, 60, 260, 100], F: 4, AP: { N: look } }));
  doc.getPage(0).node.set(PDFName.of("Annots"), context.obj([stamp]));
  return without(doc, stamp);
}
/** A scan with a field that is damaged in the file: pdf.js draws nothing at all, and says nothing. */
async function brokenOff() {
  const doc = await scan(), field = doc.getForm().createTextField("rent"); field.addToPage(doc.getPage(0), { x: 60, y: 600, width: 300, height: 60 });
  return without(doc, field.acroField.getWidgets().map(widget => doc.context.getObjectRef(widget.dict)!)[0]);
}
async function filledField() {
  const doc = await PDFDocument.create(), page = doc.addPage([595, 842]), field = doc.getForm().createTextField("rent");
  field.setText("NT$ 25,000"); field.addToPage(page, { x: 60, y: 600, width: 300, height: 60 });
  return doc;
}

type Answer = { status?: number; body: Uint8Array | string };
/** What the server gives for each case and page; a test may change it, as when somebody tries again later. */
/** A reply to these begins and never ends. `held` are the ones the browser is still waiting for. */
const hanging = new Set<string>(), held = new Set<string>();
const cases = new Map<string, (page: number) => Answer>(), blocked = new Set<string>(), unreadable = new Set<string>(), asked: string[] = [];
let origin = "", stop = () => {};
const bytes = async (doc: Promise<PDFDocument>) => (await doc).save();

before(async () => {
  const good = await bytes(contract()), plain = (await PDFDocument.create()); plain.addPage([595, 842]);
  const empty = await plain.save(), cut = await bytes(scan(0.5)), scanned = await bytes(scan()), unembedded = await bytes(chineseWithoutFont()), field = await bytes(filledField());
  const invisible = await bytes(whiteWords()), badFont = await bytes(damagedFont()), noStamp = await lostStamp(), blankScan = await brokenOff();
  const fewLetters = await bytes(damagedMap());
  const put = (name: string, answer: (page: number) => Answer) => cases.set(name, answer);
  put("good", () => ({ body: good })); put("scan", () => ({ body: scanned })); put("unembedded", () => ({ body: unembedded })); put("field", () => ({ body: field }));
  put("empty-back", page => ({ body: page === 2 ? empty : good }));
  const middle = (body: Uint8Array | string, status = 200) => (page: number) => page === 2 ? { body, status } : { body: good };
  put("no-page-2", middle("", 500)); put("broken-page-2", middle("%PDF-1.7 this is not a contract")); put("cut-picture", middle(cut));
  put("invisible", middle(invisible)); put("bad-font", middle(badFont));
  put("no-stamp", middle(noStamp)); put("broken-off", middle(blankScan)); put("few-letters", middle(fewLetters));

  const bundle = await build({
    stdin: { contents: source, resolveDir: process.cwd(), loader: "tsx" }, bundle: true, write: false, platform: "browser", jsx: "automatic", format: "iife",
    define: { "process.env.NODE_ENV": '"test"' },
    plugins: [appReact, { name: "stubs", setup(b) {
      b.onResolve({ filter: /^next\/navigation$/ }, () => ({ path: "navigation", namespace: "stub" }));
      b.onResolve({ filter: /esign\/actions(-v3)?$/ }, () => ({ path: "actions", namespace: "stub" }));
      b.onLoad({ filter: /^navigation$/, namespace: "stub" }, () => ({ loader: "js", contents: "const router = { refresh() { window.refresh(); } }; export const useRouter = () => router;" }));
      b.onLoad({ filter: /^actions$/, namespace: "stub" }, () => ({ loader: "js", contents: "export const actionEsignStep = async () => {};" }));
    } }],
  });
  const script = bundle.outputFiles[0].text;
  assert.ok(!script.includes("GlobalWorkerOptions"), "pdf.js is not part of the page's own script");
  const css = `@layer base {${readFileSync("node_modules/tailwindcss/preflight.css", "utf8")}}\n` + ["src/app/globals.css", ...brandRoot({ v2: true, v3: true }).stylesheets.map(href => `public${href}`), "public/brand/v3/signer.css"]
    .map(file => readFileSync(file, "utf8")).join("\n");
  // The files exactly as the build copies them. Without them (an older checkout) the addresses are simply missing.
  const config = JSON.parse(readFileSync("third-party/browser-packages.json", "utf8")) as licences.BrowserConfig;
  const vendor = config.vendored.find(item => item.package === "pdfjs-dist");
  const files = new Map(vendor ? licences.vendoredFiles(process.cwd(), vendor).map(({ from, to }) => [`/${to}`, from]) : []);
  const types: Record<string, string> = { mjs: "text/javascript", js: "text/javascript", wasm: "application/wasm" };
  const server = createServer((request, response) => {
    const url = new URL(request.url!, "http://localhost"), path = url.pathname;
    asked.push(path + url.search);
    const send = (status: number, type: string, body: Uint8Array | string) => { response.writeHead(status, { "Content-Type": type, "Cache-Control": "no-store" }); response.end(body); };
    const contract = /^\/api\/esign\/([^/]+)\/version$/.exec(path);
    if ([...hanging].some(part => (path + url.search).includes(part))) {
      const name = path + url.search;
      held.add(name); response.on("close", () => held.delete(name));
      response.writeHead(200, { "Content-Type": contract ? "application/pdf" : "text/javascript" }); response.write(contract ? "%" : "/"); return;
    }
    if ([...blocked].some(part => path.includes(part))) return send(404, "text/plain", "");
    // A script in words this browser does not know, as pdf.js is to an old one.
    if ([...unreadable].some(part => path.includes(part))) return send(200, "text/javascript", "class Newer { static #? }");
    if (contract) { const answer = cases.get(contract[1])!(Number(url.searchParams.get("page"))); return send(answer.status ?? 200, "application/pdf", answer.body); }
    if (path === "/app.js") return send(200, "text/javascript", script);
    if (path === "/sign") return send(200, "text/html", `<!doctype html><html lang="zh-TW" data-brand="v2" data-brand-v3><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style><body style="padding-inline:16px"><div id="root"></div><script src="/app.js"></script></body></html>`);
    const file = files.get(path) ?? (path === "/font.ttf" ? FONT : null);
    return file ? send(200, types[path.split(".").at(-1)!] ?? "application/octet-stream", readFileSync(file)) : send(404, "text/plain", "");
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  stop = () => { server.close(); server.closeAllConnections(); };
});
after(() => stop());

const PHONE = { width: 390, height: 844 };
async function open(browser: Browser, name: string, pages: number, options: { party?: string; viewport?: { width: number; height: number }; scale?: number; clock?: boolean; script?: string } = {}) {
  const context = await browser.newContext({ viewport: options.viewport ?? PHONE, deviceScaleFactor: options.scale ?? 3, locale: "zh-TW", timezoneId: "Asia/Taipei" });
  const page = await context.newPage(), errors: string[] = [], outside: string[] = [];
  page.setDefaultTimeout(20_000);
  page.on("pageerror", error => errors.push(error.message));
  page.on("request", request => { if (!request.url().startsWith(origin) && !/^(blob|data):/.test(request.url())) outside.push(request.url()); });
  if (options.clock) await page.clock.install();
  if (options.script) await page.addInitScript(options.script);
  await page.goto(`${origin}/sign?case=${name}&pages=${pages}&party=${options.party ?? "t"}`);
  const next = page.getByRole("button", { name: NEXT }), region = page.locator(REGION);
  return { page, next, region, errors, outside, close: () => context.close(),
    toEnd: () => region.evaluate(el => { el.scrollTop = el.scrollHeight; }) };
}
/** Every page of the contract has been drawn. */
const allDrawn = (page: Page) => page.waitForFunction(region => document.querySelector(region)?.getAttribute("aria-busy") === "false", REGION);
/** Dark pixels in the picture of one page: in its left half, its right half, and the lower quarter. */
const ink = (page: Page, label: string) => page.getByRole("img", { name: label, exact: true }).locator("canvas").evaluate((canvas: HTMLCanvasElement) => {
  const { width, height } = canvas, data = canvas.getContext("2d")!.getImageData(0, 0, width, height).data;
  let left = 0, right = 0, low = 0;
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) if (data[(y * width + x) * 4] < 128) { if (x < width / 2) left++; else right++; if (y > height * 0.75) low++; }
  return { left, right, low, width, height, shown: canvas.getBoundingClientRect().width };
});
/** The first line of page 1 beside the same characters set by the browser in the same font: how much of each character's ink is at the
 * same place, from 0 to 1. A character that is missing, cut or another one scores low. */
const sameCharacters = (page: Page) => page.getByRole("img", { name: "第 1 頁", exact: true }).locator("canvas").evaluate(async (canvas: HTMLCanvasElement, line) => {
  document.fonts.add(await new FontFace("Contract", "url(/font.ttf)").load());
  const { width, height } = canvas, point = width / 595.28, expected = Object.assign(document.createElement("canvas"), { width, height }), pen = expected.getContext("2d")!;
  pen.fillStyle = "#fff"; pen.fillRect(0, 0, width, height); pen.fillStyle = "#000"; pen.font = `${12 * point}px Contract`;
  [...line].forEach((letter, i) => pen.fillText(letter, (48 + i * 12) * point, (841.89 - 790) * point));
  return [...line].map((letter, i) => {
    const [drawn, right] = [canvas, expected].map(from => from.getContext("2d")!.getImageData((48 + i * 12) * point, (841.89 - 802) * point, 12 * point, 15 * point).data);
    let both = 0, all = 0;
    for (let at = 0; at < drawn.length; at += 4) { both += Math.min(255 - drawn[at], 255 - right[at]); all += Math.max(255 - drawn[at], 255 - right[at]); }
    return { letter, same: all ? both / all : 1 };
  });
}, LINE);
const canvases = (page: Page) => page.locator(`${REGION} canvas`).evaluateAll(list => list.map(el => (el as HTMLCanvasElement).width * (el as HTMLCanvasElement).height));
const noSidewaysPage = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
const shot = async (page: Page, name: string) => { if (process.env.CONTRACT_PAGES_SHOTS) await page.screenshot({ path: `${process.env.CONTRACT_PAGES_SHOTS}/${name}.png`, fullPage: true }); };

for (const kind of ["chromium", "webkit"] as const) test(`reading a contract, ${kind}`, { timeout: 420_000 }, async t => {
  if (kind === "webkit" ? !existsSync(webkit.executablePath()) : !await mountedBrowserAvailable()) { t.skip(`${kind} is not installed on this machine`); return; }
  const browser = kind === "webkit" ? await webkit.launch({ headless: true }) : await launchMountedBrowser();
  t.after(() => browser.close());
  // Also what a failed test has left open, so that the next one starts alone and the run can end.
  t.afterEach(async () => { await Promise.all(browser.contexts().map(context => context.close())); hanging.clear(); held.clear(); });

  await t.test("a tenant without a PDF viewer reads three pages to the end and goes on", async () => {
    const from = asked.length, { page, next, region, errors, outside, toEnd, close } = await open(browser, "good", 3);
    await allDrawn(page);
    assert.equal(await page.locator("iframe").count(), 0, "no frame that needs a PDF viewer");
    const first = await ink(page, "第 1 頁");
    assert.ok(first.left > 500, `the Chinese text is on the page (${first.left} dark pixels)`);
    assert.ok(first.shown >= 350, `the page fills the phone's width (${first.shown})`);
    assert.ok(Math.abs(first.width / first.shown - 3) < 0.02, "sharp on a screen with three pixels to a point");
    assert.equal(await next.isDisabled(), true, "not before the end");
    await shot(page, `${kind}-phone-100`);
    const characters = await sameCharacters(page);
    if (process.env.CONTRACT_PAGES_SHOTS) t.diagnostic(`lowest: ${Math.min(...characters.map(c => c.same))}`);
    assert.equal(characters.length, 40); assert.deepEqual(characters.filter(({ same }) => same < 0.6), [], "every character of the line, whole and in its place");
    await toEnd(); await next.click();
    await page.getByRole("heading", { level: 1, name: "手寫簽名" }).waitFor();
    assert.deepEqual(await page.evaluate(() => (window as unknown as { calls: string[] }).calls), ["review:good:version"]);
    assert.deepEqual(asked.slice(from).filter(path => path.startsWith("/api/")), [1, 2, 3].map(n => `/api/esign/good/version?page=${n}`), "the same addresses, each page once");
    assert.equal(await region.count(), 0); assert.deepEqual(outside, [], "nothing from another server"); assert.deepEqual(errors, []);
    await close();
  });

  await t.test("Chinese text whose font is not in the file is drawn with the device's own font", async () => {
    const from = asked.length, { page, next, toEnd, close } = await open(browser, "unembedded", 1);
    await allDrawn(page);
    const marks = await ink(page, "第 1 頁");
    assert.ok(marks.left > 500 && marks.right > 500 && marks.left !== marks.right, `two different characters (${marks.left}, ${marks.right})`);
    assert.ok(asked.slice(from).some(path => path.includes("/cmaps/UniCNS-UCS2-H.bcmap")), "its character map comes from our own server");
    await shot(page, `${kind}-phone-font-not-in-file`);
    await toEnd(); await next.click(); await close();
  });

  await t.test("a scanned page, a filled field and an empty back page are read like any other", async () => {
    for (const [name, pages] of [["scan", 1], ["field", 1], ["empty-back", 2]] as const) {
      const { page, next, toEnd, close } = await open(browser, name, pages);
      await allDrawn(page);
      const marks = await ink(page, "第 1 頁");
      assert.ok(marks.left > 300, `${name}: ${marks.left} dark pixels`);
      if (name === "scan") assert.ok(marks.low > 1000, "down to the foot of the scan");
      await toEnd(); await next.click(); await page.getByRole("heading", { level: 1, name: "手寫簽名" }).waitFor(); await close();
    }
  });

  await t.test("thirty pages: all are drawn, few pictures are kept, and the way back shows page 1 again", async () => {
    const { page, next, region, errors, toEnd, close } = await open(browser, "good", 30);
    await allDrawn(page);
    let kept = await canvases(page);
    assert.ok(kept.length <= 5, `${kept.length} pictures kept`);
    assert.equal(await next.isDisabled(), true, "drawn, but not read to the end");
    await toEnd(); await page.waitForFunction(region => !!document.querySelector(`${region} [aria-label="第 30 頁"] canvas`), REGION);
    assert.equal(await next.isDisabled(), false);
    kept = await canvases(page);
    assert.ok(kept.length <= 5 && kept.reduce((sum, n) => sum + n, 0) <= 25_000_000, `${kept.length} pictures, ${kept.reduce((sum, n) => sum + n, 0)} pixels`);
    assert.equal(await page.getByRole("img", { name: "第 1 頁", exact: true }).locator("canvas").count(), 0, "page 1 is far away");
    await region.evaluate(el => { el.scrollTop = 0; });
    await page.getByRole("img", { name: "第 1 頁", exact: true }).locator("canvas").waitFor();
    assert.ok((await ink(page, "第 1 頁")).left > 500);
    assert.equal(await next.isDisabled(), false, "what has been read stays read");
    assert.deepEqual(errors, []); await close();
  });

  await t.test("enlarging draws the page again, sharp, and only the box scrolls sideways", async () => {
    const { page, region, close } = await open(browser, "good", 3);
    await allDrawn(page);
    const plain = (await ink(page, "第 1 頁")).shown, larger = page.getByRole("button", { name: "放大" }), smaller = page.getByRole("button", { name: "縮小" });
    assert.equal(await smaller.getAttribute("aria-disabled"), "true");
    const row = await Promise.all([page.getByRole("link", { name: "下載 PDF" }), smaller, larger].map(async item => (await item.boundingBox())!));
    assert.ok(row.every(({ y }) => Math.abs(y - row[0].y) < 1) && row[0].x + row[0].width < row[1].x && row[1].x < row[2].x, "one row: the download, then the size");
    for (const button of [larger, smaller]) { const box = (await button.boundingBox())!; assert.ok(box.width >= 44 && box.height >= 44, "large enough for a finger"); }
    for (const percent of [150, 200, 300]) {
      await larger.click(); await page.getByText(`${percent}%`, { exact: true }).waitFor();
      await page.waitForFunction(([region, width]) => { const canvas = document.querySelector<HTMLCanvasElement>(`${region} [aria-label="第 1 頁"] canvas`);
        return !!canvas && canvas.width > Number(width); }, [REGION, percent === 150 ? plain * 3 * 1.4 : plain * 5] as const);
      const now = await ink(page, "第 1 頁");
      assert.ok(Math.abs(now.shown / plain - percent / 100) < 0.02, `${percent}%: ${now.shown} of ${plain}`);
      assert.ok(now.width * now.height <= 5_000_000, "within the limit for one picture");
      assert.ok(await region.evaluate(el => el.scrollWidth > el.clientWidth + 100), "the box scrolls sideways");
      assert.equal(await noSidewaysPage(page), true, "the whole page does not");
      await shot(page, `${kind}-phone-${percent}`);
    }
    assert.equal(await larger.getAttribute("aria-disabled"), "true");
    await smaller.click(); await page.getByText("200%", { exact: true }).waitFor();
    // Pinching is the browser's own: nothing on the way to the page may switch it off.
    assert.deepEqual(await region.evaluate(el => { const all: string[] = []; for (let node: Element | null = el; node; node = node.parentElement) all.push(getComputedStyle(node).touchAction); return [...new Set(all)]; }), ["auto"]);
    await close();
  });

  await t.test("a page that is missing, broken, cut short, empty or without its letters is not read", async () => {
    for (const name of ["no-page-2", "broken-page-2", "cut-picture", "invisible", "bad-font", "few-letters", "no-stamp", "broken-off"]) {
      const { page, next, toEnd, errors, close } = await open(browser, name, 3);
      await page.getByRole("alert").filter({ hasText: "目前無法載入，請再試一次。也可以先下載 PDF 閱讀。" }).waitFor().catch(() => assert.fail(`${name}: no message`));
      await toEnd(); await page.waitForTimeout(300);
      assert.equal(await next.isDisabled(), true, `${name}: the button stays closed`);
      assert.equal(await page.getByRole("link", { name: "下載 PDF" }).getAttribute("href"), `/api/esign/${name}/version`);
      assert.deepEqual(errors, [], name);
      if (name === "no-page-2") {
        const before = cases.get(name)!; cases.set(name, cases.get("good")!);
        try {
          await page.getByRole("button", { name: "再試一次" }).click(); await page.getByRole("alert").waitFor({ state: "detached" });
          await allDrawn(page); await toEnd(); await next.click(); await page.getByRole("heading", { level: 1, name: "手寫簽名" }).waitFor();
        } finally { cases.set(name, before); }
      }
      await close();
    }
  });

  await t.test("a reply that never ends gives the message after a minute, whatever it is, ends the request, and trying again helps", async () => {
    for (const [part, broken] of [["good/version?page=2"], ["/pdf.min.mjs"], ["/pdf.worker.min.mjs"], ["/UniCNS-UCS2-H.bcmap"], ["/pdf.worker.min.mjs", "/pdf.min.mjs"]]) {
      const name = part + (broken ? ", when asking whether it is the browser" : ""), file = part.endsWith(".bcmap") ? "unembedded" : "good";
      hanging.add(part); if (broken) unreadable.add(broken);
      try {
        const { page, next, toEnd, close } = await open(browser, file, 2, { clock: true }), alert = page.getByRole("alert");
        for (let i = 0; i < 100 && !held.size; i++) await page.waitForTimeout(100);
        assert.equal(held.size, 1, `${name}: one request hangs`); await page.waitForTimeout(500);
        await page.clock.runFor(45_000); assert.equal(await alert.count(), 0, `${name}: a slow line gets its time`);
        await page.clock.runFor(15_000);
        await alert.filter({ hasText: "目前無法載入，請再試一次。" }).waitFor({ timeout: 5_000 }).catch(() => assert.fail(`${name}: no message after a minute`));
        assert.equal(await next.isDisabled(), true);
        if (part.startsWith("good")) {
          assert.equal(await page.locator(`${REGION} canvas`).count(), 1, "page 1 can still be read"); assert.equal(await page.getByRole("button", { name: "放大" }).isVisible(), true);
          await shot(page, `${kind}-phone-error`);
        }
        const link = page.getByRole("link", { name: "下載 PDF" });
        assert.equal(await link.isVisible(), true, `${name}: the PDF can be downloaded`); assert.equal(await link.getAttribute("href"), `/api/esign/${file}/version`);
        for (let i = 0; i < 50 && held.size; i++) await page.waitForTimeout(100);
        assert.deepEqual([...held], [], `${name}: the request has ended`); assert.equal(page.workers().length <= (part.startsWith("good") ? 1 : 0), true, `${name}: no worker is left waiting`);
        hanging.delete(part); if (broken) unreadable.delete(broken);
        await page.getByRole("button", { name: "再試一次" }).click(); await alert.waitFor({ state: "detached" });
        await allDrawn(page); await toEnd(); await next.click(); await close();
      } finally { hanging.delete(part); if (broken) unreadable.delete(broken); }
    }
  });

  await t.test("reading takes as long as it takes: no message, and the button stays open", async () => {
    const { page, next, toEnd, close } = await open(browser, "good", 2, { clock: true });
    await allDrawn(page); await page.waitForTimeout(500); await page.clock.runFor(150_000);
    await toEnd(); await page.waitForTimeout(500); await page.clock.runFor(150_000);
    assert.equal(await page.getByRole("alert").count(), 0); assert.equal(await next.isDisabled(), false); await close();
  });

  await t.test("time in another app does not count, and coming back gives the whole minute again", async () => {
    const away = (page: Page, hidden: boolean) => page.evaluate(value => { Object.defineProperty(document, "hidden", { configurable: true, value }); document.dispatchEvent(new Event("visibilitychange")); }, hidden);
    const fine = await open(browser, "good", 1, { clock: true });
    await allDrawn(fine.page); await fine.toEnd(); await fine.page.waitForTimeout(500);
    await away(fine.page, true); await fine.page.clock.runFor(150_000); await away(fine.page, false); await fine.page.clock.runFor(150_000);
    assert.equal(await fine.page.getByRole("alert").count(), 0); assert.equal(await fine.next.isDisabled(), false); await fine.close();
    hanging.add("/pdf.min.mjs");
    const { page, close } = await open(browser, "good", 1, { clock: true }), alert = page.getByRole("alert");
    for (let i = 0; i < 100 && !held.size; i++) await page.waitForTimeout(100);
    await page.waitForTimeout(500); await page.clock.runFor(45_000);
    await away(page, true); await page.clock.runFor(150_000); assert.equal(await alert.count(), 0, "nobody is waiting");
    await away(page, false); await page.clock.runFor(45_000); assert.equal(await alert.count(), 0, "a whole minute again");
    await page.clock.runFor(15_000); await alert.waitFor({ timeout: 5_000 }); await close();
  });

  await t.test("leaving the page ends everything that was still under way, and starts nothing", async () => {
    for (const part of ["good/version?page=2", "/pdf.min.mjs", "/pdf.worker.min.mjs"]) {
      hanging.add(part);
      try {
        const { page, errors, close } = await open(browser, "good", 3);
        for (let i = 0; i < 100 && !held.size; i++) await page.waitForTimeout(100);
        assert.equal(held.size, 1); await page.waitForTimeout(500);
        const before = asked.length;
        await page.evaluate(() => (window as unknown as { leave: () => void }).leave()); await page.waitForTimeout(1_500);
        assert.deepEqual([...held], [], `${part}: the request has ended`); assert.deepEqual(asked.slice(before), [], `${part}: no new request`);
        assert.equal(page.workers().length, 0, `${part}: no worker`); assert.deepEqual(errors, []); await close();
      } finally { hanging.delete(part); }
    }
  });

  await t.test("a page that fits the box once the phone is turned has been read to the end", async () => {
    const { page, next, region, close } = await open(browser, "good", 1, { viewport: { width: 568, height: 320 } });
    await allDrawn(page); await page.waitForTimeout(300); assert.equal(await next.isDisabled(), true, "there is more to see below");
    await page.setViewportSize({ width: 320, height: 568 });
    await page.waitForFunction(selector => { const el = document.querySelector(selector)!; return el.scrollHeight <= el.clientHeight + 4; }, REGION);
    await page.waitForTimeout(500);
    assert.equal(await region.evaluate(el => el.scrollTop), 0); assert.equal(await next.isDisabled(), false, "nothing is left to scroll to");
    await close();
  });

  await t.test("when a page cannot be drawn again, the button that was open closes", async () => {
    const { page, next, region, toEnd, close } = await open(browser, "good", 2);
    await allDrawn(page); await toEnd(); await page.waitForTimeout(300); assert.equal(await next.isDisabled(), false);
    await page.evaluate(() => { CanvasRenderingContext2D.prototype.getImageData = function () { throw new Error("gone"); } as never; });
    await page.getByRole("button", { name: "放大" }).click(); await page.getByRole("alert").waitFor();
    assert.equal(await next.isDisabled(), true); assert.equal(await region.isVisible(), true, "the pages stay");
    await close();
  });

  await t.test("trying again after a failed redraw starts from nothing: the button opens only when the end is reached again", async () => {
    // Between the click and the clean-up the browser may still call the watcher of the earlier attempt while the box is empty. That moment
    // is short, so the test calls every such watcher itself as soon as the pages are gone.
    const script = `{ const Real = ResizeObserver, earlier = []; let armed = false;
      window.ResizeObserver = class extends Real { constructor(call) { super(call); if (!armed) earlier.push(call); } };
      window.arm = () => { armed = true; window.called = 0; new MutationObserver(() => { if (!document.querySelector('${REGION} [role="img"]')) for (const call of earlier) { call([]); window.called++; } }).observe(document.body, { childList: true, subtree: true }); }; }`;
    const { page, next, toEnd, errors, close } = await open(browser, "good", 2, { script });
    await allDrawn(page); await page.waitForTimeout(300); assert.equal(await next.isDisabled(), true, "all drawn, the end not reached");
    await page.evaluate(() => { const real = CanvasRenderingContext2D.prototype.getImageData, w = window as unknown as { mend: () => void };
      w.mend = () => { CanvasRenderingContext2D.prototype.getImageData = real; }; CanvasRenderingContext2D.prototype.getImageData = function () { throw new Error("gone"); } as never; });
    await page.getByRole("button", { name: "放大" }).click(); await page.getByRole("alert").waitFor();
    await page.evaluate(() => { const w = window as unknown as { mend: () => void; arm: () => void }; w.mend(); w.arm(); });
    await page.getByRole("button", { name: "再試一次" }).click(); await page.getByRole("alert").waitFor({ state: "detached" });
    await page.waitForFunction(region => document.querySelectorAll(`${region} canvas`).length === 2, REGION); await allDrawn(page); await page.waitForTimeout(500);
    assert.ok(await page.evaluate(() => (window as unknown as { called: number }).called) > 0, "the earlier watchers were called on the empty box");
    assert.equal(await next.isDisabled(), true, "the end has not been reached since");
    await toEnd(); await page.waitForTimeout(300); assert.equal(await next.isDisabled(), false); assert.deepEqual(errors, []); await close();
  });

  await t.test("when pdf.js or its worker does not arrive there is a message, and trying again helps", async () => {
    for (const part of ["/pdf.min.mjs", "/pdf.worker.min.mjs"]) {
      blocked.add(part);
      const { page, next, toEnd, close } = await open(browser, "good", 1);
      await page.getByRole("alert").waitFor(); assert.equal(await next.isDisabled(), true);
      assert.equal(await page.locator(REGION).isVisible(), false, "no empty frame");
      assert.equal(await page.getByRole("button", { name: "放大" }).count() + await page.getByText("共 1 頁").count(), 0, "nothing to enlarge or to read to the end");
      const [link, message, again, go] = await Promise.all([page.getByRole("link", { name: "下載 PDF" }), page.getByRole("alert"), page.getByRole("button", { name: "再試一次" }), next].map(async item => (await item.boundingBox())!));
      const gaps = [message.y - link.y - link.height, again.y - message.y - message.height, go.y - again.y - again.height];
      assert.ok(gaps.every(gap => Math.abs(gap - 16) <= 1), `16 pixels around the message and the button of its own line: ${gaps}`);
      assert.deepEqual(await page.getByRole("alert").evaluate(el => [document.activeElement === el, getComputedStyle(el).outlineStyle]), [true, "none"], "it has the focus, without a frame");
      if (part === "/pdf.min.mjs") await shot(page, `${kind}-phone-error-no-page`);
      blocked.delete(part);
      await page.getByRole("button", { name: "再試一次" }).click(); await page.getByRole("alert").waitFor({ state: "detached" });
      await allDrawn(page); await toEnd(); await next.click(); await close();
    }
  });

  await t.test("a browser that cannot run pdf.js gets a sentence that says so, no offer to try again, and the download", async () => {
    const start = "此瀏覽器版本過舊，無法顯示租約內容。請更新系統，或改用其他手機或電腦登入，繼續簽署。";
    const said = [["/pdf.min.mjs", "t", "如需協助，請聯絡安居物業。"], ["/pdf.worker.min.mjs", "o", "如需協助，請聯絡安居物業。"],
      ["/pdf.worker.min.mjs", "t&paper=1", "如無法改用其他裝置，請聯絡安居物業，改為紙本簽約。"], ["/pdf.min.mjs", "m", ""], ["/pdf.min.mjs", "m&paper=1", "如無法改用其他裝置，請由管理員作廢此份簽署，改用紙本簽約。"]] as const;
    for (const [part, party, end] of said) {
      unreadable.add(part);
      try {
        const { page, next, region, errors, close } = await open(browser, "good", 1, { party });
        await page.getByRole("alert").waitFor();
        assert.equal(await page.getByRole("alert").textContent(), start + end);
        assert.equal(await page.getByRole("button", { name: "再試一次" }).count(), 0); assert.equal(await region.count(), 0);
        assert.equal(await page.getByRole("link", { name: "下載 PDF" }).getAttribute("href"), "/api/esign/good/version");
        assert.equal(await next.isDisabled(), true); assert.equal(await noSidewaysPage(page), true);
        const [link, message, go] = await Promise.all([page.getByRole("link", { name: "下載 PDF" }), page.getByRole("alert"), next].map(async item => (await item.boundingBox())!));
        assert.ok([message.y - link.y - link.height, go.y - message.y - message.height].every(gap => Math.abs(gap - 16) <= 1), "16 pixels above and below");
        // Safari reports the unreadable script itself; nothing of ours breaks.
        assert.deepEqual(errors.filter(error => !/Invalid character/.test(error)), []);
        if (end) await shot(page, `${kind}-phone-too-old-${party.replace("&paper=1", "-paper")}`);
        await close();
      } finally { unreadable.delete(part); }
    }
    unreadable.add("/pdf.min.mjs");
    try {
      const { page, close } = await open(browser, "good", 1, { party: "" });
      await page.getByRole("alert").waitFor();
      assert.equal(await page.getByRole("alert").textContent(), "This browser is too old to show the lease. Update your device, or sign in on another phone or a computer to continue signing. If you need help, contact 安居物業.");
      await close();
    } finally { unreadable.delete("/pdf.min.mjs"); }
  });

  await t.test("the owner, the company and the older signing section use the same pages; a desktop too", async () => {
    for (const party of ["o", "m"]) {
      const { page, next, toEnd, close } = await open(browser, "good", 2, { party, viewport: { width: 1280, height: 900 }, scale: 2 });
      await allDrawn(page);
      if (party === "o") { await shot(page, `${kind}-desktop-100`); await page.getByRole("button", { name: "放大" }).click(); await page.waitForTimeout(600); await shot(page, `${kind}-desktop-150`); }
      await toEnd(); await next.click(); await page.getByRole("heading", { level: 1, name: "手寫簽名" }).waitFor(); await close();
    }
    const { page, close } = await open(browser, "good", 2, { party: "" });
    const old = page.locator('[aria-label="Review contract"]'); await page.waitForFunction(() => document.querySelector('[aria-label="Review contract"]')?.getAttribute("aria-busy") === "false");
    assert.equal(await page.getByRole("img", { name: "Page 1 / 2" }).count(), 1); const zoom = (await page.getByRole("button", { name: "Zoom in" }).boundingBox())!; assert.ok(zoom.width >= 44 && zoom.height >= 44);
    const go = page.getByRole("button", { name: "Review complete, continue" }); assert.equal(await go.isDisabled(), true);
    await old.evaluate(el => { el.scrollTop = el.scrollHeight; }); await page.waitForTimeout(200); assert.equal(await go.isDisabled(), false);
    await close();
  });
});
