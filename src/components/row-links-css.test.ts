import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import test from "node:test";
import postcss, { type Node } from "postcss";
import ts from "typescript";

// MGT-05: Safari can position a stretched link against an ancestor outside the table.
// Index JSX, since a selector like .open::after need not mention the table at all.
const rowTags = new Set(["tr"]);
const parts = new Set(["table", "thead", "tbody", "tfoot", "tr", "th", "td"]);
function tableClasses(sources: Iterable<string>) {
  const rows = new Set<string>(), inside = new Set<string>();
  for (const source of sources) {
    if (!/<(?:table|thead|tbody|tfoot|tr|td|th)\b/.test(source)) continue;
    function visit(node: ts.Node, inTable = false) {
      if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node)) {
        const tag = ts.isJsxElement(node) ? node.openingElement : node;
        const name = tag.tagName.getText();
        inTable ||= parts.has(name);
        if (inTable) for (const attr of tag.attributes.properties) {
          if (!ts.isJsxAttribute(attr) || attr.name.getText() !== "className" || !attr.initializer) continue;
          // Include both branches of conditionals and static portions of templates.
          function collect(child: ts.Node) {
            const literal = ts.isStringLiteralLike(child) || ts.isTemplateLiteralToken(child)
              ? child.text : ts.isPropertyAccessExpression(child) ? child.name.text : "";
            if (literal) {
              for (const word of literal.split(/\s+/).filter(Boolean)) {
                inside.add(word);
                if (name === "tr") rows.add(word);
              }
            }
            ts.forEachChild(child, collect);
          }
          collect(attr.initializer);
        }
      }
      ts.forEachChild(node, child => visit(child, inTable));
    }
    visit(ts.createSourceFile("view.tsx", source, ts.ScriptTarget.Latest, true));
  }
  return { rows, inside };
}

// Resolve nesting across @media / @container, including declarations directly in them.
function selectors(node: Node): string[] {
  if (!node.parent) return [""];
  const parents = selectors(node.parent);
  if (!(node instanceof postcss.Rule)) return parents;
  return parents.flatMap(parent => node.selectors.flatMap(child =>
    expand(child.includes("&") ? child.replaceAll("&", parent) : (parent + " " + child).trim())));
}

function expand(selector: string): string[] {
  const group = /:(?:is|where)\(([^()]*)\)/.exec(selector);
  if (!group) return [selector];
  return postcss.list.comma(group[1]).flatMap(part => expand(selector.replace(group[0], part)));
}

function matches(part: string, tags: Set<string>, names: Set<string>) {
  return tags.has(part.match(/^[\w-]+/)?.[0].toLowerCase() ?? "") ||
    [...part.matchAll(/\.([\w-]+)/g)].some(([, name]) => names.has(name));
}

