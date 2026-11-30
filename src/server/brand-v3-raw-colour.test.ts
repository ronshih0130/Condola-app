import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import postcss from "postcss";
import ts from "typescript";
import baseline from "./fixtures/raw-colour-baseline.json";
import { EXEMPTION_PINS, pinProblem } from "./exemption-pins";

// components-basic-spec §1 / §9 (hub 07-brand/brand-3.0-1113, PROPOSED): no raw hex, rgb()/hsl() or `white` outside
// the token files. Scope: every stylesheet under public/brand and src/app, and every string in src/components and
// src/app (inline styles, SVG fills). Token files may declare colour custom properties; their other declarations
// count like any file's. Existing occurrences are frozen per file in fixtures/raw-colour-baseline.json, so nothing
// that ships today breaks and any NEW occurrence fails. The baseline is exact: a file that drops a colour lowers its
// count in the same change (there is no write switch). Email/PDF builders in src/server are out of scope: mail
// clients and PDF renderers cannot resolve CSS custom properties.
const TOKEN_FILES = new Set(["src/app/tokens.css", "public/brand/v2/theme.css", "public/brand/v3/theme.css", "public/brand/v3/data-tokens.css"]);
// Only explicit third-party paths are excluded (by path prefix, never by a directory name: first-party code such as
// src/components/v3/vendor is scanned). The scanned roots hold no other vendored code; public/vendor and
// public/third-party are outside them.
export const THIRD_PARTY = ["public/brand/v2/fonts/"] as const;
const HEX = /(?<![\w&#%])#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})(?![\w-])/g;
const FUNC = /(?<![\w-])(?:rgba?|hsla?)\(/g;
const WHITE = /(?<![\w-])white(?![\w-])/gi;
// Attributes whose value is an anchor or an id, never a colour.
const NOT_COLOUR_ATTRS = new Set(["href", "to", "id", "htmlFor", "src", "action", "formAction", "aria-controls", "aria-describedby", "aria-labelledby", "data-testid"]);

const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
  const path = join(dir, entry.name);
  if (entry.name === "node_modules" || entry.name === ".next" || THIRD_PARTY.some(prefix => `${path}/`.startsWith(prefix))) return [];
  return entry.isDirectory() ? walk(path) : [path];
});
export function colourHits(value: string): string[] {
  return [...value.matchAll(HEX), ...value.matchAll(FUNC), ...value.matchAll(WHITE)].map(match => match[0]);
}

export function cssColours(file: string, css: string): string[] {
  const hits: string[] = [];
  postcss.parse(css).walkDecls(decl => {
    if (TOKEN_FILES.has(file) && decl.prop.startsWith("--")) return;
    hits.push(...colourHits(decl.value));
  });
  return hits;
}

export function sourceColours(file: string, source: string): string[] {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, file.endsWith(".ts") ? ts.ScriptKind.TS : ts.ScriptKind.TSX);
  const hits: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return;
    if (ts.isJsxAttribute(node) && NOT_COLOUR_ATTRS.has(node.name.getText(sf))) return;
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) hits.push(...colourHits(node.text));
    else if (ts.isTemplateExpression(node)) { hits.push(...colourHits(node.head.text)); for (const span of node.templateSpans) hits.push(...colourHits(span.literal.text)); }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return hits;
}

export function scannedFiles() {
  return {
    css: [...walk("public/brand"), ...walk("src/app")].filter(file => file.endsWith(".css")),
    sources: [...walk("src/components"), ...walk("src/app")].filter(file => /\.tsx?$/.test(file) && !/\.(test|spec)\.tsx?$/.test(file)),
  };
}

export function rawColourCounts(): Record<string, number> {
  const counts: Record<string, number> = {};
  const { css, sources } = scannedFiles();
  for (const file of css) { const n = cssColours(file, readFileSync(file, "utf8")).length; if (n) counts[file] = n; }
  for (const file of sources) { const n = sourceColours(file, readFileSync(file, "utf8")).length; if (n) counts[file] = n; }
  return Object.fromEntries(Object.entries(counts).sort(([a], [b]) => a.localeCompare(b)));
}

/** The new occurrences against a baseline: any file whose count rose, or a file the baseline does not list. */
export function grownOver(current: Record<string, number>, frozen: Record<string, number>): string[] {
  return Object.entries(current).filter(([file, n]) => n > (frozen[file] ?? 0)).map(([file, n]) => `${file}: ${n} (baseline ${frozen[file] ?? 0})`);
}
export const baselineEntries = (frozen: Record<string, number>) => Object.entries(frozen).map(([file, n]) => `${file}:${n}`);
export const baselineTotal = (frozen: Record<string, number>) => Object.values(frozen).reduce((sum, n) => sum + n, 0);

