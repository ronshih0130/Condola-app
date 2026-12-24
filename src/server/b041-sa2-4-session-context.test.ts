import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import test, { mock } from "node:test";
import nextHeaders from "next/headers";
import { SESSION_COOKIE } from "./auth";
import { allowedOrgs, CONTEXT_DESTINATION, contextId, createAccountContextHandlers, parseSwitch } from "./b041-account-context";
import { insertMintContextOn, pickMintContextOn } from "./b041-session-context";
import { buildStoredConsent } from "./consent";
import { requestSessionTokenHash, SESSION_COOKIE_NAME } from "./db";

// PLT-34; B-041 S-a2.4 (DESIGN-r3 §5, §6, §10): unit checks for the shadow-mode session context write path,
// the transaction-local projection and the account context endpoints. DB behaviour is proven in
// b041-sa2-4-session-context.integration.test.ts; the OFF registry is in b073-flag-off-endpoints.test.tsx.
const ORG = randomUUID();
const read = (p: string) => readFileSync(p, "utf8");

test("the projection reads the same session cookie auth.ts issues", () => {
  assert.equal(SESSION_COOKIE_NAME, SESSION_COOKIE);
});

test("requestSessionTokenHash: sha256 of the bearer cookie; null outside a request; Next control errors propagate", async (t) => {
  const cookies = mock.method(nextHeaders, "cookies", async () => ({ get: (name: string) => name === SESSION_COOKIE ? { value: "tok" } : undefined }));
  t.after(() => cookies.mock.restore());
  assert.equal(await requestSessionTokenHash(), createHash("sha256").update("tok").digest("hex"));
  cookies.mock.mockImplementation(async () => ({ get: () => undefined }));
  assert.equal(await requestSessionTokenHash(), null);
  cookies.mock.mockImplementation(async () => { throw new Error("`cookies` was called outside a request scope"); });
  assert.equal(await requestSessionTokenHash(), null);
  const dynamic = Object.assign(new Error("Dynamic server usage"), { digest: "DYNAMIC_SERVER_USAGE" });
  cookies.mock.mockImplementation(async () => { throw dynamic; });
  await assert.rejects(requestSessionTokenHash(), (e: unknown) => e === dynamic);
});

