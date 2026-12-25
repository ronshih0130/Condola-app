/** PLT-81: joining by invitation with a new account and a code from the mail. Disposable clone, real transactions, a mail
 * that stays here, no sign-in provider. */
import "./legal-texts-test-loader";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { acceptInvite, inviteMember, verifyPassword } from "./auth";
import { brand, fixture, line, meta, password, setup, staff } from "./b005-s2b-test-fixture";
import { buildStoredConsent } from "./consent";
import { query, withClient } from "./db";
import { createLease } from "./domain";
import { ORG_ID, ORG2_ID, USERS } from "./ids";
import { emailHash, joinCodeCookie, joinCodeSlot, openJoinCode, sealJoinCode, type HeldJoinCode } from "./join-code";
import { joinByCode, heldJoinAnswer, heldJoinOn, type JoinContext, type JoinOutcome, type JoinRequest } from "./join-by-code";
import { PRIVACY_VERSION, TERMS_VERSION } from "./legal-versions";
import { hashInviteToken, issuePortalInvite } from "./portal-invite";
import { shownTerms } from "./shown-terms";
import { ownerPropertyNames, tenantLeases } from "./queries";
import { resolveIdentity } from "./identity";
import { insertTestAuthSession } from "./test-auth-session";
import { cloneTestDatabase } from "./test-database-clone";
import type { Session } from "./types";

const NEXT = "Another1234", origin = "https://app.condola.app";
const address = () => `${randomUUID()}@example.com`;
const one = async (sql: string, args: unknown[] = []) => (await query(sql, args)).rows[0];
const saved = process.env;
let clone: Awaited<ReturnType<typeof cloneTestDatabase>>, cleanup: Awaited<ReturnType<typeof setup>>, shown = "";

test.before(async () => {
  clone = await cloneTestDatabase();
  process.env = { ...saved, HYPERDRIVE_ENABLED: "false", ESIGN_EMAIL_SECRET: randomUUID(), TEAM_INVITES_ORG_ALLOWLIST: ORG_ID };
  for (const name of ["SUPABASE_URL", "NEXT_PUBLIC_SUPABASE_URL"]) delete process.env[name];
  cleanup = await setup();
  staff.consent = buildStoredConsent("reconsent");
  await brand(true);
  await query(`UPDATE organizations SET feature_flags=feature_flags||'{"room_invite_v1":true,"plt59_line_join":true}'::jsonb,
    plan_tier='beta', settings=settings-'plan' WHERE id=$1`, [ORG_ID]); // No limit of seats.
  await query("UPDATE platform_settings SET value=$1 WHERE key='plt59_line_join'", [{ enabled: true, allowed_org_ids: [ORG_ID], expires_at: "2099-01-01T00:00:00Z" }]);
  await query("UPDATE platform_settings SET value=$1 WHERE key='room_invite_v1'", [{ enabled: true, allowed_org_ids: [ORG_ID] }]);
  shown = await shownTerms();
});
test.after(async () => {
  try { await cleanup?.(); } finally { process.env = saved; await clone?.cleanup(); }
});

type Link = { token: string; email: string };
/** `email`: the address that staff entered. */
async function forAddress(kind: "tenant" | "owner", email?: string): Promise<Link> {
  const f = await fixture(kind);
  if (!email) return f;
  await query("UPDATE contacts SET email=$2 WHERE id=$1", [f.contact, email]);
  await query("UPDATE invitations SET email=$2 WHERE id=$1", [f.id, email]);
  return { token: f.token, email };
}
const LINKS = {
  tenant: async (email?: string): Promise<Link> => forAddress("tenant", email),
  owner: async (email?: string): Promise<Link> => forAddress("owner", email),
  staff: async (email = address()): Promise<Link> => { return { email, token: (await inviteMember(staff, { email, name: "Hire", role: "manager" })).token }; },
};
const kinds = Object.keys(LINKS) as (keyof typeof LINKS)[];

/** How many questions the database is asked until the count is read. */
function countQueries() {
  const { query: real } = Client.prototype;
  let count = 0;
  Client.prototype.query = function (this: Client, ...args: unknown[]) { count += 1; return (real as (...rest: unknown[]) => unknown).apply(this, args); } as typeof real;
  return () => { Client.prototype.query = real; return count; };
}

/** One browser on the page of one invitation. `held`: from its cookie, when the page is opened again. */
function browser({ token, email }: Link, name?: string, held: HeldJoinCode | null = null) {
  const mails: { to: string; code: string }[] = [];
  const press = async (step: JoinRequest["step"], over: Partial<JoinRequest> = {}): Promise<JoinOutcome> => {
    const context: JoinContext = { meta, sessionEmail: "", locale: "zh-TW", held, mail: async message => {
      mails.push({ to: String(message.to), code: /(\d{6})/.exec(message.text)![1] });
      return { ok: true, messageId: randomUUID(), provider: "cloudflare" };
    } };
    const out = await joinByCode({ step, token, email, password, confirm: password, consent: true, shown, code: "", ...(name === undefined ? {} : { name }), ...over }, context);
    if ("hold" in out && out.hold !== undefined) held = out.hold;
    return out;
  };
  return { mails, press, held: () => held, ticked: (texts: string) => { held = { ...held!, shown: texts }; }, code: () => mails.at(-1)!.code, wrong: () => mails.at(-1)!.code === "000000" ? "111111" : "000000" };
}
const answer = (out: JoinOutcome) => { assert.ok("answer" in out, JSON.stringify(out)); return out.answer as Extract<typeof out.answer, { step: string }>; };
/** The last mail was a while ago. */
const later = (email: string, minutes = 2) => query("UPDATE app.plt59_email_codes SET sent_at=sent_at-make_interval(mins => $2) WHERE email_hash=$1", [emailHash(email), minutes]);
/** Everything a join would write, for one address and one link. */
const state = (link: Link) => one(`SELECT (SELECT jsonb_agg(to_jsonb(u)-'updated_at') FROM auth.users u WHERE lower(u.email)=lower($2)) AS account,
  (SELECT to_jsonb(i) FROM invitations i WHERE i.code_hash=$1) AS invitation,
  (SELECT jsonb_agg(to_jsonb(s) ORDER BY s.id) FROM auth_sessions s JOIN auth.users u ON u.id=s.user_id WHERE lower(u.email)=lower($2)) AS sessions,
  (SELECT jsonb_agg(to_jsonb(l) ORDER BY l.id) FROM line_account_links l JOIN app.b033_line_identities i ON i.id=l.login_identity_id JOIN auth.users u ON u.id=i.user_id WHERE lower(u.email)=lower($2)) AS line,
  (SELECT count(*)::int FROM consents) AS consents, (SELECT count(*)::int FROM app.proved_emails) AS marks`, [hashInviteToken(link.token), link.email]);
