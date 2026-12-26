import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ImageField } from "./image-field";
import { preparePhoto, PhotoPickError } from "../../../lib/prepare-photo";
import { HeicSizeError } from "../../../lib/heic-browser";
import { PHOTO_MAX_BYTES } from "../../../server/repair-rules";
import { appReact, launchMountedBrowser } from "../../../server/mounted-browser";

const props = { id: "photo", label: "照片", mark: "（必填）", file: null, onChange: () => {} };

test("§4.1 MGT-143-AC3: empty picker and confirmed views use approved copy and accessible names", () => {
  const empty = renderToStaticMarkup(<ImageField {...props} />);
  assert.match(empty, /照片<span class="v3k-field-mark">（必填）/);
  assert.match(empty, /type="file" hidden="" accept="image\/jpeg,image\/png,image\/webp,image\/heic,image\/heif,\.heic,\.heif"/);
  assert.doesNotMatch(empty, /capture=|multiple=|換一張/);
  assert.match(empty, /v3k-btn-outline[^>]*"[^>]*>選擇圖片<\/button>/);
  const locked = renderToStaticMarkup(<ImageField {...props} locked />);
  assert.match(locked, /<input[^>]* disabled=""/);
  assert.match(locked, /<button[^>]* aria-disabled="true"/);
  const confirmed = renderToStaticMarkup(<ImageField {...props} confirmed={{ fileName: "photo.jpg", previewUrl: "blob:confirmed" }} />);
  assert.match(confirmed, /<img[^>]*src="blob:confirmed" alt="照片"/);
  assert.doesNotMatch(confirmed, /換一張|選擇圖片|type="file"|photo\.jpg/);
  const restored = renderToStaticMarkup(<ImageField {...props} confirmed={{ fileName: "photo.jpg" }} />);
  assert.match(restored, />photo\.jpg<\/span>/);
  assert.doesNotMatch(restored, /<img|換一張|選擇圖片/);
});

test("§4.1: shared preparation validates actual bytes and converted HEIC before size/type", async () => {
  const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0]);
  const valid = new File([jpeg], "ok.jpg", { type: "image/jpeg" });
  const heic = new File([new Uint8Array(PHOTO_MAX_BYTES + 1)], "camera.heic", { type: "image/heic" });
  assert.deepEqual(await preparePhoto(heic, async original => {
    assert.equal(original, heic);
    return valid;
  }), { file: valid, mime: "image/jpeg" });
  const isProblem = (problem: "size" | "type") => (err: unknown) => err instanceof PhotoPickError && err.problem === problem;
  const oversized = new Uint8Array(PHOTO_MAX_BYTES + 1);
  oversized.set(jpeg);
  await assert.rejects(preparePhoto(new File([oversized], "big.jpg", { type: "image/jpeg" })), isProblem("size"));
  await assert.rejects(preparePhoto(heic, async () => { throw new HeicSizeError(); }), isProblem("size"));
  await assert.rejects(preparePhoto(new File([jpeg], "wrong.png", { type: "image/png" })), isProblem("type"));
  await assert.rejects(preparePhoto(new File(["text"], "fake.jpg", { type: "image/jpeg" })), isProblem("type"));
});

