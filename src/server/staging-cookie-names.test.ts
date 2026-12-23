import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import test, { type TestContext } from "node:test";
import nextHeaders from "next/headers";
import { NextRequest, NextResponse } from "next/server";
import ts from "typescript";
import { middleware } from "../middleware";
import { challengeCookie, sessionCookie, SESSION_COOKIE } from "./auth";
import { landingResponse } from "./b064-notification-landing";
import { buildStoredConsent } from "./consent";
import { requestSessionTokenHash, SESSION_COOKIE_NAME } from "./db";
import { cookie, browserProof, lineCookie, LINE_CSRF_COOKIE } from "./line/login-routes";
import { clearStoredEnvChoice } from "./org-scope";
import { resetFlashCookie } from "./reset-flash";
import { clearUnitQrCookie, invalidateUnitQrCookie } from "./unit-qr-cookie";
import { clearAuthCookies, expiredAuthCookies, expiredEnvChoiceCookies } from "./sign-out";
import { cookieFrom } from "./vendor-workbench";

// PLT-02 / PLT-34. Import once, change Worker bindings between requests.
function environment(t: TestContext, value?: string) {
  const before = process.env.CONDOLA_ENV;
  const set = (env?: string) => {
    if (env === undefined) delete process.env.CONDOLA_ENV;
    else process.env.CONDOLA_ENV = env;
  };
  t.after(() => set(before));
  set(value);
}

const cleared = ["session", "challenge", "env", "org", "tenant_focus", "backup", "portal_role"];
const all = [...cleared, "lease", "persona", "reset_flash", "notice", "unit_qr", "line_browser", "line_csrf",
  "line_flow", "line_pkce", "line_ticks", "line_job", "line_external", "line_join_recovery", "line_joined",
  "esign_line_flow", "esign_line_browser", "esign_line_csrf", "esign_line_pkce"].map(key => "condola_" + key);

// The exported constants are keys, not wire names. A key may only be handed to a function that resolves it at request time.
const resolvers = new Set(["cookieName", "cookieFrom", "cookie", "lineCookie"]);
const isKey = (name: string) => /^(?:[A-Z_]+_COOKIE(?:_NAME)?|ESIGN_LINE_COOKIES)$/.test(name);
// Each of these passes its keys on to a resolver.
// Spec-Change: PLT-34 — sign-out also asks which key is the company's, to clear that one for this host.
const reviewedKeyUses: Record<string, number> = {
  "server/sign-out.ts": 9, "server/esign/line-routes.ts": 3,
};
function bareKeys(source: string) {
  const found: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node) || ts.isTypeNode(node)) return;
    if (ts.isIdentifier(node) && isKey(node.text)) {
      const parent = node.parent;
      const resolved = ts.isCallExpression(parent) && ts.isIdentifier(parent.expression) && resolvers.has(parent.expression.text);
      if (!resolved) found.push(node.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile("x.tsx", source, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TSX));
  return found;
}

test("PLT-02 the guard catches every way a key was once used as a wire name", () => {
  for (const bad of ["jar.get(SESSION_COOKIE)", "jar.has(SESSION_COOKIE)", "cookieValue(request, SESSION_COOKIE)", "`${SESSION_COOKIE}=`",
    "jar.set(ESIGN_LINE_COOKIES.handle, v)", "jar.set({ name: ORG_COOKIE, value })", "const wire = SESSION_COOKIE_NAME"]) {
    assert.equal(bareKeys(bad).length, 1, bad);
  }
  assert.deepEqual(bareKeys('import { SESSION_COOKIE } from "x"; jar.get(cookieName(SESSION_COOKIE)); cookieFrom(request, ORG_COOKIE);'), []);
});

test("PLT-02 scoped cookie literals belong only in the name helper", () => {
  const literal = new RegExp("\\b(?:staging_)?(?:" + all.join("|") + ")\\b");
  const offenders = readdirSync("src", { recursive: true, encoding: "utf8" }).filter(file => {
    if (!/\.(?:[cm]?[jt]sx?|jsonc?|sql|css)$/.test(file) || /\.(test|spec)\./.test(file) || file === "lib/cookie-names.ts") return false;
    const source = readFileSync("src/" + file, "utf8");
    return literal.test(source) || (/\.tsx?$/.test(file) && bareKeys(source).length > (reviewedKeyUses[file] ?? 0));
  });
  assert.deepEqual(offenders, []);
});

