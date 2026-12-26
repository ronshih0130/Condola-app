import "next/dist/server/node-environment-baseline";
import "./legal-texts-test-loader";
import assert from "node:assert/strict";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import test, { mock } from "node:test";
import nextHeaders from "next/headers";
import { Client } from "pg";
import { GET as openJob } from "../app/vendor-account/jobs/[jobId]/route";
import { GET as page, POST as agreeRoute } from "../app/(line)/v/connect/route";
import { cookieName, SESSION_COOKIE } from "../lib/cookie-names";
import { createSession } from "./auth";
import { actionSignIn } from "./auth-actions";
import { svc } from "./db";
import { sessionLanding } from "./b064-notification-landing";
import { ORG_COOKIE } from "./org-scope";
import { PORTAL_ROLE_COOKIE } from "./portal-role";
import { ORG_ID, ORG2_ID, USERS } from "./ids";
import { PRIVACY_VERSION, TERMS_VERSION } from "./legal-versions";
import { randomProof } from "./line/login-link";
import { vendorMatchGET, vendorMatchPOST } from "./line/vendor-match-routes";
import { createLineHandlers, LINE_BROWSER_COOKIE, LINE_CSRF_COOKIE, LINE_FLOW_COOKIE } from "./line/login-routes";
import { runLineNow } from "./line/line-now";
import { runLinePushes } from "./line/push-runner";
import { vendorJobLine } from "./line/vendor-connect";
import { vendorLineEntryEnabled } from "./line/vendor-entry";
import { cancelVendorLine, vendorPage } from "./line/vendor-staff";
import { providerUserHash } from "./line/webhook";
import { centerSessionOpen, centerSessionPage, centerVendorAccountPage } from "./notification-center";
import { resetAndSeed } from "./seed";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";
import { vendorAccountHistory } from "./vendor-accounts";
import { vendorNotificationAccess } from "./vendor-notification-access";
import { approveVendorSharing, dispatchVendor, loadVendorDispatch } from "./vendor-repair";
import { pushText } from "./test-line-text";
import type { LinePushMessage } from "./line/transport";

// VEN-33 from the vendor's press to the company's bell, page and cancellation. The LINE account is synthetic, LINE's
// addresses and the Worker's waitUntil are stand-ins. Disposable database only.
disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const origin = "https://staging.condola.app", secret = randomBytes(32).toString("hex"), pepper = randomBytes(32).toString("hex");
const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const worker = Symbol.for("__cloudflare-context__"), globals = globalThis as Record<symbol, unknown>;
const savedEnv = { ...process.env }, savedWorker = globals[worker], savedFetch = globalThis.fetch;
const FLAGS = ["line_platform", "line_push", "notification_delivery_v2", "line_dispatch_push", "line_repair_push", "line_vendor_portal", "line_tenant_portal", "line_owner_portal",
  "notification_center_v2", "handoff_notifications_v3", "vendor_account", "vendor_line_match", "vendor_job_v3", "vendor_link", "line_friend_check"];
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined, db: Client;
let channel = "", provider = "", company = "";
let admin: Session, manager: Session, accountant: Session, maintenance: Session, foreign: Session;
type Push = { to: string; text: string; key: string };
let pushes: Push[] = [], work: Promise<unknown>[] = [];
let status: () => number = () => 200, friend: () => Response = () => Response.json({ friendFlag: true });
const settled = async () => { await Promise.all(work); };
const person = () => "U" + randomBytes(16).toString("hex");
const identityHash = (sub: string) => providerUserHash(provider, sub, pepper);

const orgFlags = (patch: Record<string, unknown>, org = ORG_ID) => db.query("UPDATE organizations SET feature_flags=feature_flags||$2::jsonb WHERE id=$1", [org, JSON.stringify(patch)]);
const platform = (key: string, value: unknown) => db.query("INSERT INTO platform_settings(key,value) VALUES($1,$2::jsonb) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value", [key, JSON.stringify(value)]);
async function staff(user: string, role: Session["role"], org = ORG_ID): Promise<Session> {
  const token = await createSession(user, false, { ua: "local", ip: null });
  const sessionId = (await db.query("SELECT id FROM auth_sessions WHERE token_hash=$1", [sha(token)])).rows[0].id;
  return { userId: user, sessionId, orgId: org, liveOrgId: org, kind: "staff", role, environment: "live", locale: "zh-TW", calendar: "gregorian", email: "local@example.invalid", name: "Local", leaseId: null };
}
test.before(async () => {
  clone = await cloneTestDatabase();
  db = new Client({ connectionString: process.env.DATABASE_URL }); await db.connect();
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    if (String(url) === "https://api.line.me/friendship/v1/status") return friend();
    assert.equal(String(url), "https://api.line.me/v2/bot/message/push", "no other address is asked");
    const body = JSON.parse(String(init!.body)) as { to: string; messages: LinePushMessage[] };
    pushes.push({ to: body.to, text: pushText(body.messages[0]), key: new Headers(init!.headers).get("X-Line-Retry-Key")! });
    return new Response("{}", { status: status() });
  }) as typeof fetch;
});
test.beforeEach(async () => {
  // The reset runs only in a local demo, so the settings of the test before go first.
  process.env = { ...savedEnv, DATABASE_URL: process.env.DATABASE_URL, DEMO_MODE: "true", ID_DOC_ENCRYPTION_KEY: randomBytes(32).toString("hex") };
  await resetAndSeed();
  Object.assign(process.env, { DEMO_MODE: "false", BRAND_V2: "true", LINE_PLATFORM_ENABLED: "true", B137_LINE_PUSH_ENABLED: "true", LINE_LIVE_TRANSPORT: "true",
    LINE_PUSH_QUOTA_GUARD: "true", LINE_PUSH_MONTHLY_LIMIT: "180", CONDOLA_SITE_URL: origin, CONDOLA_ENV: "staging", ESIGN_EMAIL_SECRET: randomBytes(32).toString("hex"),
    LINE_RECIPIENT_ENCRYPTION_KEY: randomBytes(32).toString("base64"), LINE_MESSAGING_TOKENS: JSON.stringify({ "local-token": "synthetic-token" }),
    LINE_CHANNEL_SECRETS: JSON.stringify({ "local-ref": { secret, identityPepper: pepper, destination: "synthetic" } }) });
  for (const org of [ORG_ID, ORG2_ID]) await orgFlags({ ...Object.fromEntries(FLAGS.map(key => [key, true])), vendor_dispatch: true, brand_v2: true, brand_v3: true, vendor_workbench: false }, org);
  for (const key of FLAGS) await platform(key, { enabled: true, allowed_org_ids: [ORG_ID, ORG2_ID] });
  await db.query("UPDATE organizations SET plan_tier='beta'");
  ({ id: channel, line_provider_id: provider } = (await db.query("SELECT id,line_provider_id FROM line_channels WHERE mode='platform_default' AND is_active")).rows[0]);
  await db.query("SELECT app.b033_liff_configure($1,'local-tenant','local-vendor','local-owner')", [channel]);
  await db.query("UPDATE line_channels SET login_channel_id='local-login',login_channel_secret_ref='local-ref',messaging_access_token_ref='local-token',oa_basic_id='@local' WHERE id=$1", [channel]);
  await db.query("SELECT app.b033_channel_verify($1)", [channel]);
  await db.query("SELECT app.b033_org_budget_set($1,$2,date_trunc('month',now() AT TIME ZONE 'Asia/Taipei')::date,180)", [channel, ORG_ID]);
  company = (await db.query("SELECT name FROM organizations WHERE id=$1", [ORG_ID])).rows[0].name;
  admin = await staff(USERS.admin, "admin"); manager = await staff(USERS.manager, "manager"); accountant = await staff(USERS.accountant, "accountant");
  maintenance = await staff(USERS.maintenance, "maintenance"); foreign = await staff(USERS.coastAdmin, "admin", ORG2_ID);
  pushes = []; work = []; status = () => 200; friend = () => Response.json({ friendFlag: true });
  globals[worker] = { ctx: { waitUntil: (p: Promise<unknown>) => { work.push(p); } } };
});
test.after(async () => {
  globalThis.fetch = savedFetch;
  if (savedWorker === undefined) delete globals[worker]; else globals[worker] = savedWorker;
  try { await db?.end(); } finally { await clone?.cleanup(); process.env = savedEnv; }
});

