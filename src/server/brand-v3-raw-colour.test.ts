import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import postcss from "postcss";
import ts from "typescript";
import baseline from "./fixtures/raw-colour-baseline.json";

// components-basic-spec §1 / §9 (hub 07-brand/brand-3.0-1113, PROPOSED): no raw hex, rgb()/hsl() or `white` outside
// the token files. Scope: every stylesheet under public/brand and src/app, and every string in src/components and
// src/app (inline styles, SVG fills). Token files may declare colour custom properties; their other declarations
// count like any file's. Existing occurrences are frozen per file in fixtures/raw-colour-baseline.json, so nothing
// that ships today breaks and any NEW occurrence fails. The baseline is exact: a file that drops a colour lowers its
// count in the same change (there is no write switch). Email/PDF builders in src/server are out of scope: mail
// clients and PDF renderers cannot resolve CSS custom properties.
const TOKEN_FILES = new Set(["src/app/tokens.css", "public/brand/v2/theme.css", "public/brand/v3/theme.css", "public/brand/v3/data-tokens.css"]);
const SKIP = new Set(["node_modules", ".next", "fonts", "vendor", "third-party"]);
const HEX = /(?<![\w&#%])#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})(?![\w-])/g;
const FUNC = /(?<![\w-])(?:rgba?|hsla?)\(/g;
const WHITE = /(?<![\w-])white(?![\w-])/gi;
// Attributes whose value is an anchor or an id, never a colour.
const NOT_COLOUR_ATTRS = new Set(["href", "to", "id", "htmlFor", "src", "action", "formAction", "aria-controls", "aria-describedby", "aria-labelledby", "data-testid"]);

const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap(entry =>
  SKIP.has(entry.name) ? [] : entry.isDirectory() ? walk(join(dir, entry.name)) : [join(dir, entry.name)]);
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

export function rawColourCounts(): Record<string, number> {
  const counts: Record<string, number> = {};
  const css = [...walk("public/brand"), ...walk("src/app")].filter(file => file.endsWith(".css"));
  const sources = [...walk("src/components"), ...walk("src/app")].filter(file => /\.tsx?$/.test(file) && !/\.(test|spec)\.tsx?$/.test(file));
  for (const file of css) { const n = cssColours(file, readFileSync(file, "utf8")).length; if (n) counts[file] = n; }
  for (const file of sources) { const n = sourceColours(file, readFileSync(file, "utf8")).length; if (n) counts[file] = n; }
  return Object.fromEntries(Object.entries(counts).sort(([a], [b]) => a.localeCompare(b)));
}

test("§9 raw colours: no new hex, rgb()/hsl() or white outside the token files; existing ones are frozen per file", () => {
  const current = rawColourCounts();
  const grown = Object.entries(current).filter(([file, n]) => n > ((baseline as Record<string, number>)[file] ?? 0)).map(([file, n]) => `${file}: ${n} (baseline ${(baseline as Record<string, number>)[file] ?? 0})`);
  assert.deepEqual(grown, [], "New raw colour: use a token (var(--c-…)); a new colour token belongs in public/brand/v3/theme.css");
  assert.deepEqual(current, baseline, `The baseline is exact. If you removed raw colours, lower their counts:\n${JSON.stringify(current, null, 2)}`);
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