test("PLT-02 every scoped key follows the current environment, preferences stay shared", async t => {
  const { cookieName } = await import("../lib/cookie-names");
  environment(t, "staging");
  for (const key of all) assert.equal(cookieName(key), "staging_" + key);
  for (const pref of ["condola_locale", "condola_calendar", "condola_tryout_hide"]) assert.equal(cookieName(pref), pref);
  delete process.env.CONDOLA_ENV;
  for (const key of all) assert.equal(cookieName(key), key);
});

function expired(names: string[], domains: string[]) {
  return names.flatMap(name => domains.flatMap(domain => ["", "; Secure"].flatMap(secure =>
    ["", "; HttpOnly"].map(http => name + "=; Path=/; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; SameSite=Lax" +
      http + (domain ? "; Domain=" + domain : "") + secure))));
}

for (const env of [undefined, "production", "development", "STAGING", "staging ", "staging"]) {
  test(`PLT-02 exact Set-Cookie and expiry scope, environment ${JSON.stringify(env)}`, t => {
    environment(t, env);
    t.mock.method(Date, "now", () => 0);
    const staging = env === "staging", prod = env === "production";
    const prefix = staging ? "staging_condola_" : "condola_";
    const secure = prod || process.env.NODE_ENV === "production" ? "; Secure" : "";
    const domain = prod ? "; Domain=.condola.app" : "";
    const res = new NextResponse();
    for (const c of [sessionCookie("example", false), challengeCookie("example"), resetFlashCookie()]) res.cookies.set(c.name, c.value, c.options);
    lineCookie(res, LINE_CSRF_COOKIE, "example", false);
    assert.deepEqual(res.headers.getSetCookie(), [
      prefix + "session=example; Path=/" + domain + secure + "; HttpOnly; SameSite=lax",
      prefix + "challenge=example; Path=/; Expires=Thu, 01 Jan 1970 00:10:00 GMT; Max-Age=600" + domain + secure + "; HttpOnly; SameSite=lax",
      prefix + "reset_flash=1; Path=/forgot; Expires=Thu, 01 Jan 1970 00:01:00 GMT; Max-Age=60" + domain + secure + "; HttpOnly; SameSite=lax",
      prefix + "line_csrf=example; Path=/; Expires=Thu, 01 Jan 1970 00:05:00 GMT; Max-Age=300; Secure; SameSite=lax",
    ]);
    const persistent = sessionCookie("example", true);
    const remembered = new NextResponse();
    remembered.cookies.set(persistent.name, persistent.value, persistent.options);
    assert.deepEqual(remembered.headers.getSetCookie(), [
      prefix + "session=example; Path=/; Expires=Sat, 31 Jan 1970 00:00:00 GMT; Max-Age=2592000" + domain + secure + "; HttpOnly; SameSite=lax",
    ]);
    assert.deepEqual(landingResponse({ location: "/", leaseCookie: "example", noticeCookie: true }, {}).headers.getSetCookie(), [
      prefix + "lease=example; Path=/; SameSite=Lax" + secure + domain,
      prefix + "notice=1; Path=/m; SameSite=Lax; HttpOnly" + secure + domain + "; Max-Age=120",
    ]);
    const domains = staging ? ["", "staging.condola.app"] : ["", ".condola.app", "condola.app", "app.condola.app", "staging.condola.app"];
    const names = cleared.map(key => prefix + key).concat(staging ? [] : ["sb-example"]);
    assert.deepEqual(expiredAuthCookies(["sb-example", "unrelated"]), expired(names, domains));
    const enter = expired([prefix + "env"], domains);
    assert.deepEqual(expiredEnvChoiceCookies(), enter);
    assert.deepEqual(middleware(new NextRequest("https://example.test/auth/enter")).headers.getSetCookie(), enter);
    assert.deepEqual(middleware(new NextRequest("https://example.test/t")).headers.getSetCookie(),
      [prefix + "portal_role=tenant; Path=/; HttpOnly; SameSite=lax"]);
    const qr = { set(name: string) { assert.equal(name, prefix + "unit_qr"); } };
    invalidateUnitQrCookie(qr);
    clearUnitQrCookie(qr);
    clearStoredEnvChoice({ set(name, value, options) {
      assert.equal(name, prefix + "env");
      assert.equal(value, "");
      assert.equal(options.domain, prod ? ".condola.app" : undefined);
      assert.equal(options.maxAge, 0);
    } });
    const writes: string[] = [];
    clearAuthCookies({ getAll: () => [{ name: "sb-example" }], set(name, value, options) {
      writes.push(name + value + (options.domain ?? ""));
    } });
    // Spec-Change: PLT-34 — the company cookie is host-only; custom-worker.mjs expires a wide copy (org-cookie-scope.test.ts).
    assert.deepEqual(writes, names.map(name => name + (prod && name !== prefix + "org" ? ".condola.app" : "")));
  });
}

