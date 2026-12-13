// Shared fail-closed gate for the private runner, browser fake and Node preload.
export function assertLocalHarness(env = process.env) {
  let db;
  try { db = new URL(env.DATABASE_URL ?? ""); } catch { /* handled below */ }
  if (env.CONDOLA_ENV !== "local" || env.CONDOLA_RLS_DISPOSABLE !== "YES" ||
      env.DEMO_MODE !== "true" || env.NODE_ENV === "production" ||
      !db || !["postgres:", "postgresql:"].includes(db.protocol) ||
      !["127.0.0.1", "localhost", "[::1]"].includes(db.hostname) ||
      !db.port || db.pathname.length < 2 || db.pathname.slice(1).includes("/") || db.search || db.hash) {
    throw new Error("PLT59 requires an explicitly disposable local demo database");
  }
  return db;
}

export const TEST_ORIGIN = "https://localhost:43159";
export const TEST_CHANNEL = "plt59-local";
export const TEST_SECRET_REF = "PLT59_TEST_SECRET_REF";

export function localTestSecret() {
  assertLocalHarness();
  let entries;
  try { entries = JSON.parse(process.env.LINE_CHANNEL_SECRETS ?? "null"); } catch { /* fail closed */ }
  const entry = entries?.[TEST_SECRET_REF];
  if (!entry || Object.keys(entries).length !== 1 ||
      !/^[0-9a-f]{64}$/.test(entry.secret) || !/^[0-9a-f]{64}$/.test(entry.identityPepper) ||
      entry.destination !== TEST_CHANNEL) {
    throw new Error("PLT59 requires dedicated synthetic channel material from the private runner");
  }
  return entry.secret;
}
