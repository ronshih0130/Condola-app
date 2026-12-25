// PLT-34: the remembered company has one scope, this host. Production settings, raw Set-Cookie lines. No database.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test, { type TestContext } from "node:test";
import { runInNewContext } from "node:vm";
import { RequestCookies, ResponseCookies } from "next/dist/server/web/spec-extension/cookies";
import { appendMutableCookies, MutableRequestCookiesAdapter } from "next/dist/server/web/spec-extension/adapters/request-cookies";
import { NextResponse } from "next/server";
import ts from "typescript";
import * as joinCode from "./join-code";
import * as names from "../lib/cookie-names";
import * as auth from "./auth";
import * as card from "./invite-accept-v3";
import { coldStart } from "../../cold-start.mjs";
import { staleForms } from "../../stale-form.mjs";
import { cookie as lineCookieValue } from "./line/login-routes";
import * as scope from "./org-scope";
import * as origin from "./public-origin";
import * as entry from "./sign-out";

const joined = "11111111-1111-4111-8111-111111111111", other = "22222222-2222-4222-8222-222222222222", third = "33333333-3333-4333-8333-333333333333";
const expiry = "condola_org=; Path=/; Domain=.condola.app; Max-Age=0; Secure";

function environment(t: TestContext, value: string) {
  const before = process.env.CONDOLA_ENV;
  t.after(() => { if (before === undefined) delete process.env.CONDOLA_ENV; else process.env.CONDOLA_ENV = before; });
  process.env.CONDOLA_ENV = value;
}
/** The deployed entry itself, around an app that answers with `response`. */
async function deployed(response: Response): Promise<Response> {
  const source = readFileSync(new URL("../../custom-worker.mjs", import.meta.url), "utf8").replace(/^import .*;$/gm, "").replace("export default worker;", "worker;");
  const worker = runInNewContext(source, { handler: { fetch: async () => response }, cjkFont: null, latinFont: null, coldStart, staleForms, Request, console }) as
    { fetch: (request: Request, env: Record<string, string | undefined>, ctx: unknown) => Promise<Response> };
  return worker.fetch(new Request("https://app.condola.app/"), { CONDOLA_ENV: process.env.CONDOLA_ENV }, { waitUntil: () => {} });
}
/** Just the two scopes: a line replaces or removes the cookie of its own name and scope. Older cookies are sent first. */
function browser(cookies: [name: string, wide: boolean, value: string][]) {
  const kept = new Map(cookies.map(([name, wide, value]) => [`${name} ${wide}`, value]));
  return {
    receive(response: Response) {
      for (const line of response.headers.getSetCookie()) {
        const [, name, value] = /^([^=]+)=([^;]*)/.exec(line)!, key = `${name} ${/; *domain=\.condola\.app/i.test(line)}`;
        if (/max-age=0(?:;|$)|expires=Thu, 01 Jan 1970/i.test(line)) kept.delete(key); else kept.set(key, value);
      }
    },
    header: () => [...kept].map(([key, value]) => `${key.split(" ")[0]}=${value}`).join("; "),
  };
}
/** The three ways the app reads a cookie: Next's jar, the vendor pages and the LINE routes. */
function opened(header: string) {
  const request = new Request("https://app.condola.app/", { headers: { cookie: header } });
  return [new RequestCookies(request.headers).get("condola_org")?.value, names.cookieFrom(request, names.ORG_COOKIE), lineCookieValue(request, names.ORG_COOKIE)];
}
/** The real actions on Next's real cookie jar, answered as Next answers a server action. */
async function submit(name: "actionAccept" | "actionAcceptInviteV3" | "actionSecondFactor", header: string, state: { accepted?: boolean; stays?: boolean } = {}) {
  const jar = MutableRequestCookiesAdapter.wrap(new RequestCookies(new Headers({ cookie: header })) as never), asked: unknown[] = [];
  const mocks: Record<string, unknown> = {
    "next/headers": { headers: async () => new Headers(), cookies: async () => jar },
    "next/navigation": { redirect: (to: string) => { throw Object.assign(Error(to), { digest: "NEXT_REDIRECT" }); } },
    "@/lib/cookie-names": names, "./sign-out": entry, "./public-origin": origin, "./backup": names, "./org-scope": scope, "./portal-role": names,
    "./session": { readSession: async () => null }, "@/server/b017-custom-role-governance": { guardEffectiveSession: async () => null },
    "./invite-accept-v3": card, "./join-code": joinCode, "./line/phone-return": { phoneAlias: /^$/ },
    "./joined-company": { staysAtStaffCompany: async (...args: unknown[]) => { asked.push(args); return state.stays === true; } },
    "./auth": { ...auth, describeInvite: async () => ({ kind: "owner", state: "ready" }),
      describeInviteForPage: async () => ({ view: { kind: "owner", state: "ready" }, page: { brandV3: name !== "actionAccept" } }),
      acceptInvite: async () => state.accepted === false ? { ok: false, error: "auth", kind: "owner" }
        : { ok: true, token: "t", role: null, kind: "owner", destination: "/o/statements", orgId: joined },
      completeSecondFactor: async () => state.accepted === false ? { ok: false, error: "invalid" }
        : { ok: true, token: "t", remember: true, inviteDestination: "/o/statements", inviteOrgId: joined } },
  };
  const { outputText } = ts.transpileModule(readFileSync(new URL("./auth-actions.ts", import.meta.url), "utf8"),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } });
  const actions: Record<string, (form: FormData) => Promise<unknown>> = {};
  new Function("require", "exports", outputText)((id: string) => mocks[id] ?? {}, actions);
  const form = new FormData(); form.set("mode", "signin");
  await assert.rejects(actions[name](form), { digest: "NEXT_REDIRECT" });
  const headers = new Headers();
  appendMutableCookies(headers, jar as never);
  return { response: await deployed(new Response(null, { status: 303, headers })), asked };
}
const company = (response: Response) => response.headers.getSetCookie().filter(line => line.startsWith("condola_org="));

