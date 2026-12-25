import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";

type Row = { v2: unknown; v3: unknown; v4: unknown };
type Reader = (org: string | null | undefined, env?: Record<string, string | undefined>) => Promise<boolean>;

/** One page render: the real brand modules over a counted database, with React's per-render memory. */
function render(answer: () => Row | undefined) {
  const queries: { sql: string; params: unknown[] }[] = [], loaded = new Map<string, Record<string, unknown>>();
  const cache = (fn: (key: string) => unknown) => {
    const seen = new Map<string, unknown>();
    return (key: string) => { if (!seen.has(key)) seen.set(key, fn(key)); return seen.get(key); };
  };
  const load = (name: string): Record<string, unknown> => {
    if (name === "react") return { cache };
    if (name === "next/headers") return { headers: async () => new Map() };
    if (name === "./db") return { query: async (sql: string, params: unknown[]) => { queries.push({ sql, params }); const row = answer(); return { rows: row ? [row] : [] }; } };
    if (name.endsWith("tokens.json")) return {};
    assert.match(name, /^\.\/brand-(v2|v3|v4|switches)$/);
    if (!loaded.has(name)) {
      const js = ts.transpileModule(readFileSync(`src/server/${name.slice(2)}.ts`, "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText;
      const exports = {}; loaded.set(name, exports);
      new Function("require", "exports", js)(load, exports);
    }
    return loaded.get(name)!;
  };
  const org = "org-a";
  return { queries, all: async () => [
    await (load("./brand-v2").brandV2EnabledForOrg as Reader)(org, {}),
    await (load("./brand-v3").brandV3EnabledForOrg as Reader)(org, {}),
    await (load("./brand-v4").brandV4EnabledForOrg as Reader)(org),
  ] };
}

test("the 2.0, 3.0 and 4.0 switches cost one database read per page, however often they are asked", async () => {
  for (const v2 of [true, false]) for (const v3 of [true, "true", null]) for (const v4 of [true, 1, null]) {
    const page = render(() => ({ v2, v3, v4 }));
    const expected = [v2 === true, v2 === true && v3 === true, v2 === true && v3 === true && v4 === true];
    assert.deepEqual(await page.all(), expected);
    assert.deepEqual(await page.all(), expected);
    assert.equal(page.queries.length, 1);
    assert.deepEqual(page.queries[0].params, ["org-a"]);
    assert.match(page.queries[0].sql, /^SELECT feature_flags -> 'brand_v2' AS v2, feature_flags -> 'brand_v3' AS v3, feature_flags -> 'brand_v4' AS v4, feature_flags -> 'paper_contract_v3' AS paper FROM public\.organizations WHERE id = \$1$/);
  }
});

test("a missing organization or a failed read is off for all three", async () => {
  assert.deepEqual(await render(() => undefined).all(), [false, false, false]);
  assert.deepEqual(await render(() => { throw new Error("db down"); }).all(), [false, false, false]);
});
