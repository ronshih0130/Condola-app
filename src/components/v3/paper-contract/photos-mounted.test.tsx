// MGT-158-AC13a: photos of a paper contract, in a real browser: made smaller when chosen, seen, enlarged and taken again before
// 「上傳」, and 10 MB in all. The dialog, the transport and the picture code are the real ones; the server's answers are made up.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test, { type TestContext } from "node:test";
import type { Plugin } from "esbuild";
import type { Page, Request, Route } from "playwright";
import { brandRoot, attachBrandV4 } from "@/lib/brand-root";
import { appReact, launchMountedBrowser, mountedBrowserAvailable } from "@/server/mounted-browser";

const LEASE = "00000000-0000-4000-8000-000000000001";
const LIMITS = "可上傳 PDF、JPG、PNG、WebP，最多 20 個。每個檔案 8 MB 以內，合計 10 MB 以內。照片會自動縮小。";
const LIMITS_EN = "PDF, JPG, PNG or WebP, up to 20 files. Up to 8 MB each and 10 MB in all. Photos are made smaller automatically.";
const source = `
  import React from "react"; import { createRoot } from "react-dom/client";
  import { PaperCard } from "./src/components/v3/paper-contract/card"; import { PaperStyles } from "./src/components/v3/paper-contract/views";
  const query = new URLSearchParams(location.search), v4 = query.get("brand") === "4";
  const card = <><PaperStyles /><PaperCard leaseId="${LEASE}" view={{ contract: null, legacy: [], voidedCount: 0, upload: "allowed" }} role="admin" today="2026-12-24"
    canUpload canVoid={false} online={null} dates={{ timezone: "Asia/Taipei", calendar: "gregorian", locale: query.get("locale") ?? "zh-TW" }} subtitle="永和中正路公寓 4B・周子涵" /></>;
  createRoot(document.getElementById("root")).render(v4 ? <div className="b4"><div className="b4-region"><section className="b4-lease-page">{card}</section></div></div> : <main>{card}</main>);`;
const stubs: Plugin = { name: "stubs", setup(build) {
  build.onResolve({ filter: /^next\/navigation$|esign\/actions-v3$|leases\/esign-card$|\/heic-browser$/ }, args => ({ path: args.path, namespace: "stub" }));
  build.onLoad({ filter: /.*/, namespace: "stub" }, args => ({ contents: args.path === "next/navigation" ? "export const useRouter = () => ({ refresh() { window.refreshed = true; } });"
    : args.path.endsWith("heic-browser") ? "export const heicFileToJpeg = async file => { if (!window.converted) throw Error('no'); return new File([window.converted], file.name.replace(/\\.[^.]+$/, '.jpg'), { type: 'image/jpeg' }); };"
    : args.path.endsWith("actions-v3") ? "export const actionEsignStep3 = async () => { throw Error('unexpected'); };"
    : "export const EsignCardV3 = () => null, importedSigningShown = () => false;" }));
} };
type Sent = { op: "put" | "unstage" | "record"; id?: string; name?: string; type?: string; body?: Buffer; ids?: string[] };
type Answer = (route: Route, sent: Sent, count: number) => Promise<unknown> | undefined;
type Picked = { name: string; mimeType: string; buffer: Buffer };

const WAIT = 15_000;
/** Every wait has its own limit and says what it waited for: a page that hangs is then named, not only the test. */
async function soon<T>(what: string, work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`After ${WAIT / 1000} s: ${what}`)), WAIT); });
  try { return await Promise.race([work, late]); } finally { clearTimeout(timer); }
}