test("§4.1: pick, replace, cancel, pick-time errors, retry lock and object URL cleanup", { timeout: 120000 }, async t => {
  const { build } = await import("esbuild");
  const bundle = await build({
    stdin: { contents: `
      import React,{useState} from 'react'; import {createRoot} from 'react-dom/client';
      import {ImageField} from './src/components/v3/kit/image-field';
      const root=createRoot(document.getElementById('root'));
      const create=URL.createObjectURL.bind(URL), revoke=URL.revokeObjectURL.bind(URL);
      window.created=[]; window.revoked=[];
      URL.createObjectURL=f=>{const url=create(f);window.created.push(url);return url;};
      URL.revokeObjectURL=url=>{window.revoked.push(url);revoke(url);};
      function App(){
        const [file,setFile]=useState(null), [confirmed,setConfirmed]=useState(undefined);
        window.confirmPhoto=()=>setConfirmed({fileName:file.name});
        return <ImageField id="photo" label="照片" mark="（必填）" file={file} onChange={setFile} confirmed={confirmed}/>;
      }
      window.unmountPhoto=()=>root.unmount(); root.render(<App/>);
    `, resolveDir: process.cwd(), loader: "tsx" },
    bundle: true, write: false, platform: "browser", plugins: [appReact], jsx: "automatic",
  });
  const browser = await launchMountedBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.route("**/*", route => route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' }));
  await page.goto("http://127.0.0.1/");
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  const input = page.getByLabel("照片（必填）"), choose = page.getByRole("button", { name: "選擇圖片" });
  await choose.waitFor();
  await input.setInputFiles({ name: "wrong.txt", mimeType: "text/plain", buffer: Buffer.from("text") });
  await page.getByText("僅能上傳 JPG、PNG 或 WebP。").waitFor();
  assert.equal(await choose.isVisible(), true);
  assert.equal(await page.getByRole("img").count(), 0);
  await input.setInputFiles([]);
  assert.equal(await page.getByText("僅能上傳 JPG、PNG 或 WebP。").isVisible(), true);
  const chooser = page.waitForEvent("filechooser");
  await choose.click();
  const picker = await chooser;
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jTWQAAAAASUVORK5CYII=", "base64");
  await picker.setFiles({ name: "first.png", mimeType: "image/png", buffer: png });
  const thumb = page.getByRole("img", { name: "照片", exact: true }), replace = page.getByRole("button", { name: "換一張" });
  await thumb.waitFor();
  assert.equal(await page.getByText("first.png", { exact: true }).isVisible(), true);
  assert.equal(await replace.isVisible(), true);
  assert.equal(await choose.count(), 0);
  const initialUrl = await thumb.getAttribute("src");
  await input.setInputFiles([]);
  assert.equal(await thumb.getAttribute("src"), initialUrl);
  assert.equal(await page.getByText("first.png", { exact: true }).isVisible(), true);
  await input.setInputFiles({ name: "wrong.txt", mimeType: "text/plain", buffer: Buffer.from("text") });
  const typeError = page.getByText("僅能上傳 JPG、PNG 或 WebP。");
  await typeError.waitFor();
  assert.equal(await replace.getAttribute("data-invalid"), "true");
  assert.equal(await replace.getAttribute("aria-describedby"), "photo-error");
  assert.equal(await input.getAttribute("aria-invalid"), "true");
  assert.equal(await input.getAttribute("aria-describedby"), "photo-error");
  assert.equal(await page.locator('#photo-error [data-kit-icon="i-alert"]').count(), 1);
  assert.equal(await thumb.getAttribute("src"), initialUrl);
  await input.setInputFiles([]);
  assert.equal(await typeError.isVisible(), true, "cancel does not clear an error");
  const big = Buffer.alloc(PHOTO_MAX_BYTES + 1); png.copy(big);
  await input.setInputFiles({ name: "big.png", mimeType: "image/png", buffer: big });
  await page.getByText("檔案超過 5 MB，請改用較小的檔案。").waitFor();
  assert.equal(await thumb.getAttribute("src"), initialUrl);
  await input.setInputFiles({ name: "second.png", mimeType: "image/png", buffer: png });
  await page.getByText("second.png", { exact: true }).waitFor();
  await page.waitForFunction(old => document.querySelector("img")?.getAttribute("src") !== old, initialUrl);
  assert.equal(await page.getByRole("alert").count(), 0);
  type Harness = { created: string[]; revoked: string[]; confirmPhoto: () => void; unmountPhoto: () => void };
  const urls = () => page.evaluate(() => { const h = window as unknown as Harness; return { created: h.created, revoked: h.revoked }; });
  const secondUrl = await thumb.getAttribute("src");
  assert.deepEqual(await urls(), { created: [initialUrl, secondUrl], revoked: [initialUrl] });
  await page.evaluate(() => (window as unknown as Harness).confirmPhoto());
  await replace.waitFor({ state: "detached" });
  assert.equal(await thumb.getAttribute("src"), secondUrl);
  assert.equal(await page.getByText("second.png", { exact: true }).count(), 0);
  await page.evaluate(() => (window as unknown as Harness).unmountPhoto());
  assert.deepEqual(await urls(), { created: [initialUrl, secondUrl], revoked: [initialUrl, secondUrl] });
});
