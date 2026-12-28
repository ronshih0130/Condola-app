// Brand 4.0 on the pages after LINE, from the company's own switch to the panel. The handlers and the database are the real ones.
import "./legal-texts-test-loader";
import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import { phoneInvitation, seedPhoneOwner, seedPhoneTenant } from "./test-phone-tenant";
import { resetAndSeed } from "./seed";
import { ORG_ID, USERS } from "./ids";
import { createLiffBootstrap } from "./line/bootstrap";
import { createUnifiedLiffHandlers } from "./line/entry";
import { handoffHash } from "./line/invite-handoff";
import { createHandoffRedeemHandler } from "./line/invite-handoff-route";
import { randomProof } from "./line/login-link";
import { createLineHandlers, LINE_BROWSER_COOKIE, LINE_CSRF_COOKIE } from "./line/login-routes";
import { lineHash } from "./line/login-token";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const origin = "https://app.condola.app", previousEnv = { ...process.env };
const secret = randomBytes(32).toString("hex"), pepper = randomBytes(32).toString("hex");
const resolve = async () => ({ secret, identityPepper: pepper, destination: "plt59-local" });
const handlers = createLineHandlers({ resolveSecret: resolve, sendJoinMail: async () => ({ ok: true }) as never });
const redeem = createHandoffRedeemHandler({ resolve }), entry = createUnifiedLiffHandlers().POST;
let db: Client, clone: Awaited<ReturnType<typeof cloneTestDatabase>>, contact: string, lease: string, sub: string, browser: string, csrf: string;
function jwt() {
  const now = Math.floor(Date.now() / 1000);
  const raw = [{ alg: "HS256", typ: "JWT" }, { iss: "https://access.line.me", aud: "plt59-local", sub, iat: now - 1, exp: now + 300 }].map(part => Buffer.from(JSON.stringify(part)).toString("base64url")).join(".");
  return raw + "." + createHmac("sha256", secret).update(raw).digest("base64url");
}
const cookies = () => `${LINE_BROWSER_COOKIE}=${browser}; ${LINE_CSRF_COOKIE}=${csrf}`;
const post = (path: string, body: Record<string, string>) => new Request(origin + path, { method: "POST", headers: { "Content-Type": "application/json", Origin: origin, Cookie: cookies() }, body: JSON.stringify({ ...body, csrf }) });
async function json(response: Response, status = 200) { assert.equal(response.status, status); return response.json(); }
const company = (switches: object) => db.query("UPDATE organizations SET feature_flags=(feature_flags-'brand_v4')||$2::jsonb WHERE id=$1", [ORG_ID, JSON.stringify(switches)]);
async function code() {
  const invitation = await phoneInvitation(db, contact, lease);
  const minted = await json(await handlers.flows(post("/api/line/flows", { purpose: "invite", inviteToken: invitation.token, handoff: "true" })), 201);
  return { invitation, code: new URL(minted.handoffUrl).searchParams.get("handoff")! };
}
const open = async (value: string) => json(await redeem(post("/api/line/handoff/redeem", { code: value, idToken: jwt() })));
const inside = async (flow: string) => json(await entry(post("/api/line/entry", { query: "?portal=tenant&flow=" + flow })));
const page = async (flow: string, persona: "tenant" | "owner" = "tenant") => (await createLiffBootstrap(persona)(new Request(`${origin}/${persona === "owner" ? "o" : "t"}/liff?flow=${flow}`, { headers: { Cookie: cookies() } }))).text();
/** The look the panel and the page's own data have; they always agree. */
const look = (panel: string) => panel.includes('class="b4 b4-line"') ? "4.0" : panel.includes("inv-v3") ? "3.0" : "none";

test.before(async () => {
  clone = await cloneTestDatabase();
  db = new Client({ connectionString: process.env.DATABASE_URL }); await db.connect();
  process.env.ESIGN_EMAIL_SECRET = randomBytes(32).toString("hex");
});
test.beforeEach(async () => {
  process.env.DEMO_MODE = "true"; process.env.ID_DOC_ENCRYPTION_KEY = randomBytes(32).toString("hex");
  await resetAndSeed(); process.env.DEMO_MODE = "false"; process.env.LINE_PLATFORM_ENABLED = "true";
  browser = randomProof(); csrf = randomProof(); sub = "U" + randomBytes(16).toString("hex");
  ({ contact, lease } = await seedPhoneTenant(db));
});
test.after(async () => {
  await db?.end(); await clone?.cleanup();
  for (const key of ["DEMO_MODE", "ID_DOC_ENCRYPTION_KEY", "LINE_PLATFORM_ENABLED", "ESIGN_EMAIL_SECRET"]) {
    if (previousEnv[key] === undefined) delete process.env[key]; else process.env[key] = previousEnv[key];
  }
});