async function open(t: TestContext, brand: "3" | "4" = "3", locale = "zh-TW") {
  const { build } = await import("esbuild");
  const bundle = await build({ stdin: { contents: source, resolveDir: process.cwd(), loader: "tsx" }, bundle: true, write: false, platform: "browser", logLevel: "silent",
    jsx: "automatic", define: { "process.env.NODE_ENV": '"test"' }, alias: { "@": `${process.cwd()}/src` }, plugins: [appReact, stubs] });
  const browser = await launchMountedBrowser(); t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  page.setDefaultTimeout(WAIT + 5000); // For clicks and the like; Playwright then names the element.
  const sent: Sent[] = [], state = { answer: (() => undefined) as Answer, flying: 0, most: 0 };
  const root = brand === "4" ? attachBrandV4(brandRoot({ v2: true, v3: true })) : brandRoot({ v2: true, v3: true });
  const html = `<!doctype html><html lang="zh-Hant-TW" ${Object.entries(root.attributes).map(([k, v]) => `${k}="${v}"`).join(" ")}><head><meta name="viewport" content="width=device-width">
    <style>${readFileSync("src/app/globals.css", "utf8")}</style>${root.stylesheets.map(href => `<link rel="stylesheet" href="${href}">`).join("")}</head><body><div id="root"></div><script>window.process={env:{}}</script><script src="/app.js"></script></body></html>`;
  await page.route("http://localhost/**", async route => {
    const request = route.request(), path = new URL(request.url()).pathname;
    if (path === "/page") return route.fulfill({ contentType: "text/html; charset=utf-8", body: html });
    if (path === "/app.js") return route.fulfill({ contentType: "text/javascript", body: bundle.outputFiles[0].text });
    if (path !== `/api/paper-contract/${LEASE}`) return existsSync(`public${path}`) && path.endsWith(".css")
      ? route.fulfill({ contentType: "text/css", body: readFileSync(`public${path}`) }) : route.fulfill({ status: 204, body: "" });
    const one = read(request); sent.push(one);
    state.most = Math.max(state.most, ++state.flying);
    await new Promise(resolve => setTimeout(resolve, 5));
    state.flying--;
    const own = state.answer(route, one, sent.length);
    if (own) return own;
    return route.fulfill({ json: one.op === "put" ? { ok: true, stagedId: `staged-${one.id}`, replayed: false } : { ok: true } });
  });
  await soon("the page has not loaded", page.goto(`http://localhost/page?brand=${brand}&locale=${locale}`));
  await page.locator(".v3-paper-card > .btn.pri").click();
  return { page, sent, state };
}
function read(request: Request): Sent {
  const headers = request.headers();
  if (request.method() === "PUT") return { op: "put", id: headers["x-request-id"], name: decodeURIComponent(headers["x-file-name"]), type: headers["content-type"], body: request.postDataBuffer()! };
  const body = request.postDataJSON() as { op: "unstage" | "record"; stagedId?: string; stagedIds?: string[] };
  return { op: body.op, id: body.stagedId, ids: body.stagedIds };
}
/** A picture with one red corner (top left) on white, drawn by the browser. */
async function picture(page: Page, width: number, height: number, type = "image/jpeg", clear = false): Promise<Buffer> {
  const text = await soon(`a picture of ${width} x ${height} has not been drawn`, page.evaluate(async ([width, height, type, clear]) => {
    const canvas = document.createElement("canvas"); canvas.width = width as number; canvas.height = height as number;
    const context = canvas.getContext("2d")!;
    if (!clear) { context.fillStyle = "#fff"; context.fillRect(0, 0, canvas.width, canvas.height); }
    context.fillStyle = "#f00"; context.fillRect(0, 0, canvas.width / 4, canvas.height / 4);
    return canvas.toDataURL(type as string, 0.95);
  }, [width, height, type, clear] as const));
  return Buffer.from(text.split(",")[1], "base64");
}
/** The rotation mark a phone writes: the picture lies on its side and says how to turn it. */
function turned(jpeg: Buffer, orientation: number) {
  const tiff = Buffer.from([0x4d, 0x4d, 0, 42, 0, 0, 0, 8, 0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, orientation, 0, 0, 0, 0, 0, 0]);
  const body = Buffer.concat([Buffer.from("Exif\0\0", "latin1"), tiff]), size = body.length + 2;
  return Buffer.concat([jpeg.subarray(0, 2), Buffer.from([0xff, 0xe1, size >> 8, size & 255]), body, jpeg.subarray(2)]);
}
/** Size and the four corners' colours of a stored picture, without any rotation mark applied. */
const look = (page: Page, bytes: Buffer) => soon("a stored picture has not been opened", page.evaluate<{ width: number; height: number; corners: string[] }>(`(async () => {
  // As text: tsx gives a named function inside a function a helper that the browser doesn't have.
  const image = new Image(); image.style.imageOrientation = "none"; document.body.append(image);
  image.src = "data:image/jpeg;base64,${bytes.toString("base64")}"; await image.decode();
  const canvas = document.createElement("canvas"); canvas.width = image.naturalWidth; canvas.height = image.naturalHeight;
  const context = canvas.getContext("2d"); context.drawImage(image, 0, 0); image.remove();
  const at = (x, y) => { const [r, g, b] = context.getImageData(x, y, 1, 1).data; return r > 200 && g < 60 && b < 60 ? "red" : r > 240 && g > 240 && b > 240 ? "white" : [r, g, b].join(); };
  const right = canvas.width - 9, low = canvas.height - 9;
  return { width: canvas.width, height: canvas.height, corners: [at(8, 8), at(right, 8), at(right, low), at(8, low)] };
})()`));
const jpg = (name: string, buffer: Buffer): Picked => ({ name, mimeType: "image/jpeg", buffer });
const pdf = (name: string, bytes: number): Picked => ({ name, mimeType: "application/pdf", buffer: Buffer.concat([Buffer.from("%PDF-1.7"), Buffer.alloc(bytes - 8)]) });
const pick = (page: Page, files: Picked[]) => page.locator('.v3-paper-upload input[type="file"]').setInputFiles(files);
const rows = (page: Page) => page.locator(".v3-paper-row");
/** Waits until so many files have gone out and the last answer is in. */
const gone = async (page: Page, sent: Sent[], files: number) => {
  const puts = () => sent.filter(one => one.op === "put").length, end = Date.now() + WAIT;
  while (puts() < files) {
    if (Date.now() > end) throw new Error(`After ${WAIT / 1000} s: ${puts()} of ${files} files were sent; requests: ${sent.map(one => `${one.op} ${one.name ?? one.id ?? ""}`).join(", ")}; the page says: ${(await alerts(page)).join(" / ") || "nothing"}`);
    await page.waitForTimeout(20);
  }
  await idle(page);
};
const idle = (page: Page) => soon("the form is still busy", page.locator('form[aria-busy="false"]').waitFor());
const shown = (page: Page, text: string) => soon(`the page doesn't say: ${text}`, page.getByText(text).waitFor());
const alerted = (page: Page) => soon("no message has appeared", page.getByRole("alert").waitFor());
const listed = (page: Page, count: number) => soon(`the list doesn't have ${count} files`, page.waitForFunction(count => document.querySelectorAll(".v3-paper-row").length === count, count));
const recorded = (page: Page) => soon("the contract has not been recorded", page.waitForFunction("window.refreshed"));
const reopen = async (page: Page) => { await soon("the page has not loaded again", page.reload()); await page.locator(".v3-paper-card > .btn.pri").click(); };
/** What the stand-in converter makes of the next HEIC. */
const converts = async (page: Page, jpeg: Buffer) => {
  await soon("the converted picture is not there", page.evaluate(`fetch("data:image/jpeg;base64,${jpeg.toString("base64")}").then(r => r.blob()).then(b => { window.converted = b; })`));
};
/** Empty when the dialog fits the screen; else the dialog and everything in it that sticks out, with sizes. */
const tooWide = (page: Page, dialog: string) => page.evaluate(selector => {
  const box = document.querySelector<HTMLElement>(selector)!, outer = box.getBoundingClientRect(), edge = outer.left + box.clientLeft + box.clientWidth;
  if (box.scrollWidth <= box.clientWidth && outer.right <= innerWidth) return [];
  return [`dialog: ${box.scrollWidth} wide inside ${box.clientWidth}, right edge ${outer.right} of ${innerWidth}`,
    // The enlarged picture scrolls in its own frame.
    ...Array.from(box.querySelectorAll("*")).filter(one => one.getClientRects().length && !one.parentElement!.closest(".v3-paper-page") && one.getBoundingClientRect().right > edge)
      .map(one => `${one.tagName.toLowerCase()}.${one.className}: ${one.getBoundingClientRect().width} wide, right edge ${one.getBoundingClientRect().right}, font ${getComputedStyle(one).fontSize}`)];
}, dialog);
const alerts = (page: Page) => page.getByRole("alert").allTextContents();
const skip = async (t: TestContext) => { if (await mountedBrowserAvailable()) return false; t.skip("No local Chromium or Chrome"); return true; };

