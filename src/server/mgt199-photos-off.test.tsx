// MGT-199-AC1b: with photos off, /t/id is the no-access page. No database.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const here = createRequire(import.meta.url), src = new URL("../", import.meta.url);
async function open(status: "missing" | "returned" | "pending_review" | "checked", collected: boolean) {
  const calls: string[] = [], ready = status === "pending_review" || status === "checked";
  const mocks: Record<string, unknown> = {
    "next/navigation": { redirect: (to: string) => { throw Object.assign(Error("redirect"), { to }); } },
    "@/server/consent-gate": { requireCurrentConsent: async () => { calls.push("consent"); } },
    "@/components/idv-flow": { IdvFlow: "flow" }, "@/components/ui": { ErrorBanner: () => null },
    "@/lib/tenant-lease": { selectedLease: async () => ({ session: { userId: "user", orgId: "org", locale: "zh-TW" }, lease: { lease_id: "lease" } }) },
    "@/server/demo": { demoModeEnabled: () => false },
    "@/server/id-crypto": { createIdNoticeAcceptance: async () => { calls.push("notice"); return {}; } },
    "@/server/id-sign-gate": { identityCollectedFor: async () => collected },
    "@/server/id-docs": { loadLeaseIdCheck: async () => ({ status, ready, documentId: status === "missing" ? null : "document", firmName: "" }),
      loadFirmNoticeContact: async () => ({ name: "", contact: "" }), issuePhotoUrls: async () => { calls.push("photos"); return { shots: [] }; } },
  };
  const { outputText } = ts.transpileModule(readFileSync(new URL("app/t/id/page.tsx", src), "utf8"),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true } });
  const exports: { default?: (p: unknown) => Promise<unknown> } = {};
  new Function("require", "exports", outputText)((name: string) => mocks[name] ?? here(name.startsWith("@/") ? fileURLToPath(new URL(name.slice(2), src)) : name), exports);
  try { await exports.default!({ searchParams: Promise.resolve({}) }); return { to: null, calls }; }
  catch (error) { if (!(error as { to?: string }).to) throw error; return { to: (error as { to: string }).to, calls }; }
}

test("MGT-199-AC1b photos off: nothing to upload is no access; photos already sent stay readable", async () => {
  for (const status of ["missing", "returned"] as const) {
    assert.deepEqual(await open(status, false), { to: "/t/notifications?denied=1", calls: ["consent"] });
    assert.deepEqual(await open(status, true), { to: null, calls: ["consent", "notice"] });
  }
  for (const status of ["pending_review", "checked"] as const) for (const collected of [true, false])
    assert.deepEqual(await open(status, collected), { to: null, calls: ["consent", "photos", "notice"] });
});