type Job = { ticket: string; job: string; token: string; vendor: string; name: string };
/** Staff give a repair to a vendor and share it. `vendor`: one that is in the book already. */
async function job(opts: { vendor?: string; by?: Session; accepted?: boolean } = {}): Promise<Job> {
  const by = opts.by ?? admin, ticket = randomUUID(), org = by.orgId;
  await db.query(`INSERT INTO maintenance_tickets(id,org_id,property_id,ticket_number,category,title,status)
    SELECT $1,$2,id,(SELECT coalesce(max(ticket_number),0)+1 FROM maintenance_tickets WHERE org_id=$2),'plumbing','廚房水龍頭漏水','open'
    FROM properties WHERE org_id=$2 AND archived_at IS NULL ORDER BY id LIMIT 1`, [ticket, org]);
  const given = await dispatchVendor(by, ticket, { vendorId: opts.vendor, vendorName: opts.vendor ? "" : `師傅 ${randomUUID().slice(0, 6)}`, vendorPhone: "0912111222",
    vendorTrade: "plumbing", contactWindow: "平日白天" }, origin);
  await approveVendorSharing(by, ticket, given.jobId, { description: "廚房水龍頭漏水", attachmentIds: [] });
  if (opts.accepted !== false) await db.query(`INSERT INTO app.b105_vendor_job_decisions(vendor_job_id,org_id,ticket_id,decision,request_id)
    VALUES($1,$2,$3,'accepted',$4)`, [given.jobId, org, ticket, randomUUID()]);
  const row = (await db.query("SELECT j.vendor_contact_id AS vendor,c.display_name AS name FROM repair_vendor_jobs j JOIN contacts c ON c.id=j.vendor_contact_id WHERE j.id=$1", [given.jobId])).rows[0];
  await settled();
  return { ticket, job: given.jobId, token: new URL(given.url).pathname.slice(3), ...row };
}

type Jar = Map<string, string>;
const take = (jar: Jar, response: Response) => {
  for (const header of response.headers.getSetCookie()) {
    const at = header.indexOf("="), name = header.slice(0, at), value = header.slice(at + 1).split(";")[0];
    if (value) jar.set(name, value); else jar.delete(name);
  }
};
const request = (path: string, jar: Jar, body?: Record<string, string>) => new Request(origin + path, { method: body ? "POST" : "GET",
  headers: { Origin: origin, "Content-Type": "application/json", accept: "text/html", Cookie: Array.from(jar, ([name, value]) => `${name}=${value}`).join("; ") },
  ...(body ? { body: JSON.stringify({ csrf: jar.get(cookieName(LINE_CSRF_COOKIE))!, ...body }) } : {}) });
