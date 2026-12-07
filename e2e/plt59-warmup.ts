// Playwright runs globalSetup after its private webServer is ready, before workers.
import { request } from "node:https";
import { setTimeout as delay } from "node:timers/promises";
import { getSystemErrorMap } from "node:util";
import { readFile, writeFile } from "node:fs/promises";
import { assertLocalHarness, localTestSecret, TEST_ORIGIN } from "./plt59-local-only.mjs";
import { readServerLog, serverLogReport } from "./plt59-diagnostics.mjs";

const routes = [
  ["GET", "/"], ["GET", "/accept/invalid-warmup"], ["GET", "/t/liff"], ["GET", "/liff"],
  ["POST", "/api/line/entry"], ["POST", "/api/line/flows"], ["POST", "/api/line/handoff/redeem"], ["POST", "/api/line/handoff/start"],
  ["GET", "/api/line/login/start"], ["GET", "/api/line/login/callback"],
  ["POST", "/api/line/session"], ["POST", "/api/line/invites/accept"],
  ["GET", "/api/line/links"], ["GET", "/api/line/switch"],
  ["POST", "/api/line/switch"], ["GET", "/consent/portal"],
  ["GET", "/t"], ["GET", "/login"], ["GET", "/api/auth/sign-out"],
] as const;

const systemCodes = new Set(Array.from(getSystemErrorMap().values(), ([code]) => code));

class WarmupError extends Error {}

function warmFailure(error: unknown, status?: number): WarmupError {
  // Never retain raw error messages, URLs, headers, or response data.
  const code = error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined;
  const reason = code && systemCodes.has(code) ? code
    : error instanceof Error && error.message === "Warm-up request timed out" ? "timed out"
    : error instanceof Error && error.message === "Warm-up response aborted" ? "response aborted"
    : error instanceof Error && error.name === "AbortError" ? "AbortError" : "Error";
  return new WarmupError(status === undefined ? reason : `${reason} (HTTP ${status})`);
}

function warm(method: string, path: string, ca: Buffer): Promise<number> {
  return new Promise((resolve, reject) => {
    let status: number | undefined;
    const fail = (error: unknown) => reject(warmFailure(error, status));
    // No browser, cookies, session, valid input, or redirects (including provider redirects).
    const req = request(new URL(path, TEST_ORIGIN), { method, ca, agent: false,
      headers: method === "POST" ? { "Content-Type": "application/json", "Content-Length": "0" } : {} }, response => {
      status = response.statusCode;
      response.resume();
      response.on("end", () => resolve(response.statusCode!));
      response.on("error", fail);
      response.on("aborted", () => fail(new Error("Warm-up response aborted")));
    });
    const timer = setTimeout(() => {
      fail(new Error("Warm-up request timed out"));
      req.destroy();
    }, 45_000);
    req.on("close", () => clearTimeout(timer));
    req.on("error", fail);
    req.end();
  });
}

export default async function globalSetup() {
  assertLocalHarness();
  localTestSecret();
  if (process.env.PLT59_PRIVATE_E2E !== "1" || !process.env.PLT59_TLS_CERT) throw new Error("Use the PLT59 private runner");
  const ca = await readFile(process.env.PLT59_TLS_CERT);
  const requests: { method: string; path: string; status: number }[] = [];
  const failures: { method: string; path: string; attempt: number; reason: string }[] = [];
  const saveReceipt = async () => {
    const receipt = { requests, failures, browserStartAfterLine: readServerLog().length };
    await writeFile("test-results/plt59-warmup.json", JSON.stringify(receipt, null, 2) + "\n", { mode: 0o600 });
    return receipt;
  };
  for (const [method, path] of routes) {
    const safePath = path === "/accept/invalid-warmup" ? "/accept/[redacted]" : path;
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        requests.push({ method, path: safePath, status: await warm(method, path, ca) });
        break;
      } catch (error) {
        // warm() rejects with a sanitized error; unexpected synchronous failures
        // are sanitized here too.
        const reason = (error instanceof WarmupError ? error : warmFailure(error)).message;
        failures.push({ method, path: safePath, attempt, reason });
        if (attempt === 2) {
          await saveReceipt();
          throw new Error(`PLT59 warm-up did not complete: ${method} ${safePath}: ${reason}`);
        }
        await delay(2_000);
      }
    }
  }
  const receipt = await saveReceipt();
  // Workers inherit only fixed paths, HTTP statuses and sanitized failure reasons.
  process.env.PLT59_WARMUP_RECEIPT = JSON.stringify(receipt);
  // An expected-failure test must never absorb a late Fast Refresh failure.
  // Global teardown is outside test.fail() and runs before the server stops.
  return () => {
    const { fullReloads } = serverLogReport(readServerLog(), receipt.browserStartAfterLine);
    if (fullReloads.length) throw new Error(`PLT59 dev reload after warm-up; see plt59-dev-server.log lines ${fullReloads.map(e => e.line).join(", ")}`);
  };
}
