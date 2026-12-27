import { defineConfig, devices } from "@playwright/test";
import { E2E_JOIN_SECRET } from "./e2e/join-secret";

// Team invitations are on for the demo company only, for the tests and for their server. Without it three tests of them are skipped.
process.env.TEAM_INVITES_ORG_ALLOWLIST ||= "10000000-0000-4000-8000-000000000001";

export default defineConfig({
  testDir: "./e2e",
  testIgnore: "**/plt59-line-join-webkit.spec.ts",
  fullyParallel: false,
  workers: 1,
  timeout: 180_000,
  expect: { timeout: 20_000 },
  use: {
    baseURL: "http://127.0.0.1:43123",
    trace: "retain-on-failure",
    // Required for ci-shadow / headless-only runners: avoids CVDisplayLink and GUI-session dependency.
    headless: true,
  },
  webServer: [
    {
      command: "node e2e/photo-bucket.mjs",
      url: "http://127.0.0.1:4599/health",
      reuseExistingServer: false,
      timeout: 30_000,
      env: {
        ...process.env,
        DATABASE_URL: process.env.DATABASE_URL || "postgres://condola:condola@127.0.0.1:5432/condola",
      },
    },
    {
      command: "npm run dev:e2e",
      url: "http://127.0.0.1:43123",
      reuseExistingServer: false,
      timeout: 180_000,
      env: {
        ...process.env,
        DATABASE_URL: process.env.DATABASE_URL || "postgres://condola:condola@127.0.0.1:5432/condola",
        DEMO_MODE: process.env.DEMO_MODE || "true",
        ESIGN_EMAIL_SECRET: process.env.ESIGN_EMAIL_SECRET || E2E_JOIN_SECRET,
        // The server's own LINE switch. In the database LINE stays off until a test turns it on for its company.
        LINE_PLATFORM_ENABLED: "true",
        ID_DOC_ENCRYPTION_KEY: process.env.ID_DOC_ENCRYPTION_KEY || "11".repeat(32),
        SUPABASE_URL: "http://127.0.0.1:4599",
        SUPABASE_ANON_KEY: "e2e-anon-key",
        SUPABASE_SERVICE_ROLE_KEY: "e2e-photo-key",
      },
    },
  ],
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"], headless: true } }],
});
