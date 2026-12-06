import assert from "node:assert/strict";
import test from "node:test";
import { resolveIdentity, type IdentityResolveCtx } from "./identity";

// DR-1 AC1–AC6; docs/dual-role-tenant-persona.md (Ron Q9=C).
const org = "11111111-1111-4111-8111-111111111111";
const ctx: IdentityResolveCtx = { preferredOrg: null, envCookie: null, path: "/t", portalCookie: null, leaseId: null };
const member = { org_id: org, role: "manager", live_enabled: true, has_live_data: false };
const enabled = { enabled: true, allowed_org_ids: [org], expires_at: "2099-12-31T18:00:00-08:00" };
function database(value: unknown = enabled, contact = true) {
  const calls: string[] = [];
  return { calls, async query<T extends Record<string, unknown>>(sql: string): Promise<{ rows: T[] }> {
    calls.push(sql);
    const rows = sql.includes("FROM org_members m") && !sql.includes("FROM contacts c") ? [member]
      : sql.includes("dual_role_tenant_persona") ? [{ value, feature_flags: { dual_role_tenant_persona: true } }]
      : sql.includes("FROM contacts c") ? (contact ? [{ id: "contact", is_owner: false }] : []) : [];
    return { rows: rows as unknown as T[] };
  } };
}
test("DR-1 AC2 dual-role /t resolves tenant in the selected staff org", async () => {
  const result = await resolveIdentity(database(), "user", ctx);
  assert.equal(result?.kind, "tenant");
  assert.equal(result?.orgId, org);
  assert.equal(result?.role, null);
});
test("DR-1 AC1 disabled, missing expiry, malformed and expired flags retain staff", async () => {
  for (const value of [null, { enabled: false, allowed_org_ids: [] }, { ...enabled, expires_at: undefined },
    { ...enabled, enabled: "true" }, { ...enabled, expires_at: "2020-01-01T00:00:00Z" }, { ...enabled, allowed_org_ids: [] }]) {
    assert.equal((await resolveIdentity(database(value), "user", ctx))?.kind, "staff");
  }
});
test("DR-1 AC2 cookie alone and staff/owner paths retain staff without a flag lookup", async () => {
  for (const path of ["/m", "/m/leases", "/o", "/login", "/tenant", ""]) {
    const db = database();
    assert.equal((await resolveIdentity(db, "user", { ...ctx, path, portalCookie: "tenant" }))?.kind, "staff");
    assert.equal(db.calls.length, 1);
  }
});
test("DR-1 AC3/AC5 absent or archived same-org tenant contact retains staff", async () => {
  assert.equal((await resolveIdentity(database(enabled, false), "user", ctx))?.kind, "staff");
});

import { dualRoleTenantEnabled, tenantPersonaRequested } from "./dual-role-tenant-persona";
import { middleware } from "../middleware";
import { NextRequest } from "next/server";
import { lineEntryPanel } from "./line/entry";
import { parseLiffSelectors } from "./line/liff-url";
import { assertStaff, type Session } from "./types";
import { tenantHistorySessionValid } from "./tenant-payment-history";
import { buildStoredConsent } from "./consent";
import { projectTenantPersona } from "./db";
import { readFileSync } from "node:fs";