const codes = async (link: Link) => (await query(`SELECT c.consumed_at IS NOT NULL AS used, c.voided_at IS NOT NULL AS void, c.flow_id, c.user_id, c.subject_hash
  FROM app.plt59_email_codes c JOIN invitations i ON i.id=c.invitation_id WHERE i.code_hash=$1 ORDER BY c.sent_at`, [hashInviteToken(link.token)])).rows;
async function made(link: Link, pass = password) {
  const user = await verifyPassword(link.email, pass);
  assert.ok(user);
  return user;
}
async function withPassword(email = address()) {
  await query(`INSERT INTO auth.users(id,email,encrypted_password,email_confirmed_at,raw_user_meta_data,role,aud)
    VALUES(gen_random_uuid(),$1,crypt($2,gen_salt('bf')),now(),'{}','authenticated','authenticated')`, [email, NEXT]);
  return email;
}

/** An account without a password, as a lease prepares one. Nobody has ever signed in with it. */
async function prepared(email = address()) {
  const user: string = (await one(`INSERT INTO auth.users(id,email,email_confirmed_at,raw_user_meta_data,role,aud)
    VALUES(gen_random_uuid(),$1,now(),'{}','authenticated','authenticated') RETURNING id::text`, [email])).id;
  return { email, user };
}
/** What the account belongs to. */
const contactOf = async ({ email, user }: { email: string; user: string }, org: string = ORG_ID, vendor = false): Promise<string> =>
  (await one(`INSERT INTO contacts(org_id,is_owner,is_tenant,is_vendor,display_name,email,user_id) VALUES($1,$4,false,$5,'Fixture',$2,$3) RETURNING id::text`,
    [org, email, vendor ? null : user, !vendor, vendor])).id;
async function preparedFor(org: string = ORG_ID) {
  const account = await prepared();
  await contactOf(account, org);
  return account.email;
}
/** The account signs in with LINE and has no password. */
async function withLine() {
  const account = await prepared();
  await contactOf(account);
  await query(`INSERT INTO app.b033_line_identities(line_channel_id,provider_user_hash,user_id,persona)
    SELECT id,$1,$2,'owner' FROM line_channels WHERE mode='platform_default' AND is_active`, [randomUUID().replaceAll("-", "").repeat(2), account.user]);
  return account.email;
}
/** The same steps for an address without an account, with a password, and with an account but no password: prepared here or
 * at another company, or with LINE. The same answers, after the same questions to the database. `beyond`: what no page can
 * send. The answer is compared too, but not the questions. */
type Page = ReturnType<typeof browser>;
async function sameForEveryAddress(kind: keyof typeof LINKS, steps: (link: Link, page: Page) => Promise<unknown[]>, beyond?: (link: Link, page: Page) => Promise<unknown>) {
  const heard: string[] = [], asked: number[] = [];
  for (const email of [address(), address(), await withPassword(), await preparedFor(), await preparedFor(ORG2_ID), await withLine()]) {
    const link = await LINKS[kind](email), before = await state(link), page = browser(link, kind === "staff" ? "Member" : undefined), count = countQueries();
    const out = await steps(link, page);
    asked.push(count());
    if (beyond) out.push(await beyond(link, page));
    heard.push(JSON.stringify(out).replaceAll(email, "{email}").replace(/"wait":[1-9]\d*/g, '"wait":1')); // Seconds pass meanwhile.
    assert.deepEqual(await state(link), before);
  }
  assert.deepEqual(heard.slice(1), heard.slice(1).map(() => heard[0]));
  // The first one also asks what this process then remembers.
  assert.deepEqual(asked.slice(2), asked.slice(2).map(() => asked[1]), "nothing is looked up for one address only");
  return JSON.parse(heard[0]) as unknown[];
}

