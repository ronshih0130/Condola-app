import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import test from "node:test";
import { brandRoot } from "../lib/brand-root";
import budget from "../../config/perf-budget.json";

// components-basic-spec §9 效能: a per-page performance ceiling, ADOPTED-DEFAULT with its switch OFF
// (config/perf-budget.json "enforce": false). Measured: the brand stylesheets a Brand 3.0 page loads, i.e. the
// shared v2 + v3 stack (brandRoot) plus every /brand/v3/*.css the page links itself, with @import inlined, raw and
// gzip. While OFF the test reports each page over the budget and passes; only an approved flip to true enforces it.
// Next's own bundles (globals.css, client JS) are not measured here: they need a production build.
const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap(entry =>
  entry.isDirectory() ? walk(join(dir, entry.name)) : [join(dir, entry.name)]);
const inline = (href: string) => readFileSync(`public${href}`, "utf8")
  .replace(/@import url\("\.\/([a-z0-9-]+\.css)"\);/g, (_, name: string) => readFileSync(`public/brand/v3/${name}`, "utf8"));

export function pageCss(): { page: string; raw: number; gzip: number }[] {
  const shared = brandRoot({ v2: true, v3: true }).stylesheets;
  return walk("src/app").filter(file => file.endsWith("/page.tsx")).flatMap(page => {
    const own = [...new Set([...readFileSync(page, "utf8").matchAll(/"(\/brand\/v3\/[a-z0-9-]+\.css)"/g)].map(match => match[1]))];
    if (!own.length) return [];
    const css = [...new Set([...shared, ...own])].map(inline).join("\n");
    return [{ page, raw: Buffer.byteLength(css), gzip: gzipSync(css).length }];
  }).sort((a, b) => b.gzip - a.gzip);
}

test("§9 perf budget (ADOPTED-DEFAULT, OFF): brand CSS per Brand 3.0 page is measured and reported", t => {
  assert.equal(budget.status, "ADOPTED-DEFAULT");
  assert.equal(typeof budget.enforce, "boolean");
  const pages = pageCss();
  assert.ok(pages.length >= 20, "every page that links its own v3 stylesheet is measured");
  assert.ok(pages.some(row => row.page === "src/app/m/settings/components/page.tsx"), "the components gallery is measured");
  const over = pages.filter(row => row.gzip > budget.budgets.brandCssGzipBytesPerPage || row.raw > budget.budgets.brandCssRawBytesPerPage);
  t.diagnostic(`perf budget ${budget.enforce ? "ENFORCED" : "OFF (report only)"}: largest ${pages[0].page} ${pages[0].raw} B raw / ${pages[0].gzip} B gzip; ${over.length} over budget`);
  for (const row of over) t.diagnostic(`over budget: ${row.page} ${row.raw} B raw / ${row.gzip} B gzip`);
  if (budget.enforce) assert.deepEqual(over.map(row => row.page), []);
});
