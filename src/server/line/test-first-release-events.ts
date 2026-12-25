import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import ts from "typescript";
import * as policy from "./first-release-events";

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

/** The policy with LINE still sending the legacy repair kind `ticket_status`, for tests of the B-038 sender itself: claims,
 * quota, retries and fallback. The real policy never sends this kind by LINE; tests with the real sender check that. */
export const ticketStatusPolicy: typeof policy = { ...policy, SHARED_FIRST_RELEASE_LINE_EVENTS: policy.LINE_OR_EMAIL_EVENTS,
  isFirstReleaseLineEvent: (kind, persona, lane = "shared") => (kind === "ticket_status" && persona === "tenant" && lane === "shared")
    || policy.isFirstReleaseLineEvent(kind, persona, lane) };
/** The B-038 sender and its dispatcher under that policy. */
export function loadRepairPushes() {
  const events = { "./first-release-events": ticketStatusPolicy };
  return load<typeof import("./repair-push")>("line/repair-push", { ...events, "./quota": load("line/quota", events) });
}