for (const kind of kinds) {
  test(`PLT-81-AC7/AC8 ${kind}: without the right code nobody hears about an account, and with it the company helps where the account can't join`, async () => {
    const heard = await sameForEveryAddress(kind, async (link, page) => {
      const out: unknown[] = [];
      const press = async (...args: Parameters<typeof page.press>) => { out.push(await page.press(...args)); };
      await press("send");
      await press("join", { code: "" });
      await press("join", { code: page.wrong() });
      await query("UPDATE app.plt59_email_codes SET sent_at=sent_at-interval '1 hour', expires_at=expires_at-interval '1 hour' WHERE email_hash=$1", [emailHash(link.email)]);
      await press("join", { code: page.code() }); // Expired.
      await press("resend");
      for (let n = 0; n < 5; n++) await press("join", { code: page.wrong() });
      await press("join", { code: page.code() }); // Ended.
      return out.map(one => ({ ...one as object, hold: undefined })); // What the browser keeps names the code.
    }, (link, page) => acceptInvite(link.token, "Member", password, password, meta, link.email, "", true, false, // The join itself, without the check that comes before it.
      { id: page.held()!.id, email: link.email, code: page.code(), agreedAt: new Date(0) }));
    assert.deepEqual(heard.map(one => (one as { answer?: { state?: string } }).answer?.state ?? (one as { error?: string }).error),
      ["code", "code_wrong", "code_wrong", "code_expired", "code", "code_wrong", "code_wrong", "code_wrong", "code_wrong", "code_locked", "code_locked", "code_expired"]);

    const link = await LINKS[kind](await preparedFor()), page = browser(link, kind === "staff" ? "Member" : undefined), before = await state(link);
    await page.press("send");
    // Spec-Change: PLT-81-AC8, an account that was only prepared isn't one with LINE.
    assert.deepEqual(answer(await page.press("join", { code: page.code() })), { step: "company", email: link.email });
    assert.deepEqual(await state(link), before);
  });

  test(`PLT-81-AC5 ${kind}: the limits answer the same for every address`, async () => {
    const heard = await sameForEveryAddress(kind, async (link, page) => {
      const out: unknown[] = [];
      for (const minutes of [2, 70]) {
        for (let n = 0; n < 5; n++) { await page.press(out.length ? "resend" : "send"); await later(link.email, 2); }
        out.push(answer(await page.press("resend")), answer(await page.press("send")));
        // Another browser, without a code of its own.
        out.push(answer(await browser(link, kind === "staff" ? "Member" : undefined).press("send")));
        await later(link.email, minutes === 2 ? 70 : 0);
      }
      return [...out, page.mails.length];
    });
    const limit = (blocked: string, error?: string) => ({ step: "code", email: "{email}", state: "code", wait: 0, blocked, ...(error ? { error } : {}) });
    assert.deepEqual(heard, [limit("hour", "hour"), limit("hour"), { step: "form", error: "hour" }, limit("day", "day"), limit("day"), { step: "form", error: "day" }, 10]);
  });

  test(`PLT-81-AC5 ${kind}: at the limit of a day the last code still joins, and asking for another one doesn't end it`, async () => {
    const link = await LINKS[kind](), page = browser(link, kind === "staff" ? "Member" : undefined);
    await page.press("send");
    for (let n = 1; n < 10; n++) { await later(link.email, 61); await page.press("resend"); }
    await later(link.email);
    assert.equal(page.mails.length, 10);
    const out = answer(await page.press("resend"));
    assert.deepEqual([out.step, out.state, out.blocked, out.error, page.mails.length], ["code", "code", "day", "day", 10]);
    const joined = await page.press("join", { code: page.code() });
    assert.ok("accepted" in joined && joined.accepted.ok, JSON.stringify(joined));
    await made(link);
  });

  test(`PLT-81-AC2 ${kind}: a text that changed is asked first. It costs no try, and the same code joins after the new tick`, async () => {
    const link = await LINKS[kind](), page = browser(link, kind === "staff" ? "Member" : undefined), before = await state(link);
    await page.press("send");
    page.ticked(`${shown.split(".")[0]}.${"0".repeat(64)}`); // The privacy policy of before.
    for (const code of [page.wrong(), page.code()]) assert.deepEqual(await page.press("join", { code }), { answer: { change: "privacy", shown } });
    assert.deepEqual(await one("SELECT wrong_attempts, consumed_at, voided_at FROM app.plt59_email_codes WHERE id=$1", [page.held()!.id]),
      { wrong_attempts: 0, consumed_at: null, voided_at: null });
    assert.deepEqual(await state(link), before);
    // Also when another mail could go out by now.
    await later(link.email);
    const again = answer(await page.press("send"));
    assert.deepEqual([again.step, again.state, page.mails.length], ["code", "code", 1]);
    const out = await page.press("join", { code: page.code() });
    assert.ok("accepted" in out && out.accepted.ok, JSON.stringify(out));
    await made(link);
  });

  test(`PLT-81-AC2/AC4 ${kind}: the code is typed on a second visit, and what is on record is the text this person was shown and ticked`, async () => {
    const old = `${"0".repeat(64)}.${shown.split(".")[1]}`; // The terms of before.
    for (const first of [shown, old]) {
      const link = await LINKS[kind](), name = kind === "staff" ? "Member" : undefined, page = browser(link, name), before = await state(link);
      await page.press("send", { shown: first });
      // The page is closed. Only its cookie stays. The tick was nine minutes ago.
      const slot = joinCodeSlot(link.token), cookie = sealJoinCode(slot, { ...page.held()!, agreedAt: Date.now() - 9 * 60_000 });
      const jar = { get: (key: string) => key === joinCodeCookie(slot) ? { value: cookie } : undefined };
      const card = await heldJoinOn(jar, link.token, link.email, "", null), second = browser(link, name, openJoinCode(slot, cookie, link.token));
      const code = page.code(), opened = Date.now();
      if (first === shown) assert.equal(card?.step, "code");
      else {
        // The text changed in between: the form is there again, and the right code alone does nothing.
        assert.equal(card, null);
        assert.deepEqual(await second.press("join", { code }), { answer: { change: "terms", shown } });
        assert.deepEqual(answer(await second.press("send", { consent: false })), { step: "form", error: "consent" });
        assert.deepEqual(await second.press("join", { code }), { answer: { change: "terms", shown } });
        assert.deepEqual(await state(link), before);
        // Ticked for the text of now. No other mail goes out.
        const ticked = answer(await second.press("send"));
        assert.deepEqual([ticked.step, ticked.state, second.mails.length], ["code", "code", 0]);
      }
      assert.equal(second.held()!.shown, shown);
      const out = await second.press("join", { code });
      assert.ok("accepted" in out && out.accepted.ok, JSON.stringify(out));
      const records = (await query("SELECT terms_version, privacy_version, accepted_at FROM consents WHERE user_id=$1", [await made(link)])).rows;
      assert.deepEqual(records.map(row => [row.terms_version, row.privacy_version]), [[TERMS_VERSION, PRIVACY_VERSION]]);
      const tick = new Date(records[0].accepted_at).getTime();
      assert.ok(first === shown ? tick < opened - 8 * 60_000 : tick >= opened, "the time of the tick for this text, not of another one");
    }
  });

  test(`PLT-81-AC10 ${kind}: the join itself refuses a code of another invitation, a used one and one for the address of before`, async () => {
    const email = address(), link = await LINKS[kind](email), other = await LINKS.owner(email);
    const join = (at: Link, page: ReturnType<typeof browser>, typed = at.email) => acceptInvite(at.token, "Member", password, password, meta, typed, "", true, false,
      { id: page.held()!.id, email: page.held()!.email, code: page.code(), agreedAt: new Date() });
    const name = kind === "staff" ? "Member" : undefined, no = { ok: false, error: "code_expired", kind: kind === "staff" ? "team_member" : kind };
    const elsewhere = browser(other), before = await state(link);
    await elsewhere.press("send");
    assert.deepEqual(await join(link, elsewhere), no, "of another invitation");
    await later(email);
    // The same on the page: the browser holds a code of this link, and types the other one.
    const page = browser(link, name);
    await page.press("send");
    if (elsewhere.code() !== page.code()) assert.equal(answer(await page.press("join", { code: elsewhere.code() })).state, "code_wrong");
    assert.deepEqual(await state(link), before);

    await query("UPDATE app.plt59_email_codes SET consumed_at=clock_timestamp() WHERE id=$1", [page.held()!.id]);
    assert.deepEqual(await join(link, page), no, "used");
    assert.deepEqual(await state(link), before);

    const second = await LINKS[kind](), now = address(), asked = browser(second, name);
    await asked.press("send");
    await query("UPDATE contacts SET email=$2 WHERE id=(SELECT contact_id FROM invitations WHERE code_hash=$1)", [hashInviteToken(second.token), now]);
    if (kind === "staff") await query("UPDATE invitations SET email=$2 WHERE code_hash=$1", [hashInviteToken(second.token), now]);
    assert.deepEqual(await join(second, asked), no, "for the address of before");
    assert.deepEqual(answer(await asked.press("join", { code: asked.code() })), { step: "form", error: "expired" });
    for (const one of [second.email, now]) assert.equal((await state({ token: second.token, email: one })).account, null);
  });

  test(`PLT-81-AC10 ${kind}: a code that nobody was sent opens nothing`, async () => {
    const link = await LINKS[kind](), before = await state(link);
    const madeUp = { id: randomUUID(), email: link.email, code: "123456", agreedAt: new Date() };
    assert.deepEqual(await acceptInvite(link.token, "Member", password, password, meta, link.email, "", true, false, madeUp),
      { ok: false, error: "code_expired", kind: kind === "staff" ? "team_member" : kind });
    assert.deepEqual(await state(link), before);
  });

  test(`PLT-81-AC4 ${kind}: the code makes account, consent and mark at once, and nothing before`, async () => {
    const link = await LINKS[kind](), page = browser(link, kind === "staff" ? "Member" : undefined), before = await state(link);
    assert.deepEqual(answer(await page.press("send")), { step: "code", email: link.email, state: "code", wait: 60, blocked: null });
    assert.deepEqual([page.mails.length, page.mails[0].to], [1, link.email]);
    assert.deepEqual(await state(link), before);
    assert.equal(answer(await page.press("join", { code: page.wrong() })).state, "code_wrong");
    assert.deepEqual(await state(link), before);

    const out = await page.press("join", { code: page.code() });
    assert.ok("accepted" in out && out.accepted.ok, JSON.stringify(out));
    const user = await made(link);
    assert.deepEqual(await one(`SELECT email_confirmed_at IS NOT NULL AS confirmed, (SELECT email_hash FROM app.proved_emails p WHERE p.user_id=u.id) AS mark,
      (SELECT array_agg(DISTINCT source::text) FROM consents c WHERE c.user_id=u.id) AS consent, (SELECT status::text FROM invitations WHERE code_hash=$2) AS invitation
      FROM auth.users u WHERE id=$1`, [user, hashInviteToken(link.token)]),
      { confirmed: true, mark: emailHash(link.email), consent: [kind === "staff" ? "invite" : "portal"], invitation: "accepted" });
    assert.deepEqual(await codes(link), [{ used: true, void: false, flow_id: null, user_id: null, subject_hash: null }]);
    assert.deepEqual(await page.press("join", { code: page.code() }), { closed: true });
  });

  test(`PLT-81-AC8 ${kind}: an address with a password hears it after the code, and keeps everything`, async () => {
    const link = await LINKS[kind]();
    await withPassword(link.email);
    const page = browser(link, kind === "staff" ? "Member" : undefined), before = await state(link);
    assert.deepEqual(answer(await page.press("send")), { step: "code", email: link.email, state: "code", wait: 60, blocked: null });
    assert.deepEqual(answer(await page.press("join", { code: page.code() })), { step: "exists", email: link.email });
    assert.deepEqual(await state(link), before);
    assert.deepEqual((await codes(link)).map(row => row.used), [false]);
    assert.ok(await verifyPassword(link.email, NEXT));
    assert.equal(await verifyPassword(link.email, password), null);
  });
}