/** The settings above say staging, where every cookie has a name of its own. */
const jarOf = (): Jar => new Map([[cookieName(LINE_BROWSER_COOKIE), randomProof()], [cookieName(LINE_CSRF_COOKIE), randomProof()]]);
/** The button on the job page, LINE and back. The answer is where the browser goes next. */
async function visit(token: string, sub: string, purpose: "connect" | "settings" = "connect", jar = jarOf(), cancel = false) {
  let nonce = "";
  const handlers = createLineHandlers({ resolveSecret: async () => ({ secret, identityPepper: pepper, destination: "synthetic" }), exchangeCode: async ({ onAccessToken }) => {
    onAccessToken?.(randomBytes(24).toString("hex"));
    const now = Math.floor(Date.now() / 1000);
    const raw = [{ alg: "HS256", typ: "JWT" }, { iss: "https://access.line.me", aud: "local-login", sub, nonce, iat: now - 1, exp: now + 300 }].map(part => Buffer.from(JSON.stringify(part)).toString("base64url")).join(".");
    return `${raw}.${createHmac("sha256", secret).update(raw).digest("base64url")}`;
  } });
  const created = await handlers.flows(request("/api/line/flows", jar, { purpose: "login", persona: "vendor", jobToken: token, vendorMatch: purpose }));
  if (created.status !== 201) return { jar, next: null, status: created.status };
  const { flow } = await created.json(), started = await handlers.start(request(`/api/line/login/start?flow=${flow}`, jar));
  assert.equal(started.status, 302);
  take(jar, started);
  const address = new URL(started.headers.get("location")!);
  nonce = address.searchParams.get("nonce")!;
  const back = await handlers.callback(request(`/api/line/login/callback?state=${address.searchParams.get("state")}&${cancel ? "error=access_denied" : "code=fixture"}`, jar));
  assert.equal(back.status, 303, await back.clone().text());
  take(jar, back);
  await settled();
  return { jar, next: back.headers.get("location")!.replace(origin, ""), status: 303 };
}
const shown = async (jar: Jar) => { const response = await page(request("/v/connect", jar)); return { status: response.status, next: response.headers.get("location"), html: await response.text() }; };
async function agree(jar: Jar, over: Record<string, string> = {}) {
  const { status: code, html } = await shown(jar);
  assert.equal(code, 200);
  const { flow, shownTerms } = JSON.parse(/id="connect-data">([^<]+)</.exec(html)![1]);
  const response = await agreeRoute(request("/v/connect", jar, { flow, terms: "true", line: "true", shownTerms, ...over }));
  if (response.ok) take(jar, response);
  return { status: response.status, next: response.ok ? (await response.json()).next as string : null };
}
/** All the way: a vendor with one job, connected. */
async function connected() {
  const j = await job(), sub = person(), { jar, next } = await visit(j.token, sub);
  assert.equal(next, "/v/connect");
  assert.deepEqual(await agree(jar), { status: 200, next: `/v/${j.token}?line=connected` });
  await settled();
  await allow(j.vendor);
  return { ...j, sub, jar, session: jar.get(cookieName(SESSION_COOKIE)) };
}
/** An account the vendor claimed with an Email invitation, before any LINE. */
async function account(vendor: string, org = ORG_ID, user = randomUUID()) {
  const email = `${user}@vendor.example.test`, password = "LocalFixturePassword42!";
  await db.query("INSERT INTO auth.users(id,email,role,aud,email_confirmed_at,encrypted_password) VALUES($1,$2,'authenticated','authenticated',now(),crypt($3,gen_salt('bf'))) ON CONFLICT(id) DO NOTHING", [user, email, password]);
  const invite = (await db.query(`INSERT INTO app.b026_vendor_account_invites(org_id,contact_id,user_id,token_hash,created_by,expires_at,claimed_at)
    VALUES($1,$2,$3,$4,$5,now()+interval '1 day',now()) RETURNING id`, [org, vendor, user, sha(randomUUID()), org === ORG_ID ? USERS.admin : USERS.coastAdmin])).rows[0].id;
  await db.query("INSERT INTO app.b026_vendor_accounts(org_id,contact_id,user_id,invite_id) VALUES($1,$2,$3,$4)", [org, vendor, user, invite]);
  return { user, email, password };
}
/** The sign-in form as the page posts it, in the same browser. Answers with the next address. */
async function signIn(jar: Jar, who: { email: string; password: string }, next: string) {
  const cookies = mock.method(nextHeaders, "cookies", async () => ({ get: (name: string) => jar.has(name) ? { name, value: jar.get(name)! } : undefined,
    set: (name: string, value: string) => { if (value) jar.set(name, value); else jar.delete(name); }, delete: (name: string) => { jar.delete(name); } }));
  const headers = mock.method(nextHeaders, "headers", async () => new Headers({ "x-pathname": "/login" }));
  const form = new FormData();
  for (const [name, value] of Object.entries({ email: who.email, password: who.password, next })) form.set(name, value);
  try { await actionSignIn(form); return assert.fail("the action ends in a redirect"); }
  catch (error) { return String((error as { digest?: string }).digest).split(";")[2]; }
  finally { cookies.mock.restore(); headers.mock.restore(); }
}
const holds = (jar: Jar, session?: string) => { if (session) jar.set(cookieName(SESSION_COOKIE), session); return jar; };
/** The job page as this browser gets it: what is drawn, and what is sent to its client components. */
async function jobPage(token: string, jar: Jar, line: string) {
  const [React, { workAsyncStorage }, { workUnitAsyncStorage }, { RequestCookies }, { RequestCookiesAdapter }, { AppRouterContext }, { renderToReadableStream }, { default: Page }] = await Promise.all([
    import("react"), import("next/dist/server/app-render/work-async-storage.external"), import("next/dist/server/app-render/work-unit-async-storage.external"),
    import("next/dist/server/web/spec-extension/cookies"), import("next/dist/server/web/spec-extension/adapters/request-cookies"),
    import("next/dist/shared/lib/app-router-context.shared-runtime"), import("react-dom/server.edge"), import("../app/v/[token]/page")]);
  (globalThis as Record<string, unknown>).React ??= React;
  const cookies = RequestCookiesAdapter.seal(new RequestCookies(new Headers({ cookie: Array.from(jar, ([name, value]) => `${name}=${value}`).join("; ") })));
  const router = { back() {}, forward() {}, refresh() {}, push() {}, replace() {}, prefetch() {} };
  return workAsyncStorage.run({ route: "/v/[token]" } as never, () => workUnitAsyncStorage.run({ type: "private-cache", cookies } as never, async () => {
    const element = await Page({ params: Promise.resolve({ token }), searchParams: Promise.resolve({ line }) });
    const sent = JSON.stringify(element, (k, v) => ["_owner", "_store", "_debugInfo", "_debugStack", "_debugTask"].includes(k) ? undefined : v);
    const stream = await renderToReadableStream(React.createElement(AppRouterContext.Provider, { value: router as never }, element));
    await stream.allReady;
    return await new Response(stream).text() + sent;
  }));
}
/** The platform's list of people LINE may write to. */
const allow = async (...contacts: string[]) => {
  const now = (await db.query("SELECT value->'allowed_contact_ids' AS ids FROM platform_settings WHERE key='line_push'")).rows[0].ids ?? [];
  await platform("line_push", { enabled: true, allowed_org_ids: [ORG_ID, ORG2_ID], allowed_contact_ids: [...now, ...contacts] });
};
const line = (j: Pick<Job, "token">, session?: string, just = false) => vendorJobLine(j.token, session, just);
const links = async (vendor: string) => (await db.query("SELECT status,notification_opt_in,consent_text_key,consented_at IS NOT NULL AS dated FROM line_account_links WHERE contact_id=$1 ORDER BY linked_at", [vendor])).rows;
/** Everything a connection writes. `visit`: without the time of LINE's latest answer whether this person is a friend, and of the row that keeps it. Every visit to LINE renews them. */
async function written(visit = false) {
  const result: Record<string, unknown> = {}, body = visit ? "(to_jsonb(t)-'friend_answered_at'-'friend_event_at'-'updated_at')::text" : "t::text";
  for (const table of ["auth.users", "app.b026_vendor_accounts", "app.b026_vendor_job_accounts", "app.b026_vendor_link_events", "app.b033_line_identities", "line_account_links", "auth_sessions",
    "app.b137_line_recipients", "app.b101_vendor_confirmations", "app.ven33_connections", "app.b028_center_events"])
    result[table] = (await db.query(`SELECT count(*)::int AS n,md5(coalesce(string_agg(${body},'|' ORDER BY ${body}),'')) AS body FROM ${table} t`)).rows[0];
  return result;
}
const message = async (j: Job, who = admin) => (await loadVendorDispatch(who, j.ticket, origin))?.job?.lineMessage;

test("AC1: the offer needs a company that sends these messages, and a vendor who isn't connected", async () => {
  const j = await job();
  assert.deepEqual(await line(j), { state: "offer" });
  for (const key of ["line_dispatch_push", "handoff_notifications_v3", "line_push", "line_vendor_portal", "vendor_account"]) {
    await orgFlags({ [key]: false });
    assert.deepEqual(await line(j), { state: "none" }, key);
    await orgFlags({ [key]: true });
  }
  await db.query("UPDATE repair_vendor_jobs SET active=false,revoked_at=now() WHERE id=$1", [j.job]);
  assert.deepEqual(await line(j), { state: "none" }, "a link that was turned off");
});

test("AC2: nothing is written before 「同意並開啟」: closing the page, going back, one box, an expired visit", async () => {
  const j = await job(), before = await written(), { jar, next } = await visit(j.token, person());
  assert.equal(next, "/v/connect");
  assert.deepEqual(await written(), before, "after LINE's answer");
  const { html } = await shown(jar);
  assert.equal((html.match(/type="checkbox"/g) ?? []).length, 2);
  assert.ok(!/checked/.test(html.replace(/<script[\s\S]*?<\/script>/g, "")), "nothing is ticked");
  assert.ok(html.includes(`我同意透過 LINE 接收${company}的服務通知。`));
  assert.ok(!html.includes(j.token), "the link's secret isn't in the page");
  assert.deepEqual(await line(j), { state: "offer" }, "back on the job");
  assert.deepEqual(await written(), before, "opened, closed and gone back");
  for (const missing of ["terms", "line"]) assert.equal((await agree(jar, { [missing]: "false" })).status, 403, missing);
  for (const other of ["", `${"0".repeat(64)}.${"0".repeat(64)}`]) assert.equal((await agree(jar, { shownTerms: other })).status, 409, "other texts than the ones shown");
  assert.deepEqual(await written(), before, "not both agreed");
  await db.query("UPDATE app.b033_line_flows SET expires_at=now()-interval '1 second' WHERE verified_hash IS NOT NULL");
  assert.deepEqual([(await shown(jar)).status, (await shown(jar)).next], [303, `/v/${j.token}?line=error`]);
  assert.deepEqual(await written(), before, "an expired return");
  // Another browser can't use this visit, and pressing cancel in LINE changes nothing either.
  // Spec-Change: it is led to the vendor's own page, where a bare error text stood before.
  assert.deepEqual([(await shown(jarOf())).status, (await shown(jarOf())).next], [303, "/vendor-account"]);
  assert.equal((await visit(j.token, person(), "connect", jarOf(), true)).next, `/v/${j.token}`);
  assert.deepEqual(await written(), before);
});

