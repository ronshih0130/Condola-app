import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { coldStart } from "../../../cold-start.mjs";
import { staleForms } from "../../../stale-form.mjs";
import { disposalMode, runEsignDisposal } from "./disposal-cron";

test("privacy E cron defaults to preview even when OFF and requires a secret", async () => {
  assert.equal(disposalMode(undefined), "off");
  assert.equal(disposalMode("invalid"), "off");
  const calls: boolean[] = [];
  const run = async (dryRun: boolean) => {
    calls.push(dryRun);
    return { eligible: 2, blocked: 1, disposed: 0 };
  };
  assert.equal((await runEsignDisposal(null, "", "execute", run)).status, 404);
  assert.equal((await runEsignDisposal("wrong", "synthetic", "execute", run)).status, 404);
  for (const mode of [undefined, "off", "preview", "execute"]) {
    const result = await runEsignDisposal("synthetic", "synthetic", mode, run);
    assert.equal(result.status, 200);
    assert.deepEqual(await result.json(), { mode: disposalMode(mode), eligible: 2, blocked: 1, disposed: 0 });
  }
  assert.deepEqual(calls, [true, true, true, false]);
});

test("privacy E cron sanitizes errors", async () => {
  const response = await runEsignDisposal("synthetic", "synthetic", "preview", async () => {
    throw new Error("synthetic private payload");
  });
  assert.equal(response.status, 500);
  assert.deepEqual(await response.json(), { error: "esign_disposal_failed" });
});

test("privacy E daily Worker invokes the independent retention job", async () => {
  const source = readFileSync("custom-worker.mjs", "utf8")
    .replace(/^import .*;$/gm, "")
    .replace("export default worker;", "return worker;");
  const paths: string[] = [];
  const handler = { fetch: async (request: Request) => {
    paths.push(new URL(request.url).search);
    return Response.json({ disabled: true, eligible: 0, blocked: 0, disposed: 0 });
  } };
  const globals = globalThis as typeof globalThis & { __CONDOLA_FONTS?: unknown };
  const originalFonts = globals.__CONDOLA_FONTS;
  const worker = new Function("handler", "cjkFont", "latinFont", "coldStart", "staleForms", source)(handler, null, null, coldStart, staleForms);
  globals.__CONDOLA_FONTS = originalFonts;
  const pending: Promise<unknown>[] = [];
  const ctx = { waitUntil: (work: Promise<unknown>) => pending.push(work) };
  await worker.scheduled({ cron: "0 19 * * *" }, {}, ctx);
  assert.equal(paths.length, 0);
  await worker.scheduled({ cron: "0 19 * * *" }, { CRON_SECRET: "synthetic" }, ctx);
  await Promise.all(pending);
  assert.ok(paths.includes("?task=esign-disposal"));
});