test("PLT-81-AC5 five wrong codes end the code, a new mail brings another one", async () => {
  const link = await LINKS.tenant(), page = browser(link);
  await page.press("send");
  const first = page.code();
  const states = [];
  for (let n = 0; n < 5; n++) states.push(answer(await page.press("join", { code: page.wrong() })).state);
  assert.deepEqual(states, ["code_wrong", "code_wrong", "code_wrong", "code_wrong", "code_locked"]);
  assert.equal(answer(await page.press("join", { code: first })).state, "code_locked");
  const early = answer(await page.press("resend"));
  assert.ok(early.wait! > 0);
  assert.equal(page.mails.length, 1);
  await later(link.email);
  assert.equal(answer(await page.press("resend")).state, "code");
  assert.equal(page.mails.length, 2);
  assert.equal(answer(await page.press("join", { code: first })).state, "code_wrong", "the older code stays ended");
  assert.ok("accepted" in await page.press("join", { code: page.code() }));
});

test("PLT-81-AC5 a code ends after its time, and belongs to the browser that asked for it", async () => {
  const link = await LINKS.tenant(), page = browser(link), other = browser(link);
  await page.press("send");
  assert.equal(answer(await other.press("join", { code: page.code() })).error, "expired");
  assert.equal(answer(await other.press("send")).error, "wait");
  await query("UPDATE app.plt59_email_codes SET sent_at=sent_at-interval '1 hour', expires_at=expires_at-interval '1 hour' WHERE email_hash=$1", [emailHash(link.email)]);
  assert.equal(answer(await page.press("join", { code: page.code() })).state, "code_expired");
});