test("MGT-158-AC13a photos are stored upright, at most 2,000 pixels long, in the order chosen and one at a time; a PDF as it is", { timeout: 120_000 }, async t => {
  if (await skip(t)) return;
  const { page, sent, state } = await open(t);
  assert.ok((await page.locator("form").textContent())!.includes(LIMITS));
  const lying = await picture(page, 4032, 3024), scan = pdf("掃描.pdf", 5000);
  await pick(page, [jpg("第 1 頁.jpeg", turned(lying, 6)), scan, jpg("第 2 頁.jpg", turned(lying, 3)), { name: "第 3 頁.png", mimeType: "image/png", buffer: await picture(page, 2400, 1800, "image/png", true) }]);
  await gone(page, sent, 4);
  assert.deepEqual(sent.map(one => [one.op, one.name, one.type]), [["put", "第 1 頁.jpg", "image/jpeg"], ["put", "掃描.pdf", "application/pdf"], ["put", "第 2 頁.jpg", "image/jpeg"], ["put", "第 3 頁.jpg", "image/jpeg"]]);
  assert.equal(state.most, 1, "one at a time");
  // Orientation 6 is turned a quarter to the right: the red corner goes to the top right. 3 is upside down.
  assert.deepEqual(await look(page, sent[0].body!), { width: 1500, height: 2000, corners: ["white", "red", "white", "white"] });
  assert.ok(sent[1].body!.equals(scan.buffer), "the PDF's bytes are untouched");
  assert.deepEqual(await look(page, sent[2].body!), { width: 2000, height: 1500, corners: ["white", "white", "red", "white"] });
  assert.deepEqual(await look(page, sent[3].body!), { width: 2000, height: 1500, corners: ["red", "white", "white", "white"] }, "a clear PNG gets white paper, not black");
  assert.ok(sent.every(one => !one.body!.includes("Exif")), "a photo that was made smaller has no rotation mark, place or camera data");
  // What is shown is what was sent.
  assert.deepEqual(await rows(page).first().locator("button img").evaluate((image: HTMLImageElement) => [image.naturalWidth, image.naturalHeight]), [1500, 2000]);
  await page.locator('input[type="date"]').fill("2026-12-22");
  await page.locator('button[type="submit"]').click();
  await recorded(page);
  assert.deepEqual(sent.at(-1), { op: "record", id: undefined, ids: sent.slice(0, 4).map(one => `staged-${one.id}`) });
  assert.equal(await page.evaluate("localStorage.length"), 0);
});

