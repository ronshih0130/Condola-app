import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

// Tenant (/t) and owner (/o) home greet with i_hello. Ron 2026-11-23 tone rule: keep 你, never 您
// (staging E2E 12/09 found 「… 您好」 beside the sidebar's 你好).
test("home greeting i_hello uses 你好, not 您好", () => {
  const zh = JSON.parse(readFileSync(new URL("./zh-TW.json", import.meta.url), "utf8")) as Record<string, string>;
  assert.equal(zh.i_hello, "{name} 你好");
  assert.doesNotMatch(zh.i_hello, /您/);
});
