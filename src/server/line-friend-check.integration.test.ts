import "./legal-texts-test-loader";
import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import test, { mock } from "node:test";
import { inspect } from "node:util";
import { Client } from "pg";
import { asApiRole } from "./esign/line-source-guard.test";
import { ORG_ID, USERS } from "./ids";
import { createLineHandlers, LINE_BROWSER_COOKIE, LINE_CSRF_COOKIE, LINE_FLOW_COOKIE } from "./line/login-routes";
import { randomProof } from "./line/login-link";
import { resolveBoundLineEntry, resolveLiffEntry, unifiedEntryAdmission } from "./line/entry";
import { providerUserHash } from "./line/identity-hash";
import { createWebhookPost } from "./line/webhook";
import { phoneCookieNames, phoneSlot } from "./line/phone-return";
import { decryptRecipient } from "./line/recipient-crypto";
import { resetAndSeed } from "./seed";
import { shownTerms } from "./shown-terms";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import { phoneInvitation, seedPhoneTenant } from "./test-phone-tenant";
import { totpCode } from "./totp";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const origin = "https://app.condola.app", saved = { ...process.env };
const secret = randomBytes(32).toString("hex"), pepper = randomBytes(32).toString("hex"), userToken = randomBytes(24).toString("hex");
const resolve = async () => ({ secret, identityPepper: pepper, destination: "fixture" });
let db: Client, clone: Awaited<ReturnType<typeof cloneTestDatabase>>, contact: string, lease: string, sub: string, channel: string, provider: string;
let asked: { url: string; authorization: string | null }[], answer: () => Response | Promise<Response>;
const hash = () => providerUserHash(provider, sub, pepper);
const says = (friendFlag: unknown) => () => Response.json({ friendFlag });
/** `profile` puts these into the ID token. None of them may ever arrive in the database or a log. */
const personal = { name: "LINE display name for this test only", picture: "https://profile.example.invalid/p.jpg" };

