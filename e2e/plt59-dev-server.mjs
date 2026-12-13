// Private webServer wrapper. Keep both streams local and redact before writing.
import { spawn } from "node:child_process";
import { closeSync, mkdirSync, openSync, writeSync } from "node:fs";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { assertLocalHarness, localTestSecret } from "./plt59-local-only.mjs";
import { safeDiagnostic } from "./plt59-diagnostics.mjs";

assertLocalHarness();
localTestSecret();
if (process.env.PLT59_PRIVATE_E2E !== "1") throw new Error("Use the PLT59 private runner");

// Sibling of Playwright's outputDir so its per-run cleanup cannot unlink it.
mkdirSync("test-results", { recursive: true, mode: 0o700 });
const fd = openSync(resolve("test-results/plt59-dev-server.log"), "w", 0o600);
const child = spawn(process.execPath, ["node_modules/next/dist/bin/next", "dev",
  "-p", "43159", "-H", "localhost", "--experimental-https",
  "--experimental-https-key", process.env.PLT59_TLS_KEY,
  "--experimental-https-cert", process.env.PLT59_TLS_CERT,
  // Next 15 overrides NODE_EXTRA_CA_CERTS in its fork from this rootCA option.
  "--experimental-https-ca", process.env.PLT59_TLS_CERT], {
  stdio: ["ignore", "pipe", "pipe"],
});
for (const [label, stream] of [["stdout", child.stdout], ["stderr", child.stderr]]) {
  createInterface({ input: stream }).on("line", line =>
    writeSync(fd, `[${label}] ${safeDiagnostic(line)}\n`));
}
child.on("error", error => {
  writeSync(fd, `[wrapper] ${safeDiagnostic(error.message)}\n`);
});
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => child.kill(signal));
child.on("close", code => { closeSync(fd); process.exitCode = code ?? 1; });
