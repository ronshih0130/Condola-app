import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { createRequire } from "node:module";
import test, { after } from "node:test";
import React from "react";
import postcss, { type Rule } from "postcss";
import ts from "typescript";
import { brandRoot } from "../lib/brand-root";
import v2 from "../brand/v2/tokens.json";
import v3 from "../brand/v3/tokens.json";
import { execFileSync } from "node:child_process";
import { KIT_GALLERY_ROUTE, KIT_LAYOUT_ANCHOR, KIT_LAYOUT_BASE, KIT_LAYOUT_EDIT, KIT_LAYOUT_PATH, withoutKitGalleryLayoutEdit } from "./kit-gallery-reviewed-edits";
import { appReact, launchMountedBrowser } from "./mounted-browser";
import { B169_BILLS_ROUTE, B169_LAYOUT_ANCHOR, B169_LAYOUT_EDIT, withoutB169LayoutEdit } from "./b169-reviewed-edits";
import { withoutB074LayoutEdit } from "./b074-reviewed-edits";
import { withoutMgt193LayoutEdit } from "./mgt193-reviewed-edits";
import { withoutB4BellLayoutEdit } from "./b4-bell-reviewed-edits";
import { withoutBankMenuV4LayoutEdit } from "./bank-menu-v4-reviewed-edits";
import { withoutLeaseMenuLayoutEdit } from "./lease-menu-reviewed-edits";
import { withoutOwnerGroupMenuLayoutEdit } from "./owner-group-menu-reviewed-edits";
import { kitGalleryAdmitted } from "../components/v3/kit/admission";

// Brand 3.0 basic components (hub 07-brand/brand-3.0-1113/components-basic-spec.md, PROPOSED until Ron approves the
// gallery once): stylesheet contract (§1), isolation from every existing page, the admin-only gallery page (§8),
// and the §9 checks: axe on every gallery state at 390 and 1280 with 0 serious/critical, plus mounted keyboard,
// focus, toast and layout behaviour in a real browser with the real CSS stack.
const SCOPE = 'html[data-brand="v2"][data-brand-v3]';
const read = (path: string) => readFileSync(path, "utf8");
const KIT_CSS = "public/brand/v3/components.css", GALLERY_CSS = "public/brand/v3/components-gallery.css";
const PAGE = "src/app/m/settings/components/page.tsx";
// Pages that adopt the kit before Ron's one-time gallery approval, each named with its decision.
// Spec-Change: DECISIONS 2026-12-06 A3 follow-up + hub #347 (components-basic-spec §4.1 ImageField): 照片報修, behind photo_repair_v1 (OFF).
const ADOPTERS = new Set(["src/components/v3/m/photo-repair/form.tsx", "public/brand/v3/photo-repair.css",
  // B-042b 新增物件 (R2-UNIT-NEW) and its R41 landing toast.
  "src/components/v3/m/properties/new-page.tsx", "src/components/v3/m/properties/new-flow.tsx", "src/components/v3/m/properties/created-toast.tsx",
  // Spec-Change: MGT-179 物件頁「新增房間」 (room-1214 frame 6): its dialog links the kit stylesheet for its fields and buttons.
  "src/components/v3/m/properties/room-new.tsx",
  // MGT-178 room page (Round 49).
  "src/components/v3/m/properties/room-host.tsx", "public/brand/v3/room.css",
  // Spec-Change: Brand 4.0 property page keeps 「新增房間」 as it is and gives its buttons the 4.0 look.
  "public/brand/v4/shell.css"]);
const requireHere = createRequire(import.meta.url);
const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap(entry =>
  ["node_modules", ".next"].includes(entry.name) ? [] : entry.isDirectory() ? walk(join(dir, entry.name)) : [join(dir, entry.name)]);
const rules = (css: string) => { const out: Rule[] = []; postcss.parse(css).walkRules(rule => { out.push(rule); }); return out; };
const inMedia = (rule: Rule, name: string, params?: RegExp) => {
  for (let node: postcss.Node | undefined = rule.parent as postcss.Node | undefined; node; node = node.parent as postcss.Node | undefined) {
    if (node.type === "atrule" && (node as postcss.AtRule).name === name && (!params || params.test((node as postcss.AtRule).params))) return true;
  }
  return false;
};
const decls = (rule: Rule) => Object.fromEntries(rule.nodes.filter(node => node.type === "decl").map(node => [(node as postcss.Declaration).prop, (node as postcss.Declaration).value]));