test("DR-1 AC1 strict flag parser requires org override, typed allowlist and future ISO expiry", () => {
  const flags = { dual_role_tenant_persona: true };
  assert.equal(dualRoleTenantEnabled(enabled, flags, org), true);
  for (const value of [{ ...enabled, allowed_org_ids: [org, 1] }, { ...enabled, expires_at: "tomorrow" },
    { ...enabled, expires_at: "2099-02-30T00:00:00Z" }, { ...enabled, expires_at: "2099-12-31" }, { ...enabled, expires_at: "2099-12-31T18:00:00" }]) {
    assert.equal(dualRoleTenantEnabled(value, flags, org), false);
  }
  for (const flags of [null, {}, { dual_role_tenant_persona: "true" }]) assert.equal(dualRoleTenantEnabled(enabled, flags, org), false);
});
test("DR-1 AC1 flag lookup error returns the exact legacy staff resolution", async () => {
  const db = database();
  const result = await resolveIdentity({ query: async (sql: string) => {
    if (sql.includes("dual_role_tenant_persona")) throw new Error("lookup unavailable");
    return db.query(sql);
  } } as Parameters<typeof resolveIdentity>[0], "user", ctx);
  assert.deepEqual(result, { kind: "staff", orgId: org, liveOrgId: org, environment: "live", role: "manager", liveEnabled: true, needsSandbox: false });
});
test("DR-1 AC2/AC3 middleware overwrites spoofed hints and recognizes exact tenant entry routes", () => {
  for (const [url, tenant] of [["/t", true], ["/t/history/x", true], ["/login?portal=tenant", true],
    ["/liff?mode=manage&portal=tenant", true], ["/m?portal=tenant", false], ["/login", false],
    ["/o?portal=tenant", false], ["/tenant", false], ["/liff?portal=tenant", false]] as const) {
    const response = middleware(new NextRequest(`https://local.test${url}`, { headers: { "x-condola-tenant-request": "tenant", "x-pathname": "/t" } }));
    assert.equal(response.headers.get("x-middleware-request-x-condola-tenant-request"), tenant ? "tenant" : "", url);
    assert.equal(response.headers.get("x-middleware-request-x-pathname"), new URL(url, "https://local.test").pathname);
  }
  assert.equal(tenantPersonaRequested("/m", "tenant", "manage"), false);
});
test("DR-1 AC3 explicit login and LINE manage intent resolves tenant; cookies cannot change the org", async () => {
  for (const path of ["/login", "/liff"]) {
    const db = database();
    const result = await resolveIdentity(db, "user", { ...ctx, path, explicitPortal: "tenant", entryMode: "manage", leaseId: "foreign-lease", portalCookie: "owner" });
    assert.equal(result?.kind, "tenant"); assert.equal(result?.orgId, org);
    assert.equal(db.calls.some(sql => sql.includes("WHERE l.id = $1")), false);
    const contactQuery = db.calls.find(sql => sql.includes("FROM contacts c"))!;
    assert.match(contactQuery, /c\.org_id=\$2/);
    assert.match(contactQuery, /c\.is_tenant AND c\.archived_at IS NULL/);
    assert.match(contactQuery, /m\.status='active'/);
  }
});
test("DR-1 AC3 LINE manage preserves tenant selectors and the login fallback intent without new copy", () => {
  const selectors = parseLiffSelectors(`?mode=manage&portal=tenant&org=${org}`);
  assert.deepEqual(selectors, { kind: "portal", portal: "tenant", org, mode: "manage" });
  const config = { unified: true as const, liffId: "1234567890-Shared", orgId: org, persona: "tenant" as const, csrf: "synthetic", flow: null, purpose: "manage" };
  assert.match(lineEntryPanel(config, "en"), /href="\/login\?portal=tenant"/);
  assert.match(lineEntryPanel({ ...config, persona: "owner" }, "en"), /href="\/login"/);
});
test("DR-1 AC4 tenant cannot pass staff authority and staff cannot pass tenant admission", () => {
  const tenant: Session = { userId: org, sessionId: org, orgId: org, liveOrgId: org, kind: "tenant", role: null,
    environment: "live", name: "", email: "", locale: "en", calendar: "gregorian", leaseId: null, consent: buildStoredConsent("signup") };
  assert.throws(() => assertStaff(tenant, ["admin", "manager", "maintenance", "accountant"]), /errors.forbidden/);
  assert.equal(tenantHistorySessionValid(tenant), true);
  assert.equal(tenantHistorySessionValid({ ...tenant, kind: "staff", role: "manager" }), false);
});
test("DR-1 AC4/AC6 failed transaction revalidation never falls back to staff", async () => {
  const calls: unknown[][] = [];
  const client = { query: async (sql: string, params: unknown[]) => { calls.push([sql, params]); return { rows: [{ admitted: false }] }; } };
  await assert.rejects(projectTenantPersona(client as never, "synthetic-hash", { orgId: org, tenantPersonaContactId: "contact" }), /errors.forbidden/);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0][1], ["synthetic-hash", org, "contact"]);
});
test("DR-1 AC4 SQL isolates tenant org, staff/owner grants and B-041 staff shadow context", () => {
  const migration = readFileSync("supabase/migrations/20261215100000_dual_role_tenant_isolation.sql", "utf8");
  assert.match(migration, /IF app\.dual_role_tenant_request\(\) THEN RETURN false/);
  assert.match(migration, /SELECT NOT app\.dual_role_tenant_request\(\) AND EXISTS/);
  assert.match(migration, /set_config\('app.active_role','tenant',true\)/);
  assert.doesNotMatch(migration, /(?:INSERT INTO|UPDATE) app\.session_contexts/);
  assert.match(migration, /dual_role_member_floor[\s\S]*?AS RESTRICTIVE/);
  assert.match(migration, /a\.token_hash=p_hash AND a\.user_id=auth\.uid\(\)/);
  assert.match(migration, /REVOKE ALL ON FUNCTION app\.dual_role_tenant_project\(text,uuid,uuid\) FROM PUBLIC,anon,authenticated/);
});