test("tx() and human svcOn project after the principal claim and before the business callback; set_config is transaction-local", () => {
  const db = read("src/server/db.ts");
  const body = (name: string) => db.slice(db.indexOf(`export async function ${name}`), db.indexOf("\n}\n", db.indexOf(`export async function ${name}`)));
  // The business callback runs inside withUsageTransaction, after the role switch.
  for (const name of ["tx", "svcOn"]) {
    const fn = body(name);
    const sub = fn.indexOf("request.jwt.claim.sub"), projection = fn.indexOf("projectSessionContext(client, bearer)"), work = fn.indexOf("withUsageTransaction(client");
    assert.ok(sub > 0 && sub < projection && projection < work, name);
  }
  assert.match(body("svcOn"), /if \(userId\) \{[\s\S]*projectSessionContext[\s\S]*\} else \{/, "system svc (no user) projects nothing");
  // The merged and standalone statements share both transaction-local settings.
  const projection = db.slice(db.indexOf("const SESSION_PROJECTION"), db.indexOf("async function pinOrg"));
  assert.equal(projection.match(/set_config\('app\.(?:session_id|context_revision)', coalesce\(max\([a-z.:_]+\), ''\), true\)/g)?.length, 2);
  assert.doesNotMatch(projection, /\b(INSERT|UPDATE|DELETE)\b|FOR (UPDATE|SHARE)/);
  assert.match(body("projectSessionContext"), /\$\{SESSION_PROJECTION\}\s+FROM app\.b041_bearer_projection\(\$1\) p/);
  assert.match(projection, /\$\{SESSION_PROJECTION\} FROM app\.b041_bearer_projection\(\$3\) p/);
  assert.match(body("tx"), /const project = bearer && UUID_TEXT\.test\(userId\);/);
  assert.match(body("tx"), /await setOrgContext\(client, scope, project \? bearer : null\)/);
  assert.match(body("tx"), /if \(project\) await projectSessionContext/);
  assert.match(body("svcOn"), /if \(bearer && UUID_TEXT\.test\(userId\)\) await projectSessionContext/);
});

test("every session mint passes through createSessionOn, which writes the context on the same client", () => {
  const auth = read("src/server/auth.ts");
  const mint = auth.slice(auth.indexOf("export async function createSessionOn"), auth.indexOf("export async function createSession("));
  const pick = mint.indexOf("pickMintContextOn(client, userId, context)"), insert = mint.indexOf("INSERT INTO auth_sessions");
  assert.ok(pick > 0 && pick < insert && insert < mint.indexOf("insertMintContextOn(client, inserted.rows[0].id, userId, pick)"), "pick/lock, session, context");
  const create = auth.slice(auth.indexOf("export async function createSession("), auth.indexOf("async function openChallenge"));
  // Spec-Change: person-lock.ts. A session is always made in one transaction that holds the person's row, with or
  // without a context (before: a single autocommit INSERT when there was no context).
  const begin = create.indexOf("signInTx(userId, relied, async (client) =>"), again = create.indexOf("if (step?.on) throw new SignInAgain()");
  const withContext = create.indexOf("createSessionOn(client, userId, remember, meta, context)");
  assert.ok(begin > 0 && begin < again && again < withContext, "a session and its context are written in one transaction");
  const held = auth.slice(auth.indexOf("async function signInTx"), auth.indexOf("export async function createSession("));
  assert.ok(held.indexOf("inTx(") > 0 && held.indexOf("inTx(") < held.indexOf("lockPersonOn(client, userId, relied.mark)")
    && held.indexOf("lockPersonOn(") < held.indexOf("return run(client)"), "the person's row comes first");
  assert.ok(mint.indexOf("await lockPersonOn(client, userId)") > 0 && mint.indexOf("await lockPersonOn(client, userId)") < pick, "person, then context, then session");
  // Plan §1b mint sites: sign-in, MFA completion, portal and team invite, five signup paths, LINE.
  const sources = ["src/server/auth.ts", "src/server/signup.ts", "src/server/line/login-link.ts"].map(read).join("\n");
  assert.equal(sources.match(/INSERT INTO auth_sessions/g)?.length, 1, "one Email/LINE insert site");
  // Spec-Change: person-lock.ts. Both pass on what the sign-in relied on; the context is the same.
  assert.match(auth, /createSession\(saved\.userId, true, meta, \{ hint: \{ role: kind, orgId: row\.org_id \} \}, \{ mark: saved\.mark \}\)/);
  assert.match(auth, /createSession\(userId, true, meta, \{ hint: \{ role: "staff", orgId: row\.org_id \} \}, relied\)/);
  // Spec-Change: DESIGN-r3 §3/§4/§10 B-041 S-a2.5: the LINE mint carries the verified flow and its proof lineage (owner,
  // generation), and a rotation keeps the superseded session's expiry.
  assert.match(read("src/server/line/login-link.ts"), /createSessionOn\(c, userId, false, meta, \{\n  lineage: \{ method: "line", identityId, flowId: f\.id, ownerId: f\.b041_owner_id \?\? null, ownerGeneration: f\.b041_owner_generation \?\? null \},\n  hint: \{ role: f\.persona, orgId: f\.org_id \},\n \}/);
});

test("mint context: pick (and lock a staff member row) before the session INSERT, then one guarded INSERT; nothing without a method", async () => {
  const calls: [string, unknown[]][] = [];
  let rows: Record<string, unknown>[] = [];
  const client = { query: async (sql: string, params: unknown[]) => { calls.push([sql, params]); return { rows: sql.includes("FOR SHARE") ? [{ ok: true }] : rows }; } } as never;
  assert.equal(await pickMintContextOn(client, "u", { lineage: { method: "none" } }), null);
  assert.deepEqual(calls, []);
  assert.equal(await pickMintContextOn(client, "u"), null, "no unambiguous grant");
  // Spec-Change: DESIGN-r3 §3/§4/§10 B-041 S-a2.5: the pick also binds the LINE proof's owner and generation ($6, $7).
  assert.deepEqual(calls[0][1], ["u", null, null, "email", null, null, null]);
  assert.match(calls[0][0], /app\.b041_account_grants\(\$1::uuid\)/);
  assert.match(calls[0][0], /\(SELECT count\(\*\) FROM g\)=1/, "no hint: only an unambiguous single grant");
  assert.doesNotMatch(calls[0][0], /unit_id|lease_id/, "the mint never selects a unit or lease");
  rows = [{ active_role: "staff", org_id: ORG, environment: "live", member_id: "m", owner_id: null, owner_generation: null }];
  const pick = await pickMintContextOn(client, "u", { hint: { role: "staff", orgId: ORG } });
  assert.deepEqual(calls[1][1], ["u", "staff", ORG, "email", null, null, null]);
  assert.deepEqual(calls[2], ["SELECT status::text='active' AS ok FROM public.org_members WHERE id=$1::uuid FOR SHARE", ["m"]], "member lock before the session INSERT");
  assert.deepEqual(pick, { role: "staff", orgId: ORG, environment: "live", memberId: "m", ownerId: null, ownerGeneration: null, method: "email" });
  await pickMintContextOn(client, "u", { lineage: { method: "line", identityId: "i" }, hint: { role: "tenant", orgId: ORG } });
  assert.deepEqual(calls[3][1], ["u", "tenant", ORG, "line", "i", null, null]);
  await pickMintContextOn(client, "u", { lineage: { method: "line", identityId: "i", ownerId: "o", ownerGeneration: "2" }, hint: { role: "tenant", orgId: ORG } });
  const owned = (calls as [string, unknown[]][]).filter(([, params]) => params.length === 7).at(-1)!;
  assert.deepEqual(owned[1], ["u", "tenant", ORG, "line", "i", "o", "2"]);
  assert.match(owned[0], /o\.id=\$6::uuid AND o\.generation=\$7::bigint/, "the proof's owner and generation, not a fresh lookup");
  calls.length = 0; rows = [{ revision: "1" }];
  assert.equal(await insertMintContextOn(client, "s", "u", null), null);
  assert.deepEqual(calls, []);
  assert.equal(await insertMintContextOn(client, "s", "u", pick), 1);
  assert.match(calls[0][0], /^INSERT INTO app\.session_contexts/);
  assert.deepEqual(calls[0][1], ["s", "u", "staff", ORG, "live", "m", "email", null, null]);
});

test("multi_login_context is strict: enabled === true and an array of UUID strings, else OFF", () => {
  assert.deepEqual(allowedOrgs({ enabled: true, allowed_org_ids: [ORG] }), [ORG]);
  for (const value of [null, undefined, "x", [], { enabled: "true", allowed_org_ids: [ORG] }, { enabled: 1, allowed_org_ids: [ORG] },
    { enabled: true }, { enabled: true, allowed_org_ids: ORG }, { enabled: true, allowed_org_ids: [ORG, 1] }, { enabled: true, allowed_org_ids: ["not-a-uuid"] }]) {
    assert.equal(allowedOrgs(value), null, JSON.stringify(value));
  }
});

test("switch body: exactly { id: '<role>:<org uuid>', revision: n >= 0 }; destinations are allowlisted", () => {
  assert.deepEqual(parseSwitch({ id: `tenant:${ORG}`, revision: 0 }), { role: "tenant", orgId: ORG, revision: 0 });
  assert.equal(contextId({ role: "vendor", orgId: ORG }), `vendor:${ORG}`);
  for (const body of [null, [], "x", { id: `tenant:${ORG}` }, { id: `tenant:${ORG}`, revision: -1 }, { id: `tenant:${ORG}`, revision: 1.5 },
    { id: `tenant:${ORG}`, revision: "1" }, { id: `admin:${ORG}`, revision: 1 }, { id: `tenant:${ORG.toUpperCase()}`, revision: 1 },
    { id: `tenant:${ORG}`, revision: 1, next: "https://evil.example" }, { id: `:${ORG}`, revision: 1 }, { id: "tenant", revision: 1 }]) {
    assert.equal(parseSwitch(body), null, JSON.stringify(body));
  }
  assert.deepEqual(CONTEXT_DESTINATION, { staff: "/m", tenant: "/t", owner: "/o", vendor: "/v" });
});

// Spec-Change: DESIGN-r3 §5/§6 (Codex review r1 BLOCKING #1 on 50233a48): the flag gate precedes the Origin check, so
// OFF or a failed lookup is a 404 before any request input; this test asserted the reverse order before.
test("account context gate order: session (no touch) -> consent -> flag -> same origin -> body", async () => {
  type Mode = { session?: boolean; consent?: boolean; flag?: "off" | "throw" | "on" };
  const run = async (method: "GET" | "POST", mode: Mode, headers: Record<string, string>) => {
    const sql: string[] = [];
    const handlers = createAccountContextHandlers({ log: () => {}, db: async fn => fn({ query: (async (text: string) => {
      sql.push(text);
      if (/^(BEGIN|COMMIT|ROLLBACK)/.test(text)) return { rows: [] };
      if (text.includes("FROM public.auth_sessions s")) return { rows: mode.session === false ? [] : [{ session_id: ORG, user_id: ORG,
        consent: mode.consent === false ? null : buildStoredConsent("signup") }] };
      if (text.includes("platform_settings")) {
        if (mode.flag === "throw") throw new Error("lookup failed");
        return { rows: [{ value: mode.flag === "on" ? { enabled: true, allowed_org_ids: [ORG] } : { enabled: false, allowed_org_ids: [] } }] };
      }
      if (text.includes("app.session_contexts") && mode.flag === "on") return { rows: [] };
      if (text.includes("b041_account_grants") && mode.flag === "on") return { rows: [{ active_role: "staff", org_id: ORG, environment: "live",
        member_id: ORG, org_name: "Org", staff_role: "admin" }] };
      throw new Error(`unexpected ${text}`);
    }) as never }) });
    const request = new Request(`http://localhost/api/account/${method === "GET" ? "contexts" : "context"}`,
      { method, headers, ...(method === "POST" ? { body: "{}" } : {}) });
    const response = await handlers[method](request);
    return { status: response.status, sql, bodyUsed: request.bodyUsed };
  };
  const cookie = { Cookie: "condola_session=t", Origin: "http://localhost" };
  for (const method of ["GET", "POST"] as const) {
    assert.deepEqual((await run(method, {}, { Origin: "http://localhost" })).sql, ["BEGIN READ ONLY", "COMMIT"], `${method}: no cookie, no query`);
    assert.equal((await run(method, {}, { Origin: "http://localhost" })).status, 401);
    assert.equal((await run(method, { session: false }, cookie)).status, 401);
    const consent = await run(method, { consent: false }, cookie);
    assert.equal(consent.status, 403);
    assert.ok(!consent.sql.some(s => s.includes("platform_settings")), `${method}: consent before the flag`);
    for (const text of consent.sql) assert.doesNotMatch(text, /UPDATE|last_active_at/, `${method}: no session touch`);
  }
  const evil = { Cookie: "condola_session=t", Origin: "http://evil.example", "Content-Type": "application/json" };
  for (const flag of ["off", "throw"] as const) {
    const off = await run("POST", { flag }, evil);
    assert.equal(off.status, 404, `cross-origin POST with the flag ${flag}: 404, not 403`);
    assert.equal(off.bodyUsed, false);
    assert.ok(!off.sql.some(s => s.includes("b041_account_grants")), `${flag}: no further read after the closed flag`);
  }
  const on = await run("POST", { flag: "on" }, evil);
  assert.equal(on.status, 403, "cross-origin POST with the flag ON: 403 after the gate");
  assert.equal(on.bodyUsed, false, "origin refusal before the body");
  assert.equal((await run("GET", { flag: "on" }, evil)).status, 200, "GET has no origin rule");
});
