import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";

type Row = { id: string; name: string };
/** The real page with its server reads replaced; React elements are only collected, never rendered. */
async function open(role: string, properties: Row[]) {
  const code = ts.transpileModule(readFileSync("src/app/m/units/new/page.tsx", "utf8"),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true } }).outputText;
  const element = (type: unknown, props: unknown) => ({ type, props });
  const modules: Record<string, unknown> = {
    "react/jsx-runtime": { jsx: element, jsxs: element, Fragment: "fragment" },
    "next/navigation": { redirect: (to: string) => { throw new Error(`redirect ${to}`); } },
    "@/server/consent-gate": { requireCurrentConsent: async () => {} },
    "@/i18n": { makeT: () => (key: string) => key },
    "@/components/space-form": { SpaceForm: "form" }, "@/components/ui": { ErrorBanner: "error", PageHeader: "header" },
    "@/server/actions": { actionCreateSpace: () => {} },
    "@/server/queries": { listProperties: async () => properties, listOwners: async () => [] },
    "@/server/session": { getSession: async () => ({ role, locale: "zh-TW" }) },
  };
  const page = { exports: {} as { default(p: unknown): Promise<{ props: { children: { type: unknown; props: { properties?: Row[] } }[] } }> } };
  new Function("require", "module", "exports", code)((id: string) => { assert.ok(id in modules, id); return modules[id]; }, page, page.exports);
  const tree = await page.exports.default({ searchParams: Promise.resolve({}) });
  return tree.props.children.find(child => child.type === "form")!.props.properties;
}

test("new unit without any property: administrators and managers go to 新增物件, which makes both", async () => {
  for (const role of ["admin", "manager"]) await assert.rejects(open(role, []), { message: "redirect /m/properties/new" });
});
test("new unit with a property, or a role 新增物件 doesn't admit: the form stays", async () => {
  const one = [{ id: "p1", name: "範例公寓" }];
  for (const role of ["admin", "manager"]) assert.deepEqual(await open(role, one), one);
  assert.deepEqual(await open("accountant", []), []);
});