test("AC2: agreeing once keeps both consents, the account and the address; the page 「通知」 doesn't ask again", async () => {
  const v = await connected();
  assert.deepEqual(await links(v.vendor), [{ status: "linked", notification_opt_in: true, consent_text_key: "line.notification.vendor.v1", dated: true }]);
  assert.ok(v.session, "signed in");
  const user = (await db.query("SELECT user_id FROM auth_sessions WHERE token_hash=$1", [sha(v.session!)])).rows[0].user_id;
  const consent = (await db.query("SELECT raw_app_meta_data->'consent' AS c FROM auth.users WHERE id=$1", [user])).rows[0].c;
  assert.ok(JSON.stringify(consent).includes(TERMS_VERSION) && JSON.stringify(consent).includes(PRIVACY_VERSION));
  assert.equal((await db.query("SELECT count(*)::int n FROM app.b137_line_recipients r JOIN line_account_links l ON l.id=r.link_id WHERE l.contact_id=$1", [v.vendor])).rows[0].n, 1);
  assert.deepEqual(await line(v, v.session, true), { state: "connected", signedIn: true, receives: true, friend: "yes", friendId: "@local" });
  // Somebody else who holds the same link learns only that it is taken.
  assert.deepEqual(await line(v), { state: "taken" });
  const history = await vendorAccountHistory(v.session!);
  assert.deepEqual(history.jobs.map(x => x.jobId), [v.job]);
  // Pressing twice, or coming back to the page, connects nothing twice.
  const after = await written(), again = await shown(v.jar);
  assert.deepEqual([again.status, again.next], [303, `/v/${v.token}`]);
  assert.deepEqual(await written(), after);
});

test("AC2: VEN-31's list comes only when the vendor has another open job", async () => {
  const first = await job(), second = await job({ vendor: first.vendor }), { jar } = await visit(second.token, person());
  assert.equal((await agree(jar)).next, "/v/link");
  assert.equal((await links(first.vendor))[0].notification_opt_in, true);
});