for (const brand of ["3", "4"] as const) test(`MGT-158-AC13a ${brand}.0: a photo can be enlarged and taken again before 「上傳」, and keeps its place`, { timeout: 120_000 }, async t => {
  if (await skip(t)) return;
  const { page, sent } = await open(t, brand);
  const tall = await picture(page, 3024, 4032);
  await pick(page, [jpg("第 1 頁.jpg", tall), jpg("第 2 頁.jpg", tall)]);
  await gone(page, sent, 2);
  assert.doesNotMatch((await page.locator("form").textContent())!, /已上傳/, "only 「上傳」 records the contract");
  if (brand === "4") assert.deepEqual(await page.getByText("不能晚於今天。").evaluate(hint => { const size = document.querySelector(".v3-paper-row small")!;
    return [getComputedStyle(hint).fontWeight, getComputedStyle(hint).color === getComputedStyle(size).color]; }), ["400", true], "a grey hint, not bold");
  assert.equal(await page.getByText("點圖可以放大", { exact: true }).count(), 1);
  for (const width of [360, 390]) {
    await page.setViewportSize({ width, height: 844 });
    assert.deepEqual(await tooWide(page, "dialog[open]"), [], `nothing sticks out at ${width} pixels`);
  }
  await rows(page).first().getByRole("button", { name: "放大第 1 頁.jpg" }).click();
  const view = page.locator(".v3-paper-view[open]");
  await soon("the enlarged view has not opened", view.getByRole("heading", { name: "第 1 頁" }).waitFor());
  const large = view.locator("img");
  // An A4 page 1,000 pixels tall shows 10 point print at about 12 pixels; a whole page on the screen would be half of that.
  assert.deepEqual(await large.evaluate((image: HTMLImageElement) => [image.width, image.height]), [750, 1000]);
  assert.ok(await large.evaluate(image => { const box = image.parentElement!; box.scrollTo(9999, 9999); return box.scrollLeft > 300 && box.scrollTop > 300; }), "it scrolls both ways");
  assert.deepEqual(await tooWide(page, ".v3-paper-view[open]"), []);
  await view.getByRole("button", { name: "關閉" }).click();
  assert.equal(await page.locator("dialog[open]").count(), 1, "the upload dialog is still there");

  await rows(page).first().locator("button.v3-paper-thumb").click();
  const chooser = page.waitForEvent("filechooser");
  await view.getByRole("button", { name: "重拍" }).click();
  await (await soon("「重拍」 has not opened the camera or the file list", chooser)).setFiles(jpg("新的.jpg", await picture(page, 2400, 3200)));
  await gone(page, sent, 3);
  assert.equal(await page.locator(".v3-paper-view[open]").count(), 0);
  assert.deepEqual(await rows(page).locator("b").allTextContents(), ["新的.jpg", "第 2 頁.jpg"]);
  assert.deepEqual(sent.slice(2).map(one => [one.op, one.op === "put" ? one.name : one.id]), [["unstage", `staged-${sent[0].id}`], ["put", "新的.jpg"]]);
  await rows(page).first().getByRole("button", { name: "移除" }).click(); await idle(page);
  assert.deepEqual(await rows(page).locator("b").allTextContents(), ["第 2 頁.jpg"]);
});

test("MGT-158-AC13a more than 10 MB in all: nothing is sent, every file stays, and removing one sends the rest", { timeout: 120_000 }, async t => {
  if (await skip(t)) return;
  const { page, sent } = await open(t), mb = 1024 * 1024;
  await pick(page, [pdf("租約掃描 1.pdf", 7.4 * mb), pdf("租約掃描 2.pdf", 5.2 * mb)]);
  const sentence = "檔案合計 12.6 MB，超過 10 MB 的上限。請改為逐頁拍照上傳，或改用較小的掃描檔。";
  await shown(page, sentence); await idle(page);
  assert.deepEqual(await alerts(page), [sentence]);
  assert.deepEqual(await rows(page).locator("small").allTextContents(), ["7.4 MB", "5.2 MB"]);
  await page.locator('input[type="date"]').fill("2026-12-22");
  assert.ok(await page.locator('button[type="submit"]').isDisabled());
  assert.equal(await page.getByRole("button", { name: "再試一次" }).count(), 0, "trying again would not help");
  assert.equal(sent.length, 0);
  await rows(page).first().getByRole("button", { name: "移除" }).click();
  await gone(page, sent, 1);
  assert.deepEqual(sent.map(one => [one.op, one.name]), [["put", "租約掃描 2.pdf"]], "the removed file never travelled");
  assert.ok(await page.locator('button[type="submit"]').isEnabled());
  // Exactly 10 MB is allowed; one byte more is not, and never reads 「10 MB」.
  await pick(page, [pdf("附件.pdf", 10 * mb - 5.2 * mb | 0)]);
  await gone(page, sent, 2);
  await pick(page, [pdf("一頁.pdf", 100)]);
  await shown(page, "檔案合計 10.1 MB，超過 10 MB 的上限。");
  assert.equal(sent.length, 2);
});