test("PLT-81-AC5 five mails an hour and ten a day to one address, over all invitations", async () => {
  const email = address(), send = async () => {
    const link = await LINKS.owner();
    await query("UPDATE contacts SET email=NULL WHERE id=(SELECT contact_id FROM invitations WHERE code_hash=$1)", [hashInviteToken(link.token)]);
    await query("UPDATE invitations SET email=NULL WHERE code_hash=$1", [hashInviteToken(link.token)]);
    const page = browser({ token: link.token, email }), out = answer(await page.press("send"));
    await later(email);
    return out.error ?? page.mails.length;
  };
  const sent = [];
  for (let n = 0; n < 6; n++) sent.push(await send());
  assert.deepEqual(sent, [1, 1, 1, 1, 1, "hour"]);
  await later(email, 60);
  sent.length = 0;
  for (let n = 0; n < 6; n++) sent.push(await send());
  assert.deepEqual(sent, [1, 1, 1, 1, 1, "day"]);
});

test("PLT-81-AC7 the first step answers the same for every address", async () => {
  const answers = [];
  for (const email of [address(), await withPassword()]) {
    const link = await LINKS.owner();
    await query("UPDATE contacts SET email=NULL WHERE id=(SELECT contact_id FROM invitations WHERE code_hash=$1)", [hashInviteToken(link.token)]);
    await query("UPDATE invitations SET email=NULL WHERE code_hash=$1", [hashInviteToken(link.token)]);
    const page = browser({ token: link.token, email }), out = answer(await page.press("send"));
    answers.push({ ...out, email: "", mails: page.mails.length });
    // The form of before, too.
    answers.push(await acceptInvite(link.token, "", NEXT, "", meta, email));
  }
  assert.deepEqual(answers.slice(2), answers.slice(0, 2));
});

test("PLT-81-AC4 a join that fails leaves the code as it was, and the same code works then", async () => {
  const link = await LINKS.tenant(), page = browser(link), before = await state(link);
  await page.press("send");
  await query(`CREATE FUNCTION public.fixture_refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture'; END $$`);
  await query("CREATE TRIGGER fixture_refuse BEFORE INSERT ON app.proved_emails FOR EACH ROW EXECUTE FUNCTION public.fixture_refuse()");
  try {
    const failed = answer(await page.press("join", { code: page.code() }));
    assert.deepEqual([failed.step, failed.state, failed.error], ["code", "code", "failed"], "the card stays, with its code");
  } finally {
    await query("DROP TRIGGER fixture_refuse ON app.proved_emails");
    await query("DROP FUNCTION public.fixture_refuse()");
  }
  assert.deepEqual(await state(link), before);
  assert.deepEqual((await codes(link)).map(row => row.used), [false]);
  assert.ok("accepted" in await page.press("join", { code: page.code() }));
});

test("PLT-81-AC6 a page that is loaded again shows the card of its code, without a mail", async () => {
  const link = await LINKS.tenant(), page = browser(link);
  assert.equal(await heldJoinAnswer(null, link.email, "", meta), null);
  await page.press("send");
  const again = await heldJoinAnswer(page.held(), link.email, "", meta);
  assert.deepEqual([again?.step, again?.state, again?.email], ["code", "code", link.email]);
  assert.equal(await heldJoinAnswer(page.held(), address(), "", meta), null);
  assert.equal(await heldJoinAnswer({ ...page.held()!, shown: "other" }, link.email, "", meta), null);
  assert.equal(page.mails.length, 1);
});

