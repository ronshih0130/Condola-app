import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import test, { mock } from "node:test";
import { Client } from "pg";
import { asApiRole } from "./esign/line-source-guard.test";
import { ORG_ID } from "./ids";
import { createLineHandlers, LINE_BROWSER_COOKIE, LINE_CSRF_COOKIE, LINE_FLOW_COOKIE, LINE_PKCE_COOKIE } from "./line/login-routes";
import { randomProof } from "./line/login-link";
import { resolveBoundLineEntry, unifiedEntryAdmission } from "./line/entry";
import { providerUserHash } from "./line/identity-hash";
import { phoneCookieNames, phoneSlot } from "./line/phone-return";
import { decryptRecipient } from "./line/recipient-crypto";
import { resetAndSeed } from "./seed";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import { phoneInvitation, seedPhoneTenant } from "./test-phone-tenant";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const origin = "https://app.condola.app", saved = { ...process.env };
const secret = randomBytes(32).toString("hex"), pepper = randomBytes(32).toString("hex"), channelToken = randomBytes(24).toString("hex");
const resolve = async () => ({ secret, identityPepper: pepper, destination: "fixture" });
let db: Client, clone: Awaited<ReturnType<typeof cloneTestDatabase>>, contact: string, lease: string, sub: string, channel: string, provider: string;
let asked: { url: string; authorization: string | null }[], answer: () => Response | Promise<Response>;
const hash = () => providerUserHash(provider, sub, pepper);
const profile = (userId = sub) => Response.json({ displayName: "Fixture", userId });
const unknown = () => Response.json({ message: "Not found" }, { status: 404 });