test("MGT-158-AC13a a photo that can't be made smaller goes up as it is, without a sentence; one that is no picture we store stays in the list", { timeout: 120_000 }, async t => {
  if (await skip(t)) return;
  const { page, sent } = await open(t);
  const broken = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(3000, 7)]);
  await pick(page, [jpg("壞.jpg", broken)]);
  await gone(page, sent, 1);
  assert.ok(sent[0].body!.equals(broken)); assert.equal(sent[0].name, "壞.jpg");
  assert.deepEqual(await alerts(page), []);
  const heic: Picked = { name: "IMG_1.HEIC", mimeType: "image/heic", buffer: Buffer.concat([Buffer.from([0, 0, 0, 32]), Buffer.from("ftypheic"), Buffer.alloc(300)]) };
  await pick(page, [heic]); await shown(page, CHOOSE_ANOTHER); await idle(page);
  assert.deepEqual(await alerts(page), [CHOOSE_ANOTHER, LIMITS]); assert.equal(await rows(page).count(), 2);
  await converts(page, await picture(page, 3000, 2000));
  await pick(page, [heic]); await gone(page, sent, 2);
  assert.equal(sent[1].name, "IMG_1.jpg"); assert.equal(sent[1].type, "image/jpeg");
  assert.deepEqual(await look(page, sent[1].body!), { width: 2000, height: 1333, corners: ["red", "white", "white", "white"] });
});

test("MGT-158-AC13a a very long picture and a small photo go up as they are, and so does one that can't be decoded", { timeout: 120_000 }, async t => {
  if (await skip(t)) return;
  const { page, sent } = await open(t);
  // At 2,000 pixels the first would be 270 wide. The second is an ordinary long screenshot.
  const long = await picture(page, 1080, 8000), screen = await picture(page, 1080, 2400), small = turned(await picture(page, 1600, 1200), 6);
  await pick(page, [jpg("長截圖.jpg", long), jpg("截圖.jpg", screen), jpg("小照片.jpg", small)]);
  await gone(page, sent, 3);
  assert.ok(sent[0].body!.equals(long), "still 1080 x 8000");
  const { width, height } = await look(page, sent[1].body!); assert.deepEqual([width, height], [900, 2000]);
  assert.ok(sent[2].body!.equals(small), "under 2,000 pixels and 512 KB nothing is written anew");
  // Two A4 pages that a scan app joined: at 2,000 pixels each page would be only 1,000 high.
  const joined = await picture(page, 1654, 4678);
  await pick(page, [jpg("兩頁.jpg", joined)]); await gone(page, sent, 4);
  assert.ok(sent[3].body!.equals(joined));
  // Chromium can't open a HEIC, so the converter makes a JPEG of it. That stays in full size when it's long.
  await converts(page, long);
  await pick(page, [{ name: "長圖.HEIC", mimeType: "image/heic", buffer: Buffer.concat([Buffer.from([0, 0, 0, 32]), Buffer.from("ftypheic"), Buffer.alloc(300)]) }]); await gone(page, sent, 5);
  assert.deepEqual([sent[4].name, sent[4].type], ["長圖.jpg", "image/jpeg"]); assert.ok(sent[4].body!.equals(long));
  await page.evaluate(`void (HTMLImageElement.prototype.decode = () => Promise.reject(new Error("no")))`);
  const large = await picture(page, 3000, 2000);
  await pick(page, [jpg("大照片.jpg", large)]); await gone(page, sent, 6);
  assert.ok(sent[5].body!.equals(large)); assert.deepEqual(await alerts(page), []);
});

const refuse = (route: Route, reason: string) => route.fulfill({ status: 409, json: { ok: false, reason } });
const retry = (page: Page) => page.getByRole("button", { name: "再試一次" });
const submit = (page: Page) => page.locator('button[type="submit"]');
const names = (page: Page) => rows(page).locator("b").allTextContents();
const NOT_SAVED = "沒有存成功，請再試一次。", CHOOSE_ANOTHER = "此檔案沒有存成功。請移除後改選其他檔案。";

