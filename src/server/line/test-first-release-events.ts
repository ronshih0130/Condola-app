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

/** Exercise downstream OPR delivery with captured transports under hypothetical
 * admission. Only the private copies of the claim and final send checks see it.
 * The real policy, shared discovery and all other lanes stay unchanged. */
export function admittedOwnerReminderFixture() {
  const policy = {
    isFirstReleaseLineEvent: (kind: unknown, persona: unknown) => persona === "owner"
      && (kind === "owner_receipt_confirmation_requested" || kind === "owner_receipt_confirmation_reminder"),
  };
  const quota = load<typeof import("./quota")>("line/quota", { "./first-release-events": policy });
  const owner = load<typeof import("./owner-payment-reminder-pushes")>("line/owner-payment-reminder-pushes", {
    "./first-release-events": policy, "./quota": quota,
  });
  const runner = load<typeof import("./push-runner")>("line/push-runner", { "./owner-payment-reminder-pushes": owner });
  return { runOwnerPaymentReminderPushes: owner.runOwnerPaymentReminderPushes, runLinePushes: runner.runLinePushes };
}