function idToken(nonce?: string) {
  const now = Math.floor(Date.now() / 1000);
  const raw = [{ alg: "HS256", typ: "JWT" }, { iss: "https://access.line.me", aud: "plt59-local", sub, nonce, iat: now - 1, exp: now + 300 }]
    .map(part => Buffer.from(JSON.stringify(part)).toString("base64url")).join(".");
  return `${raw}.${createHmac("sha256", secret).update(raw).digest("base64url")}`;
}
async function friendSwitch(value: object, own: unknown = true) {
  await db.query("INSERT INTO platform_settings(key,value) VALUES('line_friend_check',$1::jsonb) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [JSON.stringify(value)]);
  await db.query("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object('line_friend_check',$2::jsonb) WHERE id=$1", [ORG_ID, JSON.stringify(own)]);
}
const on = (more = {}) => friendSwitch({ enabled: true, allowed_org_ids: [ORG_ID], ...more });
const take = (jar: Map<string, string>, response: Response) => {
  for (const header of response.headers.getSetCookie()) {
    const [name, value] = header.split(";")[0].split("=");
    if (value) jar.set(name, value); else jar.delete(name);
  }
};
const cookies = (jar: Map<string, string>) => Array.from(jar, ([name, value]) => `${name}=${value}`).join("; ");
const post = (path: string, jar: Map<string, string>, csrf: string, body: Record<string, string>, agent = "Macintosh Safari") => new Request(origin + path, {
  method: "POST", headers: { "Content-Type": "application/json", Origin: origin, Cookie: cookies(jar), "user-agent": agent }, body: JSON.stringify({ ...body, csrf }) });

/** From the invitation to LINE's answer, in one browser. LINE itself is synthetic. */
async function returned(kind: "phone" | "computer") {
  const { token } = await phoneInvitation(db, contact, lease), jar = new Map<string, string>();
  let address: URL, nonce = "", finish: Record<string, string>;
  const handlers = createLineHandlers({ resolveSecret: resolve, exchangeCode: async () => idToken(nonce) });
  if (kind === "phone") {
    const response = await handlers.flows(post("/api/line/flows", jar, "", { purpose: "invite", inviteToken: token, handoff: "authorize" }, "iPhone Mobile Safari"));
    assert.equal(response.status, 201);
    take(jar, response);
    address = new URL((await response.json()).url);
  } else {
    jar.set(LINE_BROWSER_COOKIE, randomProof()); jar.set(LINE_CSRF_COOKIE, randomProof());
    const response = await handlers.flows(post("/api/line/flows", jar, jar.get(LINE_CSRF_COOKIE)!, { purpose: "invite", inviteToken: token }));
    assert.equal(response.status, 201);
    const { flow } = await response.json();
    const started = await handlers.start(new Request(`${origin}/api/line/login/start?flow=${flow}`, { headers: { cookie: cookies(jar) } }));
    assert.equal(started.status, 302);
    take(jar, started);
    address = new URL(started.headers.get("location")!);
  }
  nonce = address.searchParams.get("nonce")!;
  const state = address.searchParams.get("state")!, slot = phoneSlot(state), names = phoneCookieNames(slot);
  const back = await handlers.callback(new Request(`${origin}/api/line/login/callback?${new URLSearchParams({ state, code: "fixture", friendship_status_changed: "true" })}`,
    { headers: { cookie: cookies(jar), accept: "text/html" } }));
  assert.equal(back.status, 303);
  assert.equal(asked.length, 0, "nobody is linked yet");
  take(jar, back);
  if (kind === "phone") finish = { flow: `line-${slot}` };
  else finish = { flow: jar.get(LINE_FLOW_COOKIE)! };
  const subject = kind === "phone" ? names.subject : "condola_line_subject", csrf = jar.get(kind === "phone" ? names.csrf : LINE_CSRF_COOKIE)!;
  const join = async () => {
    const response = await handlers.accept(post("/api/line/invites/accept", jar, csrf, { ...finish, consentTextKey: "line.binding.v1", portalConsent: "true" }));
    assert.equal(response.status, 200, await response.clone().text());
    return response;
  };
  return { address, jar, subject, join, back };
}
const state = async () => (await db.query(`SELECT i.friend_state,i.friend_state_at,i.line_answered_at,l.is_friend,l.friend_event_at,r.recipient_id
  FROM line_account_links l JOIN app.b033_line_identities i ON i.id=l.login_identity_id LEFT JOIN app.b137_line_recipients r ON r.link_id=l.id
  WHERE l.contact_id=$1 AND l.status='linked'`, [contact])).rows[0];
const signIn = async () => {
  const admission = await unifiedEntryAdmission();
  assert.ok(admission);
  assert.ok(await resolveBoundLineEntry(admission, idToken(), undefined, resolve));
};

test.before(async () => {
  clone = await cloneTestDatabase();
  db = new Client({ connectionString: process.env.DATABASE_URL }); await db.connect();
  Object.assign(process.env, { ESIGN_EMAIL_SECRET: randomBytes(32).toString("hex"), LINE_RECIPIENT_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
    LINE_MESSAGING_TOKENS: JSON.stringify({ FRIEND_TEST_REF: channelToken }) });
  mock.method(globalThis, "fetch", async (url: string | URL | Request, init?: RequestInit) => {
    asked.push({ url: String(url), authorization: new Headers(init?.headers).get("authorization") });
    assert.equal(init?.method ?? "GET", "GET");
    return answer();
  });
});
test.beforeEach(async () => {
  Object.assign(process.env, { DEMO_MODE: "true", ID_DOC_ENCRYPTION_KEY: randomBytes(32).toString("hex") });
  await resetAndSeed();
  Object.assign(process.env, { DEMO_MODE: "false", LINE_PLATFORM_ENABLED: "true" });
  sub = "U" + randomBytes(16).toString("hex"); asked = []; answer = () => profile();
  ({ contact, lease } = await seedPhoneTenant(db));
  ({ id: channel, line_provider_id: provider } = (await db.query("UPDATE line_channels SET messaging_access_token_ref='FRIEND_TEST_REF' WHERE mode='platform_default' AND is_active RETURNING id,line_provider_id")).rows[0]);
  await db.query("SELECT app.b033_channel_verify($1)", [channel]);
  await on();
});
test.after(async () => {
  mock.restoreAll(); await db?.end(); await clone?.cleanup();
  for (const key of ["DEMO_MODE", "ID_DOC_ENCRYPTION_KEY", "LINE_PLATFORM_ENABLED", "ESIGN_EMAIL_SECRET", "LINE_RECIPIENT_ENCRYPTION_KEY", "LINE_MESSAGING_TOKENS"])
    if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
});

for (const kind of ["phone", "computer"] as const) test(`PLT-55 a friend who joins from a ${kind} can be reached at once`, async () => {
  const joining = await returned(kind), sealed = decodeURIComponent(joining.jar.get(joining.subject)!);
  const header = joining.back.headers.getSetCookie().find(value => value.startsWith(joining.subject + "="))!;
  assert.match(header, /HttpOnly/); assert.match(header, /Secure/);
  assert.ok(!header.includes(sub));
  assert.equal(await decryptRecipient(sealed, { providerId: provider, providerUserHash: hash() }), sub);
  const response = await joining.join();
  assert.ok(response.headers.getSetCookie().some(value => value.startsWith(`${joining.subject}=;`)), "used up");
  assert.deepEqual(asked, [{ url: `https://api.line.me/v2/bot/profile/${sub}`, authorization: `Bearer ${channelToken}` }]);
  const now = await state();
  assert.equal(now.friend_state, true); assert.equal(now.is_friend, true);
  assert.deepEqual(now.friend_event_at, now.friend_state_at);
  assert.deepEqual(now.line_answered_at, now.friend_state_at);
  assert.equal(await decryptRecipient(now.recipient_id, { providerId: provider, providerUserHash: hash() }), sub);
  await signIn();
  assert.equal(asked.length, 1, "known: not asked again");
});

test("PLT-55 any other answer changes nothing, and the join is the same", async () => {
  const answers: [string, () => Response | Promise<Response>][] = [["404", unknown], ["429", () => Response.json({}, { status: 429 })],
    ["another person", () => profile("U" + "0".repeat(32))], ["no JSON", () => new Response("<html>")], ["timeout", () => Promise.reject(new DOMException("", "TimeoutError"))]];
  const joining = await returned("phone");
  answer = unknown;
  await joining.join();
  for (const [name, next] of answers) {
    answer = next; asked = [];
    await signIn();
    assert.equal(asked.length, 1, name);
    const now = await state();
    assert.deepEqual([now.friend_state, now.friend_state_at, now.is_friend, now.friend_event_at], [false, null, false, null], name);
    assert.ok(now.recipient_id, "the address is kept for the day they add the account");
  }
  answer = () => profile();
  await signIn();
  assert.equal((await state()).is_friend, true, "found at the next sign-in");
});

test("PLT-55 off: nobody is asked, and LINE's address is as before", async () => {
  const cases: [string, object, unknown][] = [["platform", { enabled: false, allowed_org_ids: [ORG_ID], prompt: true }, true], ["list", { enabled: true, allowed_org_ids: [], prompt: true }, true],
    ["company", { enabled: true, allowed_org_ids: [ORG_ID], prompt: true }, false], ["words", { enabled: "true", allowed_org_ids: ORG_ID, prompt: "true" }, "true"]];
  for (const [name, value, own] of cases) {
    await friendSwitch(value, own);
    const joining = await returned("phone");
    assert.equal(joining.address.searchParams.has("bot_prompt"), false, name);
    assert.equal(joining.jar.has(joining.subject), false, name);
  }
  const joining = await returned("phone");
  await joining.join();
  await signIn();
  assert.deepEqual(asked, []);
  assert.equal((await state()).is_friend, false);
});

test("PLT-55 the add-friend option is asked for only with an invitation, and only when `prompt` is on", async () => {
  assert.equal((await returned("phone")).address.searchParams.has("bot_prompt"), false, "the check alone doesn't need it");
  await on({ prompt: true });
  for (const kind of ["phone", "computer"] as const) assert.equal((await returned(kind)).address.searchParams.get("bot_prompt"), "normal", kind);
  const jar = new Map([[LINE_BROWSER_COOKIE, randomProof()], [LINE_CSRF_COOKIE, randomProof()]]), handlers = createLineHandlers({ resolveSecret: resolve });
  const created = await handlers.flows(post("/api/line/flows", jar, jar.get(LINE_CSRF_COOKIE)!, { purpose: "login", orgId: ORG_ID, persona: "tenant" }));
  assert.equal(created.status, 201);
  const started = await handlers.start(new Request(`${origin}/api/line/login/start?flow=${(await created.json()).flow}`, { headers: { cookie: cookies(jar) } }));
  assert.equal(started.status, 302);
  assert.ok(started.headers.getSetCookie().some(value => value.startsWith(LINE_PKCE_COOKIE)));
  assert.equal(new URL(started.headers.get("location")!).searchParams.has("bot_prompt"), false, "sign-in");
});

test("PLT-55 leaving the account is newer than the question", async () => {
  const event = (type: "follow" | "unfollow", at: Date) => db.query("SELECT app.b033_webhook_record($1,$2,$3,$4,$5,$6)", [channel, randomProof(), type, at, hash(), type === "follow"]);
  const joining = await returned("phone");
  answer = async () => { await event("unfollow", new Date()); return profile(); };
  await joining.join();
  const left = await state();
  assert.deepEqual([left.friend_state, left.is_friend, left.recipient_id], [false, false, null]);
  // They add the account again, and that event is lost: the next sign-in finds out and keeps the address again.
  answer = () => profile();
  await signIn();
  const again = await state();
  assert.deepEqual([again.friend_state, again.is_friend], [true, true]);
  assert.ok(again.recipient_id);
  await event("unfollow", new Date());
  assert.deepEqual([(await state()).is_friend, (await state()).recipient_id], [false, null]);
  // A stale or future question writes nothing.
  for (const minutes of [-10, 10]) assert.equal((await db.query("SELECT app.line_friend_confirmed($1,$2,clock_timestamp()+$3*interval '1 minute') ok", [channel, hash(), minutes])).rows[0].ok, false);
});

test("PLT-55 a missing, damaged or foreign seal leaves the join as it was", async () => {
  for (const name of ["missing", "damaged", "foreign"]) {
    const other = name === "foreign" ? await returned("phone").then(from => from.jar.get(from.subject)!) : "";
    if (name === "foreign") sub = "U" + randomBytes(16).toString("hex");
    const joining = await returned("phone");
    if (name === "missing") joining.jar.delete(joining.subject);
    else joining.jar.set(joining.subject, name === "damaged" ? "v1%3A" + "A".repeat(82) : other);
    await joining.join();
    const now = await state();
    assert.deepEqual([now.is_friend, now.recipient_id, asked.length], [false, null, 0], name);
    await db.query("DELETE FROM line_account_links WHERE contact_id=$1", [contact]);
    await db.query("UPDATE contacts SET user_id=NULL,email=$2 WHERE id=$1", [contact, `friend-${randomProof().toLowerCase()}@example.test`]);
    sub = "U" + randomBytes(16).toString("hex");
  }
});

test("PLT-55 only the server may ask or write", async () => {
  const calls = [`app.line_friend_check_on('${ORG_ID}')`, `app.line_friend_unknown('${ORG_ID}','${channel}','${hash()}')`, `app.line_friend_confirmed('${channel}','${hash()}',now())`];
  for (const role of ["anon", "authenticated", "service_role"] as const) for (const call of calls) {
    await db.query("BEGIN");
    try {
      await asApiRole(db, role);
      const run = db.query(`SELECT ${call}`);
      if (role === "service_role") await run; else await assert.rejects(run, { code: "42501" }, `${role} ${call}`);
    } finally { await db.query("ROLLBACK"); }
  }
});
