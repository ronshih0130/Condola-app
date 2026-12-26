// A 4.0 class that a page uses and no stylesheet knows is a page without its styles: nothing else fails when the lines of a page
// are left out of a commit.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";

const read = (dir: string, end: string) => readdirSync(dir).filter(file => file.endsWith(end) && !file.includes(".test.")).map(file => [file, readFileSync(`${dir}/${file}`, "utf8")] as const);
/** Names that only mark a place for a test or another rule. */
const MARKS = new Set(["b4-ln-sign", "b4-owner-reply", "b4-post", "b4-set-more"]);
const CLASS = /(?<![\w-])b4-[a-z0-9-]*[a-z0-9](?![\w-]|\$)/g;

test("every class of a 4.0 page has a style", () => {
  const known = new Set(read("public/brand/v4", ".css").flatMap(([, css]) => [...css.matchAll(/\.(b4-[a-z0-9-]+)/g)].map(match => match[1])));
  const missing: string[] = [], seen = new Set<string>();
  for (const [file, code] of read("src/components/v4", ".tsx")) for (const [, plain, computed] of code.matchAll(/className=(?:"([^"]*)"|\{([^\n]*?)\}[ >/])/g)) {
    const text = plain ?? [...computed.matchAll(/["'`]([^"'`]*)["'`]/g)].map(match => match[1]).join(" ");
    for (const [name] of text.matchAll(CLASS)) { seen.add(name); if (!known.has(name) && !MARKS.has(name)) missing.push(`${file}: ${name}`); }
  }
  assert.ok(seen.size > 100, "the search still finds the classes"); assert.deepEqual([...new Set(missing)], []);
});

test("a list that is only for the phone gets no `display` of its own: it would stand below the table until the page has measured itself", () => {
  const css = read("public/brand/v4", ".css").map(([, text]) => text).join("\n").replace(/\/\*[\s\S]*?\*\//g, "");
  const phone = new Set(read("src/components/v4", ".tsx").flatMap(([, code]) => [...code.matchAll(/className="([^"]*\bv3-narrow-only\b[^"]*)"/g)].flatMap(match => match[1].match(CLASS) ?? [])));
  assert.ok(phone.has("b4-exp-months"));
  for (const name of phone) assert.doesNotMatch(css, new RegExp(`\\.${name}\\s*\\{[^}]*(?<![\\w-])display:`), name);
});
