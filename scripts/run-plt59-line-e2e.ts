// Explicit local-only entry point; never included in the default browser batch.
import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { cloneTestDatabase } from "../src/server/test-database-clone";
import { assertLocalHarness, TEST_CHANNEL, TEST_SECRET_REF, TEST_ORIGIN } from "../e2e/plt59-local-only.mjs";

async function main() {
  assertLocalHarness();
  if (process.env.PLT59_BASE_URL && process.env.PLT59_BASE_URL !== TEST_ORIGIN) {
    throw new Error("PLT59 requires its dedicated loopback origin");
  }
  const args = process.argv.slice(2);
  if (args.length && !(args.length === 2 && args[0] === "--grep")) {
    throw new Error("Only --grep <test-name> is supported by the private runner");
  }
  // Next dev loads .env files after preload; do not let an ambient environment
  // file silently supply real provider URLs or credentials.
  if ([".env", ".env.local", ".env.development", ".env.development.local"].some(path => existsSync(path))) {
    throw new Error("PLT59 requires a clean worktree without ambient Next environment files");
  }
  const localProcess = Object.fromEntries(
    ["PATH", "HOME", "TMPDIR", "TMP", "TEMP", "LANG", "LC_ALL", "TERM", "PLAYWRIGHT_BROWSERS_PATH"]
      .filter(key => process.env[key] !== undefined).map(key => [key, process.env[key]!]),
  );
  // Use loopback TLS so WebKit evaluates the app's real Secure cookies rather
  // than depending on engine-specific exceptions for plain HTTP localhost.
  // No trust store modification, mkcert download, or persistent certificate.
  const tls = mkdtempSync(join(tmpdir(), "plt59-local-tls-"));
  try {
    const key = join(tls, "key.pem"), cert = join(tls, "cert.pem");
    const certificate = spawnSync("/usr/bin/openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes",
      "-days", "1", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1",
      "-keyout", key, "-out", cert], { stdio: "ignore" });
    if (certificate.status !== 0) throw new Error("Could not create ephemeral local TLS material");
    const clone = await cloneTestDatabase();
    try {
      const result = spawnSync(process.execPath, [resolve("node_modules/@playwright/test/cli.js"), "test",
        "--config", "e2e/plt59-line-join-private-playwright.config.ts", ...args], {
        stdio: "inherit",
        env: {
          ...localProcess, DATABASE_URL: clone.url, PLT59_PRIVATE_E2E: "1",
          PLT59_TLS_KEY: key, PLT59_TLS_CERT: cert,
          NODE_ENV: "development", CONDOLA_ENV: "local", CONDOLA_RLS_DISPOSABLE: "YES", DEMO_MODE: "true",
          LINE_CHANNEL_SECRETS: JSON.stringify({ [TEST_SECRET_REF]: {
            secret: randomBytes(32).toString("hex"), identityPepper: randomBytes(32).toString("hex"), destination: TEST_CHANNEL,
          } }),
          ID_DOC_ENCRYPTION_KEY: randomBytes(32).toString("hex"),
          LINE_PLATFORM_ENABLED: "true", LINE_LOGIN_ENABLED: "false",
          SUPABASE_URL: "", SUPABASE_ANON_KEY: "", SUPABASE_SERVICE_ROLE_KEY: "",
          NEXT_TELEMETRY_DISABLED: "1", WRANGLER_SEND_METRICS: "false",
        },
      });
      process.exitCode = result.status ?? 1;
    } finally { await clone.cleanup(); }
  } finally { rmSync(tls, { recursive: true, force: true }); }
}

main().catch(() => { console.error("PLT59 private local runner failed (details withheld)"); process.exitCode = 1; });