test("PLT-34 Next's cookie API keeps one Set-Cookie per name, whatever the scope", () => {
  const headers = new Headers(), jar = new ResponseCookies(headers);
  jar.set("condola_org", "", { path: "/", domain: ".condola.app", maxAge: 0 });
  jar.set("condola_org", joined, { path: "/" });
  assert.deepEqual(headers.getSetCookie(), [`condola_org=${joined}; Path=/`]);
  // A line added next to the jar is lost as well, with the next cookie the response sets.
  const response = NextResponse.json({});
  response.cookies.set("condola_org", joined, { path: "/" });
  response.headers.append("Set-Cookie", expiry);
  response.cookies.set("condola_portal_role", "owner", { path: "/" });
  assert.equal(company(response).length, 1);
});

for (const name of ["actionAccept", "actionAcceptInviteV3", "actionSecondFactor"] as const) {
  test(`PLT-34 ${name}: a browser that holds both cookies, in either order, keeps only the joined company`, async t => {
    environment(t, "production");
    const wide = ["condola_org", true, other] as [string, boolean, string], host = ["condola_org", false, other] as [string, boolean, string];
    for (const held of [[wide, host], [host, wide], [wide], [host], []]) {
      const person = browser(held), { response } = await submit(name, person.header());
      assert.deepEqual(company(response), [`condola_org=${joined}; Path=/; Secure; SameSite=lax`, expiry]);
      const session = response.headers.getSetCookie().filter(line => line.startsWith("condola_session="));
      assert.equal(session.length, 1); assert.match(session[0], /; Domain=\.condola\.app; Secure; HttpOnly; SameSite=lax$/, "the session cookie keeps its own scope");
      person.receive(response);
      assert.deepEqual(opened(person.header()), [joined, joined, joined]);
    }
  });

  test(`PLT-34 ${name}: a refused join writes no company`, async t => {
    environment(t, "production");
    const person = browser([["condola_org", true, other], ["condola_lease", true, "their-lease"]]), before = person.header();
    const { response, asked } = await submit(name, before, { accepted: false });
    assert.deepEqual([company(response), asked], [[], []]);
    person.receive(response);
    assert.ok(person.header().startsWith(before), "both choices stay");
  });

  test(`PLT-34 ${name}: someone who works at the remembered company ends with that one copy, also from two copies that differ`, async t => {
    environment(t, "production");
    const wide = ["condola_org", true, other] as [string, boolean, string], host = ["condola_org", false, third] as [string, boolean, string];
    // The copy that the app opens (the last) is the company that stays.
    for (const [held, stays] of [[[wide, host], third], [[host, wide], other], [[wide], other], [[host], third]] as const) {
      const person = browser([...held, ["condola_lease", true, "their-lease"]]), { response, asked } = await submit(name, person.header(), { stays: true });
      assert.deepEqual(asked, [["t", stays]], "asked with the new session and the remembered company only");
      assert.deepEqual(company(response), [`condola_org=${stays}; Path=/; Secure; SameSite=lax`, expiry]);
      person.receive(response);
      assert.deepEqual(opened(person.header()), [stays, stays, stays]);
      assert.match(person.header(), /condola_lease=their-lease/, "the lease stays");
    }
    assert.deepEqual((await submit(name, "")).asked, [], "nothing to keep, nothing to ask");
  });
}

