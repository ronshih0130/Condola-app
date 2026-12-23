/** PLT-81: joining by invitation with a new account and a code from the mail. Disposable clone, real transactions, a mail
 * that stays here, no sign-in provider. */
import "./legal-texts-test-loader";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { acceptInvite, inviteMember, verifyPassword } from "./auth";
import { brand, fixture, line, meta, password, setup, staff } from "./b005-s2b-test-fixture";
import { buildStoredConsent } from "./consent";
import { query } from "./db";
import { createLease } from "./domain";
import { ORG_ID } from "./ids";
import { emailHash, type HeldJoinCode } from "./join-code";
import { joinByCode, heldJoinAnswer, type JoinContext, type JoinOutcome, type JoinRequest } from "./join-by-code";
import { hashInviteToken, issuePortalInvite } from "./portal-invite";
import { shownTerms } from "./shown-terms";
import { cloneTestDatabase } from "./test-database-clone";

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

/** One browser on the page of one invitation. */
function browser({ token, email }: Link, name?: string) {
  const mails: { to: string; code: string }[] = [];
  let held: HeldJoinCode | null = null;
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

/** An account without a password that somebody uses already, as one with LINE. */
async function usedWithoutPassword(email = address()) {
  const user = (await one(`INSERT INTO auth.users(id,email,email_confirmed_at,raw_user_meta_data,role,aud)
    VALUES(gen_random_uuid(),$1,now(),'{}','authenticated','authenticated') RETURNING id::text`, [email])).id;
  await query("INSERT INTO contacts(org_id,is_owner,is_tenant,display_name,email,user_id) VALUES($1,true,false,'Fixture',$2,$3)", [ORG_ID, email, user]);
  return email;
}
/** The same steps for an address without an account, with a password, and with an account but no password. */
async function sameForEveryAddress(kind: keyof typeof LINKS, steps: (link: Link, page: ReturnType<typeof browser>) => Promise<unknown[]>) {
  const heard: string[] = [];
  for (const email of [address(), await withPassword(), await usedWithoutPassword()]) {
    const link = await LINKS[kind](email), before = await state(link);
    heard.push(JSON.stringify(await steps(link, browser(link, kind === "staff" ? "Member" : undefined))).replaceAll(email, "{email}")
      .replace(/"wait":[1-9]\d*/g, '"wait":1')); // Seconds pass meanwhile.
    assert.deepEqual(await state(link), before);
  }
  assert.deepEqual(heard.slice(1), [heard[0], heard[0]]);
  return JSON.parse(heard[0]) as unknown[];
}

for (const kind of kinds) {
  test(`PLT-81-AC7/AC8 ${kind}: without the right code nobody hears about an account, and with it the one without a password is named`, async () => {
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
      // The join itself, without the check that comes before it.
      out.push(await acceptInvite(link.token, "Member", password, password, meta, link.email, "", true, false,
        { id: page.held()!.id, email: link.email, code: page.code(), agreedAt: new Date(0) }));
      return out.map(one => ({ ...one as object, hold: undefined })); // What the browser keeps names the code.
    });
    assert.deepEqual(heard.map(one => (one as { answer?: { state?: string } }).answer?.state ?? (one as { error?: string }).error),
      ["code", "code_wrong", "code_wrong", "code_expired", "code", "code_wrong", "code_wrong", "code_wrong", "code_wrong", "code_locked", "code_locked", "code_expired"]);

    const link = await LINKS[kind](await usedWithoutPassword()), page = browser(link, kind === "staff" ? "Member" : undefined), before = await state(link);
    await page.press("send");
    assert.deepEqual(answer(await page.press("join", { code: page.code() })), { step: "line", email: link.email });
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
    assert.deepEqual(answer(await page.press("join", { code: page.code() })), { step: "line", email: own.email });
    assert.deepEqual(await state(link), before, "no password, and sessions and LINE stay");
  }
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