import ts from "typescript";
/** Execute the real page's redirect branch with inert imports; never touches a DB/provider. */
function pageWithDeps(file: string, deps: Record<string, unknown>) {
  const js = ts.transpileModule(readFileSync(file, "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText;
  const compiled = { exports: {} as { default: (p: unknown) => Promise<unknown> } };
  new Function("require", "module", "exports", js)((name: string) => deps[name] ?? {}, compiled, compiled.exports);
  return compiled.exports.default;
}
test("DR-1 AC2 staff-only /t still redirects /m through the actual layout", async () => {
  const layout = pageWithDeps("src/app/t/layout.tsx", {
    "@/server/session": { getSession: async () => ({ kind: "staff", orgId: org }) },
    "@/server/brand-v2": { brandV2EnabledForOrg: async () => false },
    "next/navigation": { redirect: (url: string) => { throw new Error(`redirect:${url}`); } },
  });
  await assert.rejects(layout({ children: null }), /redirect:\/m/);
});
test("DR-1 AC3 actual login role-home redirect consumes the request-selected persona", async () => {
  for (const explicit of [false, true]) {
    const session = await resolveIdentity(database(), "user", { ...ctx, path: "/login", explicitPortal: explicit ? "tenant" : null });
    const page = pageWithDeps("src/app/login/page.tsx", {
      "@/server/session": { readSession: async () => session, requestPrefs: async () => ({ locale: "en" }) },
      "@/i18n": { makeT: () => (key: string) => key },
      "@/server/brand-v2": { brandV2Enabled: () => false },
      "@/server/demo": { showDemoLineCopy: () => false },
      "@/line-copy": { appFooterText: () => "" },
      "@/server/role-home-v3": { roleHomeForSession: async (s: { kind: string }) => s.kind === "tenant" ? "/t" : "/m" },
      "next/navigation": { redirect: (url: string) => { throw new Error(`redirect:${url}`); } },
    });
    await assert.rejects(page({ searchParams: Promise.resolve(explicit ? { portal: "tenant" } : {}) }), new RegExp(`redirect:${explicit ? "/t" : "/m"}`));
  }
});

test("DR-1 AC1/AC5 tenant-only and inactive staff use the original portal resolution without flag reads", async () => {
  const rows = [{ org_id: org, environment: "live", live_org_id: org, is_owner: false, is_tenant: true, latest_kind: null, latest_at: null }];
  for (const status of ["absent", "suspended", "removed"]) {
    const calls: string[] = [];
    const db = { query: async (sql: string) => {
      calls.push(sql);
      return { rows: sql.includes("FROM org_members m") ? [] : rows };
    } } as Parameters<typeof resolveIdentity>[0];
    assert.deepEqual(await resolveIdentity(db, "user", ctx), { kind: "tenant", role: null, orgId: org,
      liveOrgId: org, environment: "live", portals: { owner: false, tenant: true } }, status);
    assert.equal(calls.some(sql => sql.includes("dual_role_tenant_persona")), false);
  }
});

import { resolveLiffEntry } from "./line/entry";
import { assertProjectedTenantPersona } from "./db";
test("DR-1 AC3 real LINE manage resolver keeps tenant persona for a bearer who also has staff membership", async () => {
  const previous = process.env.LINE_PLATFORM_ENABLED;
  process.env.LINE_PLATFORM_ENABLED = "true";
  const calls: [string, unknown[]][] = [];
  try {
    const config = await resolveLiffEntry({ selectors: { kind: "portal", portal: "tenant", org, mode: "manage" },
      admission: { scopes: [{ org_id: org, persona: "tenant" }], channel: { id: "channel", liff_id: "1234567890-Shared", login_channel_id: "channel", login_channel_secret_ref: "test/ref", line_provider_id: "provider" } },
      proof: { browser: "synthetic", csrf: "synthetic" }, sessionToken: "synthetic" }, async fn => fn({ query: async (sql: string, params: unknown[] = []) => {
        calls.push([sql, params]);
        if (sql.includes("FROM line_channels")) return { rows: [{ id: "channel", mode: "unified", liff_id: "1234567890-Shared", login_channel_id: "channel", login_channel_secret_ref: "test/ref", tenant_config_verified_at: new Date() }] };
        if (sql.includes("FROM auth_sessions")) return { rows: [{ id: "session", user_id: "dual-user" }] };
        if (sql.includes("FROM contacts ct")) return { rows: [{ id: "tenant-contact" }] };
        if (sql.includes("SELECT name FROM organizations")) return { rows: [{ name: "Fixture" }] };
        throw new Error("unexpected query");
      } } as never));
    assert.equal(config.kind, "portal");
    if (config.kind !== "portal") throw new Error("expected portal");
    assert.equal(config.config.persona, "tenant"); assert.equal(config.config.purpose, "manage");
    assert.equal(config.config.contactId, "tenant-contact");
    const contactQuery = calls.find(([sql]) => sql.includes("FROM contacts ct"))!;
    assert.deepEqual(contactQuery[1], [org, "dual-user"]);
    assert.match(contactQuery[0], /ct\.org_id=\$1 AND ct\.archived_at IS NULL/);
    assert.match(contactQuery[0], /app\.b033_contact_user\(ct.org_id,ct.id,'tenant'\)=\$2/);
  } finally { if (previous === undefined) delete process.env.LINE_PLATFORM_ENABLED; else process.env.LINE_PLATFORM_ENABLED = previous; }
});
test("DR-1 AC4 stale tenant session cannot execute a callback with unprojected staff DB authority", async () => {
  await assert.rejects(assertProjectedTenantPersona({ query: async () => ({ rows: [{ admitted: false }] }) } as never,
    { userId: "u", orgId: org, tenantPersonaContactId: "c" }), /errors.forbidden/);
  let reads = 0;
  await assertProjectedTenantPersona({ query: async () => { reads++; return { rows: [] }; } } as never, { userId: "u", orgId: org });
  assert.equal(reads, 0, "legacy contexts do not add queries");
});

import { requireOrgScope } from "./org-guard";
test("DR-1 AC4 session-derived transaction scope carries attenuation; legacy scope is unchanged", () => {
  assert.deepEqual(requireOrgScope({ orgId: org, environment: "live" }), { orgId: org, environment: "live" });
  assert.deepEqual(requireOrgScope({ orgId: org, environment: "live", tenantPersonaContactId: "contact" }),
    { orgId: org, environment: "live", tenantPersonaContactId: "contact" });
});

test("DR-1 AC4 actual staff and tenant endpoints reject the opposite context before input/data reads", async () => {
  function route(file: string, deps: Record<string, unknown>, method: string) {
    const js = ts.transpileModule(readFileSync(file, "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText;
    const compiled = { exports: {} as Record<string, (r: Request) => Promise<Response>> };
    new Function("require", "module", "exports", js)((name: string) => deps[name] ?? {}, compiled, compiled.exports);
    return compiled.exports[method];
  }
  let reads = 0;
  const tenant = await resolveIdentity(database(), "user", ctx);
  const staffEndpoint = route("src/app/api/tenant-directory/edit/route.ts", {
    "@/server/session": { getSession: async () => tenant },
    "@/server/consent-gate": { requireCurrentConsent: async () => null },
    "@/server/b017-custom-role-governance": { guardEffectiveSession: async (s: unknown) => s },
    "@/server/tenant-directory-edit-request": { readDirectoryEditRequest: () => { reads++; throw new Error("unexpected input read"); } },
  }, "POST");
  const request = new Request("https://local.test/api/tenant-directory/edit", { method: "POST", body: "{}" });
  assert.equal((await staffEndpoint(request)).status, 403);
  assert.equal(request.bodyUsed, false);
  const staff = await resolveIdentity(database(), "user", { ...ctx, path: "/m" });
  const tenantEndpoint = route("src/app/api/tenant-intent/route.ts", {
    "@/server/flag-gate": { withFlagGate: (_spec: unknown, handler: (r: Request, s: unknown) => Promise<Response>) => (r: Request) => handler(r, staff) },
    "@/server/read-capped-json": { readCappedJson: () => { reads++; throw new Error("unexpected input read"); } },
  }, "POST");
  const otherRequest = new Request("https://local.test/api/tenant-intent", { method: "POST", body: "{}" });
  assert.equal((await tenantEndpoint(otherRequest)).status, 403);
  assert.equal(otherRequest.bodyUsed, false);
  assert.equal(reads, 0);
});

// DR-1 AC4/AC6; q9-impact R4/R6: attribution is a prerequisite, including auth events
// written on a separate connection. The migration also covers raw SQL and definer triggers.
test("DR-1 audit writer uses tenant persona for injected and standalone writes, retaining staff otherwise", async () => {
  for (const tenant of [false, true]) for (const injected of [false, true]) {
    const calls: unknown[][] = [];
    let serviceCalls = 0;
    const client = { query: async (sql: string, args: unknown[] = []) => { if (sql.includes("INSERT")) calls.push(args); } };
    const js = ts.transpileModule(readFileSync("src/server/audit-write.ts", "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;
    const compiled = { exports: {} as typeof import("./audit-write") };
    const deps: Record<string, unknown> = {
      "./audit-read": { maskAuditText: (text: string) => ({ text, masked: false }) },
      "./tenant-execution": { tenantExecutionSession: () => undefined },
      "./request-identity": { requestTenantIntent: async () => tenant, requestTenantIdentity: async () => tenant ? { orgId: org, tenantPersonaContactId: "contact" } : null },
      "./errors": { FlowError: Error },
      "./db": { query: client.query, requestSessionTokenHash: async () => "hash", assertProjectedTenantPersona: async () => {}, admitTenant: async () => "persona",
        withClient: async (fn: (c: typeof client) => unknown) => { serviceCalls++; return fn(client); } },
    };
    new Function("require", "module", "exports", js)((name: string) => deps[name], compiled, compiled.exports);
    for (const actorRole of ["manager", "app"]) {
      await compiled.exports.recordAudit({ orgId: org, actorUserId: "user", actorRole },
        { table: "auth_events", rowId: "test", action: "insert", eventType: "test" }, injected ? client : undefined);
      assert.equal(calls.at(-1)?.[2], tenant ? "tenant" : actorRole);
    }
    assert.equal(serviceCalls, tenant && !injected ? 2 : 0);
  }
});

test("DR-1 org floor excludes private stores and audit attribution covers every audit_log insert", () => {
  const sql = readFileSync("supabase/migrations/20261215100000_dual_role_tenant_isolation.sql", "utf8");
  assert.match(sql, /p\.polrelid=c\.oid AND p\.polpermissive/);
  assert.match(sql, /0::oid=ANY\(p\.polroles\)/);
  assert.match(sql, /'authenticated'::regrole::oid=ANY\(p\.polroles\)/);
  assert.match(sql, /CREATE TRIGGER dual_role_audit_persona BEFORE INSERT ON public\.audit_log/);
  assert.match(sql, /NEW\.actor_role:='tenant'/);
});

test("DR-1 AC1/AC6 audit trigger only changes a marked tenant request; all other inserts are unchanged", () => {
  // Round 3 compatibility edge case: docs/dual-role-tenant-persona.md.
  const sql = readFileSync("supabase/migrations/20261215100000_dual_role_tenant_isolation.sql", "utf8");
  const body = sql.match(/CREATE FUNCTION app\.dual_role_audit_persona\(\)[\s\S]*?AS \$\$([\s\S]*?)\$\$;/)?.[1];
  assert.ok(body, "audit trigger function must exist");
  // The entire body must be the tenant-only guard and unchanged return, with no fallback writes or lookups.
  assert.match(body, /^\s*BEGIN\s+IF app\.dual_role_tenant_request\(\) AND app\.dual_role_tenant_current\(NEW\.org_id,NEW\.actor_user_id\) THEN\s+NEW\.actor_role:='tenant';\s+END IF;\s+RETURN NEW;\s+END\s*$/);
});

import { assertDualRoleFloors } from "./dual-role-policy-catalog";
test("DR-1 catalog comparison rejects widened, missing or unexpected additive policies", async () => {
  const floor = { name: "dual_role_org_floor", permissive: false, roles: ["authenticated"], command: "*",
    using: "((NOT app.dual_role_tenant_request()) OR ((org_id)::text = current_setting('app.active_org_id'::text, true)))",
    check: "((NOT app.dual_role_tenant_request()) OR ((org_id)::text = current_setting('app.active_org_id'::text, true)))" };
  const client = (rows: unknown[]) => ({ query: async () => ({ rows }) }) as never;
  await assertDualRoleFloors(client([floor]), "public.payments", [floor.name]);
  await assertDualRoleFloors(client([]), "app.b033_liff_preferences", []);
  for (const rows of [[], [floor, floor], [{ ...floor, permissive: true }], [{ ...floor, roles: ["PUBLIC"] }],
    [{ ...floor, command: "r" }], [{ ...floor, using: "true" }], [{ ...floor, check: "true" }]]) {
    await assert.rejects(assertDualRoleFloors(client(rows), "public.payments", [floor.name]));
  }
  await assert.rejects(assertDualRoleFloors(client([floor]), "app.b033_liff_preferences", []));
});

test("DR-1 round 4 replacement helpers preserve pre-existing ACLs", () => {
  const migration = readFileSync("supabase/migrations/20261215100000_dual_role_tenant_isolation.sql", "utf8");
  const existing = [...migration.matchAll(/CREATE OR REPLACE FUNCTION\s+(app\.\w+)\(/g)].map(m => m[1]);
  assert.equal(existing.length, 9);
  for (const name of existing) {
    assert.doesNotMatch(migration, new RegExp(`(?:REVOKE|GRANT)[^;]*\\b${name.replaceAll(".", "\\.")}\\s*\\(`, "i"), name);
  }
});

// Exercise the pinned loader unchanged, using its real identity core and the request adapter.
// Only the request transport and SQL responses are synthetic; no database connection is opened.
test("DR-1 round 4 pinned session loader shares tenant intent and caller metadata without another connection", async () => {
  const { resolveIdentityOn } = await import("./identity");
  const consent = await import("./consent");
  const compile = (file: string, deps: Record<string, unknown>) => {
    const js = ts.transpileModule(readFileSync(file, "utf8"), { compilerOptions: {
      module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
    } }).outputText;
    const exports: Record<string, unknown> = {};
    new Function("require", "exports", js)((name: string) => {
      assert.ok(name in deps, `unexpected dependency: ${name}`);
      return deps[name];
    }, exports);
    return exports;
  };
  for (const path of ["/t", "/login", "/liff", "/m"]) {
    const cookies = async () => ({ get: (key: string) => ({ value: ({
      condola_session: "synthetic-bearer", condola_org: org, condola_env: "live", condola_lease: "lease-cookie",
    } as Record<string, string>)[key] }) });
    const headers = async () => new Headers({ "x-pathname": path, "x-condola-tenant-request": "tenant", "x-condola-entry-mode": path === "/liff" ? "manage" : "" });
    const adapter = compile("src/server/request-identity.ts", {
      react: { cache: (factory: () => unknown) => { let value: unknown; return () => value ??= factory(); } },
      "next/headers": { headers, cookies }, "./identity": { resolveIdentityOn },
      "./dual-role-tenant-persona": { tenantPersonaRequested },
      "./errors": { FlowError: Error },
      "./db": { withClient: () => { throw Error("unexpected second connection"); } },
    }) as unknown as typeof import("./request-identity");
    const fake = database();
    const sql = { query: async (text: string) => text.includes("FROM auth_sessions s")
      ? { rows: [{ session_id: "session", user_id: "user", consent: buildStoredConsent("signup"), name: "Synthetic", email: "" }] }
      : fake.query(text) };
    const loader = compile("src/server/session.ts", {
      "./b017-custom-role-governance": { resolveCustomRoleSessionOn: async (_c: unknown, s: unknown) => s },
      "./consent": consent, "node:crypto": await import("node:crypto"), "next/headers": { headers, cookies },
      "next/navigation": {}, react: { cache: (f: unknown) => f }, "@/i18n": { isLocale: () => false },
      "./db": {}, "./identity": { resolveIdentity: (c: Parameters<typeof resolveIdentityOn>[0], u: string, context: IdentityResolveCtx) => adapter.resolveRequestIdentity(u, context, c) },
      "./partner-consent": { readPartnerStateOn: async () => ({ required: false }) },
      "./auth": { SESSION_COOKIE: "condola_session" }, "./org-scope": { ORG_COOKIE: "condola_org", ENV_COOKIE: "condola_env" },
      "./portal-role": { PORTAL_ROLE_COOKIE: "condola_portal_role" }, "./sandbox": {},
    }) as unknown as typeof import("./session");
    const s = (await loader.readSessionOn(sql as Parameters<typeof loader.readSessionOn>[0], { touch: false })).session;
    assert.ok(s);
    assert.equal(s.kind, path === "/m" ? "staff" : "tenant", path);
    assert.equal(s.tenantPersonaContactId, undefined, "the pinned loader has no DR-1 metadata edit");
    const count = fake.calls.length;
    const adapted = await adapter.withTenantPersona(s);
    assert.equal(adapted.tenantPersonaContactId, path === "/m" ? undefined : "contact", path);
    assert.equal(fake.calls.length, count, "session and tx/caller use the same cached decision");
    if (path !== "/m") {
      await assert.rejects(adapter.withTenantPersona({ ...s, orgId: "another-org" }), /errors.forbidden/);
    }
  }
});