test("§9 raw colours: no new hex, rgb()/hsl() or white outside the token files; existing ones are frozen per file", () => {
  const current = rawColourCounts();
  assert.deepEqual(grownOver(current, baseline as Record<string, number>), [], "New raw colour: use a token (var(--c-…)); a new colour token belongs in public/brand/v3/theme.css");
  assert.deepEqual(current, baseline, `The baseline is exact. If you removed raw colours, lower their counts:\n${JSON.stringify(current, null, 2)}`);
  // The baseline itself can only shrink without approval: it must match its pin (src/server/exemption-pins.ts).
  assert.equal(pinProblem("rawColourBaseline", baselineEntries(baseline), baselineTotal(baseline)), null);
});

test("§9 raw colours, mutation: a new violation fails, and so does growing the baseline to hide it", () => {
  const frozen = baseline as Record<string, number>;
  // A new violation in a first-party file (also under a directory named vendor) is caught by the scan…
  const file = "src/components/v3/vendor/synthetic.tsx";
  const hits = sourceColours(file, 'export const X = () => <svg><path fill="#14325C" /></svg>;');
  assert.deepEqual(hits, ["#14325C"]);
  const withViolation = { ...frozen, [file]: hits.length };
  assert.deepEqual(grownOver(withViolation, frozen), [`${file}: 1 (baseline 0)`], "a new file with a raw colour");
  const busiest = Object.keys(frozen)[0];
  assert.deepEqual(grownOver({ ...frozen, [busiest]: frozen[busiest] + 1 }, frozen), [`${busiest}: ${frozen[busiest] + 1} (baseline ${frozen[busiest]})`], "one more in a listed file");
  // …and adding it to the baseline in the same change fails the pin (growth, or a swap at the same size).
  const grown = { ...frozen, [file]: 1 };
  assert.match(pinProblem("rawColourBaseline", baselineEntries(grown), baselineTotal(grown)) ?? "", /grew .*needs approval/);
  const swapped = { ...frozen, [busiest]: frozen[busiest] - 1, [file]: 1 };
  assert.match(pinProblem("rawColourBaseline", baselineEntries(swapped), baselineTotal(swapped)) ?? "", /grew|swapped/);
  const bumped = { ...frozen, [busiest]: frozen[busiest] + 1 };
  assert.match(pinProblem("rawColourBaseline", baselineEntries(bumped), baselineTotal(bumped)) ?? "", /grew .*needs approval/);
  // A fix only asks for the pin to be lowered.
  const fixed = { ...frozen, [busiest]: frozen[busiest] - 1 };
  assert.match(pinProblem("rawColourBaseline", baselineEntries(fixed), baselineTotal(fixed)) ?? "", /shrank .*no approval needed/);
  assert.equal(EXEMPTION_PINS.rawColourBaseline.total, baselineTotal(frozen));
});

test("§9 raw colours: only explicit third-party paths are skipped; first-party vendor code is scanned", () => {
  const { sources } = scannedFiles();
  assert.ok(sources.some(file => file.startsWith("src/components/v3/vendor/")), "src/components/v3/vendor is first-party and scanned");
  assert.ok(sources.every(file => !THIRD_PARTY.some(prefix => file.startsWith(prefix))));
  assert.deepEqual([...THIRD_PARTY], ["public/brand/v2/fonts/"]);
});

test("§9 raw colours: the new component and gallery files are clean, and the scanner catches each form", () => {
  for (const file of ["public/brand/v3/components.css", "public/brand/v3/components-gallery.css"]) assert.deepEqual(cssColours(file, readFileSync(file, "utf8")), [], file);
  for (const file of walk("src/components/v3/kit").filter(file => !file.includes(".test."))) assert.deepEqual(sourceColours(file, readFileSync(file, "utf8")), [], file);
  assert.deepEqual(sourceColours("src/app/m/settings/components/page.tsx", readFileSync("src/app/m/settings/components/page.tsx", "utf8")), []);
  assert.deepEqual(colourHits("color:#fff; background:#14325C; border-color:#ABCDEF80; fill:white; x:rgb(0 0 0 / .4); y:hsla(1,2%,3%,.5); z:#abcd"),
    ["#fff", "#14325C", "#ABCDEF80", "#abcd", "rgb(", "hsla(", "white"]);
  for (const clean of ["white-space: nowrap", "whitespace", "var(--c-surface)", "url(#mask)", "&#123;", "%23fff", "#main-nav", "#12345", "a#fff", "--white"]) assert.deepEqual(colourHits(clean), [], clean);
  assert.deepEqual(cssColours("public/brand/v3/theme.css", ":root{--c-x:#fff;outline:2px solid #fff}"), ["#fff"], "token files: only custom properties are exempt");
  assert.deepEqual(cssColours("public/brand/v3/x.css", ":root{--c-x:#fff}"), ["#fff"], "custom properties elsewhere still count");
  assert.deepEqual(sourceColours("x.tsx", 'const a = <a href="#fab" style={{ color: "#fab" }} fill={`#${"x"}`} />; import "#fff";'), ["#fab"]);
});