test("PLT-34 outside production there is one scope, so nothing is added", async t => {
  environment(t, "staging");
  const { response } = await submit("actionAccept", "");
  assert.deepEqual(response.headers.getSetCookie().filter(line => line.includes("condola_org")), [`staging_condola_org=${joined}; Path=/; SameSite=lax`]);
});

test("PLT-34 the entry changes no other answer", async t => {
  environment(t, "production");
  const headers = new Headers({ "Content-Type": "text/plain" });
  for (const line of ["condola_session=s; Path=/; Domain=.condola.app", expiry, "condola_organ=1; Path=/"]) headers.append("Set-Cookie", line);
  const plain = new Response("body", { status: 202, headers }), before = plain.headers.getSetCookie();
  const answer = await deployed(plain);
  assert.equal(answer, plain); assert.equal(answer.status, 202); assert.deepEqual(answer.headers.getSetCookie(), before); assert.equal(await answer.text(), "body");
});

test("PLT-34 signing out clears the company in both scopes", async t => {
  environment(t, "production");
  const response = NextResponse.json({});
  entry.clearAuthCookies({ getAll: () => [], set: (name, value, options) => { response.cookies.set(name, value, options); } });
  const person = browser([["condola_org", true, other], ["condola_org", false, joined]]);
  person.receive(await deployed(response));
  assert.equal(person.header(), "");
});

test("PLT-34 every write of the company cookie uses the one scope", () => {
  const root = new URL("../", import.meta.url), writes: string[] = [];
  for (const file of readdirSync(root, { recursive: true, encoding: "utf8" })) {
    if (!/\.tsx?$/.test(file) || /\.test\./.test(file)) continue;
    for (const line of readFileSync(new URL(file, root), "utf8").split("\n"))
      if (/\bset\(\s*cookieName\(ORG_COOKIE\)/.test(line)) { writes.push(file); assert.match(line, /orgCookieOptions\(|, persisted\)/, `${file}: ${line.trim()}`); }
  }
  // signup-actions names its options first.
  assert.match(readFileSync(new URL("./signup-actions.ts", import.meta.url), "utf8"), /const persisted = orgCookieOptions\(/);
  assert.deepEqual([...new Set(writes)].sort(), ["app/api/env/route.ts", "server/auth-actions.ts", "server/b041-account-context.ts", "server/line/login-routes.ts",
    "server/line/vendor-match-routes.ts", "server/signup-actions.ts", "server/signup-v3.ts"]);
});
