import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";
import * as liff from "./liff-url";

/** The answer that the sign-in page's button and the line on 「忘記密碼」 share. */
async function ask(enabled: () => Promise<boolean>, admission: () => Promise<unknown>) {
  const code = ts.transpileModule(readFileSync("src/server/line/login-url.ts", "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const exports: { loginLineUrl?: () => Promise<string | null> } = {};
  const parts: Record<string, unknown> = { "./card-gate": { lineCardEnabled: enabled }, "./entry": { unifiedEntryAdmission: admission }, "./liff-url": liff };
  new Function("require", "exports", code)((name: string) => parts[name] ?? {}, exports);
  return exports.loginLineUrl!();
}
const on = async () => true, channel = (liff_id: unknown) => async () => ({ channel: { liff_id } });
const unread = async () => { throw new Error("unavailable"); };

test("PLT-81-AC11 LINE sign-in is offered only with everything it needs, and not when that can't be read", async () => {
  assert.equal(await ask(on, channel("1234567890-Synthetic")), "https://liff.line.me/1234567890-Synthetic");
  assert.equal(await ask(async () => false, async () => assert.fail("off reads no channel")), null);
  assert.equal(await ask(unread, channel("1234567890-Synthetic")), null);
  assert.equal(await ask(on, unread), null);
  for (const admission of [async () => null, async () => ({}), channel(null), channel("not a channel")]) assert.equal(await ask(on, admission), null);
});
