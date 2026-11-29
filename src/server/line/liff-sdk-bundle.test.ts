import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";

// Ron 2026-11-28 「Yes, add SDK」: the one-LIFF entry (PLT-34-AC4) loads LINE's official @line/liff from the
// same origin. The committed bundle is reviewed; rebuilding with scripts/build-liff-sdk.sh must reproduce it.
const BUNDLE = "public/line-liff-sdk.js";
const SHA256 = "b9643743603874659b9cfef853b6d935f4c1aafa39907a450f642dc995af17cb";

test("PLT-34-AC4 LIFF SDK bundle is the pinned, reviewed @line/liff@2.32.0 build", () => {
  const bytes = readFileSync(BUNDLE);
  assert.equal(createHash("sha256").update(bytes).digest("hex"), SHA256, "rebuild with scripts/build-liff-sdk.sh and review the diff");
  assert.match(bytes.subarray(0, 240).toString("utf8"), /^\/\* LINE LIFF SDK @line\/liff@2\.32\.0 \(sha512-fMNXNCkSjmH\+ZVvQmb9P8eoGcx8LH2uf76\+kwVdxvTt4TnWlF3UffKzeSdxvIjXvSVTYZIqHvfsROrEtqAcmUQ==\)/);
  const script = readFileSync("scripts/build-liff-sdk.sh", "utf8");
  assert.match(script, /LIFF_VERSION="2\.32\.0"/);
  assert.match(script, /npm ci --ignore-scripts/);
  // Inputs are pinned by the committed lockfile: exact @line/liff (reviewed integrity) and esbuild.
  const lock = JSON.parse(readFileSync("scripts/liff-sdk/package-lock.json", "utf8"));
  assert.equal(lock.packages["node_modules/@line/liff"].version, "2.32.0");
  assert.equal(lock.packages["node_modules/@line/liff"].integrity, "sha512-fMNXNCkSjmH+ZVvQmb9P8eoGcx8LH2uf76+kwVdxvTt4TnWlF3UffKzeSdxvIjXvSVTYZIqHvfsROrEtqAcmUQ==");
  assert.match(lock.packages["node_modules/esbuild"].version, /^\d+\.\d+\.\d+$/);
  const manifest = JSON.parse(readFileSync("scripts/liff-sdk/package.json", "utf8"));
  assert.equal(manifest.dependencies["@line/liff"], "2.32.0");
  assert.match(manifest.dependencies.esbuild, /^\d+\.\d+\.\d+$/);
});

test("PLT-34-AC4 LIFF SDK bundle exposes the default SDK object with init", async () => {
  const mod = await import(new URL("../../../" + BUNDLE, import.meta.url).href);
  assert.equal(typeof mod.default, "object");
  assert.equal(typeof mod.default.init, "function");
});