async function room() {
  const property = randomUUID(), unit = randomUUID(), id = randomUUID();
  await query("INSERT INTO properties(id,org_id,name,country_code,currency,timezone) VALUES($1,$2,$3,'TW','TWD','Asia/Taipei')", [property, ORG_ID, property]);
  await query("INSERT INTO units(id,org_id,property_id,label,rental_mode) VALUES($1,$2,$3,'U','by_room')", [unit, ORG_ID, property]);
  await query("INSERT INTO rooms(id,org_id,unit_id,label,room_type) VALUES($1,$2,$3,'R','suite')", [id, ORG_ID, unit]);
  return id;
}
/** A lease made by the app: its tenant has a prepared account that nobody uses. */
async function rented() {
  const email = address();
  const lease = await createLease(staff, { roomId: await room(), tenantName: "Fixture", tenantPhone: "+12025550101", tenantEmail: email,
    lineUserId: "", startDate: "2027-03-01", endDate: "2028-02-29", rentMajor: 9000, depositMonths: 2, depositReason: "", dueDay: 5,
    splitMethod: "even", periodStart: "2027-03-01", periodEnd: "2027-03-31", billTotalMajor: null, usageKwh: null, rateMajor: null,
    rateSource: "fixed_rate", overrideReason: "", subUsages: [], idempotencyKey: randomUUID() }, undefined, true);
  const contact = (await one("SELECT id::text FROM contacts WHERE org_id=$1 AND user_id=$2", [ORG_ID, lease.tenantUserId])).id as string;
  const link = async (leaseId = lease.leaseId, rotate = false): Promise<Link> => {
    const issued = await issuePortalInvite(staff, { kind: "tenant", contactId: contact, pageId: leaseId, leaseId, rotate }, origin);
    assert.ok(!issued.activated);
    return { email, token: issued.token };
  };
  return { email, contact, lease: lease.leaseId, link };
}

test("PLT-81-AC8 the account that was prepared for this contact and never used gets its password with the code", async () => {
  const own = await rented(), link = await own.link(), page = browser(link);
  await page.press("send");
  assert.ok("accepted" in await page.press("join", { code: page.code() }));
  const user = await made(link);
  assert.equal((await one("SELECT user_id::text FROM contacts WHERE id=$1", [own.contact])).user_id, user);
});

test("PLT-81-AC8 joined with LINE: neither a new link nor one from before gives the account a first password", async () => {
  const own = await rented(), first = await own.link();
  // The same person is an owner here too, and that link was made before the join.
  const old = await LINKS.owner(own.email);
  const joining = await line({ token: first.token, id: "", contact: own.contact, lease: own.lease, email: own.email, kind: "tenant" });
  await joining.callback(await joining.start());
  assert.equal(await joining.run(true, "true"), 200);
  const fresh = await own.link(own.lease, true);
  for (const link of [old, fresh]) {
    await later(own.email);
    const before = await state(link), page = browser(link);
    assert.deepEqual([before.invitation.status, before.account.length, before.sessions.length, before.line.length], ["pending", 1, 1, 1]);
    // Without the code the answer says nothing about the account.
    assert.deepEqual(await acceptInvite(link.token, "", password, "", meta, link.email), { ok: false, error: "code", kind: link === old ? "owner" : "tenant" });
    assert.equal(answer(await page.press("send")).step, "code");
    // Spec-Change: PLT-74-AC2, an owner's page offers LINE too, so both links name it.
    assert.deepEqual(answer(await page.press("join", { code: page.code() })), { step: "line", email: own.email });
    assert.deepEqual(await state(link), before, "no password, and sessions and LINE stay");
  }
});

