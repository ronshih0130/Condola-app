import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test, { type TestContext } from "node:test";
import { Client } from "pg";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { FlowError } from "./errors";
import { resolveIdentity } from "./identity";
import { ORG_ID, ORG2_ID, USERS } from "./ids";
import * as account from "./tenant-account";
import * as queries from "./queries";
import type { Session } from "./types";
import * as cookieNames from "../lib/cookie-names";

const leases = [ORG_ID, ORG2_ID].map((org_id, index) => ({
  org_id, lease_id: `lease-${index}`, firm_name: `firm-${index}`, property_name: "House", unit_label: "A",
}));
type Mode = "off" | "on" | "refused" | "unreadable" | "empty sessions" | "lease failure";

// TEN-18 / TEN-30 Q9. Run the page, identity selection, readers, tx and error mapper.
// Stub the wire and unrelated page dependencies so even an extra connection is observable.
async function render(t: TestContext, mode: Mode, view: "selected" | "picker" | "empty" = "selected") {
  const leaseId = view === "selected" ? leases[1].lease_id : null;
  const identity = await resolveIdentity({
    async query<T>(sql: string, args?: unknown[]) {
      if (sql.includes("FROM org_members")) return { rows: [] };
      const contacts = leases.map(({ org_id }) => ({ org_id, live_org_id: org_id, environment: "live", is_tenant: true }));
      if (sql.includes("FROM leases")) {
        assert.deepEqual(args, [leaseId, USERS.tenant]);
        return { rows: [contacts[1]] as T[] };
      }
      return { rows: contacts as T[] };
    },
  }, USERS.tenant, { path: "/t", leaseId, preferredOrg: ORG_ID, envCookie: null, portalCookie: null });
  assert.ok(identity);
  const session: Session = { ...identity, sessionId: "10000000-0000-4000-8000-000000000003", userId: USERS.tenant, leaseId, locale: "en", calendar: "gregorian", name: "", email: "" };
  const connect = t.mock.method(Client.prototype, "connect", async () => {});
  t.mock.method(Client.prototype, "end", async () => {});
  const log = t.mock.method(console, "error", () => {});
  const calls: { sql: string; args: unknown[] }[] = [];
  t.mock.method(Client.prototype, "query", async (sql: string, args: unknown[] = []) => {
    calls.push({ sql, args });
    if (sql.includes("tenant_lease_picker")) {
      if (mode === "lease failure") throw new Error("lease failure");
      return { rows: view === "empty" ? [] : leases };
    }
    if (sql.includes("b020_my_sessions")) {
      if (mode === "refused" || mode === "off") throw Object.assign(new Error("denied"), { code: "42501" });
      return { rows: [{ allowed: mode !== "empty sessions" }] };
    }
    if (sql.includes("tenant_account_settings")) {
      if (mode === "unreadable") throw Object.assign(new Error("read failed"), { code: "57014" });
      return { rows: [{ enabled: mode !== "off" }] };
    }
    return { rows: [] };
  });
  const mocks: Record<string, unknown> = {
    "next/headers": { cookies: async () => ({ get: () => undefined }) },
    "next/link": { default: "a" },
    "@/components/link": { default: "a" },
    "@/lib/cookie-names": cookieNames,
    "@/server/session": { getSession: async () => session },
    "@/server/consent-gate": { requireCurrentConsent: async () => {} },
    "@/server/brand-v3": { brandV3EnabledForOrg: async () => true },
    "@/server/brand-v2": { brandV2EnabledForOrg: async () => true },
    "@/server/tenant-account": account,
    "@/lib/lease-open": { openLeaseCompany: () => {} },
    "@/server/ended-lease-bills": { tenantEndedLeaseBills: async () => ({ state: "ready", bills: [], hasEnded: false }) },
    "@/server/queries": queries,
    "@/server/sandbox-data": { displaySampleName: String },
    "@/server/esign/signer-ui": { leasesToSign3: async () => [] },
    "@/i18n": { makeT: () => (key: string) => key },
    "@/i18n/tenant-account": { tenantAccountCopy: () => ({ homeLink: "Account" }) },
    "@/server/brand-v4": { pageBrandV4: async () => false }, "@/components/v4/tenant-lease": {}, // 4.0 has its own test
    "@/components/v3/tenant/home-route": { TenantHomeV3Route: ({ company }: { company: string }) => company },
  };
  const code = ts.transpileModule(readFileSync("src/app/t/page.tsx", "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React },
  }).outputText;
  const page = {} as { default: () => Promise<React.ReactElement> };
  new Function("require", "exports", "React", code)((name: string) => mocks[name] ?? {}, page, React);
  const html = renderToStaticMarkup(await page.default());
  const argsFor = (part: string) => calls.filter(c => c.sql.includes(part)).map(c => c.args);
  const org = leaseId ? ORG2_ID : ORG_ID;
  assert.equal(connect.mock.callCount(), 1);
  assert.deepEqual(argsFor("app.active_org_id"), [[org, "live"]]);
  assert.deepEqual(argsFor("tenant_lease_picker"), [[]]);
  assert.deepEqual(argsFor("tenant_account_settings"), [[org]]);
  assert.deepEqual(argsFor("b020_my_sessions"), mode === "off" || mode === "unreadable" ? [] : [[org]]);
  assert.equal(html.includes("tenant-account-entry"), mode === "on");
  assert.match(html, view === "picker" ? /lease-picker/ : view === "empty" ? /i_empty/ : /firm-1/);
  const fault = mode === "refused" || mode === "unreadable";
  assert.equal(log.mock.callCount(), fault ? 1 : 0);
  if (mode === "off" && view === "selected") {
    // Compare against the pinned shared reader, including its SQL and parameters.
    // The only added statement is the boolean lookup, in the same transaction.
    const home = calls.splice(0);
    await queries.tenantLeases(session);
    assert.equal(home[0].sql, "BEGIN READ ONLY");
    assert.equal(home.at(-1)?.sql, "COMMIT");
    assert.match(home.at(-2)!.sql, /tenant_account_settings/);
    assert.deepEqual(home.slice(1, -2), calls.slice(1, -1));
  }
  if (fault) {
    const [message, fields] = log.mock.calls[0].arguments;
    assert.equal(message, "database failed");
    assert.equal(fields.code, mode === "refused" ? "42501" : "57014");
    assert.equal(calls.at(-1)?.sql, "ROLLBACK");
  }
}

for (const mode of ["off", "on", "refused", "unreadable", "empty sessions"] as const) {
  test(`TEN-30 /t selected lease overrides preferred org, account ${mode}`, t => render(t, mode));
}
for (const view of ["picker", "empty"] as const) {
  for (const mode of ["off", "on"] as const)
    test(`TEN-30 /t ${view} uses only the session org, account ${mode}`, t => render(t, mode, view));
}
test("TEN-30 mandatory lease failure still propagates", async t => {
  await assert.rejects(render(t, "lease failure"), FlowError);
});