test("MGT-158-AC13a page 9 of 12 is refused: however often one tries again, the contract is never recorded with fewer pages than chosen", { timeout: 120_000 }, async t => {
  if (await skip(t)) return;
  const { page, sent, state } = await open(t);
  const files = Array.from({ length: 12 }, (_, i) => pdf(`第 ${i + 1} 頁.pdf`, 1000 + i)), all = files.map(file => file.name);
  let reason = "busy";
  state.answer = (route, one) => reason && one.name === "第 9 頁.pdf" ? refuse(route, reason) : undefined;
  await page.locator('input[type="date"]').fill("2026-12-22");
  await pick(page, files); await gone(page, sent, 9);
  for (const [turn, next] of ["failed", "busy", "failed"].entries()) {
    assert.deepEqual(await names(page), all, `after try ${turn + 1}`);
    assert.deepEqual(await alerts(page), [NOT_SAVED]);
    assert.equal(await rows(page).nth(8).getByRole("alert").textContent(), NOT_SAVED, "it stands in the row of page 9");
    assert.ok(await submit(page).isDisabled());
    reason = next;
    await retry(page).click(); await gone(page, sent, 10 + turn);
    assert.equal(sent.at(-1)!.name, "第 9 頁.pdf", "the refused page goes first");
  }
  assert.ok(await submit(page).isDisabled());
  reason = "";
  await retry(page).click(); await gone(page, sent, 16);
  assert.deepEqual(sent.slice(12).map(one => one.name), all.slice(8));
  assert.deepEqual(await alerts(page), []); assert.equal(await retry(page).count(), 0);
  await submit(page).click(); await recorded(page);
  const last = new Map(sent.filter(one => one.op === "put").map(one => [one.name, `staged-${one.id}`]));
  assert.deepEqual(sent.filter(one => one.op === "record").map(one => one.ids), [all.map(name => last.get(name))], "one record, with all twelve in order");
});

test("MGT-158-AC13a at the server's limit, removing a file is enough to go on, whichever it is", { timeout: 120_000 }, async t => {
  if (await skip(t)) return;
  for (const removed of [0, 2]) {
    const { page, sent, state } = await open(t), kept = new Set<string>();
    // The server has room for two, as when files from another device wait there.
    state.answer = (route, one) => {
      if (one.op === "unstage") kept.delete(one.id!);
      if (one.op !== "put" || kept.has(`staged-${one.id}`)) return undefined;
      if (kept.size === 2) return refuse(route, "limit");
      kept.add(`staged-${one.id}`); return undefined;
    };
    await page.locator('input[type="date"]').fill("2026-12-22");
    const files = [1, 2, 3].map(n => pdf(`第 ${n} 頁.pdf`, 1000 + n));
    await pick(page, files); await gone(page, sent, 3);
    assert.deepEqual(await names(page), files.map(file => file.name));
    assert.equal(await rows(page).nth(2).getByRole("alert").textContent(), CHOOSE_ANOTHER);
    assert.deepEqual(await alerts(page), [CHOOSE_ANOTHER, LIMITS]); assert.ok(await submit(page).isDisabled());
    assert.equal(await retry(page).count(), 0, "trying again would not help");
    await rows(page).nth(removed).getByRole("button", { name: "移除" }).click();
    await listed(page, 2); await idle(page);
    const left = files.map(file => file.name).filter((_, i) => i !== removed);
    assert.deepEqual(await names(page), left);
    assert.deepEqual(await alerts(page), []); assert.equal(await retry(page).count(), 0);
    assert.deepEqual(sent.slice(3).map(one => one.op), removed === 0 ? ["unstage", "put"] : [], "a refused file isn't on the server, so removing it sends nothing");
    assert.ok(await submit(page).isEnabled());
  }
});

test("MGT-158-AC13a a photo that the server can't read only offers 「移除」, and then the rest goes on", { timeout: 120_000 }, async t => {
  if (await skip(t)) return;
  const { page, sent, state } = await open(t), photo = await picture(page, 1200, 1600);
  state.answer = (route, one) => one.name === "第 1 頁.jpg" ? refuse(route, "invalid") : undefined;
  await page.locator('input[type="date"]').fill("2026-12-22");
  await pick(page, [jpg("第 1 頁.jpg", photo), jpg("第 2 頁.jpg", photo)]); await gone(page, sent, 1);
  assert.deepEqual(await alerts(page), [CHOOSE_ANOTHER]);
  assert.equal(await retry(page).count(), 0); assert.ok(await submit(page).isDisabled());
  assert.deepEqual([await rows(page).nth(0).getByText("重拍").count(), await rows(page).nth(1).getByText("重拍").count()], [0, 2], "in the row and in the enlarged view");
  await rows(page).first().getByRole("button", { name: "移除" }).click(); await gone(page, sent, 2);
  assert.deepEqual(await names(page), ["第 2 頁.jpg"]); assert.deepEqual(await alerts(page), []);
  assert.deepEqual(sent.map(one => [one.op, one.name]), [["put", "第 1 頁.jpg"], ["put", "第 2 頁.jpg"]]);
  assert.ok(await submit(page).isEnabled());
});