/** The right code for a link. Nothing changes when it doesn't join. */
async function rightCode(link: Link, name?: string) {
  const page = browser(link, name), before = await state(link);
  assert.equal(answer(await page.press("send")).step, "code");
  const out = await page.press("join", { code: page.code() });
  if ("accepted" in out) return "joined";
  assert.deepEqual(await state(link), before, "no password, no contact, no membership, and the code stays good");
  assert.equal((await codes(link)).at(-1)!.used, false);
  // The step is the whole answer: nothing beside it says why.
  assert.deepEqual(answer(out), { step: answer(out).step, email: link.email });
  return answer(out).step;
}
test("PLT-81-AC8 a prepared account: the owner whose contact it was made for sets the password", async () => {
  const own = await prepared(), link = await LINKS.owner(own.email);
  await query("UPDATE contacts SET user_id=$1 WHERE id=(SELECT contact_id FROM invitations WHERE code_hash=$2)", [own.user, hashInviteToken(link.token)]);
  assert.equal(await rightCode(link), "joined");
  assert.equal(await made(link), own.user);
});
for (const kind of ["owner", "tenant"] as const) {
  test(`PLT-81-AC8 ${kind}: an account that a lease prepared for another contact, here or at another company, asks the company`, async () => {
    // Two tenants of one company never have the same address.
    if (kind === "owner") assert.equal(await rightCode(await LINKS.owner((await rented()).email)), "company");
    assert.equal(await rightCode(await LINKS[kind](await preparedFor(ORG2_ID))), "company");
    // Made for this contact, but another company's contact has it too.
    const own = await prepared(), link = await LINKS[kind](own.email);
    await contactOf(own, ORG2_ID);
    await query("UPDATE contacts SET user_id=$1 WHERE id=(SELECT contact_id FROM invitations WHERE code_hash=$2)", [own.user, hashInviteToken(link.token)]);
    assert.equal(await rightCode(link), "company");
  });
}
test("PLT-81-AC8 staff: an account that holds nothing gets its password, and one that holds anything asks the company", async () => {
  const free = await prepared(), link = await LINKS.staff(free.email);
  assert.equal(await rightCode(link, "Member"), "joined");
  assert.equal(await made(link), free.user);

  const holds: Record<string, () => Promise<string>> = {
    "a lease at the same company": async () => (await rented()).email,
    "a contact at the same company": () => preparedFor(),
    "a contact at a second company": () => preparedFor(ORG2_ID),
    ...Object.fromEntries(["active", "invited", "removed"].map(status => [`a membership at a second company, ${status}`, async () => {
      const account = await prepared();
      await query("INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,'maintenance',$3)", [ORG2_ID, account.user, status]);
      return account.email;
    }])),
    "a vendor's work": async () => {
      const account = await prepared(), contact = await contactOf(account, ORG2_ID, true);
      const invite = (await one(`INSERT INTO app.b026_vendor_account_invites(org_id,contact_id,user_id,token_hash,created_by,expires_at,claimed_at)
        VALUES($1,$2,$3,$4,$5,now()+interval '1 day',now()) RETURNING id`, [ORG2_ID, contact, account.user, hashInviteToken(randomUUID()), USERS.coastAdmin])).id;
      await query("INSERT INTO app.b026_vendor_accounts(org_id,contact_id,user_id,invite_id) VALUES($1,$2,$3,$4)", [ORG2_ID, contact, account.user, invite]);
      return account.email;
    },
    "an invitation it accepted": async () => {
      const account = await prepared(), other = await LINKS.owner();
      await query("UPDATE invitations SET status='accepted',accepted_at=now(),accepted_by=$1 WHERE code_hash=$2", [account.user, hashInviteToken(other.token)]);
      return account.email;
    },
  };
  for (const [what, make] of Object.entries(holds)) assert.equal(await rightCode(await LINKS.staff(await make()), "Member"), "company", what);
});
test("PLT-81-AC8 an account with LINE only: a tenant hears it where LINE joins without a password, an owner asks the company", async () => {
  assert.equal(await rightCode(await LINKS.owner(await withLine())), "company");
  assert.equal(await rightCode(await LINKS.tenant(await withLine())), "line");
  // PLT-76-AC13: the account is an owner's, so an invitation as a colleague says why. Without anything to lose it hears of LINE.
  const portal = await withLine(), asStaff = await LINKS.staff(portal);
  assert.equal(await rightCode(asStaff, "Member"), "portal_account");
  await query("UPDATE contacts SET archived_at=now() WHERE user_id=(SELECT id FROM auth.users WHERE lower(email)=lower($1))", [portal]);
  await later(portal);
  assert.equal(await rightCode(asStaff, "Member"), "line");
  await query("UPDATE organizations SET feature_flags=feature_flags||'{\"plt59_line_join\":false}'::jsonb WHERE id=$1", [ORG_ID]);
  try { assert.equal(await rightCode(await LINKS.tenant(await withLine())), "company"); }
  finally { await query("UPDATE organizations SET feature_flags=feature_flags||'{\"plt59_line_join\":true}'::jsonb WHERE id=$1", [ORG_ID]); }
  // One account is a tenant of a company once. LINE can't join a second contact either.
  const twice = await withLine();
  await query("UPDATE contacts SET is_owner=false,is_tenant=true,email=NULL WHERE user_id=(SELECT id FROM auth.users WHERE email=$1)", [twice]);
  assert.equal(await rightCode(await LINKS.tenant(twice)), "company");
  // LINE that was disconnected is not LINE.
  const email = await withLine();
  await query("UPDATE app.b033_line_identities SET status='unlinked',unlinked_at=now() WHERE user_id=(SELECT id FROM auth.users WHERE email=$1)", [email]);
  assert.equal(await rightCode(await LINKS.tenant(email)), "company");
});
/** A property in the owner's name. */
async function owned(contact: string, org: string): Promise<string> {
  const property = randomUUID();
  await query("INSERT INTO properties(id,org_id,name,country_code,currency,timezone) VALUES($1,$2,$3,'TW','TWD','Asia/Taipei')", [property, org, property]);
  await query("INSERT INTO property_owners(org_id,property_id,owner_contact_id) VALUES($1,$2,$3)", [org, property, contact]);
  return property;
}
/** What a person sees after signing in, as the app decides it from the account. */
async function seenBy(user: string, side: "tenant" | "owner", org: string) {
  const found = await withClient(c => resolveIdentity(c, user, { preferredOrg: org, envCookie: null, path: side === "owner" ? "/o" : "/t", portalCookie: null, leaseId: null }));
  assert.ok(found);
  assert.deepEqual([found.kind, found.orgId], [side, org]);
  const session = { ...staff, userId: user, kind: side, role: null, orgId: found.orgId, liveOrgId: found.liveOrgId,
    sessionId: await withClient(c => insertTestAuthSession(c, user)) } as Session;
  return side === "owner" ? (await ownerPropertyNames(session)).map(one => one.id) : (await tenantLeases(session)).map(one => one.lease_id);
}
for (const org of [ORG_ID, ORG2_ID]) {
  const where = org === ORG_ID ? "the same company" : "another company";
  test(`PLT-81-AC8 one Email for a tenant and for an owner of ${where}: join as tenant first, then sign in and join, and both are there`, async () => {
    const own = await rented(), contact = (await one("INSERT INTO contacts(org_id,is_owner,is_tenant,display_name,email) VALUES($1,true,false,'Owner',$2) RETURNING id::text", [org, own.email])).id;
    const property = await owned(contact, org), asOwner: Link = { email: own.email, token: randomUUID() };
    await query("INSERT INTO invitations(org_id,kind,contact_id,email,code_hash,expires_at,invited_by) VALUES($1,'owner',$2,$3,$4,now()+interval '1 day',$5)",
      [org, contact, own.email, hashInviteToken(asOwner.token), org === ORG_ID ? USERS.admin : USERS.coastAdmin]);
    if (org === ORG_ID) assert.equal(await rightCode(asOwner), "company", "before the tenant's invitation");
    await later(own.email);
    assert.equal(await rightCode(await own.link()), "joined");
    const user = await made({ token: "", email: own.email });
    const joined = await acceptInvite(asOwner.token, "", password, "", meta, own.email, "", true, true);
    assert.ok(joined.ok, JSON.stringify(joined));
    assert.deepEqual(await seenBy(user, "tenant", ORG_ID), [own.lease]);
    assert.deepEqual(await seenBy(user, "owner", org), [property]);
  });
}
/** Somebody at work: a tenant or an owner of this company or another one, or a colleague there. */
const contactFor = async (kind: "tenant" | "owner", user: string, email: string, org: string) =>
  (await one("INSERT INTO contacts(org_id,is_owner,is_tenant,display_name,email,user_id) VALUES($1,$2,$3,'Portal',$4,$5) RETURNING id::text", [org, kind === "owner", kind === "tenant", email, user])).id as string;