function violations(files: [string, string][], classes: ReturnType<typeof tableClasses>) {
  const rules = new Map<string, Map<string, string>>();
  const errors = new Set<string>();
  for (const [file, css] of files) {
    postcss.parse(css, { from: file }).walkDecls(decl => {
      const prop = decl.prop.toLowerCase(), value = decl.value.toLowerCase();
      if (!/^(position|inset.*|top|right|bottom|left|width|height|inline-size|block-size)$/.test(prop)) return;
      for (const selector of selectors(decl)) {
        const at = file + ":" + decl.source?.start?.line + " " + selector;
        const chain = selector.replace(/\[class~?=["']?([\w-]+)["']?\]/g, ".$1")
          .replace(/:(?:not|has)\([^()]*\)|\[[^\]]*\]/g, "").split(/[\s>+~]+/);
        const target = chain.at(-1)!;
        if (prop === "position" && value === "relative" && !/::|:(before|after)\b/.test(target)
          && matches(target, rowTags, classes.rows)) errors.add(at + " positions a row");
        if (!chain.some(part => matches(part, parts, classes.inside))) continue;

        // Rules for the same selector can be split across files or breakpoints.
        const props = rules.get(selector) ?? new Map<string, string>();
        rules.set(selector, props);
        if (prop === "position" && value === "absolute") props.set("absolute", at);
        else if (/^0(?:[a-z]+|%)?(?:\s+0(?:[a-z]+|%)?){0,3}$/.test(value)) props.set(prop, "0");
        else if (value === "100%") props.set(prop, value);
      }
    });
  }
  for (const props of rules.values()) {
    if (!props.has("absolute")) continue;
    const zero = (key: string) => props.get(key) === "0";
    const full = (axis: "inline" | "block", size: string, start: string, end: string) =>
      props.get(size) === "100%" || props.get(axis + "-size") === "100%" ||
      zero(start) && zero(end) || zero("inset-" + axis) ||
      zero("inset-" + axis + "-start") && zero("inset-" + axis + "-end");
    if (zero("inset") ||
        full("inline", "width", "left", "right") && full("block", "height", "top", "bottom")) {
      errors.add(props.get("absolute") + " stretches over table content");
    }
  }
  return [...errors];
}

test("row guard recognizes JSX classes, nested selectors, split declarations and cell overlays", () => {
  const classes = tableClasses(['<table><tbody className="body"><tr className={active ? "item busy" : ""}><td className="cell"><a className="open"/></td></tr></tbody></table>']);
  for (const rule of [
    '[class~="busy"] { position:relative }',
    ".cell {position:relative} .cell > a::before { position:absolute; inset:0 0 0 0 }",
    ".other, .item:hover { position: relative !important }",
    ".body { @media (width > 1px) { & > .cell a::after { position:absolute;\n inset:0 } } }",
    ".open:before {position:absolute} .open:before {width:100%;height:100%}",
    "td {position:relative} td > a {position:absolute;left:0;right:0;top:0;bottom:0}",
    ":is(th,.cell)::after {position:absolute; inset-inline:0; inset-block:0}",
    "@container x (width > 0px) { table { & :where(tbody,tr) {position:relative} } }",
  ]) assert.ok(violations([["fixture.css", rule]], classes).length, rule);
  assert.deepEqual(violations([["fixture.css", "tr a {position:relative} .card a::after {position:absolute; inset:0} td .tip {position:absolute;bottom:100%}"]], classes), []);
});

test("MGT-05: no relative table rows or full-size absolute table overlays", () => {
  const files = ["src", "public"].flatMap(root =>
    readdirSync(root, { recursive: true, encoding: "utf8" }).map(path => root + "/" + path));
  const classes = tableClasses(files.filter(path => path.endsWith(".tsx") && !path.endsWith(".test.tsx")).map(path => readFileSync(path, "utf8")));
  const css = files.filter(path => path.endsWith(".css"));
  assert.ok(css.length);
  assert.deepEqual(violations(css.map(path => [path, readFileSync(path, "utf8")]), classes), []);
});

test("MGT-05 / MGT-166: cell-sized links and existing pointer, hover, focus and press feedback", () => {
  const globals = readFileSync("src/app/globals.css", "utf8");
  assert.match(globals, /tr\.click a\.hit\s*\{[^}]*display:\s*block/);
  assert.match(globals, /table\.t tr\.click\{cursor:pointer\}/);
  assert.match(globals, /tr\.click:hover td\{background:/);
  assert.match(globals, /a:focus-visible[^{]*\{[^}]*box-shadow:/);
  assert.match(globals, /\.btn\.pri:active\{background:/);
  for (const file of ["shell", "ops-list", "leases", "tenants"]) {
    const css = readFileSync("public/brand/v3/" + file + ".css", "utf8");
    assert.match(css, /-table (?:tbody tr|tr\[data-clickable\])\s*\{[^}]*cursor:pointer/);
    assert.match(css, /-table tbody tr:hover\s*\{[^}]*background:/);
    assert.match(css, /:is\(a,button[^)]*\):focus-visible\s*\{[^}]*outline:/);
    assert.match(css, /(?:\.btn|-row-link)\s*\{[^}]*(?:min-height:44px|display:block)/);
  }
});