test("MGT-158-AC13a pages 6 to 10 are added and one can't be stored: the others are sent, and 「上傳」 waits until that one is removed", { timeout: 120_000 }, async t => {
  if (await skip(t)) return;
  const { page, sent, state } = await open(t), first = [1, 2, 3, 4, 5].map(n => pdf(`第 ${n} 頁.pdf`, 1000 + n));
  await page.locator('input[type="date"]').fill("2026-12-22");
  await pick(page, first); await gone(page, sent, 5);
  const added = [6, 7, 8, 9, 10].map(n => pdf(`第 ${n} 頁.pdf`, 1000 + n));
  added[1] = { name: "第 7 頁.txt", mimeType: "text/plain", buffer: Buffer.from("7") };
  const all = [...first, ...added].map(file => file.name), good = all.filter(name => !name.endsWith(".txt"));
  state.answer = (route, one) => one.name === "第 9 頁.pdf" ? refuse(route, "busy") : undefined;
  await pick(page, added); await gone(page, sent, 8);
  assert.deepEqual(await names(page), all);
  assert.deepEqual(await alerts(page), [CHOOSE_ANOTHER, NOT_SAVED, LIMITS]); assert.ok(await submit(page).isDisabled());
  state.answer = () => undefined;
  await retry(page).click(); await gone(page, sent, 10);
  assert.deepEqual(await names(page), all); assert.deepEqual(await alerts(page), [CHOOSE_ANOTHER, LIMITS]);
  assert.equal(await rows(page).nth(6).getByRole("alert").count(), 1);
  assert.ok(await submit(page).isDisabled(), "nine of ten pages aren't the contract"); assert.equal(await retry(page).count(), 0);
  await rows(page).nth(6).getByRole("button", { name: "移除" }).click();
  await listed(page, 9); await idle(page);
  assert.equal(sent.length, 10, "the unusable file never travelled");
  await submit(page).click(); await recorded(page);
  const last = new Map(sent.filter(one => one.op === "put").map(one => [one.name, `staged-${one.id}`]));
  assert.deepEqual(sent.at(-1)!.ids, good.map(name => last.get(name)));
});

test("MGT-158-AC13a 18 files and then 5 more: two are taken, three are refused at once, and 「上傳」 waits until those are removed", { timeout: 120_000 }, async t => {
  if (await skip(t)) return;
  const { page, sent } = await open(t), files = Array.from({ length: 23 }, (_, i) => pdf(`第 ${i + 1} 頁.pdf`, 1000 + i));
  // Larger than everything together may be: it isn't made smaller, and doesn't keep the two from going.
  files[21] = jpg("第 22 頁.jpg", Buffer.alloc(11 * 1024 * 1024));
  const all = files.map(file => file.name);
  await page.locator('input[type="date"]').fill("2026-12-22");
  await pick(page, files.slice(0, 18)); await gone(page, sent, 18);
  await pick(page, files.slice(18)); await gone(page, sent, 20);
  assert.deepEqual(await names(page), all);
  assert.equal(await rows(page).nth(21).locator("small").first().textContent(), "11.0 MB");
  for (let left = 3; left > 0; left--) {
    assert.deepEqual(await alerts(page), [...Array.from({ length: left }, () => CHOOSE_ANOTHER), LIMITS]);
    assert.ok(await submit(page).isDisabled()); assert.equal(await retry(page).count(), 0);
    await rows(page).nth(20).getByRole("button", { name: "移除" }).click();
    await listed(page, 19 + left); await idle(page);
  }
  assert.deepEqual(await alerts(page), []); assert.equal(sent.length, 20, "the three never travelled");
  await submit(page).click(); await recorded(page);
  assert.deepEqual(sent.at(-1)!.ids, sent.slice(0, 20).map(one => `staged-${one.id}`));
});

test("MGT-158-AC13a 「重拍」 after an uncertain upload never loses the page", { timeout: 120_000 }, async t => {
  if (await skip(t)) return;
  const { page, sent, state } = await open(t), photo = await picture(page, 1200, 1600);
  state.answer = route => route.abort();
  await pick(page, [jpg("第 1 頁.jpg", photo), jpg("第 2 頁.jpg", photo)]); await gone(page, sent, 1);
  const again = () => rows(page).first().locator('input[type="file"]').setInputFiles(jpg("新的.jpg", photo));
  // Busy: the server doesn't say whether it has the first picture, so that stays and can be taken again.
  state.answer = route => refuse(route, "busy");
  await again(); await gone(page, sent, 2);
  assert.deepEqual(await names(page), ["第 1 頁.jpg", "第 2 頁.jpg"]); assert.deepEqual(await alerts(page), [NOT_SAVED]);
  // Refused for good: the server doesn't have it, and the new picture takes its place.
  state.answer = (route, one) => one.name === "第 1 頁.jpg" ? refuse(route, "limit") : undefined;
  await again(); await gone(page, sent, 5);
  assert.deepEqual(await names(page), ["新的.jpg", "第 2 頁.jpg"]); assert.deepEqual(await alerts(page), []);
  assert.deepEqual(sent.map(one => one.name), ["第 1 頁.jpg", "第 1 頁.jpg", "第 1 頁.jpg", "新的.jpg", "第 2 頁.jpg"]);
  assert.equal(new Set(sent.slice(0, 3).map(one => one.id)).size, 1, "always the same request");
});