// Compile real entry points with only their external effects stubbed. No connection or signed URL is needed.
function load<T>(file: string, mocks: Record<string, unknown>): T {
  const requireHere = createRequire(resolve(file));
  const code = ts.transpileModule(readFileSync(file, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports = {};
  new Function("require", "exports", code)((id: string) => mocks[id] ?? requireHere(id), exports);
  return exports as T;
}

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const org = "11111111-1111-4111-8111-111111111111";
const client = {
  async query(sql: string, args: string[]) {
    if (sql.includes("UPDATE auth_sessions")) return { rows: [] };
    if (args[0] !== hash("example")) return { rows: [] };
    if (sql.includes("b026_account_actor")) return { rows: [{ actor: "example-user" }] };
    if (sql.includes("JOIN org_members")) {
      assert.deepEqual(args.slice(1), [org, "sandbox"]);
      return { rows: [{ user_id: "example-user", org_id: org, environment: "sandbox" }] };
    }
    assert.match(sql, /FROM auth_sessions/);
    return { rows: [{ session_id: "example-session", user_id: "example-user" }] };
  },
};
const db = {
  withClient: (work: (c: typeof client) => unknown) => work(client),
  svc: (_: unknown, work: (c: typeof client) => unknown) => work(client),
};
const session = load<typeof import("./session")>("src/server/session.ts", {
  "./db": db,
  "./identity": { resolveIdentity: async (_: unknown, user: string, ctx: unknown) => {
    assert.deepEqual(ctx, { preferredOrg: org, portalCookie: "tenant", envCookie: "sandbox", leaseId: "chosen", path: "/t" });
    return { kind: "tenant", orgId: org };
  } },
});
const vendor = load<typeof import("./vendor-accounts")>("src/server/vendor-accounts.ts", {
  "./db": db, "./consent": { readConsent: async () => buildStoredConsent("portal"), consentCoversCurrent: Boolean },
  "./partner-consent": { readPartnerStateOn: async () => ({ required: false }) },
});
const photo = load<typeof import("../app/api/id-documents/photo/route")>("src/app/api/id-documents/photo/route.ts", {
  "@/server/id-crypto": { readPhotoToken: () => ({ u: "example-user" }) },
  "@/server/id-docs": { serveSignedPhoto: async ({ tokenHash }: { tokenHash: string }) => tokenHash === hash("example")
    ? { bytes: [1], mime: "image/jpeg", timing: { db: 0, decrypt: 0, watermark: 0, total: 0 } } : null },
});

test("PLT-34 the same loaded readers handle changing request bindings", async parent => {
  let current: NextRequest;
  // The dynamic import in db.ts can cache the first CJS export. Keep the function stable across requests.
  parent.mock.method(nextHeaders, "cookies", async () => current.cookies);
  parent.mock.method(nextHeaders, "headers", async () => new Headers({ "x-pathname": "/t" }));
  for (const env of ["staging", "production", undefined]) for (const first of [false, true]) {
    await parent.test(`PLT-34 all readers select only ${env} with foreign cookies ${first ? "first" : "last"}`, async t => {
      environment(t, env);
      const pair = (staging: boolean, good: boolean) => {
        const prefix = staging ? "staging_condola_" : "condola_";
        return Object.entries({ session: "example", org, env: "sandbox", lease: "chosen", portal_role: "tenant",
          line_browser: "a".repeat(43), line_csrf: "b".repeat(43) })
          .map(([key, value]) => prefix + key + "=" + (good ? value : "foreign")).join("; ");
      };
      const own = pair(env === "staging", true), foreign = pair(env !== "staging", false);
      const req = new NextRequest("https://example.test/photo?token=example", {
        headers: { cookie: first ? foreign + "; " + own : own + "; " + foreign },
      });
      current = req;
      assert.equal(SESSION_COOKIE, SESSION_COOKIE_NAME);
      assert.equal((await session.getSession()).sessionId, "example-session");
      assert.equal((await session.readSession())?.userId, "example-user");
      assert.equal(await requestSessionTokenHash(), hash("example"));
      assert.equal(await vendor.authorizeVendorAccountRequest(req), "example");
      assert.equal((await vendor.authorizeVendorAccountStaffRequest(req)).orgId, org);
      assert.equal(cookieFrom(req, SESSION_COOKIE), "example");
      assert.equal(cookie(req, SESSION_COOKIE), "example");
      assert.deepEqual(browserProof(req), { browser: "a".repeat(43), csrf: "b".repeat(43) });
      assert.equal((await photo.GET(req)).status, 200);
    });
  }
  await parent.test("staging does not fall back to a production session or scope", async t => {
    environment(t, "staging");
    current = new NextRequest("https://example.test/photo?token=example", {
      headers: { cookie: "condola_session=example; condola_lease=foreign; condola_org=foreign" },
    });
    assert.equal(await session.readSession(), null);
    assert.equal((await session.requestPrefs()).leaseId, null);
    assert.equal(await requestSessionTokenHash(), null);
    await assert.rejects(vendor.authorizeVendorAccountRequest(current), /forbidden/);
    assert.equal(cookieFrom(current, SESSION_COOKIE), undefined);
    assert.equal(cookie(current, SESSION_COOKIE), undefined);
    assert.equal((await photo.GET(current)).status, 404);
  });
});

test("PLT-76-AC11 signing out on an invitation page goes back to the same invitation and keeps its cookies", async t => {
  const { phoneCookieNames } = await import("./line/phone-return");
  const slot = "a".repeat(24), next = "/accept/line-" + slot + "?line=incomplete";
  for (const runtime of ["staging", "production"] as const) {
    environment(t, runtime);
    const names = Object.values(phoneCookieNames(slot));
    const req = new NextRequest("https://example.test/api/auth/sign-out?next=" + encodeURIComponent(next), { headers: { cookie: names.map(name => name + "=x").join("; ") } });
    t.mock.method(nextHeaders, "cookies", async () => req.cookies);
    const route = load<typeof import("../app/api/auth/sign-out/route")>("src/app/api/auth/sign-out/route.ts", {
      "@/server/session": { readSession: async () => null },
      "@/server/b017-custom-role-governance": { guardEffectiveSession: async () => null },
    });
    const res = await route.POST(req);
    assert.deepEqual([res.status, res.headers.get("location")], [303, next], runtime);
    const cleared = res.headers.getSetCookie().map(line => line.split("=")[0]);
    assert.ok(cleared.length > 0 && names.every(name => !cleared.includes(name)), runtime);
  }
});

test("PLT-02 staging sign-out and both enter routes never clear the parent domain or unowned names", async t => {
  environment(t, "staging");
  const req = new NextRequest("https://example.test/auth/enter", { headers: { cookie: "sb-example=foreign; condola_session=foreign" } });
  t.mock.method(nextHeaders, "cookies", async () => req.cookies);
  const mocks = {
    "@/server/session": { readSession: async () => null },
    "@/server/notification-entry-location": { resolveEntryLocationForNotifications: async () => "/login" },
    "@/server/b017-custom-role-governance": { guardEffectiveSession: async () => null },
  };
  const logout = load<typeof import("../app/api/auth/sign-out/route")>("src/app/api/auth/sign-out/route.ts", mocks);
  const enter = load<typeof import("../app/api/auth/enter/route")>("src/app/api/auth/enter/route.ts", mocks);
  const domains = ["", "staging.condola.app"];
  const lines = (await logout.POST(req)).headers.getSetCookie();
  assert.equal(lines.some(line => /Domain=\.?condola\.app(?:;|$)/.test(line)), false);
  assert.deepEqual(lines, expired(cleared.map(key => "staging_condola_" + key), domains));
  for (const res of [await enter.GET(req), middleware(req)]) {
    assert.deepEqual(res.headers.getSetCookie(), expired(["staging_condola_env"], domains));
  }
});
