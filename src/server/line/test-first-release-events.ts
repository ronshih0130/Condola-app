import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import ts from "typescript";

/** Test-only module copies. Never mutate the production policy or require cache. */
export function load<T>(file: string, mocks: Record<string, unknown> = {}): T {
  const filename = `src/server/${file}.ts`;
  const requireFile = createRequire(`${process.cwd()}/${filename}`);
  const exports = {};
  const code = ts.transpileModule(readFileSync(filename, "utf8"), {
    fileName: filename, compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  new Function("require", "exports", code)((name: string) => mocks[name] ?? requireFile(name), exports);
  return exports as T;
}