test("MGT-158-AC13a removing or refusing a file doesn't forget the ones an earlier page left on the server", { timeout: 120_000 }, async t => {
  if (await skip(t)) return;
  const { page, sent, state } = await open(t), mb = 1024 * 1024;
  await pick(page, [pdf("舊 1.pdf", 1000), pdf("舊 2.pdf", 1001)]); await gone(page, sent, 2);
  const left = sent.map(one => `staged-${one.id}`), saved = () => page.evaluate(() => Object.values(localStorage).flatMap(value => JSON.parse(value) as string[]));
  assert.deepEqual(await saved(), left);
  await reopen(page); sent.length = 0;
  // Over 10 MB nothing is sent, so nothing has been taken back yet when one file is removed.
  await pick(page, [pdf("新 1.pdf", 6 * mb), pdf("新 2.pdf", 6 * mb)]); await alerted(page); await idle(page);
  state.answer = (route, one) => one.id === left[1] ? refuse(route, "busy") : undefined;
  await rows(page).first().getByRole("button", { name: "移除" }).click(); await gone(page, sent, 1);
  assert.deepEqual(sent.map(one => [one.op, one.op === "put" ? one.name : one.id]), [["unstage", left[0]], ["unstage", left[1]], ["put", "新 2.pdf"]]);
  const second = `staged-${sent[2].id}`;
  assert.deepEqual(await saved(), [left[1], second], "the one that is still there is remembered");
  state.answer = () => undefined;
  await pick(page, [pdf("新 3.pdf", 1002)]); await gone(page, sent, 2);
  assert.deepEqual(sent.slice(3).map(one => [one.op, one.op === "put" ? one.name : one.id]), [["unstage", left[1]], ["put", "新 3.pdf"]]);
  assert.deepEqual(await saved(), [second, `staged-${sent.at(-1)!.id}`]);
});

test("MGT-158-AC13a an upload that stops halfway goes on where it stopped, and a page closed halfway leaves nothing in the way", { timeout: 120_000 }, async t => {
  if (await skip(t)) return;
  const { page, sent, state } = await open(t);
  const files = [1, 2, 3].map(n => pdf(`第 ${n} 頁.pdf`, 1000 + n));
  state.answer = (route, _one, count) => count === 2 ? route.abort() : undefined;
  await pick(page, files); await alerted(page); await idle(page);
  assert.deepEqual(await alerts(page), ["沒有存成功，請再試一次。"]);
  assert.deepEqual(await rows(page).locator("small").allTextContents(), ["0.1 MB", "0.1 MB", "0.1 MB"]);
  await page.getByRole("button", { name: "再試一次" }).click(); await gone(page, sent, 4);
  assert.deepEqual(sent.map(one => one.name), ["第 1 頁.pdf", "第 2 頁.pdf", "第 2 頁.pdf", "第 3 頁.pdf"]);
  assert.equal(sent[2].id, sent[1].id, "the same request, so the server can't keep it twice");

  const left = [sent[0], sent[2], sent[3]].map(one => `staged-${one.id}`);
  await reopen(page);
  // The connection breaks at the second request once more, now while the old files are taken back: the page says so, sends
  // nothing before they are gone, and doesn't stay busy.
  sent.length = 0;
  await pick(page, files); await alerted(page); await idle(page);
  assert.deepEqual(await alerts(page), [NOT_SAVED]); assert.deepEqual(await names(page), files.map(file => file.name));
  assert.deepEqual(sent.map(one => [one.op, one.id]), [["unstage", left[0]], ["unstage", left[1]]]);
  await retry(page).click(); await gone(page, sent, 3);
  assert.deepEqual(sent.map(one => one.op), ["unstage", "unstage", "unstage", "unstage", "put", "put", "put"]);
  assert.deepEqual(sent.slice(2, 4).map(one => one.id), left.slice(1));
  assert.deepEqual(await alerts(page), []);
});

test("MGT-158-AC13a the approved English sentences", { timeout: 120_000 }, async t => {
  if (await skip(t)) return;
  const { page, sent, state } = await open(t, "3", "en");
  assert.ok((await page.locator("form").textContent())!.includes(LIMITS_EN));
  await pick(page, [pdf("a.pdf", 6_500_000), pdf("b.pdf", 6_500_000)]);
  await shown(page, "The files add up to 12.4 MB, over the limit of 10 MB. Please upload a photo of each page instead, or use smaller scans.");
  await rows(page).first().getByRole("button", { name: "移除" }).click(); await gone(page, sent, 1);
  await pick(page, [jpg("Page 1.jpg", await picture(page, 600, 800))]); await gone(page, sent, 2);
  await soon("the sentence about enlarging is not there", page.getByText("Select a photo to enlarge it", { exact: true }).waitFor());
  assert.equal(await page.getByRole("button", { name: "Enlarge Page 1.jpg", exact: true }).count(), 1);
  state.answer = route => refuse(route, "invalid");
  await pick(page, [pdf("c.pdf", 1000)]); await gone(page, sent, 3);
  assert.deepEqual(await alerts(page), ["This file wasn't saved. Please remove it and choose another one."]);
});