const member = (user: string, org: string, status = "active") =>
  query("INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,'manager',$3)", [org, user, status]);
/** Both ways to the join by Email: the code first, or signing in with the password at once. */
async function stopped(link: Link, name: string | undefined, error: "staff_account" | "portal_account") {
  const before = await state(link);
  assert.equal(await rightCode(link, name), error);
  const signedIn = await acceptInvite(link.token, name ?? "", NEXT, NEXT, meta, link.email, "", true, true);
  assert.deepEqual([signedIn.ok, "error" in signedIn && signedIn.error], [false, error]);
  const wrong = await acceptInvite(link.token, name ?? "", password, password, meta, link.email, "", true, true);
  assert.deepEqual([wrong.ok, "error" in wrong && wrong.error], [false, "auth"], "only who has the password hears about the account");
  assert.deepEqual(await state(link), before, "nothing is written, and the link stays good");
}
for (const org of [ORG_ID, ORG2_ID]) for (const kind of ["tenant", "owner"] as const) {
  const where = org === ORG_ID ? "the same company" : "another company";
  test(`PLT-76-AC13 a colleague at ${where} doesn't join as ${kind}, and another Email does`, async () => {
    const email = await withPassword(), user = await made({ token: "", email }, NEXT);
    await member(user, org);
    await stopped(await LINKS[kind](email), undefined, "staff_account");
    // What the sentence says: the company invites the same person at another Email.
    const second = await LINKS[kind](address());
    assert.equal(await rightCode(second), "joined");
    assert.notEqual(await made(second), user);
    assert.equal((await withClient(c => resolveIdentity(c, user, { preferredOrg: org, envCookie: null, path: "/m", portalCookie: null, leaseId: null })))?.kind, "staff");
  });
  test(`PLT-76-AC13 a ${kind} of ${where} doesn't join as a colleague, and another Email does`, async () => {
    const email = await withPassword(), user = await made({ token: "", email }, NEXT);
    await contactFor(kind, user, email, org);
    await stopped(await LINKS.staff(email), "Member", "portal_account");
    const second = await LINKS.staff();
    assert.equal(await rightCode(second, "Member"), "joined");
    assert.notEqual(await made(second), user);
  });
}
test("PLT-76-AC13 who left the staff joins as a tenant, and who is on both sides already loses nothing by another company's staff invitation", async () => {
  const left = await withPassword(), was = await made({ token: "", email: left }, NEXT);
  await member(was, ORG2_ID, "removed");
  // The test company was copied while they were still there, and nobody removes them from it.
  const sandbox = (await query<{ id: string }>("INSERT INTO organizations(name, country_code, default_currency, environment, live_org_id) VALUES ('Test copy', 'TW', 'TWD', 'sandbox', $1) RETURNING id::text", [ORG2_ID])).rows[0].id;
  await member(was, sandbox);
  const joined = await acceptInvite((await LINKS.tenant(left)).token, "", NEXT, "", meta, left, "", true, true);
  assert.ok(joined.ok, JSON.stringify(joined));

  const email = await withPassword(), both = await made({ token: "", email }, NEXT);
  await member(both, ORG2_ID);
  await contactFor("owner", both, email, ORG_ID);
  // The other way round: a tenant whose only staff row is such a copy would lose their pages.
  const copied = await acceptInvite((await LINKS.staff(left)).token, "Member", NEXT, NEXT, meta, "", "", true, true);
  assert.deepEqual([copied.ok, copied.ok ? "" : copied.error], [false, "portal_account"]);
  const again = await acceptInvite((await LINKS.staff(email)).token, "Member", NEXT, NEXT, meta, "", "", true, true);
  assert.ok(again.ok, JSON.stringify(again));
});
test("PLT-81 when a code can't be made, the log has the database's code and no address", async t => {
  const link = await LINKS.tenant(), page = browser(link), lines: string[] = [];
  t.mock.method(console, "error", (...args: unknown[]) => { lines.push(JSON.stringify(args)); });
  await query("ALTER TABLE app.plt59_email_codes RENAME TO plt59_email_codes_away");
  try { assert.equal(answer(await page.press("send")).error, "mail"); }
  finally { await query("ALTER TABLE app.plt59_email_codes_away RENAME TO plt59_email_codes"); }
  assert.deepEqual(lines, [JSON.stringify(["join code not made", { sqlstate: "42P01", errClass: "DatabaseError" }])]);
});

test("PLT-81-AC1 the code step of a 3.0 page does nothing at a company that went back to 2.0", async () => {
  const link = await LINKS.tenant(), page = browser(link), before = await state(link);
  await brand(false);
  try { assert.deepEqual(await page.press("send"), { closed: true }); } finally { await brand(true); }
  assert.deepEqual([page.mails.length, (await codes(link)).length], [0, 0]);
  assert.deepEqual(await state(link), before);
});

test("PLT-81-AC11 only the server reads the mark", async () => {
  for (const role of ["anon", "authenticated"]) {
    assert.deepEqual(await one("SELECT has_table_privilege($1,'app.proved_emails','SELECT,INSERT,UPDATE,DELETE') AS any", [role]), { any: false }, role);
  }
  assert.equal((await one("SELECT relrowsecurity FROM pg_class WHERE oid='app.proved_emails'::regclass")).relrowsecurity, true);
});