function idToken(nonce?: string) {
  const now = Math.floor(Date.now() / 1000);
  const raw = [{ alg: "HS256", typ: "JWT" }, { iss: "https://access.line.me", aud: "plt59-local", sub, nonce, iat: now - 1, exp: now + 300, ...personal }]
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
const post = (path: string, jar: Map<string, string>, csrf: string, body: Record<string, string>, agent = "Macintosh Safari", more = {}) => new Request(origin + path, {
  method: "POST", headers: { ...more, "Content-Type": "application/json", Origin: origin, Cookie: cookies(jar), "user-agent": agent }, body: JSON.stringify({ ...body, csrf }) });

/** From the invitation to LINE's answer, in one browser. LINE itself is synthetic. */
async function returned(kind: "phone" | "computer", page: "new" | "old" = "new") {
  const { token } = await phoneInvitation(db, contact, lease), jar = new Map<string, string>();
  let address: URL, nonce = "", mailed = "", finish: Record<string, string>;
  const handlers = createLineHandlers({ sendJoinMail: async message => { mailed = /(\d{6})/.exec(message.text)![1]; return { ok: true, messageId: "local", provider: "cloudflare" }; }, resolveSecret: resolve, exchangeCode: async ({ onAccessToken }) => { onAccessToken?.(userToken); return idToken(nonce); } });
  if (kind === "phone") {
    const response = await handlers.flows(post("/api/line/flows", jar, "", { purpose: "invite", inviteToken: token, handoff: "authorize" }, "iPhone Mobile Safari",
      page === "new" ? { "x-condola-line-permissions": "profile" } : {}));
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
  take(jar, back);
  if (kind === "phone") finish = { flow: `line-${slot}` };
  else finish = { flow: jar.get(LINE_FLOW_COOKIE)! };
  const subject = kind === "phone" ? names.subject : "condola_line_subject", csrf = jar.get(kind === "phone" ? names.csrf : LINE_CSRF_COOKIE)!;
  const join = async (more: Record<string, string> = {}, status = 200) => {
    const response = await handlers.accept(post("/api/line/invites/accept", jar, csrf, { ...finish, consentTextKey: "line.binding.v1", portalConsent: "true", shownTerms: await shownTerms(), ...more }));
    assert.equal(response.status, status, await response.clone().text());
    return response;
  };
  /** The code from the mail, for an account that somebody uses already. */
  const mail = async () => {
    const response = await handlers.accept(post("/api/line/invites/accept", jar, csrf, { ...finish, emailAction: "send" }));
    assert.equal(response.status, 200, await response.clone().text());
    return mailed;
  };
  return { address, jar, subject, join, mail, back };
}
const state = async () => (await db.query(`SELECT i.friend_state,i.friend_state_at,l.is_friend,l.friend_event_at,r.recipient_id
  FROM line_account_links l JOIN app.b033_line_identities i ON i.id=l.login_identity_id LEFT JOIN app.b137_line_recipients r ON r.link_id=l.id
  WHERE l.contact_id=$1 AND l.status='linked'`, [contact])).rows[0];
/** Inside LINE: the page brings an ID token and nothing the server could ask LINE with. */
const insideLine = async () => {
  const admission = await unifiedEntryAdmission();
  assert.ok(admission);
  assert.ok(await resolveBoundLineEntry(admission, idToken(), undefined, resolve));
};
/** The LINE button on the sign-in page, up to LINE's answer. */
async function signIn() {
  const jar = new Map([[LINE_BROWSER_COOKIE, randomProof()], [LINE_CSRF_COOKIE, randomProof()]]);
  let nonce = "";
  const handlers = createLineHandlers({ resolveSecret: resolve, exchangeCode: async ({ onAccessToken }) => { onAccessToken?.(userToken); return idToken(nonce); } });
  const created = await handlers.flows(post("/api/line/flows", jar, jar.get(LINE_CSRF_COOKIE)!, { purpose: "login", orgId: ORG_ID, persona: "tenant" }));
  assert.equal(created.status, 201);
  const started = await handlers.start(new Request(`${origin}/api/line/login/start?flow=${(await created.json()).flow}`, { headers: { cookie: cookies(jar) } }));
  assert.equal(started.status, 302);
  take(jar, started);
  const address = new URL(started.headers.get("location")!);
  nonce = address.searchParams.get("nonce")!;
  const back = await handlers.callback(new Request(`${origin}/api/line/login/callback?${new URLSearchParams({ state: address.searchParams.get("state")!, code: "fixture" })}`,
    { headers: { cookie: cookies(jar), accept: "text/html" } }));
  assert.ok(back.headers.getSetCookie().some(value => value.startsWith("condola_session=")), "signed in");
  return address;
}

test.before(async () => {
  clone = await cloneTestDatabase();
  db = new Client({ connectionString: process.env.DATABASE_URL }); await db.connect();
  Object.assign(process.env, { ESIGN_EMAIL_SECRET: randomBytes(32).toString("hex"), LINE_RECIPIENT_ENCRYPTION_KEY: randomBytes(32).toString("base64") });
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
  sub = "U" + randomBytes(16).toString("hex"); asked = []; answer = says(true);
  ({ contact, lease } = await seedPhoneTenant(db));
  ({ id: channel, line_provider_id: provider } = (await db.query("SELECT id,line_provider_id FROM line_channels WHERE mode='platform_default' AND is_active")).rows[0]);
  await db.query("SELECT app.b033_channel_verify($1)", [channel]);
  await on();
});
test.after(async () => {
  mock.restoreAll(); await db?.end(); await clone?.cleanup();
  for (const key of ["DEMO_MODE", "ID_DOC_ENCRYPTION_KEY", "LINE_PLATFORM_ENABLED", "ESIGN_EMAIL_SECRET", "LINE_RECIPIENT_ENCRYPTION_KEY"])
    if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
});

const QUESTION = () => ({ url: "https://api.line.me/friendship/v1/status", authorization: `Bearer ${userToken}` });

for (const kind of ["phone", "computer"] as const) test(`PLT-55 a friend who joins from a ${kind} can be reached at once`, async () => {
  const joining = await returned(kind), sealed = decodeURIComponent(joining.jar.get(joining.subject)!);
  assert.equal(joining.address.searchParams.get("scope"), "openid profile");
  assert.deepEqual(asked, [QUESTION()], "once, with this sign-in's own token");
  assert.equal(await state(), undefined, "nothing is kept about a person who hasn't joined, except on the sign-in's own row");
  const header = joining.back.headers.getSetCookie().find(value => value.startsWith(joining.subject + "="))!;
  assert.match(header, /HttpOnly/); assert.match(header, /Secure/);
  assert.ok(!header.includes(sub));
  assert.equal(await decryptRecipient(sealed, { providerId: provider, providerUserHash: hash() }), sub);
  const response = await joining.join();
  assert.ok(response.headers.getSetCookie().some(value => value.startsWith(`${joining.subject}=;`)), "used up");
  const now = await state();
  assert.equal(now.friend_state, true); assert.equal(now.is_friend, true);
  assert.ok(now.friend_event_at);
  assert.equal(now.friend_state_at, null, "that day belongs to LINE's events");
  assert.equal(await decryptRecipient(now.recipient_id, { providerId: provider, providerUserHash: hash() }), sub);
  assert.equal(asked.length, 1, "the join asks nothing");
});

test("PLT-55 a clear no is kept with its day and no address; the next sign-in can turn it into a yes, and back", async () => {
  answer = says(false);
  await (await returned("phone")).join();
  const no = await state();
  assert.deepEqual([no.friend_state, no.is_friend, no.recipient_id], [false, false, null]);
  assert.ok(no.friend_event_at);
  answer = says(true);
  assert.equal((await signIn()).searchParams.get("scope"), "openid profile");
  const yes = await state();
  assert.deepEqual([yes.friend_state, yes.is_friend], [true, true]);
  assert.ok(yes.recipient_id);
  assert.ok(yes.friend_event_at > no.friend_event_at);
  answer = says(false);
  await signIn();
  assert.deepEqual([(await state()).is_friend, (await state()).recipient_id], [false, null]);
  await db.query("SELECT app.b033_webhook_record($1,$2,'follow',clock_timestamp(),$3,true)", [channel, randomProof(), hash()]);
  assert.equal((await state()).is_friend, true, "adding the account counts without a sign-in");
});

test("PLT-55 no clear answer: nobody counts as a friend, and the join and the sign-in are the same", async () => {
  const answers: [string, () => Response | Promise<Response>][] = [["403", () => Response.json({ message: "no permission" }, { status: 403 })], ["429", () => Response.json({}, { status: 429 })],
    ["words", says("true")], ["empty", () => Response.json({})], ["no JSON", () => new Response("<html>")], ["timeout", () => Promise.reject(new DOMException("", "TimeoutError"))]];
  answer = answers[0][1];
  await (await returned("phone")).join();
  for (const [name, next] of answers) {
    answer = next; asked = [];
    await signIn();
    assert.equal(asked.length, 1, name);
    const now = await state();
    assert.deepEqual([now.friend_state, now.friend_state_at, now.is_friend, now.friend_event_at], [false, null, false, null], name);
    assert.ok(now.recipient_id, "the address is kept for the day they add the account");
  }
  answer = says(true);
  await signIn();
  // An error later doesn't undo what is known.
  answer = answers[0][1];
  await signIn();
  assert.equal((await state()).is_friend, true);
});

test("PLT-55 the browser never waits for LINE, and no transaction is open while LINE is asked", async () => {
  const worker = Symbol.for("__cloudflare-context__"), globals = globalThis as Record<symbol, unknown>, work: Promise<unknown>[] = [];
  let release!: (value: Response) => void;
  answer = () => new Promise(resolve => { release = resolve; });
  globals[worker] = { ctx: { waitUntil: (p: Promise<unknown>) => { work.push(p); } } };
  try {
    const joining = await returned("phone");
    assert.equal(asked.length, 1);
    assert.equal((await db.query(`SELECT count(*)::int n FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid()
      AND state LIKE 'idle in transaction%'`)).rows[0].n, 0);
    await joining.join();
    assert.equal((await state()).is_friend, false);
    release(says(true)());
    await Promise.all(work);
    const now = await state();
    assert.equal(now.is_friend, true, "the answer still counts when it comes after the join");
    assert.ok(now.recipient_id);
  } finally { delete globals[worker]; }
});

test("PLT-55 a page from before the release gets the short list and works as before", async () => {
  const joining = await returned("phone", "old");
  assert.equal(joining.address.searchParams.get("scope"), "openid");
  assert.equal([...joining.address.searchParams].length, 8);
  await joining.join();
  assert.ok(await state());
});

test("PLT-55 opening the app inside LINE asks nothing by itself", async () => {
  answer = says(false);
  await (await returned("phone")).join();
  asked = []; answer = says(true);
  await insideLine();
  assert.deepEqual(asked, []);
  assert.equal((await state()).is_friend, false);
});

/** What the page inside LINE does: a sign-in with an ID token, then its answer with the same token. */
async function insidePage(friend: string, over: { token?: () => string; browser?: string; csrf?: string; age?: string | null } = {}) {
  const jar = new Map([[LINE_BROWSER_COOKIE, randomProof()], [LINE_CSRF_COOKIE, randomProof()]]), csrf = jar.get(LINE_CSRF_COOKIE)!;
  const handlers = createLineHandlers({ resolveSecret: resolve });
  const { flow } = await (await handlers.flows(post("/api/line/flows", jar, csrf, { purpose: "login", orgId: ORG_ID, persona: "tenant" }))).json();
  assert.equal((await handlers.session(post("/api/line/session", jar, csrf, { flow, idToken: idToken() }))).status, 200);
  if (over.browser) jar.set(LINE_BROWSER_COOKIE, over.browser);
  return handlers.friendship(post("/api/line/friendship", jar, over.csrf ?? csrf, { flow, idToken: (over.token ?? idToken)(), friend, ...(over.age === null ? {} : { age: over.age ?? "40" }) }));
}
const known = async () => { const now = await state(); return [now.friend_state, now.is_friend, now.recipient_id !== null]; };

test("PLT-55 inside LINE the page's yes or no counts for the person its ID token proves", async () => {
  answer = () => Response.json({}, { status: 403 });
  await (await returned("phone")).join();
  asked = [];
  assert.equal((await insidePage("true")).status, 200);
  assert.deepEqual(await known(), [true, true, true]);
  await db.query("UPDATE line_account_links SET friend_event_at=friend_event_at-interval '1 hour' WHERE contact_id=$1", [contact]);
  assert.equal((await insidePage("false")).status, 200);
  assert.deepEqual(await known(), [true, false, false], "no in this company; the identity all companies share changes only with LINE's events");
  assert.deepEqual(asked, [], "the server asks LINE nothing here");
});

test("PLT-55 inside LINE nothing else is taken: another word, another person's token, another browser, no switch", async () => {
  answer = () => Response.json({}, { status: 403 });
  await (await returned("phone")).join();
  const before = [false, false, true];
  for (const friend of ["yes", "1", "TRUE", ""]) assert.equal((await insidePage(friend)).status, 400, friend);
  assert.equal((await insidePage("true", { csrf: randomProof() })).status, 403);
  await insidePage("true", { browser: randomProof() });
  const own = sub;
  await insidePage("true", { token: () => { sub = "U" + "0".repeat(32); const other = idToken(); sub = own; return other; } });
  assert.equal((await insidePage("true", { token: () => idToken() + "x" })).status, 401);
  assert.deepEqual(await known(), before);
  await friendSwitch({ enabled: false, allowed_org_ids: [ORG_ID] });
  assert.equal((await insidePage("true")).status, 200);
  assert.deepEqual(await known(), before);
});

test("PLT-55 inside LINE a block that LINE reported stays, whatever the page says", async () => {
  answer = says(true);
  await (await returned("phone")).join();
  await db.query("SELECT app.b033_webhook_record($1,$2,'unfollow',clock_timestamp(),$3,false)", [channel, randomProof(), hash()]);
  await insidePage("true");
  assert.deepEqual(await known(), [false, false, false]);
});

test("PLT-55 inside LINE a page that says no age, or one that is too old or impossible, changes nothing", async () => {
  answer = says(true);
  await (await returned("phone")).join();
  // They opened the page, left the account, and sent the page's form a minute and a half later.
  await db.query("UPDATE line_account_links SET friend_event_at=friend_event_at-interval '1 hour' WHERE contact_id=$1", [contact]);
  await db.query("SELECT app.b033_webhook_record($1,$2,'unfollow',clock_timestamp()-interval '90 seconds',$3,false)", [channel, randomProof(), hash()]);
  for (const age of [null, "-1", "", "1.5", "1e3", "+5", " 5", "NaN", "10001", "95000", "9".repeat(30)]) {
    assert.equal((await insidePage("true", { age })).status, 200, String(age));
    assert.deepEqual(await known(), [false, false, false], String(age));
  }
  // A fresh answer is newer than that event: they came back, and LINE's own event about it is still on its way.
  await insidePage("true", { age: "10000" });
  assert.deepEqual(await known(), [true, true, true]);
});

test("PLT-55 inside LINE the page's answer counts from before its question, however late it arrives", async () => {
  answer = () => Response.json({}, { status: 403 });
  await (await returned("phone")).join();
  await insidePage("true", { age: "8000" });
  const { rows: [{ seconds }] } = await db.query("SELECT extract(epoch FROM clock_timestamp()-friend_event_at)::float AS seconds FROM line_account_links WHERE contact_id=$1", [contact]);
  assert.ok(seconds >= 68 && seconds < 90, String(seconds));
});

/** The same person joins a further company on the same LINE channel, through the real join. */
async function joinsAnother() {
  const org = (await db.query("INSERT INTO organizations(name,country_code,default_currency,feature_flags) SELECT 'Joined later','TW','TWD',feature_flags-'line_friend_check' FROM organizations WHERE id=$1 RETURNING id", [ORG_ID])).rows[0].id;
  await db.query("UPDATE platform_settings SET value=jsonb_set(value,'{allowed_org_ids}',(value->'allowed_org_ids')||to_jsonb($1::text)) WHERE key IN ('line_platform','line_tenant_portal')", [org]);
  const user = (await db.query("SELECT user_id FROM app.b033_line_identities WHERE provider_user_hash=$1", [hash()])).rows[0].user_id;
  const person = (await db.query("INSERT INTO contacts(org_id,is_tenant,display_name,user_id) VALUES($1,true,'Synthetic',$2) RETURNING id", [org, user])).rows[0].id;
  const flow = (await db.query(`INSERT INTO app.b033_line_flows(line_channel_id,state_hash,nonce_hash,kind,expires_at,org_id,contact_id,persona,verified_hash,verified_at,browser_hash,csrf_hash,flow_hash)
    VALUES($1,md5(gen_random_uuid()::text)||md5(gen_random_uuid()::text),md5(gen_random_uuid()::text)||md5(gen_random_uuid()::text),'bind',now()+interval '5 minutes',$2,$3,'tenant',$4,now(),$5,$5,md5(gen_random_uuid()::text)||md5(gen_random_uuid()::text)) RETURNING id`,
    [channel, org, person, hash(), "0".repeat(64)])).rows[0].id;
  const link = (await db.query("SELECT app.b033_link($1,$2,$3,'line.binding.v1') AS id", [flow, hash(), user])).rows[0].id;
  return (await db.query("SELECT is_friend FROM line_account_links WHERE id=$1", [link])).rows[0].is_friend as boolean;
}
const reported = (type: "follow" | "unfollow", ago = 0) => db.query("SELECT app.b033_webhook_record($1,$2,$3,clock_timestamp()-$6*interval '1 minute',$4,$5)",
  [channel, randomProof(), type, hash(), type === "follow", ago]);

test("PLT-55 a company joined later starts with a yes only from LINE itself, never from a page", async () => {
  answer = () => Response.json({}, { status: 403 });
  await (await returned("phone")).join();
  assert.equal(await joinsAnother(), false, "nobody said anything");
  await insidePage("true");
  assert.deepEqual(await known(), [true, true, true]);
  assert.equal(await joinsAnother(), false, "only the page of another company said yes");
  await reported("follow");
  assert.equal(await joinsAnother(), true, "LINE reported it");
  await reported("unfollow");
  assert.equal(await joinsAnother(), false);
});

test("PLT-55 a company joined later follows LINE's own answer to the server, the last one", async () => {
  answer = says(true);
  await (await returned("phone")).join();
  assert.equal(await joinsAnother(), true);
  answer = says(false);
  await signIn();
  assert.equal((await state()).friend_state, true, "only an event says no for all companies");
  assert.equal(await joinsAnother(), false, "LINE's later no counts for a new company as well");
  await reported("follow", 30);
  assert.equal(await joinsAnother(), false, "an event from before that answer changes nothing");
  await reported("follow");
  assert.equal(await joinsAnother(), true);
});

test("PLT-55 a page's yes before the join proves nothing to the next company either", async () => {
  answer = () => Response.json({}, { status: 403 });
  const joining = await returned("phone");
  const flow = (await db.query("SELECT id FROM app.b033_line_flows WHERE verified_hash=$1", [hash()])).rows[0].id;
  assert.equal((await db.query("SELECT app.line_friend_answered($1,$2,true,clock_timestamp(),true) AS ok", [flow, hash()])).rows[0].ok, false);
  await joining.join();
  assert.equal((await state()).is_friend, true);
  assert.equal(await joinsAnother(), false);
});

/** Events as LINE delivers them, signed. */
function delivered(events: { user: string; type: string }[]) {
  const raw = JSON.stringify({ destination: "fixture", events: events.map(({ user, type }) => ({ webhookEventId: randomProof(), type, timestamp: Date.now(), source: { type: "user", userId: user } })) });
  const request = () => new Request(`${origin}/api/line/webhook?org=${ORG_ID}&channel=${channel}`,
    { method: "POST", headers: { "x-line-signature": createHmac("sha256", secret).update(raw).digest("base64") }, body: raw });
  const webhook = createWebhookPost({ resolveSecret: resolve, transport: { reply: () => assert.fail("nothing is answered") } });
  return async () => (await webhook(request())).status;
}
/** A sign-in that is being finished keeps its own row until the work is done. */
async function whileSigningIn<T>(user: string, work: () => Promise<T>): Promise<T> {
  const other = new Client({ connectionString: process.env.DATABASE_URL }); await other.connect();
  try {
    await other.query("BEGIN");
    assert.ok((await other.query("SELECT 1 FROM app.b033_line_flows WHERE verified_hash=$1 FOR UPDATE", [providerUserHash(provider, user, pepper)])).rowCount);
    return await work();
  } finally { await other.query("ROLLBACK"); await other.end(); }
}

test("PLT-55 with the switch off LINE's events lock no sign-in and wait for none", async () => {
  for (const off of [{ enabled: false, allowed_org_ids: [ORG_ID] }, { enabled: true, allowed_org_ids: [] }]) {
    await on();
    sub = "U" + randomBytes(16).toString("hex");
    await returned("phone");
    await friendSwitch(off);
    assert.equal(await whileSigningIn(sub, delivered([{ user: sub, type: "follow" }])), 200);
  }
});

test("PLT-55 one delivery with several people: one who can't be saved now doesn't cost the others theirs", async () => {
  await returned("phone");
  const busy = sub, people = [busy, ...[1, 2].map(() => "U" + randomBytes(16).toString("hex"))];
  // Two others who have joined; the busy person signs in at this moment.
  for (const user of people.slice(1)) {
    const own = (await db.query("INSERT INTO auth.users(id,email) VALUES(gen_random_uuid(),$1) RETURNING id", [`friend-${randomProof().toLowerCase()}@example.test`])).rows[0].id;
    await db.query("INSERT INTO app.b033_line_identities(line_channel_id,provider_user_hash,user_id,persona) VALUES($1,$2,$3,'tenant')", [channel, providerUserHash(provider, user, pepper), own]);
  }
  const friends = async () => (await db.query("SELECT provider_user_hash,friend_state FROM app.b033_line_identities")).rows.filter(row => row.friend_state).map(row => row.provider_user_hash).sort();
  const others = people.slice(1).map(user => providerUserHash(provider, user, pepper)).sort();
  const events = () => db.query("SELECT 1 FROM app.b033_webhook_events").then(result => result.rowCount);
  const send = delivered([people[1], busy, people[2]].map(user => ({ user, type: "follow" })));
  assert.equal(await whileSigningIn(busy, send), 503, "LINE sends it again");
  assert.deepEqual(await friends(), others);
  assert.equal(await events(), 2);
  // The same delivery again: only the missing event is new.
  assert.equal(await send(), 200);
  assert.equal(await events(), 3);
  assert.equal((await db.query("SELECT friend_answer FROM app.b033_line_flows WHERE verified_hash=$1", [providerUserHash(provider, busy, pepper)])).rows[0].friend_answer, true);
});

/** The same person in a second company on the same LINE channel. */
async function secondCompany(own: boolean, friend: boolean) {
  const other = (await db.query("INSERT INTO organizations(name,country_code,default_currency,feature_flags) VALUES('Other company','TW','TWD',$1) RETURNING id",
    [JSON.stringify(own ? { line_friend_check: true } : {})])).rows[0].id;
  await on({ allowed_org_ids: [ORG_ID, other] });
  const contactId = (await db.query("INSERT INTO contacts(org_id,is_tenant,display_name,user_id) SELECT $1,true,'Synthetic',user_id FROM app.b033_line_identities WHERE provider_user_hash=$2 RETURNING id", [other, hash()])).rows[0].id;
  await db.query(`INSERT INTO line_account_links(org_id,contact_id,line_channel_id,status,linked_at,is_friend,login_identity_id,identity_verified_at,notification_opt_in,consented_at,consent_text_key,persona)
    SELECT $1,$2,line_channel_id,status,linked_at,$4,login_identity_id,identity_verified_at,true,consented_at,consent_text_key,persona FROM line_account_links WHERE contact_id=$3`, [other, contactId, contact, friend]);
  return async () => (await db.query("SELECT is_friend,friend_event_at IS NOT NULL AS dated FROM line_account_links WHERE contact_id=$1", [contactId])).rows[0];
}
/** The page's answer is dated a minute before its question, so an earlier one must be older. */
const age = () => db.query("UPDATE line_account_links SET friend_event_at=friend_event_at-interval '1 hour' WHERE contact_id=$1", [contact]);

test("PLT-55 the page's yes and no count in its own company only, also where the other company's switch is on", async () => {
  answer = () => Response.json({}, { status: 403 });
  await (await returned("phone")).join();
  const second = await secondCompany(true, false);
  await insidePage("true");
  assert.equal((await state()).is_friend, true);
  assert.deepEqual(await second(), { is_friend: false, dated: false });
  await db.query("UPDATE line_account_links SET is_friend=true WHERE contact_id<>$1", [contact]);
  await age();
  await insidePage("false");
  const now = await state();
  assert.deepEqual([now.friend_state, now.is_friend], [true, false], "the other company can still write to this person");
  assert.deepEqual(await second(), { is_friend: true, dated: false });
});

test("PLT-55 LINE's own answer counts in every company with the switch on, and in no other", async () => {
  answer = says(false);
  await (await returned("phone")).join();
  const second = await secondCompany(true, true), off = await secondCompany(false, true);
  await signIn();
  assert.deepEqual([(await second()), (await off())], [{ is_friend: true, dated: false }, { is_friend: true, dated: false }], "the last company added replaced the list");
  await on({ allowed_org_ids: (await db.query("SELECT array_agg(id) ids FROM organizations")).rows[0].ids });
  await signIn();
  assert.deepEqual([(await second()), (await off())], [{ is_friend: false, dated: true }, { is_friend: true, dated: false }]);
  assert.equal((await state()).friend_state, false);
  answer = says(true);
  await signIn();
  assert.equal((await second()).is_friend, true);
  assert.equal((await state()).friend_state, true);
});

test("PLT-55 somebody who leaves or adds the account between LINE's answer and the join: the event wins", async () => {
  const event = (type: "follow" | "unfollow", minutes = 0) => db.query("SELECT app.line_friend_event($1,$2,$3,clock_timestamp()+$4*interval '1 minute')", [channel, hash(), type === "follow", minutes]);
  answer = says(true);
  let joining = await returned("phone");
  await event("unfollow", -10);
  assert.equal((await db.query("SELECT friend_answer FROM app.b033_line_flows WHERE verified_hash=$1", [hash()])).rows[0].friend_answer, true, "an event from before the question is older");
  await event("unfollow");
  await joining.join();
  assert.deepEqual(await known(), [false, false, false]);
  await db.query("DELETE FROM line_account_links WHERE contact_id=$1", [contact]);
  await db.query("UPDATE contacts SET user_id=NULL,email=$2 WHERE id=$1", [contact, `friend-${randomProof().toLowerCase()}@example.test`]);
  sub = "U" + randomBytes(16).toString("hex"); answer = says(false);
  joining = await returned("phone");
  await event("follow");
  await joining.join();
  assert.deepEqual(await known(), [true, true, true]);
  // Finished sign-ins and other people's take nothing.
  const flows = async () => (await db.query("SELECT id,friend_answer,friend_answered_at FROM app.b033_line_flows ORDER BY id")).rows;
  const before = await flows();
  await event("unfollow");
  assert.deepEqual(await flows(), before);
  sub = "U" + randomBytes(16).toString("hex");
  await event("unfollow");
  assert.deepEqual(await flows(), before);
});

test("PLT-55 a switched-off company's sign-in keeps no event", async () => {
  await friendSwitch({ enabled: true, allowed_org_ids: [] });
  await returned("phone");
  await db.query("SELECT app.line_friend_event($1,$2,true,clock_timestamp())", [channel, hash()]);
  assert.deepEqual((await db.query("SELECT friend_answer,friend_answered_at FROM app.b033_line_flows WHERE verified_hash=$1", [hash()])).rows, [{ friend_answer: null, friend_answered_at: null }]);
});

test("PLT-55 off: nobody is asked, and LINE's address is as before", async () => {
  const cases: [string, object, unknown][] = [["platform", { enabled: false, allowed_org_ids: [ORG_ID], prompt: true }, true], ["list", { enabled: true, allowed_org_ids: [], prompt: true }, true],
    ["company", { enabled: true, allowed_org_ids: [ORG_ID], prompt: true }, false], ["words", { enabled: "true", allowed_org_ids: ORG_ID, prompt: "true" }, "true"]];
  for (const [name, value, own] of cases) {
    await friendSwitch(value, own);
    const joining = await returned("phone");
    assert.equal(joining.address.searchParams.get("scope"), "openid", name);
    assert.equal(joining.address.searchParams.has("bot_prompt"), false, name);
    assert.equal(joining.jar.has(joining.subject), false, name);
  }
  await (await returned("phone")).join();
  await signIn();
  assert.deepEqual(asked, []);
  assert.equal((await state()).is_friend, false);
});

test("PLT-55 the add-friend option is asked for only with an invitation, and only when `prompt` is on", async () => {
  assert.equal((await returned("phone")).address.searchParams.has("bot_prompt"), false, "the check alone doesn't need it");
  await on({ prompt: true });
  for (const kind of ["phone", "computer"] as const) {
    const joining = await returned(kind);
    assert.equal(joining.address.searchParams.get("bot_prompt"), "normal", kind);
    if (kind === "phone") await joining.join();
  }
  assert.equal((await signIn()).searchParams.has("bot_prompt"), false, "sign-in");
});

test("PLT-55 a page from before the release gets no add-friend option either", async () => {
  await on({ prompt: true });
  const { address } = await returned("phone", "old");
  assert.equal(address.searchParams.has("bot_prompt"), false);
  assert.equal([...address.searchParams].length, 8);
});

test("PLT-55 leaving the account while LINE answers is newer than the question", async () => {
  const event = (type: "follow" | "unfollow") => db.query("SELECT app.b033_webhook_record($1,$2,$3,clock_timestamp(),$4,$5)", [channel, randomProof(), type, hash(), type === "follow"]);
  await (await returned("phone")).join();
  answer = async () => { await event("unfollow"); return says(true)(); };
  await signIn();
  const left = await state();
  assert.deepEqual([left.friend_state, left.is_friend, left.recipient_id], [false, false, null]);
  // They add the account again, and that event is lost: the next sign-in finds out and keeps the address again.
  answer = says(true);
  await signIn();
  const again = await state();
  assert.deepEqual([again.friend_state, again.is_friend], [true, true]);
  assert.ok(again.recipient_id);
  // A stale or future question, or one about somebody else, writes nothing.
  const flow = (await db.query("SELECT id FROM app.b033_line_flows WHERE verified_hash=$1 ORDER BY verified_at DESC LIMIT 1", [hash()])).rows[0].id;
  for (const minutes of [-10, 10]) assert.equal((await db.query("SELECT app.line_friend_answered($1,$2,false,clock_timestamp()+$3*interval '1 minute') ok", [flow, hash(), minutes])).rows[0].ok, false);
  assert.equal((await db.query("SELECT app.line_friend_answered($1,$2,false,clock_timestamp()) ok", [flow, "0".repeat(64)])).rows[0].ok, false);
  assert.equal((await state()).is_friend, true);
});

test("PLT-55 a join with an authenticator code runs twice: the address is there both times, on one connection, and LINE isn't asked again", async () => {
  const factor = "JBSWY3DPEHPK3PXP", { email } = (await db.query("SELECT email FROM auth.users WHERE id=$1", [USERS.tenant])).rows[0];
  await db.query("UPDATE contacts SET user_id=$2,email=$3 WHERE id=$1", [contact, USERS.tenant, email]);
  await db.query("INSERT INTO user_mfa(user_id,enabled,totp_secret) VALUES($1,true,$2) ON CONFLICT(user_id) DO UPDATE SET enabled=true,totp_secret=$2", [USERS.tenant, factor]);
  // Spec-Change: PLT-59-AC10, joining with LINE never asks for a password and never sets one.
  const joining = await returned("computer"), emailCode = await joining.mail(), wrong = String((Number(totpCode(factor)) + 500000) % 1000000).padStart(6, "0");
  const { connect } = Client.prototype;
  let open = 0, most = 0, runs = 0;
  Client.prototype.connect = function (this: Client) { runs++; most = Math.max(most, ++open); this.once("end", () => { open -= 1; }); return (connect as () => Promise<unknown>).call(this); } as typeof connect;
  try {
    await joining.join({ emailCode, secondFactor: wrong }, 401);
    assert.equal(await state(), undefined);
    runs = 0;
    await joining.join({ emailCode, secondFactor: totpCode(factor) });
  } finally { Client.prototype.connect = connect; }
  assert.equal(most, 1);
  assert.ok(runs >= 3, "the step, the count, and the step again");
  const now = await state();
  assert.equal(now.is_friend, true);
  assert.equal(await decryptRecipient(now.recipient_id, { providerId: provider, providerUserHash: hash() }), sub);
  assert.equal(asked.length, 1);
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
    assert.deepEqual([now.is_friend, now.recipient_id], [true, null], name);
    await db.query("DELETE FROM line_account_links WHERE contact_id=$1", [contact]);
    await db.query("UPDATE contacts SET user_id=NULL,email=$2 WHERE id=$1", [contact, `friend-${randomProof().toLowerCase()}@example.test`]);
    sub = "U" + randomBytes(16).toString("hex");
  }
});

test("PLT-55 LINE's name, picture and access token are kept nowhere and logged nowhere", async t => {
  const lines = (["log", "info", "warn", "error"] as const).map(name => t.mock.method(console, name, () => {}));
  await (await returned("phone")).join();
  await signIn();
  answer = () => Promise.reject(new Error(personal.name));
  await signIn();
  for (const table of ["app.b033_line_flows", "app.b033_line_identities", "app.b137_line_recipients", "line_account_links", "contacts", "auth_sessions", "audit_log"])
    for (const text of [personal.name, personal.picture, userToken, sub])
      assert.equal((await db.query(`SELECT count(*)::int n FROM ${table} t WHERE strpos(to_jsonb(t)::text,$1)>0`, [text])).rows[0].n, 0, table);
  assert.doesNotMatch(inspect(lines.map(line => line.mock.calls.map(call => call.arguments)), { depth: null }), new RegExp([personal.name, userToken, sub].join("|")));
});

test("PLT-55 only the server may ask or write", async () => {
  const flow = "10000000-0000-4000-8000-000000000001";
  const calls = [`app.line_friend_check_on('${ORG_ID}')`, `app.line_friend_answered('${flow}','${hash()}',true,now())`, `app.line_friend_joined('${flow}')`,
    `app.line_friend_event('${channel}','${hash()}',true,now())`];
  const inner = `app.line_friend_write('${channel}','${hash()}',true,now(),NULL,false)`;
  for (const role of ["anon", "authenticated", "service_role"] as const) for (const call of [...calls, inner]) {
    await db.query("BEGIN");
    try {
      await asApiRole(db, role);
      const run = db.query(`SELECT ${call}`);
      if (role === "service_role" && call !== inner) await run; else await assert.rejects(run, { code: "42501" }, `${role} ${call}`);
    } finally { await db.query("ROLLBACK"); }
  }
});

/** The database as it is before the migration: no function and no column of the check. */
async function withoutTheCheck(run: () => Promise<void>) {
  const functions = (await db.query("SELECT p.oid::regprocedure::text AS f,p.proname AS name FROM pg_proc p WHERE p.pronamespace='app'::regnamespace AND p.proname LIKE 'line\\_friend\\_%'")).rows;
  assert.equal(functions.length, 6);
  const columns = [["flows", "friend_answer"], ["flows", "friend_answered_at"], ["flows", "friend_by_page"], ["identities", "friend_answer"], ["identities", "friend_answered_at"], ["identities", "friend_opened_at"]];
  const link = (await db.query("SELECT pg_get_functiondef('app.b033_link(uuid,text,uuid,text)'::regprocedure) AS text")).rows[0].text as string;
  assert.equal(link.split("app.line_friend_proven(ident.id)").length, 2);
  await db.query(link.replace("app.line_friend_proven(ident.id)", "ident.friend_state"));
  for (const { f, name } of functions) await db.query(`ALTER FUNCTION ${f} RENAME TO absent_${name}`);
  for (const [table, column] of columns) await db.query(`ALTER TABLE app.b033_line_${table} RENAME COLUMN ${column} TO absent_${column}`);
  try { await run(); } finally {
    await db.query(link);
    for (const [table, column] of columns) await db.query(`ALTER TABLE app.b033_line_${table} RENAME COLUMN absent_${column} TO ${column}`);
    for (const { f, name } of functions) await db.query(`ALTER FUNCTION ${f.replace("app.", "app.absent_")} RENAME TO ${name}`);
  }
}

test("PLT-55 a database without the check: joining and signing in are as before, also with the switch on", async () => {
  await on({ prompt: true });
  await withoutTheCheck(async () => {
    for (const kind of ["phone", "computer"] as const) {
      const joining = await returned(kind);
      assert.equal(joining.address.searchParams.get("scope"), "openid", kind);
      assert.equal(joining.address.searchParams.has("bot_prompt"), false, kind);
      assert.equal(joining.jar.has(joining.subject), false, kind);
      if (kind === "computer") await joining.join();
    }
    assert.equal((await signIn()).searchParams.get("scope"), "openid");
    assert.equal((await insidePage("true")).status, 200);
    assert.equal((await state()).is_friend, false);
  });
  assert.deepEqual(asked, []);
});

test("PLT-55 a database without the check: LINE's entry page opens and asks nothing", async () => {
  const opened = async () => {
    const admission = await unifiedEntryAdmission();
    assert.ok(admission);
    const entry = await resolveLiffEntry({ selectors: { kind: "portal", portal: "tenant", org: ORG_ID }, admission, proof: { browser: randomProof(), csrf: randomProof() } });
    assert.ok(entry.kind === "portal");
    return entry.config;
  };
  const { askFriend, csrf: _, ...rest } = await opened();
  assert.equal(askFriend, true);
  assert.ok(rest.company);
  await withoutTheCheck(async () => {
    const { csrf: __, ...before } = await opened();
    assert.deepEqual(before, rest, "the same page without the question");
  });
});