test("the last step follows the company's switch, inside LINE and on the page; off, no answer names the switch", async () => {
  for (const [switches, expected] of [[{}, "3.0"], [{ brand_v4: false }, "3.0"], [{ brand_v4: true }, "4.0"], [{ brand_v4: true, brand_v3: false }, null], [{ brand_v3: true }, "3.0"]] as const) {
    await company({ brand_v3: true });
    const minted = await code(), opened = await open(minted.code);
    assert.equal(opened.kind, "flow");
    await company(switches);
    const label = JSON.stringify(switches), answer = await inside(opened.flow), html = await page(opened.flow);
    assert.match(answer.panel, /data-testid="plt59-line-new"/, label);
    assert.deepEqual([look(answer.panel), look(html)], [expected ?? "3.0", expected ?? "3.0"], label);
    assert.deepEqual([JSON.stringify(answer).includes("brandV4"), html.includes("brandV4")], [expected === "4.0", expected === "4.0"], label);
  }
});

test("expired, a code by Email and a company to ask are drawn in 4.0 too; a dead invitation tells nothing of its company", async () => {
  await company({ brand_v4: true });
  const late = await code();
  await db.query("UPDATE app.plt59_liff_handoffs SET expires_at=clock_timestamp()-interval '1 second' WHERE code_hash=$1", [handoffHash(late.code)]);
  const expired = await open(late.code);
  assert.deepEqual([expired.kind, look(expired.panel)], ["expired", "4.0"]);
  sub = "U" + randomBytes(16).toString("hex");
  const foreign = await open(late.code);
  assert.deepEqual([foreign.kind, look(foreign.panel), JSON.stringify(foreign).includes("brandV4")], ["dead", "3.0", false], "somebody else's LINE");

  const minted = await code(), flow = (await open(minted.code)).flow as string;
  await db.query("UPDATE invitations SET status='revoked' WHERE id=$1", [minted.invitation.id]);
  const dead = await inside(flow), deadPage = await page(flow);
  assert.deepEqual([dead.config.joinDead, look(dead.panel), look(deadPage)], [true, "3.0", "3.0"]);
  assert.equal((JSON.stringify(dead) + deadPage).includes("brandV4"), false);

  // The person has an account: the code by Email.
  const email = (await db.query("SELECT email FROM auth.users WHERE id=$1", [USERS.tenant])).rows[0].email;
  await db.query("UPDATE contacts SET email=$2 WHERE id=$1", [contact, email]);
  await db.query("UPDATE auth.users SET email_confirmed_at=coalesce(email_confirmed_at,now()) WHERE id=$1", [USERS.tenant]);
  const known = (await open((await code()).code)).flow as string;
  assert.match((await inside(known)).panel, /class="b4 b4-line" data-testid="plt59-line-send"/);
  const sent = await json(await handlers.accept(post("/api/line/invites/accept", { flow: known, emailAction: "send" })));
  assert.match(sent.panel, /class="b4 b4-line" data-testid="plt59-line-(code|2fa)"/);
  await company({});
  assert.equal(look((await json(await handlers.accept(post("/api/line/invites/accept", { flow: known, emailAction: "view" })))).panel), "3.0");

  // LINE is turned off for the company while the card is open.
  await company({ brand_v4: true, plt59_line_join: false });
  const ask = await page(known);
  assert.deepEqual([look(ask), ask.includes("plt59-line-")], ["4.0", false]);
});

test("an owner whose company closed LINE for owners reads the company's sentence in the company's look", async () => {
  const owner = await seedPhoneOwner(db);
  for (const [switches, expected] of [[{ brand_v4: true }, "4.0"], [{}, "none"]] as const) {
    await company({ brand_v4: false, line_owner_portal: true });
    const flow = randomProof();
    const channel = (await db.query("SELECT id FROM line_channels WHERE mode='platform_default' AND is_active")).rows[0].id;
    await db.query(`INSERT INTO app.b033_line_flows(flow_hash,browser_hash,csrf_hash,kind,persona,org_id,contact_id,invitation_id,invitation_hash,line_channel_id,expires_at)
      VALUES($1,$2,$3,'invite','owner',$4,$5,$6,$7,$8,now()+interval '10 minutes')`, [lineHash(flow), lineHash(browser), lineHash(csrf), ORG_ID, owner.contact, owner.id, lineHash(owner.token), channel]);
    await company({ ...switches, line_owner_portal: false });
    const html = await page(flow, "owner");
    assert.match(html, /id="line-status"/);
    assert.equal(look(html), expected);
  }
});