test("AC2: where somebody else is signed in, the vendor is connected all the same, and no page shows anything of that person", async () => {
  const other = await connected(), adminToken = await createSession(USERS.admin, false, { ua: "local", ip: null });
  const adminName = (await db.query("SELECT display_name FROM profiles WHERE id=$1", [USERS.admin])).rows[0].display_name as string;
  for (const [who, session, role, theirs] of [
    ["another vendor", other.session!, "vendor", [other.name, other.token, other.job]],
    ["an administrator of the company", adminToken, "", [adminName, "href=\"/m/"]],
  ] as const) {
    const jar = jarOf(), signedIn = { [cookieName(SESSION_COOKIE)]: session, [cookieName(ORG_COOKIE)]: ORG_ID, [cookieName(PORTAL_ROLE_COOKIE)]: role as string };
    for (const [name, value] of Object.entries(signedIn)) jar.set(name, value);
    const stays = async (html: string, label: string) => {
      for (const word of [...theirs, "/vendor-account"]) assert.ok(!html.includes(word), `${who}, ${label}: ${word}`);
      for (const [name, value] of Object.entries(signedIn)) assert.equal(jar.get(name), value, `${who}, ${label}: ${name}`);
      assert.equal((await db.query("SELECT revoked_at FROM auth_sessions WHERE token_hash=$1", [sha(session)])).rows[0].revoked_at, null, `${who}, ${label}`);
    };
    // One job: straight back to it.
    const j = await job();
    assert.equal((await visit(j.token, person(), "connect", jar)).next, "/v/connect");
    await stays((await shown(jar)).html, "/v/connect");
    assert.deepEqual(await agree(jar), { status: 200, next: `/v/${j.token}?line=connected` });
    assert.equal((await links(j.vendor)).filter(l => l.status === "linked").length, 1, "connected");
    const back = await jobPage(j.token, jar, "connected");
    assert.ok(back.includes("vendor-line") && back.includes(company), "the job page with its LINE part");
    await stays(back, "the job page");
    assert.equal((await line(j, session, true) as { signedIn: boolean }).signedIn, false);
    assert.deepEqual(await line(j, session), { state: "taken" });
    // Two jobs: the list has this vendor's own, and ends at the job without a sign-in.
    const first = await job(), second = await job({ vendor: first.vendor });
    await visit(first.token, person(), "connect", jar);
    assert.deepEqual(await agree(jar), { status: 200, next: "/v/link" });
    const html = await (await vendorMatchGET(request("/v/link", jar))).text();
    assert.deepEqual([...html.matchAll(/data-job="([^"]+)"/g)].map(hit => hit[1]).sort(), [first.job, second.job].sort());
    await stays(html, "/v/link");
    const { flow, snapshot } = JSON.parse(/id="match-bootstrap">([^<]+)</.exec(html)![1]);
    const confirmed = await vendorMatchPOST(request("/v/link", jar, { action: "confirm", flow, snapshot }));
    take(jar, confirmed);
    assert.deepEqual(await confirmed.json(), { next: `/v/${first.token}?line=connected` });
    await stays(await jobPage(first.token, jar, "connected"), "the job page after the list");
  }
  assert.deepEqual((await links(other.vendor)).map(l => [l.status, l.notification_opt_in]), [["linked", true]]);
});

test("AC2: a vendor with an account signs in to it before LINE is connected, and comes back to the same job", async () => {
  const j = await job(), who = await account(j.vendor), sub = person(), { jar, next } = await visit(j.token, sub);
  assert.equal(next, "/v/connect");
  const before = await written(true), asked = await shown(jar);
  assert.equal(asked.status, 200);
  assert.match(asked.html, /此廠商已有帳號，請先登入，再連結 LINE。不登入也可以回到本案繼續處理。/);
  assert.match(asked.html, /<a class="v-token-primary" href="\/login\?next=%2Fv%2Fconnect">登入<\/a>/);
  assert.ok(asked.html.includes(`href="/v/${j.token}"`), "the way back to the job");
  assert.doesNotMatch(asked.html, /connect-form|connect-data|<script/, "nothing to agree to yet");
  assert.ok(!asked.html.includes(who.email), "the page names no address");
  assert.deepEqual(await written(true), before, "nothing is written before signing in");

  assert.equal(await signIn(jar, who, "/v/connect"), "/auth/enter?next=%2Fv%2Fconnect");
  const session = jar.get(cookieName(SESSION_COOKIE))!, page = await shown(jar);
  assert.match(page.html, /<p>日後的派工和到場時間會傳到這個 LINE。<\/p>/);
  assert.doesNotMatch(page.html, /會為你建立廠商帳號/, "they have one");
  assert.deepEqual(await agree(jar), { status: 200, next: `/v/${j.token}?line=connected` });
  await settled(); await allow(j.vendor);
  assert.deepEqual((await db.query("SELECT a.user_id,i.provider_user_hash AS hash FROM app.b026_vendor_accounts a JOIN app.b033_line_identities i ON i.id=a.line_identity_id WHERE a.contact_id=$1", [j.vendor])).rows,
    [{ user_id: who.user, hash: identityHash(sub) }], "the same account, with this LINE");
  assert.equal((await line(j, jar.get(cookieName(SESSION_COOKIE))) as { signedIn: boolean }).signedIn, true);
  assert.ok(session);
  // The next job goes to this LINE.
  await job({ vendor: j.vendor, accepted: false });
  assert.deepEqual(pushes.map(push => push.to), [sub]);
});

test("AC2: a vendor with an account: whoever isn't signed in to it gets no connection, no sign-in and no message", async () => {
  const other = await connected();
  for (const [label, session] of [["nobody is signed in", undefined], ["another vendor is", other.session], ["an administrator is", await createSession(USERS.admin, false, { ua: "local", ip: null })]] as const) {
    const j = await job(), who = await account(j.vendor), sub = person(), jar = holds(jarOf(), session);
    pushes = [];
    // The page as an account's own holder would have it, then sent without their sign-in.
    const own = await createSession(who.user, false, { ua: "local", ip: null });
    assert.equal((await visit(j.token, sub, "connect", jar)).next, "/v/connect", label);
    const theirs = await shown(holds(new Map(jar), own)), { flow, shownTerms } = JSON.parse(/id="connect-data">([^<]+)</.exec(theirs.html)![1]);
    const before = await written(true), page = await shown(jar);
    assert.match(page.html, session ? /請改用廠商帳號登入.*你目前登入的不是此廠商的帳號。請先登出，再用廠商帳號登入。/ : /請先登入廠商帳號/, label);
    assert.doesNotMatch(page.html, session ? /connect-form|<script|\/login/ : /connect-form|<script/, label);
    assert.ok(!page.html.includes(who.email) && !page.html.includes(who.user), `${label}: the page says nothing more about the account`);
    const sent = await agreeRoute(request("/v/connect", jar, { flow, terms: "true", line: "true", shownTerms }));
    assert.equal(sent.status, 409, label);
    assert.ok(!sent.headers.getSetCookie().some(value => value.startsWith(`${cookieName(SESSION_COOKIE)}=`)), label);
    assert.equal(jar.get(cookieName(SESSION_COOKIE)), session, label);
    assert.deepEqual(await written(true), before, `${label}: nothing is written`);
    assert.equal((await db.query("SELECT count(*)::int n FROM app.b033_line_identities WHERE provider_user_hash=$1", [identityHash(sub)])).rows[0].n, 0, label);
    await allow(j.vendor); await job({ vendor: j.vendor, accepted: false });
    assert.deepEqual(pushes, [], `${label}: no later message`);
  }
});

test("AC2: a sign-out while the page is open leads back to the sign-in, and the visit goes on after it", async () => {
  const j = await job(), who = await account(j.vendor), { jar } = await visit(j.token, person());
  await signIn(jar, who, "/v/connect");
  const { flow, shownTerms } = JSON.parse(/id="connect-data">([^<]+)</.exec((await shown(jar)).html)![1]);
  await db.query("UPDATE auth_sessions SET revoked_at=now() WHERE user_id=$1", [who.user]);
  assert.equal((await agreeRoute(request("/v/connect", jar, { flow, terms: "true", line: "true", shownTerms }))).status, 409);
  assert.match((await shown(jar)).html, /請先登入/);
  await signIn(jar, who, "/v/connect");
  assert.deepEqual(await agree(jar), { status: 200, next: `/v/${j.token}?line=connected` });
});

test("AC2: a vendor who took LINE off their account signs in before it is connected again; one who only has LINE needs no sign-in", async () => {
  const j = await job(), who = await account(j.vendor), sub = person(), first = await visit(j.token, sub, "connect", holds(jarOf(), await createSession(who.user, false, { ua: "local", ip: null })));
  assert.equal((await agree(first.jar)).status, 200);
  const only = await connected();
  for (const vendor of [j.vendor, only.vendor]) await db.query("UPDATE line_account_links SET status='unlinked',unlinked_at=now(),notification_opt_in=false WHERE contact_id=$1", [vendor]);
  const before = await written(true), back = await visit(j.token, sub);
  assert.match((await shown(back.jar)).html, /請先登入廠商帳號/);
  assert.deepEqual(await written(true), before);
  const again = await visit(only.token, only.sub);
  assert.deepEqual(await agree(again.jar), { status: 200, next: `/v/${only.token}?line=connected` });
});

test("AC2: an account without a password is connected as before, with no extra sign-in", async () => {
  // LINE made the account; the vendor has another phone and another LINE account by now.
  const v = await connected(), linkId = (await vendorPage(admin, v.vendor))!.line!.cancel!;
  assert.equal(await cancelVendorLine(admin, { contactId: v.vendor, linkId }), true);
  const later = await job({ vendor: v.vendor }), sub = person(), again = await visit(later.token, sub);
  assert.equal(again.next, "/v/connect");
  assert.doesNotMatch((await shown(again.jar)).html, /\/login/);
  assert.equal((await agree(again.jar)).status, 200);
  assert.deepEqual((await links(v.vendor)).map(l => l.status), ["unlinked", "linked"]);
  assert.equal((await db.query("SELECT i.provider_user_hash h FROM app.b026_vendor_accounts a JOIN app.b033_line_identities i ON i.id=a.line_identity_id WHERE a.contact_id=$1", [v.vendor])).rows[0].h, identityHash(sub));
  // An address without a password, which can't set one either.
  const j = await job(), who = await account(j.vendor);
  await db.query("UPDATE auth.users SET encrypted_password=NULL WHERE id=$1", [who.user]);
  assert.deepEqual(await agree((await visit(j.token, person())).jar), { status: 200, next: `/v/${j.token}?line=connected` });
});

test("AC2: signing in takes longer than LINE's answer counts: back on the job, which offers LINE again", async () => {
  const j = await job(), who = await account(j.vendor), { jar } = await visit(j.token, person());
  const card = await page(request("/v/connect", jar)), kept = card.headers.getSetCookie();
  for (const name of [LINE_BROWSER_COOKIE, LINE_CSRF_COOKIE, LINE_FLOW_COOKIE]) assert.ok(kept.some(value => value.startsWith(`${cookieName(name)}=${jar.get(cookieName(name))};`) && /Max-Age=3600/.test(value)), name);
  await db.query("UPDATE app.b033_line_flows SET expires_at=now()-interval '1 second' WHERE verified_hash IS NOT NULL AND consumed_at IS NULL");
  assert.equal(await signIn(jar, who, "/v/connect"), "/auth/enter?next=%2Fv%2Fconnect");
  assert.deepEqual([(await shown(jar)).status, (await shown(jar)).next], [303, `/v/${j.token}`]);
  assert.deepEqual(await line(j, jar.get(cookieName(SESSION_COOKIE))), { state: "offer" });
});

test("AC2: without a visit the address leads to the vendor's own page", async () => {
  for (const jar of [new Map() as Jar, holds(jarOf(), (await connected()).session)]) assert.deepEqual([(await shown(jar)).status, (await shown(jar)).next], [303, "/vendor-account"]);
});

test("AC2 and AC6: an account of two companies, and one with another LINE already, are refused as before, signed in or not", async () => {
  const here = await job(), there = await job({ by: foreign }), who = await account(here.vendor);
  await account(there.vendor, ORG2_ID, who.user);
  const taken = await connected();
  for (const [label, j, user] of [["two companies", here, who.user], ["two companies, from the other", there, who.user],
    ["another LINE", taken, (await db.query("SELECT user_id FROM app.b026_vendor_accounts WHERE contact_id=$1", [taken.vendor])).rows[0].user_id as string]] as const) {
    for (const session of [undefined, await createSession(user, false, { ua: "local", ip: null })]) {
      const before = await written(true), { next } = await visit(j.token, person(), "connect", holds(jarOf(), session));
      assert.equal(next, `/v/${j.token}?line=refused`, `${label}, ${session ? "signed in" : "not signed in"}`);
      assert.deepEqual(await written(true), before, label);
    }
  }
});

test("AC3: not a friend, not known and later a friend, with LINE's events alone too", async t => {
  await t.test("LINE says no", async () => {
    friend = () => Response.json({ friendFlag: false });
    const v = await connected();
    assert.deepEqual([(await line(v, v.session) as { friend: string }).friend], ["no"]);
    await job({ vendor: v.vendor });
    assert.deepEqual(pushes, [], "nothing goes to somebody who isn't a friend");
    await db.query("SELECT app.b033_webhook_record($1,$2,'follow',clock_timestamp(),$3,true)", [channel, randomProof(), identityHash(v.sub)]);
    assert.deepEqual([(await line(v, v.session) as { friend: string }).friend], ["yes"]);
  });
  await t.test("the company doesn't ask LINE", async () => {
    await orgFlags({ line_friend_check: false });
    const v = await connected();
    assert.deepEqual([(await line(v, v.session) as { friend: string }).friend], ["unknown"], "never called 'not a friend'");
    pushes = [];
    await job({ vendor: v.vendor });
    assert.deepEqual(pushes, [], "nothing goes to somebody whose friendship isn't known");
    await orgFlags({ line_friend_check: true });
  });
});

test("AC3: a page's yes from an earlier connection doesn't make the next one a friend, and isn't called a no either", async () => {
  await orgFlags({ line_friend_check: false });
  const v = await connected();
  // What app.line_friend_write leaves on the person when only a page inside LINE said yes: open, but nothing of LINE's own.
  await db.query("UPDATE app.b033_line_identities SET friend_state=true,friend_opened_at=clock_timestamp() WHERE provider_user_hash=$1", [identityHash(v.sub)]);
  const linkId = (await vendorPage(admin, v.vendor))!.line!.cancel!;
  assert.equal(await cancelVendorLine(admin, { contactId: v.vendor, linkId }), true);
  // The vendor now has two jobs, so VEN-31's list comes after the agreement.
  const next = await job({ vendor: v.vendor }), { jar } = await visit(next.token, v.sub);
  assert.deepEqual(await agree(jar), { status: 200, next: "/v/link" });
  await settled();
  await allow(v.vendor);
  const again = { ...next, session: jar.get(cookieName(SESSION_COOKIE)) };
  assert.equal((await line(again, again.session) as { friend: string }).friend, "unknown");
  assert.equal((await db.query("SELECT is_friend FROM line_account_links WHERE contact_id=$1 AND status='linked'", [v.vendor])).rows[0].is_friend, false);
  pushes = [];
  await job({ vendor: v.vendor });
  assert.deepEqual(pushes, []);
});

test("AC3: somebody who adds the account while the page waits for their agreement is a friend at once", async () => {
  friend = () => Response.json({ friendFlag: false });
  const j = await job(), sub = person(), { jar } = await visit(j.token, sub);
  await db.query("SELECT app.line_friend_event($1,$2,true,clock_timestamp())", [channel, identityHash(sub)]);
  assert.equal((await agree(jar)).next, `/v/${j.token}?line=connected`);
  assert.deepEqual([(await line(j, jar.get(cookieName(SESSION_COOKIE))) as { friend: string }).friend], ["yes"]);
});

test("AC4: 「通知設定」 works with the workbench off, signs in to an existing connection only, and opens the job from the list", async () => {
  const v = await connected(), jar = jarOf(), { next } = await visit(v.token, v.sub, "settings", jar);
  assert.equal(next, "/vendor-account/notifications");
  const session = jar.get(cookieName(SESSION_COOKIE))!, access = await vendorNotificationAccess(session, ORG_ID);
  assert.equal(access.state, "on");
  const before = await written();
  assert.equal((await visit(v.token, person(), "settings")).next, `/v/${v.token}?line=error`, "somebody else's LINE");
  assert.deepEqual(await written(), before);
  const second = await job({ vendor: v.vendor });
  await db.query("INSERT INTO app.b026_vendor_job_accounts(org_id,contact_id,job_id,user_id) SELECT $1,$2,$3,user_id FROM auth_sessions WHERE token_hash=$4 ON CONFLICT DO NOTHING", [ORG_ID, v.vendor, second.job, sha(session)]);
  assert.ok((await centerVendorAccountPage(session, ORG_ID)).items.length > 0);
  const from = (id: string, cookie = `${cookieName(SESSION_COOKIE)}=${session}; ${cookieName(ORG_COOKIE)}=${ORG_ID}`) => openJob(new Request(`${origin}/vendor-account/jobs/${id}?via=n`, { headers: { cookie } }), { params: Promise.resolve({ jobId: id }) });
  assert.equal((await from(second.job)).headers.get("location"), `/v/${second.token}`);
  const others = await job();
  assert.equal((await from(others.job)).headers.get("location"), "/vendor-account/notifications?denied=1");
  assert.notEqual((await from(second.job, `${cookieName(ORG_COOKIE)}=${ORG_ID}`)).headers.get("location"), `/v/${second.token}`, "not signed in");
});

test("AC5: the repair page says what became of the message, and as before while there is none", async t => {
  const unconnected = await job();
  assert.equal(await message(unconnected), undefined);
  const v = await connected();
  assert.equal(await message(v), undefined, "given before the connection");
  const next = async () => { pushes = []; return job({ vendor: v.vendor, accepted: false }); };
  const first = await next();
  assert.deepEqual(pushes.map(p => p.to), [v.sub]);
  assert.ok(pushes[0].text.endsWith("/v/" + first.token));
  assert.equal(await message(first), "sentFirst");
  assert.equal(await message(await next()), "sent");
  assert.equal(await message(first), "sentFirst", "it stays with the first one");
  t.mock.method(console, "warn", () => {});
  status = () => 400;
  assert.equal(await message(await next()), "refused");
  status = () => { throw new Error("no answer"); };
  const lost = await next(), asked = pushes[0].key;
  assert.equal(await message(lost), "unknown");
  status = () => 200; pushes = [];
  // The next run comes a quarter of an hour later.
  await db.query("UPDATE app.b033_push_reservations SET started_at=started_at-interval '16 minutes' WHERE status IN ('dispatching','unknown')");
  await db.query("UPDATE app.b120_handoff_deliveries SET next_try_at=next_try_at-interval '16 minutes',first_request_at=first_request_at-interval '16 minutes',looked_at=looked_at-interval '16 minutes' WHERE status='pending'");
  await runLineNow({ env: process.env });
  assert.deepEqual(pushes.map(p => p.key), [asked], "the same request with the same key: LINE takes it once");
  assert.equal(await message(lost), "sent", "now LINE has answered");
  // Whoever may not see the link doesn't learn about the message either.
  const seen = async (who: Session) => { const view = (await loadVendorDispatch(who, first.ticket, origin))?.job; return view && [view.jobId, view.link !== "", view.lineMessage]; };
  assert.deepEqual(await seen(manager), [first.job, true, "sentFirst"]);
  assert.deepEqual(await seen(accountant), [first.job, false, undefined]);
  assert.equal(await seen(foreign), null);
  // Before staff confirm what is shared, nothing goes out, not even with the next run: the panel after sending has no message to tell of.
  pushes = [];
  const waiting = randomUUID();
  await db.query(`INSERT INTO maintenance_tickets(id,org_id,property_id,ticket_number,category,title,status)
    SELECT $1,$2,id,(SELECT coalesce(max(ticket_number),0)+1 FROM maintenance_tickets WHERE org_id=$2),'plumbing','廚房水龍頭漏水','open'
    FROM properties WHERE org_id=$2 AND archived_at IS NULL ORDER BY id LIMIT 1`, [waiting, ORG_ID]);
  const given = await dispatchVendor(admin, waiting, { vendorId: v.vendor, vendorName: "", vendorPhone: "0912111222", vendorTrade: "plumbing", contactWindow: "平日白天" }, origin);
  await settled(); await runLineNow({ env: process.env });
  const view = (await loadVendorDispatch(admin, waiting, origin))?.job;
  assert.deepEqual([pushes.length, view?.sharing?.approved, view?.lineMessage, view?.link !== ""], [0, false, undefined, true]);
  await approveVendorSharing(admin, waiting, given.jobId, { description: "廚房水龍頭漏水", attachmentIds: [] }); await settled();
  assert.deepEqual([pushes.length, (await loadVendorDispatch(admin, waiting, origin))?.job?.lineMessage], [1, "sent"]);
});

test("AC6: a LINE account of another company's vendor is refused with nothing left behind, also when it happens meanwhile", async () => {
  const theirs = await job({ by: foreign }), sub = person(), other = await visit(theirs.token, sub);
  assert.equal((await agree(other.jar)).next, `/v/${theirs.token}?line=connected`);
  const j = await job(), before = await written(true);
  assert.equal((await visit(j.token, sub)).next, `/v/${j.token}?line=refused`);
  assert.deepEqual(await written(true), before, "the first connection and this vendor are as they were");
  assert.deepEqual(await line(j), { state: "offer" });
  // Two pages open for the same vendor: the second person comes too late.
  const late = await visit(j.token, person()), quick = await visit(j.token, person());
  assert.equal((await agree(quick.jar)).status, 200);
  const taken = await written();
  assert.equal((await agree(late.jar)).next, `/v/${j.token}?line=refused`);
  assert.deepEqual(await written(), taken);
  // Staff, tenants and owners don't become vendors.
  for (const user of [USERS.admin, USERS.tenant, USERS.owner]) {
    const known = person(), k = await job();
    await db.query("INSERT INTO app.b033_line_identities(line_channel_id,provider_user_hash,user_id,persona,friend_state,friend_answer,friend_answered_at) VALUES($1,$2,$3,'vendor',true,true,now()-interval '1 hour')", [channel, identityHash(known), user]);
    const was = await written(true);
    assert.equal((await visit(k.token, known)).next, `/v/${k.token}?line=refused`);
    assert.deepEqual(await written(true), was);
  }
});

test("AC7: the bell tells whoever works on this vendor's repairs, once, and leads to the vendor's page", async () => {
  const v = await connected(), rows = async (who: Session) => (await centerSessionPage(who)).items.filter(item => item.kind === "vendor_line_connected");
  for (const who of [admin, manager]) {
    const items = await rows(who);
    assert.deepEqual(items.map(item => item.title), [`${v.name}已連結 LINE，請向廠商確認是本人連結。`], who.role!);
    const landing = await sessionLanding(who, await centerSessionOpen(who, items[0].recipient_id), {} as never);
    assert.equal(new URL(landing.location, origin).pathname, `/m/vendors/${v.vendor}`);
  }
  assert.deepEqual(await rows(accountant), []);
  assert.deepEqual(await rows(foreign), []);
  // The same person again, after leaving by themselves: nobody new.
  await db.query("UPDATE line_account_links SET status='unlinked',unlinked_at=now(),notification_opt_in=false WHERE contact_id=$1", [v.vendor]);
  const again = await visit(v.token, v.sub);
  await agree(again.jar);
  assert.equal((await rows(admin)).length, 1);
});

test("AC7: who may open the vendor's page, and who gets 「取消 LINE 連結」", async () => {
  const v = await connected(), before = await job();
  const seen = await vendorPage(admin, v.vendor);
  assert.equal(seen?.name, v.name);
  assert.equal(seen?.phone, "0912111222");
  assert.match(seen!.line!.connectedOn, /^\d{4}\/\d{2}\/\d{2}$/);
  assert.ok(seen!.line!.cancel);
  assert.deepEqual(seen!.repairs, []);
  const asManager = await vendorPage(manager, v.vendor);
  assert.deepEqual([asManager?.name, asManager?.line?.cancel], [v.name, null]);
  assert.deepEqual((await vendorPage(admin, before.vendor))?.line, null, "not connected yet");
  // Spec-Change: asked through the repair page's own reader, which reads the link together with the rest.
  const href = async (who: Session, j: Job) => (await loadVendorDispatch(who, j.ticket, origin))?.job?.vendorHref;
  assert.equal(await href(manager, v), `/m/vendors/${v.vendor}?ticket=${v.ticket}`);
  // Another company, other roles and other kinds of people.
  assert.equal(await vendorPage(foreign, v.vendor), null);
  assert.equal(await vendorPage(accountant, v.vendor).catch(() => null), null);
  for (const kind of ["tenant", "owner"] as const) assert.equal(await vendorPage({ ...admin, userId: USERS[kind], kind, role: null }, v.vendor), null, kind);
  const tenant = (await db.query("SELECT id FROM contacts WHERE org_id=$1 AND is_tenant AND NOT is_vendor LIMIT 1", [ORG_ID])).rows[0].id;
  assert.equal(await vendorPage(admin, tenant), null, "a tenant is no vendor");
  // Maintenance staff who see only their own repairs: only a vendor on one of them.
  await platform("maint_unit_assign", { enabled: true, allowed_org_ids: [ORG_ID] });
  await orgFlags({ maint_unit_assign: true });
  assert.equal((await db.query("SELECT app.b059_flag_on($1) AS on", [ORG_ID])).rows[0].on, true);
  assert.equal(await vendorPage(maintenance, v.vendor), null);
  assert.equal(await href(maintenance, v), undefined);
  await db.query("UPDATE maintenance_tickets SET assigned_member_id=(SELECT id FROM org_members WHERE org_id=$2 AND user_id=$3) WHERE id=$1", [v.ticket, ORG_ID, USERS.maintenance]);
  assert.deepEqual([(await vendorPage(maintenance, v.vendor))?.name, (await vendorPage(maintenance, v.vendor))?.line?.cancel], [v.name, null]);
  assert.equal(await href(maintenance, v), `/m/vendors/${v.vendor}?ticket=${v.ticket}`);
  await orgFlags({ maint_unit_assign: false });
  // Cancelling is refused to everybody but an administrator of this company, whatever their page showed.
  const input = { contactId: v.vendor, linkId: seen!.line!.cancel! }, was = await written();
  // They all get one answer, whether there is a connection or not. The database gives one as well, although it takes its locks first.
  const nobody = { contactId: randomUUID(), linkId: randomUUID() }, asked = [input, { ...input, linkId: randomUUID() }, { ...input, contactId: before.vendor }, nobody];
  const answer = (work: Promise<unknown>) => work.then(() => "cancelled", (error: { code?: string; message: string }) => `${error.code ?? ""} ${error.message}`);
  const inDatabase = async (who: Session, org: string, one: typeof input) => {
    // Read here: svc gives the page one general sentence for whatever the database says.
    let said = "";
    await svc(who.userId, async c => {
      await c.query("SELECT set_config('app.active_org_id',$1,true),set_config('app.env','live',true)", [org]);
      said = await answer(c.query("SELECT app.ven33_cancel($1,$1,'live',$2,$3,$4)", [org, who.sessionId, one.contactId, one.linkId]));
    }).catch(() => undefined);
    return said;
  };
  for (const who of [manager, accountant, maintenance, foreign]) {
    const [page, database] = [new Set<string>(), new Set<string>()];
    for (const one of asked) { page.add(await answer(cancelVendorLine(who, one))); database.add(await inDatabase(who, ORG_ID, one)); }
    assert.deepEqual([[...page].length, [...page][0] !== "cancelled"], [1, true], `${who.role}: ${[...page]}`);
    assert.deepEqual([...database], ["42501 errors.forbidden"], who.role!);
  }
  // An administrator of another company asks in their own: this connection doesn't exist there.
  assert.deepEqual([...new Set(await Promise.all(asked.map(one => inDatabase(foreign, ORG2_ID, one))))], ["P0078 notFound"]);
  assert.deepEqual(await written(), was);
});

test("AC7: cancelling ends the connection, the account it made, its sessions, its jobs and what still waits, together", async () => {
  const v = await connected(), second = await job({ vendor: v.vendor });
  delete globals[worker];
  const waiting = await job({ vendor: v.vendor, accepted: false });
  pushes = [];
  const { cancel } = (await vendorPage(admin, v.vendor))!.line!;
  assert.equal(await cancelVendorLine(admin, { contactId: v.vendor, linkId: cancel! }), true);
  assert.equal(await cancelVendorLine(admin, { contactId: v.vendor, linkId: cancel! }), false, "pressed twice");
  assert.deepEqual((await links(v.vendor)).map(l => [l.status, l.notification_opt_in]), [["unlinked", false]]);
  const counts = (await db.query(`SELECT (SELECT count(*)::int FROM app.b026_vendor_accounts WHERE contact_id=$1) AS accounts,(SELECT count(*)::int FROM app.b026_vendor_job_accounts WHERE contact_id=$1) AS jobs,
    (SELECT count(*)::int FROM app.b137_line_recipients r JOIN line_account_links l ON l.id=r.link_id WHERE l.contact_id=$1) AS addresses,
    (SELECT count(*)::int FROM auth_sessions WHERE token_hash=$2 AND revoked_at IS NULL) AS sessions`, [v.vendor, sha(v.session!)])).rows[0];
  assert.deepEqual(counts, { accounts: 0, jobs: 0, addresses: 0, sessions: 0 });
  await assert.rejects(vendorAccountHistory(v.session!));
  assert.equal((await vendorNotificationAccess(v.session, ORG_ID)).state, "off");
  await runLineNow({ env: process.env });
  await runLinePushes({ env: process.env, origin });
  assert.deepEqual(pushes, [], "the waiting message is gone");
  assert.equal(await message(waiting), "refused", "staff read that they have to send this link");
  // The page now lists the open repairs, where a link can be turned off. The links themselves still work.
  const after = (await vendorPage(admin, v.vendor))!;
  assert.equal(after.line, null);
  assert.deepEqual(after.repairs.map(r => r.id).sort(), [v.ticket, second.ticket, waiting.ticket].sort());
  // A link from before never offers to connect again, whoever holds it; one sent afterwards does, also for another LINE account.
  for (const old of [v, second, waiting]) assert.deepEqual([await line(old), await vendorLineEntryEnabled(old.token, true)], [{ state: "none" }, false]);
  const was = await written(true);
  assert.notEqual((await visit(v.token, v.sub)).next, "/v/connect");
  assert.deepEqual(await written(true), was);
  const fresh = await job({ vendor: v.vendor });
  assert.deepEqual([await line(fresh), await vendorLineEntryEnabled(fresh.token, true)], [{ state: "offer" }, true]);
  const right = await visit(fresh.token, person());
  assert.equal(right.next, "/v/connect");
  assert.equal((await agree(right.jar)).status, 200);
  assert.equal((await links(v.vendor)).filter(l => l.status === "linked").length, 1);
  // The wrong person's LINE account isn't blocked for a vendor it really belongs to.
  const theirs = await job(), own = await visit(theirs.token, v.sub);
  assert.equal(own.next, "/v/connect");
  assert.equal((await agree(own.jar)).next, `/v/${theirs.token}?line=connected`);
});

test("AC7: cancelling leaves what belongs to somebody else: another vendor's connection and an account from before", async () => {
  const other = await connected(), j = await job(), { user } = await account(j.vendor), sub = person();
  // Spec-Change: an account from before is connected by its holder, signed in.
  const { jar, next } = await visit(j.token, sub, "connect", holds(jarOf(), await createSession(user, false, { ua: "local", ip: null })));
  assert.equal(next, "/v/connect");
  assert.equal((await agree(jar)).status, 200);
  const linkId = (await vendorPage(admin, j.vendor))!.line!.cancel!;
  assert.equal(await cancelVendorLine(admin, { contactId: j.vendor, linkId }), true);
  assert.equal((await db.query("SELECT count(*)::int n FROM app.b026_vendor_accounts WHERE contact_id=$1 AND user_id=$2", [j.vendor, user])).rows[0].n, 1);
  assert.equal((await db.query("SELECT count(*)::int n FROM auth.users WHERE id=$1", [user])).rows[0].n, 1);
  assert.deepEqual((await links(other.vendor)).map(l => [l.status, l.notification_opt_in]), [["linked", true]]);
  assert.equal((await vendorNotificationAccess(other.session, ORG_ID)).state, "on");
  // The account stays its holder's: the LINE from before asks for the sign-in like any other, and another LINE can be connected.
  const later = await job({ vendor: j.vendor }), before = await written(true);
  const former = await visit(later.token, sub), asked = await shown(former.jar);
  assert.deepEqual([former.next, asked.status], ["/v/connect", 200]);
  assert.match(asked.html, /請先登入廠商帳號/);
  assert.doesNotMatch(asked.html, /connect-form/);
  assert.deepEqual(await written(true), before);
  const another = await visit(later.token, person(), "connect", holds(jarOf(), await createSession(user, false, { ua: "local", ip: null })));
  assert.deepEqual(await agree(another.jar), { status: 200, next: "/v/link" }, "connected; their other open repair is listed first, as for everybody");
  assert.deepEqual((await links(j.vendor)).map(l => l.status), ["unlinked", "linked"]);
});
