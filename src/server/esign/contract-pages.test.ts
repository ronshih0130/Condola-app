import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import { tooOldText } from "../../i18n/lanes/esign";
import { BROKEN_OFF, LOST_CONTENT, PDFJS_VERSION, losesContent } from "../../lib/contract-pages";

const read = (file: string) => readFileSync(file, "utf8");

test("one exact pdf.js version everywhere: the package, the lock file and the addresses", () => {
  assert.match(PDFJS_VERSION, /^\d+\.\d+\.\d+$/);
  assert.equal(JSON.parse(read("package.json")).dependencies["pdfjs-dist"], PDFJS_VERSION);
  assert.equal(JSON.parse(read("package-lock.json")).packages["node_modules/pdfjs-dist"].version, PDFJS_VERSION);
  assert.equal(JSON.parse(read("node_modules/pdfjs-dist/package.json")).version, PDFJS_VERSION);
  assert.ok(read("third-party/browser-packages.json").includes('"vendor/pdfjs-dist/{version}"'), "copied to the address the page asks");
});

test("every message that counts as lost content is one this pdf.js version can really print", () => {
  // One message is put together from two parts.
  const library = read("node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs").replace("decodeScan - ${partialMsg}", "decodeScan - unexpected");
  assert.deepEqual(LOST_CONTENT.filter(part => !library.includes(part)), []);
  assert.match(library, new RegExp(`const StreamKind = \\{[^}]*\\bERROR: ${BROKEN_OFF},`), "how the worker says that a page broke off");
  assert.equal(losesContent('Warning: Unable to decode image "img_p0_1": "JpegError: x".'), true);
  assert.equal(losesContent("Warning: FormatError: Bad font"), true);
  for (const harmless of ["Warning: Indexing all PDF objects", "Warning: Invalid absolute docBaseUrl", "Info: Unsupported blend mode"]) assert.equal(losesContent(harmless), false, harmless);
});

test("pdf.js is loaded from our own server in the browser only, and draws without scripts, forms or outside addresses", () => {
  const importing = execFileSync("git", ["ls-files", "src"], { encoding: "utf8" }).split("\n")
    .filter(file => /\.(ts|tsx|mts|mjs)$/.test(file) && !/\.test\.tsx?$/.test(file) && existsSync(file) && /(?:from|import|require\()\s*\(?["'](?:pdfjs-dist|@napi-rs\/canvas)/.test(read(file).replaceAll('typeof import("pdfjs-dist")', "")));
  assert.deepEqual(importing, [], "neither the page's script nor the server contains it");
  const own = read("src/lib/contract-pages.ts");
  assert.match(own, /import\(\/\* webpackIgnore: true \*\//);
  assert.match(own, /isEvalSupported: false, enableXfa: false/);
  assert.doesNotMatch(own, /https?:\/\/|AnnotationLayer|enableScripting: true/);
});

test("the sentence for a browser that is too old names whom to ask, and paper only where the company takes it", () => {
  const start = "此瀏覽器版本過舊，無法顯示租約內容。請更新系統，或改用其他手機或電腦登入，繼續簽署。";
  assert.equal(tooOldText("zh-TW", "安居$&物業"), start + "如需協助，請聯絡安居$&物業。");
  assert.equal(tooOldText("zh-TW", "安居物業", true), start + "如無法改用其他裝置，請聯絡安居物業，改為紙本簽約。");
  assert.equal(tooOldText("zh-TW", null), start);
  assert.equal(tooOldText("zh-TW", null, true), start + "如無法改用其他裝置，請由管理員作廢此份簽署，改用紙本簽約。");
  assert.equal(tooOldText("en", null, true), "This browser is too old to show the lease. Update your device, or sign in on another phone or a computer to continue signing. If you can't use another device, ask an administrator to void this signing, then sign on paper.");
  assert.equal(tooOldText("en", "Acme", true), "This browser is too old to show the lease. Update your device, or sign in on another phone or a computer to continue signing. If you can't use another device, contact Acme to sign on paper instead.");
});