test("§1: every component and gallery selector is v3-scoped and kit-only; tokens only, no --c-text-muted", () => {
  for (const file of [KIT_CSS, GALLERY_CSS]) {
    for (const rule of rules(read(file))) {
      if (rule.parent?.type === "atrule" && (rule.parent as postcss.AtRule).name === "keyframes") { assert.equal((rule.parent as postcss.AtRule).params, "v3k-skel-reveal"); continue; }
      for (const selector of rule.selectors) {
        assert.ok(selector.startsWith(`${SCOPE} `), `${file}: ${selector}`);
        assert.match(selector, /\.v3k-/, `${file}: a selector that only kit markup can match: ${selector}`);
      }
    }
    const css = read(file);
    assert.doesNotMatch(css, /--c-text-muted/, "spec §1: --c-text-muted is replaced by --c-text-2");
    assert.doesNotMatch(css, /gradient\(|@import url\(["']?https?:/i);
    postcss.parse(css).walkDecls(decl => {
      if (decl.prop === "font-weight") assert.match(decl.value, /^var\(--fw-(regular|medium|bold)\)$/, `${file}: weights 400/500/700 only (${decl.value})`);
      if (/^(color|background(-color)?|border(-\w+)?-color|outline-color|fill|stroke)$/.test(decl.prop)) assert.match(decl.value, /^(var\(--c-[a-z0-9-]+\)|transparent|currentColor|none)$/, `${file}: ${decl.prop}: ${decl.value}`);
      if (decl.prop === "border-radius") assert.match(decl.value, /^(var\(--r-(sm|md|lg|btn)\)|50%)$/, `${file}: radius ${decl.value}`);
      if (/^(transition|animation)/.test(decl.prop)) assert.match(decl.value, /^v3k-skel-reveal 0s /, `${file}: no motion (${decl.prop})`);
      if (decl.prop === "transform") assert.doesNotMatch(decl.value, /scale|rotate/);
    });
  }
  const dataTokens = rules(read("public/brand/v3/data-tokens.css")).find(rule => rule.selector === `${SCOPE} .v3k`);
  assert.ok(dataTokens, "the kit scale lives in the v3 token file");
  for (const [name, value] of Object.entries({ "--sp-1": "4px", "--sp-2": "8px", "--sp-3": "12px", "--sp-4": "16px", "--sp-5": "20px", "--sp-6": "24px", "--sp-8": "32px", "--sp-10": "40px",
    "--fs-caption": ".75rem", "--fs-small": ".875rem", "--fs-body": "1rem", "--fs-h1": "clamp(1.375rem, 1.2rem + .5vw, 1.625rem)", "--fs-h2": "clamp(1.0625rem, 1rem + .25vw, 1.25rem)",
    "--fw-regular": "400", "--fw-medium": "500", "--fw-bold": "700", "--tap-min": "44px" })) assert.equal(decls(dataTokens)[name], value, name);
  for (const [name] of Object.entries(v2.space)) assert.equal(decls(dataTokens)[`--${name}`], v2.space[name as keyof typeof v2.space].value, name);
  const theme = rules(read("public/brand/v3/theme.css")).find(rule => rule.selector === SCOPE)!;
  assert.equal(decls(theme)["--c-scrim"], "rgb(22 32 46 / .38)", "lab .cd .scrim");
});

test("§1: control lines 1.5px, structure lines 1px; 44px targets; hover only on pointer devices", () => {
  const css = rules(read(KIT_CSS));
  const byName = (selector: string) => css.find(rule => rule.selector === `${SCOPE} ${selector}`);
  for (const control of [".v3k-btn", ".v3k-opt", ".v3k-input"]) assert.match(byName(control)!.toString(), /border: 1\.5px solid/, control);
  for (const structure of [".v3k-table th", ".v3k-table td", ".v3k-row", ".v3k-divider"]) assert.match(byName(structure)!.toString(), /1px solid/, structure);
  for (const target of [".v3k-btn", ".v3k-opt", ".v3k-input", ".v3k-optcard"]) assert.match(byName(target)!.toString(), /min-height: var\(--tap-min\)/, target);
  for (const rule of css) if (rule.selector.includes(":hover")) assert.ok(inMedia(rule, "media", /^\(hover: hover\)$/), rule.selector);
  assert.match(byName(".v3k-btn")!.toString(), /font-weight: var\(--fw-bold\)/, "§10: button weight 700 (lab 600)");
  assert.match(byName(".v3k-field-label")!.toString(), /font-weight: var\(--fw-medium\)/, "labels 500");
  assert.match(byName('.v3k-btn[aria-disabled="true"]')!.toString(), /opacity: \.55/);
  assert.match(byName(".v3k-btn-solid:focus-visible")!.toString(), /outline: 2px solid var\(--c-on-primary\); outline-offset: -4px/);
  assert.match(byName(".v3k-btn:focus-visible")!.toString(), /outline: 2px solid var\(--c-focus\); outline-offset: 2px/);
});

test("§1 focus rings: >= 3:1 against what they sit on (white inner ring on navy, cobalt outside on paper and white)", () => {
  const colors: Record<string, string> = Object.fromEntries([...Object.entries(v2.color), ...Object.entries(v3.color)].map(([name, token]) => [name, token.value]));
  const lum = (hex: string) => { const [r, g, b] = hex.slice(1).match(/../g)!.map(x => parseInt(x, 16) / 255).map(x => x <= .04045 ? x / 12.92 : ((x + .055) / 1.055) ** 2.4); return r * .2126 + g * .7152 + b * .0722; };
  const ratio = (a: string, b: string) => { const [hi, lo] = [lum(colors[a]), lum(colors[b])].sort((x, y) => y - x); return (hi + .05) / (lo + .05); };
  for (const [ring, surface] of [["c-on-primary", "c-primary"], ["c-focus", "c-bg"], ["c-focus", "c-surface"], ["c-on-primary", "c-text"]]) assert.ok(ratio(ring, surface) >= 3, `${ring} on ${surface}`);
  for (const [text, surface] of [["c-on-primary", "c-text"], ["c-danger", "c-surface"], ["c-text-2", "c-brand-soft"], ["c-primary", "c-surface"]]) assert.ok(ratio(text, surface) >= 4.5, `${text} on ${surface}`);
});

test("§8: the gallery's forced hover and focus mirror the component rules declaration for declaration", () => {
  const kit = rules(read(KIT_CSS)), gallery = rules(read(GALLERY_CSS));
  const pairs: [string, string][] = [
    [".v3k-gal-hover .v3k-btn-solid", '.v3k-btn-solid:not([aria-disabled="true"], [aria-busy="true"]):hover'],
    [".v3k-gal-hover .v3k-btn-outline", '.v3k-btn-outline:not([aria-disabled="true"], [aria-busy="true"]):hover'],
    [".v3k-gal-focus .v3k-btn", ".v3k-btn:focus-visible"],
    [".v3k-gal-focus .v3k-btn-solid", ".v3k-btn-solid:focus-visible"],
    [".v3k-gal-focus .v3k-opt", ".v3k-opt:focus-visible"],
    ['.v3k-gal-focus .v3k-opt[aria-checked="true"]', '.v3k-opt[aria-checked="true"]:focus-visible'],
    [".v3k-gal-focus .v3k-input", ".v3k-input:focus-visible"],
  ];
  for (const [forced, real] of pairs) {
    const a = gallery.find(rule => rule.selector === `${SCOPE} ${forced}`), b = kit.find(rule => rule.selector === `${SCOPE} ${real}`);
    assert.ok(a && b, `${forced} ↔ ${real}`);
    assert.deepEqual(decls(a), decls(b), forced);
  }
  assert.equal(gallery.filter(rule => /v3k-gal-(hover|focus)/.test(rule.selector)).length, pairs.length, "every forced state has a mirror");
});

test("existing pages unchanged: no shared stylesheet list, page or component outside the kit uses the kit or its new tokens", () => {
  for (const flags of [{ v2: true, v3: true }, { v2: true, v3: false }, { v2: false, v3: false }]) {
    for (const sheet of brandRoot(flags).stylesheets) assert.doesNotMatch(sheet, /components(-gallery)?\.css$/, "the kit stylesheet is opt-in per page");
  }
  const kitFiles = (path: string) => path.startsWith("src/components/v3/kit/") || path === PAGE || path === "src/i18n/lanes/brand-v3-kit.ts";
  const hits: string[] = [];
  for (const file of [...walk("src"), ...walk("public/brand")]) {
    if (kitFiles(file) || ADOPTERS.has(file) || /\.test\.tsx?$/.test(file) || !/\.(tsx?|css)$/.test(file)) continue;
    const text = read(file);
    if (file === "public/brand/v3/components.css" || file === GALLERY_CSS) continue;
    if (/\/brand\/v3\/components(-gallery)?\.css/.test(text)) hits.push(`${file}: links the kit stylesheet`);
    if (/--c-scrim/.test(text) && file !== "public/brand/v3/theme.css") hits.push(`${file}: --c-scrim`);
    if (/["'\s.]v3k[-"'\s{]/.test(text.replace(/html\[data-brand="v2"\]\[data-brand-v3\] \.v3k \{/, "")) && file !== "public/brand/v3/data-tokens.css") hits.push(`${file}: v3k class`);
  }
  assert.deepEqual(hits, []);
  // The only additions to shared token files are inert: --c-scrim (referenced by nothing outside the kit) and the
  // .v3k scale, whose rule declares custom properties only and matches only kit markup.
  const added = rules(read("public/brand/v3/data-tokens.css")).filter(rule => rule.selector.includes(".v3k"));
  assert.equal(added.length, 1);
  assert.ok(added[0].nodes.every(node => node.type === "comment" || (node.type === "decl" && (node as postcss.Declaration).prop.startsWith("--"))));
});

// ---------- §8 gallery page: brand_v3 first (b073 registry), then native admin only; no input, no data ----------
type Calls = string[];
function compile(source: string, resolve: (name: string) => unknown) {
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;
  const exports: Record<string, unknown> = {};
  new Function("require", "exports", code)(resolve, exports);
  return exports;
}
function loadPage(calls: Calls, session: Record<string, unknown>, flag: boolean | "throw") {
  const notFound = () => { calls.push("notFound"); throw new Error("NEXT_NOT_FOUND"); };
  const gate = compile(read("src/server/page-flag-gate.ts"), name => {
    if (name === "next/navigation") return { notFound };
    if (name === "@/server/consent-gate") return { requireCurrentConsent: async () => { calls.push("consent"); } };
    if (name === "@/server/flag-gate") return { FLAG_GATE: Symbol.for("flag-gate") };
    if (name === "@/server/session") return { getSession: async () => { calls.push("session"); return session; } };
    throw new Error(`unmocked ${name}`);
  });
  return compile(read(PAGE), name => {
    if (["react", "react/jsx-runtime"].includes(name)) return requireHere(name);
    if (name === "next/navigation") return { notFound };
    if (name === "@/server/page-flag-gate") return gate;
    if (name === "@/server/brand-v3") return { brandV3EnabledForOrg: async () => { calls.push("flag"); if (flag === "throw") return false; return flag; } };
    if (name === "@/components/v3/kit/admission") return requireHere("../components/v3/kit/admission");
    if (name === "@/components/v3/kit/gallery") return { KitGallery: function KitGallery() { calls.push("gallery"); return null; } };
    throw new Error(`unmocked ${name}`);
  }).default as (props: unknown) => Promise<React.ReactElement>;
}
const trap = (calls: Calls) => new Proxy({}, { get(_target, key) { if (typeof key === "string" && key !== "then") calls.push(`input:${key}`); return undefined; } });
const staff = (role: string, extra: Record<string, unknown> = {}) => ({ kind: "staff", role, orgId: "org", ...extra });

test("§8 gallery page: brand_v3 OFF or failed → 404 after consent and session; non-admins → 404; no input or data read", async () => {
  for (const flag of [false, "throw"] as const) {
    const calls: Calls = [];
    await assert.rejects(loadPage(calls, staff("admin"), flag)({ params: trap(calls), searchParams: trap(calls) }), /NEXT_NOT_FOUND/);
    assert.deepEqual(calls, ["consent", "session", "flag", "notFound"], String(flag));
  }
  for (const session of [staff("manager"), staff("accountant"), staff("maintenance"), staff("admin", { customRole: { assigned: true } }),
    { kind: "owner", role: null, orgId: "org" }, { kind: "tenant", role: null, orgId: "org" }]) {
    const calls: Calls = [];
    await assert.rejects(loadPage(calls, session, true)({ params: trap(calls), searchParams: trap(calls) }), /NEXT_NOT_FOUND/);
    assert.deepEqual(calls, ["consent", "session", "flag", "notFound"], JSON.stringify(session));
  }
  const calls: Calls = [];
  const element = await loadPage(calls, staff("admin"), true)({ params: trap(calls), searchParams: trap(calls) });
  assert.deepEqual(calls, ["consent", "session", "flag"]);
  const children = React.Children.toArray((element.props as { children: React.ReactNode }).children) as React.ReactElement<{ href?: string }>[];
  assert.deepEqual(children.filter(child => child.type === "link").map(child => child.props.href), ["/brand/v3/components.css", "/brand/v3/components-gallery.css"]);
  assert.equal(children.some(child => typeof child.type === "function" && child.type.name === "KitGallery"), true);
  assert.match(read(PAGE), /withPageFlagGate\(\{\n  flagKey: "brand_v3",\n  flag: async session => brandV3EnabledForOrg\(session\.orgId\),\n\}/);
  assert.doesNotMatch(read(PAGE), /searchParams|params|query\(|svc\(|import\("@\/server\/db"\)/);
});

// ---------- mounted: real React, the real CSS stack, Playwright Chromium ----------
function cssStack() {
  const tokens = read("public/brand/v3/data-tokens.css");
  return ["src/app/globals.css", ...brandRoot({ v2: true, v3: true }).stylesheets.map(href => `public${href}`), KIT_CSS, GALLERY_CSS]
    .map(file => read(file).replace(/@import url\("\.\/data-tokens\.css"\);/, tokens))
    .join("\n").replace(/@import[^;]+;|@config[^;]+;|@tailwind[^;]+;/g, "");
}
const entry = `import React from "react"; import { createRoot } from "react-dom/client";
import { KitGallery } from "./src/components/v3/kit/gallery";
import { ToastRegion } from "./src/components/v3/kit/toast";
import { Button } from "./src/components/v3/kit/button";
import { Skeleton } from "./src/components/v3/kit/skeleton";
window.submits = 0; window.clicks = 0;
function Harness() {
  const [toast, setToast] = React.useState(null);
  window.setToast = setToast;
  React.useEffect(() => { window.mounted = true; }, []);
  return <div className="v3k v3k-region" id="harness">
    <button type="button" id="h-before">C</button>
    <ToastRegion toast={toast} onDone={() => setToast(null)} />
    <form id="h-form" onSubmit={e => { e.preventDefault(); window.submits++; }}>
      <Button type="submit" disabled data-testid="h-disabled">A</Button>
      <Button type="submit" busy busyLabel="B" data-testid="h-busy" onClick={() => { window.clicks++; }}>A</Button>
    </form>
    <div id="h-skel"><Skeleton kind="line" /></div>
    <button type="button" id="h-outside">C</button>
  </div>;
}
const mode = new URL(location.href).searchParams.get("mode");
createRoot(document.getElementById("root")).render(mode === "harness" ? <Harness /> : <><KitGallery /><Mounted /></>);
function Mounted() { React.useEffect(() => { window.mounted = true; }, []); return null; }`;
let bundled: Promise<string> | undefined;
const bundle = () => bundled ??= (async () => {
  const { build } = await import("esbuild");
  const result = await build({ stdin: { contents: entry, resolveDir: process.cwd(), loader: "tsx" }, bundle: true, write: false, platform: "browser", plugins: [appReact],
    jsx: "automatic", logLevel: "silent", define: { "process.env.NODE_ENV": '"production"' } });
  return result.outputFiles[0].text;
})();
let browser: import("playwright").Browser | undefined;
after(async () => { await browser?.close(); });
// Same browser rule as the repo's other mounted suites in test:unit (b077, b124, b114 …): Playwright's Chromium when
// installed, else system Chrome by path; with neither (hosted CI runs test:unit before it installs Chromium for e2e),
// each mounted test skips with a reason instead of failing.
async function open(t: { skip: (message: string) => void }, width: number, mode = "gallery") {
  if (!browser) {
    const { chromium } = await import("playwright");
    const { existsSync } = await import("node:fs");
    const system = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
    const executablePath = existsSync(chromium.executablePath()) ? undefined : existsSync(system) ? system : null;
    if (executablePath === null) { t.skip("No local Chromium or Chrome for the mounted components gallery test"); return null; }
    browser = await launchMountedBrowser();
  }
  const page = await browser.newPage({ viewport: { width, height: 900 } });
  const html = `<!doctype html><html lang="zh-Hant-TW" data-brand="v2" data-brand-v3="1"><head><title>kit</title><style>${cssStack()}</style></head><body><main id="root"></main></body></html>`;
  await page.route("**/*", route => route.request().url().startsWith("http://127.0.0.1/") ? route.fulfill({ contentType: "text/html", body: html }) : route.abort());
  await page.goto(`http://127.0.0.1/?mode=${mode}`);
  await page.addScriptTag({ content: await bundle() });
  await page.waitForFunction(() => (window as unknown as { mounted?: boolean }).mounted === true);
  return page;
}

for (const width of [390, 1280]) test(`§9 axe: every gallery state at a ${width} viewport has 0 serious or critical violations`, { timeout: 120000 }, async t => {
  const page = await open(t, width);
  if (!page) return;
  t.after(() => page.close());
  await page.addScriptTag({ content: read(requireHere.resolve("axe-core/axe.min.js")) });
  const result = await page.evaluate(async () => {
    const axe = (window as unknown as { axe: { run: (context: unknown, options: unknown) => Promise<{ violations: { id: string; impact: string; nodes: { target: string[] }[] }[]; passes: unknown[] }> } }).axe;
    return axe.run(document, { runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"] }, resultTypes: ["violations", "passes"] });
  });
  const serious = result.violations.filter(v => v.impact === "serious" || v.impact === "critical").map(v => `${v.id} (${v.impact}): ${v.nodes.slice(0, 3).map(n => n.target.join(" ")).join(", ")}`);
  assert.deepEqual(serious, []);
  for (const v of result.violations.filter(v => v.impact !== "serious" && v.impact !== "critical")) t.diagnostic(`axe ${v.impact}: ${v.id} ×${v.nodes.length}`);
  assert.ok(result.passes.length > 10);
  // Every gallery section is drawn in both frames.
  const frames = await page.locator("[data-testid^='gal-']").evaluateAll(nodes => nodes.map(node => `${node.getAttribute("data-testid")}:${Math.round(node.getBoundingClientRect().width)}`));
  for (const section of ["button", "pill", "card", "field", "table", "empty", "toast", "notice", "skeleton"]) {
    assert.ok(frames.includes(`gal-${section}-390:390`), `${section} 390`);
    assert.ok(frames.includes(`gal-${section}-1280:1280`), `${section} 1280`);
  }
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, "the frames scroll inside their regions, never the page");
});

test("§2–§7 mounted layout: phone rules follow the 390 frame, desktop rules the 1280 frame", { timeout: 120000 }, async t => {
  const page = await open(t, 1440);
  if (!page) return;
  t.after(() => page.close());
  const box = (frame: string, selector: string) => page.locator(`[data-testid="${frame}"] ${selector}`).first().evaluate(node => {
    const style = getComputedStyle(node), rect = node.getBoundingClientRect();
    return { h: Math.round(rect.height), w: Math.round(rect.width), pad: style.paddingTop + " " + style.paddingLeft, weight: style.fontWeight, font: style.fontSize, display: style.display };
  });
  assert.equal((await box("gal-button-390", ".v3k-btn-block")).h, 48, "block 48 on phone");
  assert.equal((await box("gal-button-1280", ".v3k-btn-block")).h, 44, "block 44 on desktop");
  assert.equal((await box("gal-button-1280", ".v3k-btn-sm")).h, 36, "sm 36 on dense desktop");
  assert.equal((await box("gal-button-390", ".v3k-btn-sm")).h, 44, "sm returns to 44 on phone");
  assert.equal((await box("gal-button-1280", ".v3k-btn-solid")).weight, "700", "§10: weight 700");
  for (const frame of ["gal-button-390", "gal-button-1280"]) for (const target of await page.locator(`[data-testid="${frame}"] .v3k-btn:not(.v3k-btn-sm)`).evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().height))) assert.ok(target >= 44, `${frame}: ${target}`);
  const busy = page.locator('[data-testid="gal-button-1280"] [data-gallery-state="處理中"] .v3k-btn');
  const [busyWidth, idleWidth] = await busy.evaluateAll(nodes => nodes.map(node => Math.round(node.getBoundingClientRect().width)));
  assert.equal(busyWidth, idleWidth, "busy keeps the width");
  assert.equal(await busy.first().evaluate(node => getComputedStyle(node.querySelector(".v3k-btn-idle")!).visibility), "hidden");
  assert.equal(await page.locator('[data-testid="gal-button-1280"] [data-gallery-state="停用"] .v3k-btn').evaluate(node => getComputedStyle(node).opacity), "0.55");
  assert.equal((await box("gal-card-390", ".v3k-card:not(.v3k-card-flush)")).pad, "16px 16px");
  assert.equal((await box("gal-card-1280", ".v3k-card:not(.v3k-card-flush)")).pad, "24px 24px");
  assert.equal((await box("gal-empty-390", ".v3k-empty:not(.v3k-empty-card)")).pad, "32px 16px");
  assert.equal((await box("gal-empty-1280", ".v3k-empty:not(.v3k-empty-card)")).pad, "40px 24px");
  assert.equal((await box("gal-empty-1280", ".v3k-empty-card")).pad, "24px 16px");
  assert.equal((await box("gal-empty-1280", ".v3k-empty:not(.v3k-empty-card) .v3-illustration")).w, 176);
  assert.equal((await box("gal-empty-1280", ".v3k-empty-card .v3-illustration")).w, 112);
  assert.equal((await box("gal-field-390", ".v3k-input")).font, "16px", "no iOS zoom");
  assert.ok((await box("gal-field-390", ".v3k-input")).h >= 44);
  assert.equal((await box("gal-field-1280", ".v3k-field-label")).weight, "500");
  // DataTable: the table at 1280, the card list at 390, through the one ResponsiveList entry.
  await page.locator('[data-testid="gal-table-1280"] table.v3k-table').waitFor();
  assert.equal(await page.locator('[data-testid="gal-table-1280"] ul.v3-narrow-only').count(), 0);
  assert.equal(await page.locator('[data-testid="gal-table-390"] table.v3k-table').count(), 0);
  assert.equal(await page.locator('[data-testid="gal-table-390"] ul.v3-narrow-only > li').count(), 2);
  const th = await page.locator('[data-testid="gal-table-1280"] th').first().evaluate(node => { const s = getComputedStyle(node); return [s.backgroundColor, s.fontWeight, s.position, s.paddingLeft]; });
  assert.deepEqual(th, ["rgb(255, 255, 255)", "500", "sticky", "24px"]);
  assert.equal(await page.locator('[data-testid="gal-table-1280"] th').nth(1).evaluate(node => getComputedStyle(node).paddingLeft), "8px", "8+ columns: 8px between columns");
  for (const h of await page.locator('[data-testid="gal-table-1280"] tbody tr').evaluateAll(rows => rows.map(row => row.getBoundingClientRect().height))) assert.ok(h >= 64, `two-line row ${h}`);
  assert.equal(await page.locator('[data-testid="gal-table-390"] .v3k-sr').first().evaluate(node => getComputedStyle(node).clipPath), "inset(50%)");
  // Notice tones, toast ink and the static skeleton.
  for (const tone of ["info", "warn", "danger", "ok"]) assert.equal(await page.locator(`[data-testid="gal-notice-1280"] .v3k-notice-${tone}`).count(), 1);
  assert.equal(await page.locator('[data-testid="gal-toast-1280"] .v3k-toast').first().evaluate(node => [getComputedStyle(node).backgroundColor, getComputedStyle(node).color].join()), "rgb(27, 37, 51),rgb(255, 255, 255)");
  assert.equal(await page.locator('[data-testid="gal-skeleton-1280"] .v3k-skel-line').first().evaluate(node => getComputedStyle(node).animationName), "none");
});

test("§2.2 / §4 mounted keyboard: radiogroups rove with arrows, Home/End, one Tab stop; Space selects", { timeout: 120000 }, async t => {
  const page = await open(t, 1440);
  if (!page) return;
  t.after(() => page.close());
  const group = page.locator('[data-testid="gal-pill-1280"] [data-gallery-state="選項膠囊"] [role="radiogroup"]');
  const state = () => group.locator('[role="radio"]').evaluateAll(nodes => nodes.map(node => `${node.getAttribute("aria-checked")}/${node.getAttribute("tabindex")}/${node === document.activeElement}`));
  await group.locator('[aria-checked="true"]').focus();
  assert.deepEqual(await state(), ["true/0/true", "false/-1/false", "false/-1/false"]);
  await page.keyboard.press("ArrowRight");
  assert.deepEqual(await state(), ["false/-1/false", "true/0/true", "false/-1/false"]);
  await page.keyboard.press("ArrowDown"); await page.keyboard.press("ArrowDown");
  assert.deepEqual(await state(), ["true/0/true", "false/-1/false", "false/-1/false"], "wraps");
  await page.keyboard.press("ArrowLeft");
  assert.deepEqual(await state(), ["false/-1/false", "false/-1/false", "true/0/true"]);
  await page.keyboard.press("Home");
  assert.deepEqual(await state(), ["true/0/true", "false/-1/false", "false/-1/false"]);
  await page.keyboard.press("End");
  await page.keyboard.press("Tab");
  assert.equal(await group.evaluate(node => node.contains(document.activeElement)), false, "Tab leaves the group: one tab stop");
  await page.keyboard.press("Shift+Tab");
  assert.deepEqual(await state(), ["false/-1/false", "false/-1/false", "true/0/true"], "Shift+Tab returns to the checked radio");
  const cards = page.locator('[data-testid="gal-field-1280"] [role="radiogroup"]');
  await cards.locator('[aria-checked="true"]').focus();
  await page.keyboard.press("ArrowDown");
  assert.deepEqual(await cards.locator('[role="radio"]').evaluateAll(nodes => nodes.map(node => node.getAttribute("aria-checked"))), ["false", "true"]);
  await page.keyboard.press("ArrowUp"); await page.keyboard.press("Space");
  assert.deepEqual(await cards.locator('[role="radio"]').evaluateAll(nodes => nodes.map(node => node.getAttribute("aria-checked"))), ["true", "false"]);
  // :focus-visible from the keyboard: white inner ring on the navy selected pill, cobalt outside ring otherwise.
  await group.locator('[aria-checked="true"]').focus();
  await page.keyboard.press("ArrowLeft"); await page.keyboard.press("ArrowRight");
  assert.deepEqual(await group.locator('[aria-checked="true"]').evaluate(node => { const s = getComputedStyle(node); return [s.outlineColor, s.outlineOffset, s.outlineWidth]; }), ["rgb(255, 255, 255)", "-4px", "2px"]);
});

test("§4 mounted: a failed submit focuses the first error field; inputs keep their values", { timeout: 120000 }, async t => {
  const page = await open(t, 1440);
  if (!page) return;
  t.after(() => page.close());
  const form = page.locator('[data-testid="gal-field-1280-fe-form"]');
  await form.locator('button[type="submit"]').click();
  assert.equal(await page.evaluate(() => document.activeElement?.id), "gal-field-1280-fe-amount");
  assert.equal(await form.locator('[aria-invalid="true"]').count(), 2);
  assert.equal(await form.locator("#gal-field-1280-fe-amount").getAttribute("aria-describedby"), "gal-field-1280-fe-amount-error");
  await form.locator("#gal-field-1280-fe-amount").fill("18000");
  await form.locator("#gal-field-1280-fe-last5").fill("12");
  await form.locator('button[type="submit"]').click();
  assert.equal(await page.evaluate(() => document.activeElement?.id), "gal-field-1280-fe-last5");
  assert.equal(await form.locator("#gal-field-1280-fe-amount").inputValue(), "18000", "kept");
  assert.equal(await form.locator("#gal-field-1280-fe-last5").inputValue(), "12", "kept");
  assert.equal(await form.locator('[aria-invalid="true"]').count(), 1);
});

test("§2.1 / §6.2 / §7 mounted: disabled and busy refuse clicks; toast timing, pause and undo; skeleton waits 300ms", { timeout: 120000 }, async t => {
  const page = await open(t, 1280, "harness");
  if (!page) return;
  t.after(() => page.close());
  type W = { submits: number; clicks: number; setToast: (toast: unknown) => void };
  // Playwright treats aria-disabled as not enabled; force the real pointer click through.
  await page.getByTestId("h-disabled").click({ force: true });
  await page.getByTestId("h-busy").click({ force: true });
  await page.getByTestId("h-disabled").focus();
  await page.keyboard.press("Enter");
  assert.deepEqual(await page.evaluate(() => [(window as unknown as W).submits, (window as unknown as W).clicks]), [0, 0], "no submit, no repeated action");
  assert.equal(await page.getByTestId("h-disabled").evaluate(node => node === document.activeElement), true, "aria-disabled stays focusable");
  assert.equal(await page.getByTestId("h-busy").getAttribute("aria-busy"), "true");
  // Skeleton: hidden for the first 300ms, then shown (one step, nothing moves).
  const skeleton = page.locator("#h-skel .v3k-skel");
  const early = await skeleton.evaluate(node => getComputedStyle(node).visibility);
  await page.waitForTimeout(450);
  assert.deepEqual([early, await skeleton.evaluate(node => getComputedStyle(node).visibility)], ["hidden", "visible"]);
  // Toast without an action: gone after 4s; hovering pauses the timer.
  const region = page.locator(".v3k-toast-region");
  assert.deepEqual([await region.getAttribute("role"), await region.getAttribute("aria-live")], ["status", "polite"]);
  await page.evaluate(() => (window as unknown as W).setToast({ id: 1, text: "D" }));
  await page.waitForTimeout(3600);
  assert.equal(await region.locator(".v3k-toast").count(), 1);
  await page.waitForTimeout(800);
  assert.equal(await region.locator(".v3k-toast").count(), 0, "4s");
  await page.evaluate(() => (window as unknown as W).setToast({ id: 2, text: "E" }));
  await region.locator(".v3k-toast").hover();
  await page.waitForTimeout(4400);
  assert.equal(await region.locator(".v3k-toast").count(), 1, "paused while hovered");
  await page.mouse.move(5, 5);
  await page.waitForTimeout(4400);
  assert.equal(await region.locator(".v3k-toast").count(), 0);
  // A new toast replaces the old one; one at a time.
  await page.evaluate(() => { const w = window as unknown as W; w.setToast({ id: 3, text: "F" }); w.setToast({ id: 4, text: "G" }); });
  assert.deepEqual(await region.locator(".v3k-toast").allTextContents(), ["G"]);
  // With 「復原」: no timer; it stays until the next action outside it.
  // String scripts: tsx's keepNames would wrap a nested function literal in an undefined __name in the page.
  const undoToast = (id: number) => `window.setToast({ id: ${id}, text: "H", action: { label: "I", onAction: function () { window.undone = 1; } } })`;
  await page.evaluate(undoToast(5));
  await page.waitForTimeout(4400);
  assert.equal(await region.locator(".v3k-toast").count(), 1, "undo toast does not time out");
  await page.locator("#h-outside").click();
  assert.equal(await region.locator(".v3k-toast").count(), 0, "the next action closes it");
  await page.evaluate(undoToast(6));
  await region.getByRole("button", { name: "I" }).click();
  assert.deepEqual([await page.evaluate(() => (window as unknown as { undone?: number }).undone), await region.locator(".v3k-toast").count()], [1, 0]);
});

test("§6.2 mounted keyboard: Tab and other focus moves never close the 復原 toast; Tab reaches 復原 and Enter runs it", { timeout: 120000 }, async t => {
  const page = await open(t, 1280, "harness");
  if (!page) return;
  t.after(() => page.close());
  const undoToast = (id: number) => `window.undone = 0; window.setToast({ id: ${id}, text: "H", action: { label: "I", onAction: function () { window.undone = 1; } } })`;
  const region = page.locator(".v3k-toast-region");
  const active = () => page.evaluate(() => document.activeElement?.id || document.activeElement?.textContent || "");
  // Focus sits before the toast's region: Tab is navigation, the toast stays, and the next stop is 復原.
  await page.locator("#h-before").focus();
  await page.evaluate(undoToast(1));
  await region.locator(".v3k-toast").waitFor();
  await page.keyboard.press("Tab");
  assert.equal(await region.locator(".v3k-toast").count(), 1, "Tab did not close it");
  assert.equal(await active(), "I", "復原 is the next Tab stop");
  await page.keyboard.press("Enter");
  assert.deepEqual([await page.evaluate(() => (window as unknown as { undone: number }).undone), await region.locator(".v3k-toast").count()], [1, 0], "Enter runs 復原 and closes it");
  // Focus elsewhere on the page: Tab, Shift+Tab, arrows and a lone modifier are not actions either; Shift+Tab walks back to 復原.
  await page.locator("#h-outside").focus();
  await page.evaluate(undoToast(2));
  await region.locator(".v3k-toast").waitFor();
  for (const key of ["Tab", "Shift+Tab", "Shift", "ArrowDown", "PageDown", "Home"]) {
    await page.keyboard.press(key);
    assert.equal(await region.locator(".v3k-toast").count(), 1, `${key} did not close it`);
  }
  await page.locator("#h-outside").focus();
  for (let step = 0; step < 6 && await active() !== "I"; step++) await page.keyboard.press("Shift+Tab");
  assert.equal(await active(), "I", "復原 is reachable by keyboard from later on the page");
  assert.equal(await region.locator(".v3k-toast").count(), 1);
  // A key that is an action, outside the toast, still closes it (the next action).
  await page.locator("#h-outside").focus();
  await page.keyboard.press("x");
  assert.equal(await region.locator(".v3k-toast").count(), 0, "a non-navigation key outside is the next action");
  assert.equal(await page.evaluate(() => (window as unknown as { undone: number }).undone), 0);
});

// Spec-Change: MGT-169 R1-BILL (hub stories.md § MGT-169, b169-reviewed-edits.ts) adds a second reviewed /m layout
// edit; the base is restored by reversing exactly both reviewed edits, each exactly once.
// Spec-Change: MGT-193 adds a fourth reviewed edit (mgt193-reviewed-edits.ts): the v3 shell reads the company once.
// Spec-Change: Brand 4.0 row B4 adds a fifth reviewed edit (b4-bell-reviewed-edits.ts): staff's bell.
// Spec-Change: Brand 4.0 adds a sixth reviewed edit (bank-menu-v4-reviewed-edits.ts): 銀行對帳 leaves the menu while the company has no bank matching.
// Spec-Change: a seventh reviewed edit (lease-menu-reviewed-edits.ts): 租約 leaves the menu of whoever the lease list refuses.
// Spec-Change: an eighth reviewed edit (owner-group-menu-reviewed-edits.ts): 屋主群組 in the menu of whoever may open it (PLT-82).
test("§8 inherited /m layout: minus exactly the reviewed gallery, MGT-169 bills, B-074 quick-action, MGT-193 lighter-load, 4.0 bell, 4.0 bank menu, lease menu and owner group menu edits, the layout is byte-identical to its base", () => {
  const current = read(KIT_LAYOUT_PATH);
  const base = execFileSync("git", ["show", `${KIT_LAYOUT_BASE}:${KIT_LAYOUT_PATH}`], { encoding: "utf8" });
  assert.equal(withoutKitGalleryLayoutEdit(withoutB169LayoutEdit(withoutB074LayoutEdit(withoutMgt193LayoutEdit(withoutB4BellLayoutEdit(withoutBankMenuV4LayoutEdit(withoutLeaseMenuLayoutEdit(withoutOwnerGroupMenuLayoutEdit(current)))))))), base);
  assert.throws(() => withoutOwnerGroupMenuLayoutEdit(base), /exactly once/);
  assert.throws(() => withoutOwnerGroupMenuLayoutEdit(withoutOwnerGroupMenuLayoutEdit(current)), /exactly once/);
  assert.throws(() => withoutLeaseMenuLayoutEdit(base), /exactly once/);
  assert.throws(() => withoutLeaseMenuLayoutEdit(withoutLeaseMenuLayoutEdit(current)), /exactly once/);
  assert.throws(() => withoutBankMenuV4LayoutEdit(base), /exactly once/);
  assert.throws(() => withoutBankMenuV4LayoutEdit(withoutBankMenuV4LayoutEdit(current)), /exactly once/);
  assert.throws(() => withoutB4BellLayoutEdit(base), /exactly once/);
  assert.throws(() => withoutB4BellLayoutEdit(withoutB4BellLayoutEdit(current)), /exactly once/);
  assert.throws(() => withoutMgt193LayoutEdit(base), /exactly once/);
  assert.throws(() => withoutMgt193LayoutEdit(withoutMgt193LayoutEdit(current)), /exactly once/);
  assert.throws(() => withoutB074LayoutEdit(base), /exactly once/);
  assert.throws(() => withoutKitGalleryLayoutEdit(base), /exactly once/);
  assert.throws(() => withoutKitGalleryLayoutEdit(current + KIT_LAYOUT_ANCHOR + KIT_LAYOUT_EDIT), /exactly once/);
  assert.throws(() => withoutB169LayoutEdit(base), /exactly once/);
  assert.throws(() => withoutB169LayoutEdit(current + B169_LAYOUT_EDIT + B169_LAYOUT_ANCHOR), /exactly once/);
  assert.ok(B169_LAYOUT_EDIT.includes(`/${B169_BILLS_ROUTE.source}/.test(path)`));
  for (const path of ["/m/payments/bills", "/m/payments/bills/"]) assert.match(path, B169_BILLS_ROUTE);
  for (const path of ["/m/payments", "/m/payments/bills/x", "/m/payments/billsx"]) assert.doesNotMatch(path, B169_BILLS_ROUTE);
  // The inline route test and admission rule are the shared ones (the layout cannot import the kit module without
  // changing every test that compiles it): same route identity, same native-admin rule.
  assert.ok(KIT_LAYOUT_EDIT.includes(`/${KIT_GALLERY_ROUTE.source}/.test(path)`));
  for (const path of ["/m/settings/components", "/m/settings/components/"]) assert.match(path, KIT_GALLERY_ROUTE);
  for (const path of ["/m/settings", "/m/settings/components/x", "/m/settings/componentsx"]) assert.doesNotMatch(path, KIT_GALLERY_ROUTE);
  const inline = new Function("session", `return session.kind === "staff" && session.role === "admin" && session.customRole?.assigned !== true;`) as (s: unknown) => boolean;
  assert.match(KIT_LAYOUT_EDIT, /session\.kind === "staff" && session\.role === "admin" && session\.customRole\?\.assigned !== true && await brandV3EnabledForOrg\(session\.orgId\)/);
  for (const kind of ["staff", "owner", "tenant"]) for (const role of ["admin", "manager", "accountant", "maintenance", null]) for (const assigned of [undefined, false, true]) {
    const session = { kind, role, customRole: assigned === undefined ? undefined : { assigned } } as Parameters<typeof kitGalleryAdmitted>[0];
    assert.equal(inline(session), kitGalleryAdmitted(session), JSON.stringify(session));
  }
});
