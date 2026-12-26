import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { brandV4LoginCopy } from "../i18n/lanes/brand-v4-login";
import { appReact, launchMountedBrowser } from "./mounted-browser";

// The real component with made-up codes; no server.
test("a refused copy selects the codes and says so; an allowed one says 已複製", { timeout: 120_000 }, async t => {
  const { build } = await import("esbuild");
  const words = brandV4LoginCopy("zh-TW").codes;
  const bundle = await build({ stdin: { contents: `import React,{useRef} from 'react';import {createRoot} from 'react-dom/client';
    import {CopyText} from './src/components/v4/copy-text';
    function Page(){const list=useRef(null);return <><ul ref={list}><li>AAAA-1111</li><li>BBBB-2222</li></ul><CopyText text={"AAAA-1111\\nBBBB-2222"} source={list} className="b4-btn" words={${JSON.stringify(words)}}/></>}
    createRoot(document.getElementById('root')).render(<Page/>);`, resolveDir: process.cwd(), loader: "tsx" }, bundle: true, write: false, platform: "browser", plugins: [appReact], jsx: "automatic", logLevel: "silent", define: { "process.env.NODE_ENV": '"test"' } });
  const browser = await launchMountedBrowser(); t.after(() => browser.close());
  for (const clipboard of ["undefined", "{writeText:async()=>{throw new Error('refused')}}", "{writeText:async text=>{window.copied=text}}"]) {
    const page = await browser.newPage();
    await page.setContent(`<!doctype html><html lang="zh-TW"><body><div id="root"></div></body></html>`);
    await page.evaluate(`Object.defineProperty(navigator,'clipboard',{configurable:true,value:${clipboard}})`);
    await page.addScriptTag({ content: bundle.outputFiles[0].text });
    await page.getByRole("button", { name: "複製全部" }).click();
    if (clipboard.includes("copied")) {
      await page.getByRole("button", { name: "已複製" }).waitFor();
      assert.equal(await page.getByRole("alert").count(), 0);
      assert.equal(await page.evaluate("window.copied"), "AAAA-1111\nBBBB-2222");
    } else {
      assert.equal(await page.getByRole("alert").textContent(), "複製未完成，已選取內容，請自行複製。");
      assert.match(await page.evaluate("String(getSelection())"), /^AAAA-1111\s+BBBB-2222$/);
      assert.equal(await page.getByRole("button", { name: "複製全部" }).count(), 1, "never 已複製");
    }
    await page.close();
  }
});

test("both pages use it, and no page swallows a refused copy", () => {
  for (const file of ["two-step", "backup-codes"]) {
    const source = readFileSync(`src/components/v4/${file}.tsx`, "utf8");
    assert.match(source, /<CopyText /); assert.doesNotMatch(source, /navigator\.clipboard/);
  }
});
