// A signing is read by its parties: an owner or tenant reads a version they are a signer of while they are a party of the lease or the
// home, and keeps what they signed once it is complete. Synthetic rows in a disposable clone; every signature goes through the app's own steps.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { PDFDocument } from "pdf-lib";
import { Client } from "pg";
import { buildStoredConsent } from "../consent";
import { removeCoTenant } from "../cotenants";
import { query, tx, withClient } from "../db";
import { ORG2_ID, ORG_ID, USERS } from "../ids";
import { cancelJoin, joinVersionOn } from "../join-cancel";
import { requireOrgScope } from "../org-guard";
import { insertTestAuthSession } from "../test-auth-session";
import { cloneTestDatabase } from "../test-database-clone";
import { disposableDbUrl } from "../test-disposable-db";
import type { Session } from "../types";
import { EsignFlow } from "./flow";
import { testMailCatalog } from "./mail-v3-fixture";
import { EsignRepo } from "./repo";
import { EsignFlowV3 } from "./v3";
import { EsignDenied } from "./access";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
process.env.ESIGN_ENABLED = "true";
process.env.ESIGN_V3_MAIL_ENABLED = "true";
const codes = new Map<string, string>(); let mails = 0;
const deps = {
  secret: randomUUID(), font: () => readFile(new URL("../../../public/fonts/DroidSansFallback-subset.ttf", import.meta.url)),
  mail: async (message: { to: string | string[]; text?: string }) => {
    mails += 1;
    const code = /(?:TEST |輸入：)([0-9a-f]{6,32})/.exec(message.text ?? "")?.[1]; if (code) codes.set(String(message.to), code);
    return { ok: true, provider: "cloudflare", messageId: randomUUID() } as never;
  },
};
const flow = new EsignFlowV3({ ...deps, catalog: { code: testMailCatalog.code, signing: null } }), older = new EsignFlow(deps);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>>, admin: Session;
const modern = (on: boolean) => query(`UPDATE organizations SET feature_flags=feature_flags || jsonb_build_object('esign',true,'brand_v2',$2::boolean,'brand_v3',$2::boolean),
  settings=coalesce(settings,'{}') || '{"collect_id":false,"require_id_before_sign":false}'::jsonb WHERE id=$1`, [ORG_ID, on]);
/** This company asks for no ID photo before signing. */
const noPhotos = async () => {
  await query(`UPDATE platform_settings SET value=jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text)) WHERE key='id_sign_gate_v2'`, [ORG_ID]);
  await query(`UPDATE organizations SET feature_flags=feature_flags || '{"id_sign_gate_v2":true}'::jsonb WHERE id=$1`, [ORG_ID]);
};
test.before(async () => {
  clone = await cloneTestDatabase(); await modern(true); await noPhotos();
  const p = await person(); await query("INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,'admin','active')", [ORG_ID, p.userId]);
  admin = await session(p, "staff", "admin");
});
test.after(async () => { await clone?.cleanup(); });

async function person() {
  const userId = randomUUID(), email = `${userId}@example.invalid`;
  await query(`INSERT INTO auth.users(id,email,raw_user_meta_data,email_confirmed_at,last_sign_in_at,role,aud) VALUES($1,$2,'{}',now(),now(),'authenticated','authenticated')`, [userId, email]);
  await query("INSERT INTO profiles(id,display_name) VALUES($1,'Fixture') ON CONFLICT(id) DO NOTHING", [userId]);
  return { userId, email };
}
async function session(p: { userId: string; email: string }, kind: Session["kind"], role: Session["role"] = null): Promise<Session> {
  return { ...p, sessionId: await withClient(c => insertTestAuthSession(c, p.userId)), orgId: ORG_ID, liveOrgId: ORG_ID, environment: "live", name: "Fixture",
    locale: "zh-TW", calendar: "gregorian", leaseId: null, kind, role, consent: buildStoredConsent("reconsent") };
}
type Party = { contact: string; s: Session };
type Home = { property: string; lease: string };
type Signing = { caseId: string; versionId: string };
async function home(org = ORG_ID): Promise<Home> {
  const property = randomUUID(), unit = randomUUID(), lease = randomUUID();
  await query("INSERT INTO properties(id,org_id,name,country_code,currency,timezone) VALUES($1,$2,'Fixture','TW','TWD','Asia/Taipei')", [property, org]);
  await query("INSERT INTO units(id,org_id,property_id,label) VALUES($1,$2,$3,'A')", [unit, org, property]);
  await query(`INSERT INTO leases(id,org_id,property_id,unit_id,target_unit_id,status,start_date,end_date,currency,rent_amount_minor,deposit_amount_minor)
    VALUES($1,$2,$3,$4,$4,'draft',current_date,current_date+365,'TWD',0,0)`, [lease, org, property, unit]);
  return { property, lease };
}
const on = (lease: string, contact: string, role: string, org = ORG_ID) => query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,$4::lease_party_role)", [org, lease, contact, role]);
async function contact(kind: "tenant" | "owner"): Promise<Party> {
  const p = await person(), id = randomUUID();
  await query("INSERT INTO contacts(id,org_id,user_id,email,is_owner,is_tenant,display_name) VALUES($1,$2,$3,$4,$5,$6,'Fixture')", [id, ORG_ID, p.userId, p.email, kind === "owner", kind === "tenant"]);
  return { contact: id, s: await session(p, kind) };
}
async function tenant(h: Home, role = "primary") { const t = await contact("tenant"); await on(h.lease, t.contact, role); return t; }
async function owner(h: Home) {
  const o = await contact("owner");
  await query("INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from) VALUES($1,$2,$3,current_date-30)", [ORG_ID, h.property, o.contact]); return o;
}
const pdf = async () => { const d = await PDFDocument.create(); d.addPage(); return new Uint8Array(await d.save()); };
const send = async (h: Home, pair: "company_tenant" | "owner_tenant"): Promise<Signing> => {
  const { caseId, versionId } = await flow.send(admin, { leaseId: h.lease, pair, pdf: await pdf(), foreign: [] } as never); return { caseId, versionId };
};
const later = () => new Date(Date.now() + 7 * 86_400_000).toISOString();
/** A signing as companies without 3.0 send it: one owner and one tenant. */
async function sendOlder(h: Home, o: Party, t: Party): Promise<Signing> {
  await older.execute(admin, { type: "create", leaseId: h.lease, pdf: await pdf(), ownerId: o.s.userId, tenantId: t.s.userId, ownerDocument: false, tenantDocument: false, order: "parallel", deadline: later() });
  return (await query<Signing>(`SELECT c.id::text AS "caseId",v.id::text AS "versionId" FROM esign_cases c JOIN esign_versions v ON v.case_id=c.id WHERE c.lease_id=$1`, [h.lease])).rows[0];
}
/** Every step of one signer, in the order of the page. */
async function sign(s: Session, x: Signing, was = false) {
  const digest = (await query<{ d: string }>("SELECT content_digest AS d FROM esign_versions WHERE id=$1", [x.versionId])).rows[0].d;
  const strokes = [[{ x: 0, y: 0 }, { x: 10, y: 10 }, { x: 20, y: 5 }]], ip = "127.0.0.1", userAgent = "fixture";
  const step = (command: object) => was ? older.execute(s, { ...x, ...command } as never) : flow.step(s, { ...x, ...command } as never);
  await step({ type: "consent" }); await step({ type: "email" }); await step({ type: "confirm", response: codes.get(s.email) });
  const pages = (await PDFDocument.load((await query<{ b: Buffer }>("SELECT pdf_bytes AS b FROM esign_versions WHERE id=$1", [x.versionId])).rows[0].b)).getPageCount();
  for (let page = 1; page <= pages; page++) await older.pdf(s, x.caseId, x.versionId, false, page);
  await step({ type: "review" }); await step({ type: "sign", digest, strokes, ip, userAgent });
}
const voided = (x: Signing) => new EsignRepo({ check: async () => false }).voidUnsigned(admin as never, x.caseId, x.versionId, "Fixture", new Date().toISOString());
const off = (h: Home, p: Party) => query("DELETE FROM lease_parties WHERE lease_id=$1 AND contact_id=$2", [h.lease, p.contact]);
/** The same person on the lease in another place: tenant, co-tenant, occupant or guarantor. */
const put = async (h: Home, p: Party, place: string) => { await off(h, p); await on(h.lease, p.contact, place); };

/** What one person reads of one version at the database, as the policies answer: the document, the case, signer rows (own/of others), audit rows. */
async function reads(user: string, x: Signing) {
  const ask = (scope: Parameters<typeof tx>[2]) => tx(user, async c => {
    const [v] = (await c.query("SELECT status||CASE WHEN final_pdf_bytes IS NULL THEN '' ELSE '+final' END AS s,length(body)>0 AND octet_length(pdf_bytes)>0 AS full FROM esign_versions WHERE id=$1", [x.versionId])).rows;
    assert.ok(!v || v.full);
    const cases = (await c.query("SELECT 1 FROM esign_cases WHERE id=$1", [x.caseId])).rowCount, signers = (await c.query("SELECT id::text FROM esign_signers WHERE version_id=$1", [x.versionId])).rows;
    const audit = (await c.query("SELECT signer_id::text AS id FROM app.esign_audit_summary($1) WHERE version_id=$2", [x.caseId, x.versionId])).rows.length;
    return `${v?.s ?? "none"} case${cases} own${signers.filter(r => r.id === user).length} others${signers.filter(r => r.id !== user).length} audit${audit}`;
  }, scope);
  const plain = await ask({ pin: false }); assert.equal(await ask({ orgId: ORG_ID, environment: "live" }), plain, "the company named by the request changes nothing"); return plain;
}
const TODAY = "(clock_timestamp() AT TIME ZONE 'Asia/Taipei')::date";
const NOTHING = "none case0 own0 others0 audit0", OWN = " case1 own1 others0 audit1";
type Row = { what: string; user: string; x: Signing; want: string };
/** Everything met below. The last test reads the whole table again with a mistake in each function. */
const table: Row[] = [];
async function expect(what: string, user: string, x: Signing, want: string) { assert.equal(await reads(user, x), want, what); table.push({ what, user, x, want }); }
const opens = async (s: Session, x: Signing, final = false) => (await older.pdf(s, x.caseId, x.versionId, final)).bytes.length > 0;

test("an open and a voided signing are read by the tenants on the lease and by staff", { timeout: 300_000 }, async () => {
  const h = await home(), a = await tenant(h), b = await tenant(h, "co_tenant"), x = await send(h, "company_tenant"), elsewhere = await home(), stranger = await tenant(elsewhere);
  await expect("the tenant, open", a.s.userId, x, "sent" + OWN); await expect("the co-tenant, open", b.s.userId, x, "sent" + OWN);
  assert.ok(await opens(a.s, x)); assert.equal(await reads(admin.userId, x), "sent case1 own1 others2 audit3");
  await expect("a tenant of another lease", stranger.s.userId, x, NOTHING); await expect("an administrator of another company", USERS.coastAdmin, x, NOTHING);
  await voided(x); await expect("the co-tenant on the lease, voided", b.s.userId, x, "voided" + OWN);
  assert.deepEqual(await removeCoTenant(admin, { leaseId: h.lease, contactId: b.contact, idempotencyKey: randomUUID() }), { state: "saved" });
  table.length = 0;
  await expect("off the lease, voided", b.s.userId, x, NOTHING); await expect("still on the lease, voided", a.s.userId, x, "voided" + OWN); await assert.rejects(opens(b.s, x));
  assert.equal(await reads(admin.userId, x), "voided case1 own1 others2 audit3");
  // A place on another lease, or on a lease of another company, is no place on this one.
  await on(elsewhere.lease, b.contact, "co_tenant"); await expect("on another lease", b.s.userId, x, NOTHING);
  const there = await home(ORG2_ID), id = randomUUID(); await query("INSERT INTO contacts(id,org_id,user_id,is_tenant,display_name) VALUES($1,$2,$3,true,'Fixture')", [id, ORG2_ID, b.s.userId]); await on(there.lease, id, "primary", ORG2_ID);
  await expect("a tenant of another company", b.s.userId, x, NOTHING);
  const next = await send(h, "company_tenant"); await expect("the next version, still on the lease", a.s.userId, next, "sent" + OWN); await expect("the next version, off the lease", b.s.userId, next, NOTHING);
  // Only tenant and co-tenant sign; a person who stays as occupant is no party of the signing.
  const o = await home(), p = await tenant(o), y = await send(o, "company_tenant"); await put(o, p, "occupant"); await expect("an occupant", p.s.userId, y, NOTHING);
});

test("two tenants sign at the same moment; a complete lease stays readable for who signed it", { timeout: 300_000 }, async () => {
  const h = await home(), a = await tenant(h), b = await tenant(h, "co_tenant"), x = await send(h, "company_tenant");
  await Promise.all([sign(a.s, x), sign(b.s, x)]); assert.equal(await reads(b.s.userId, x), "partially_signed" + OWN);
  await sign(admin, x); await expect("complete, on the lease", a.s.userId, x, "fully_signed+final" + OWN);
  await off(h, b); await expect("complete, off the lease", b.s.userId, x, "fully_signed+final" + OWN); await assert.rejects(opens(b.s, x, true), "in the app the finished lease stays with the present parties");
  const g = await home(), c = await tenant(g), d = await tenant(g, "co_tenant"), y = await send(g, "company_tenant"); await sign(d.s, y); await off(g, d);
  await expect("signed, not complete, off the lease", d.s.userId, y, NOTHING); await expect("not signed yet, on the lease", c.s.userId, y, "partially_signed" + OWN);
});

test("an owner reads while the home is theirs by the company's date, and a complete lease they signed", { timeout: 300_000 }, async () => {
  for (const [what, sql, mine] of [
    ["ends tomorrow", `UPDATE property_owners SET effective_to=${TODAY}+1 WHERE owner_contact_id=$1`, true], ["ended today", `UPDATE property_owners SET effective_to=${TODAY} WHERE owner_contact_id=$1`, false],
    ["begins tomorrow", `UPDATE property_owners SET effective_from=${TODAY}+1 WHERE owner_contact_id=$1`, false], ["removed", "DELETE FROM property_owners WHERE owner_contact_id=$1", false],
    ["archived", "UPDATE contacts SET archived_at=now() WHERE id=$1", false]] as const) {
    const h = await home(), o = await owner(h); await tenant(h); const x = await send(h, "owner_tenant"); assert.equal(await reads(o.s.userId, x), "sent" + OWN); assert.ok(await opens(o.s, x));
    await query(sql, [o.contact]); await expect(`owner, ${what}`, o.s.userId, x, mine ? "sent" + OWN : NOTHING); assert.equal(await opens(o.s, x).catch(() => false), mine);
  }
  const h = await home(), o = await owner(h), t = await tenant(h), x = await send(h, "owner_tenant"); await sign(o.s, x); await sign(t.s, x);
  await query(`UPDATE property_owners SET effective_to=${TODAY} WHERE owner_contact_id=$1`, [o.contact]); await expect("owner, ended, complete", o.s.userId, x, "fully_signed+final" + OWN);
});

test("a cancelled join closes every signing to that account, complete or not", { timeout: 300_000 }, async () => {
  const cut = async (p: Party) => { const version = (await tx(admin.userId, c => joinVersionOn(c, admin, p.contact), requireOrgScope(admin)))!; await cancelJoin(admin, { contactId: p.contact, reason: "Fixture", idempotencyKey: randomUUID(), version }); };
  const h = await home(), a = await tenant(h), x = await send(h, "company_tenant"); await cut(a); await expect("join cancelled, voided with it", a.s.userId, x, NOTHING);
  const g = await home(), b = await tenant(g), y = await send(g, "company_tenant"); await sign(b.s, y); await sign(admin, y); await cut(b); await expect("join cancelled, complete", b.s.userId, y, NOTHING);
});

test("signings from before 3.0 follow the same rule, at the database and in the app", { timeout: 300_000 }, async () => {
  await modern(false);
  const people = async () => { const h = await home(), o = await owner(h), t = await tenant(h); return { h, o, t, x: await sendOlder(h, o, t) }; };
  const listed = async (s: Session, lease: string) => (await older.list(s, lease).catch(() => null))?.versions.map(v => v.id) ?? null;
  const open = await people(), done = await people();
  for (const p of [open.o, open.t]) { await expect(`older, open, ${p.s.kind}`, p.s.userId, open.x, "sent" + OWN); assert.ok(await opens(p.s, open.x)); assert.deepEqual(await listed(p.s, open.h.lease), [open.x.versionId]); }
  await sign(open.o.s, open.x, true); await sign(done.o.s, done.x, true); await sign(done.t.s, done.x, true);
  await off(open.h, open.t); await query("DELETE FROM property_owners WHERE owner_contact_id=$1", [open.o.contact]); table.length -= 2;
  for (const p of [open.o, open.t]) { await expect(`older, not complete, former ${p.s.kind}`, p.s.userId, open.x, NOTHING); await assert.rejects(opens(p.s, open.x)); assert.equal(await listed(p.s, open.h.lease), null); await assert.rejects(older.execute(p.s, { type: "object", ...open.x })); }
  // A replacement of a complete lease: who left before it was sent keeps the complete one only.
  await off(done.h, done.t); await expect("older, complete, former tenant", done.t.s.userId, done.x, "fully_signed+final" + OWN); assert.ok(await opens(done.t.s, done.x, true)); assert.deepEqual(await listed(done.t.s, done.h.lease), [done.x.versionId]);
  await on(done.h.lease, done.t.contact, "primary"); await older.execute(admin, { type: "replace", ...done.x, body: "Fixture", deadline: later() });
  const next = { caseId: done.x.caseId, versionId: (await query<{ id: string }>("SELECT id::text FROM esign_versions WHERE case_id=$1 AND id<>$2", [done.x.caseId, done.x.versionId])).rows[0].id };
  await expect("older, the replacement, present tenant", done.t.s.userId, next, "sent" + OWN); await off(done.h, done.t); table.length -= 2;
  await expect("older, complete, replaced", done.t.s.userId, done.x, "fully_signed+final" + OWN); await expect("older, the replacement, former tenant", done.t.s.userId, next, "none case1 own0 others0 audit1");
  await assert.rejects(opens(done.t.s, next)); assert.deepEqual(await listed(done.t.s, done.h.lease), [done.x.versionId]);
  await on(done.h.lease, done.t.contact, "primary"); await sign(done.t.s, next, true); await sign(done.o.s, next, true); await off(done.h, done.t); table.length -= 2;
  await expect("older, superseded, former tenant", done.t.s.userId, done.x, "superseded+final" + OWN); await expect("older, the complete replacement, former tenant", done.t.s.userId, next, "fully_signed+final" + OWN);
  await modern(true); assert.ok(await opens(done.t.s, done.x, true)); await assert.rejects(opens(open.t.s, open.x));
});

test("before 3.0, staff send a signing to a tenant or co-tenant of the lease and to an owner of today", { timeout: 300_000 }, async () => {
  await modern(false);
  const h = await home(), o = await owner(h), t = await tenant(h), co = await tenant(h, "co_tenant"), occupant = await tenant(h, "occupant"), guarantor = await tenant(h, "guarantor"), left = await tenant(h), ended = await owner(h), next = await owner(h);
  await off(h, left); await query(`UPDATE property_owners SET effective_to=${TODAY} WHERE owner_contact_id=$1`, [ended.contact]); await query(`UPDATE property_owners SET effective_from=${TODAY}+1 WHERE owner_contact_id=$1`, [next.contact]);
  const named = (list: { id: string; role: string }[]) => list.map(x => `${x.role} ${x.id}`).sort();
  assert.deepEqual(named((await older.list(admin, h.lease)).candidates), named([{ id: o.s.userId, role: "owner" }, { id: t.s.userId, role: "tenant" }, { id: co.s.userId, role: "tenant" }]));
  const before = mails;
  for (const [what, by, to] of [["an occupant", o, occupant], ["a guarantor", o, guarantor], ["a tenant who left", o, left], ["an owner until today", ended, t], ["an owner from tomorrow", next, t]] as const) {
    await assert.rejects(sendOlder(h, by, to), (e: unknown) => e instanceof EsignDenied && e.reason === "Linked signers required", what);
    assert.equal((await query("SELECT 1 FROM esign_cases WHERE lease_id=$1", [h.lease])).rowCount, 0, what); assert.equal(mails, before, what);
  }
  const g = await home(), p = await owner(g), q = (await tenant(g), await tenant(g, "co_tenant"));
  for (const [place, by, to] of [[h, o, t], [g, p, q]] as const) {
    const x = await sendOlder(place, by, to); await sign(by.s, x, true); await sign(to.s, x, true);
    for (const one of [by, to]) { assert.equal(await reads(one.s.userId, x), "fully_signed+final" + OWN); assert.ok(await opens(one.s, x, true)); }
  }
  await modern(true);
});

test("before 3.0, a new version is sent while each signer of the last one is a tenant, a co-tenant or an owner of today", { timeout: 300_000 }, async () => {
  await modern(false);
  const role = (value: string) => (h: Home, _o: Party, t: Party) => put(h, t, value);
  const dates = (sql: string) => (_h: Home, o: Party) => query(`UPDATE property_owners SET ${sql} WHERE owner_contact_id=$1`, [o.contact]);
  const back = async (h: Home, o: Party, t: Party) => { await put(h, t, "primary"); await dates("effective_from=current_date-30,effective_to=NULL")(h, o); };
  const all = async (x: Signing) => JSON.stringify([(await query("SELECT to_jsonb(v) AS v FROM esign_versions v WHERE case_id=$1 ORDER BY id", [x.caseId])).rows, (await query("SELECT to_jsonb(s) AS s FROM esign_signers s JOIN esign_versions v ON v.id=s.version_id WHERE v.case_id=$1 ORDER BY s.version_id,s.id", [x.caseId])).rows, (await query("SELECT count(*) FROM esign_audit_events WHERE case_id=$1", [x.caseId])).rows]);
  for (const complete of [true, false]) {
    const h = await home(), o = await owner(h), t = await tenant(h), x = await sendOlder(h, o, t);
    if (complete) { await sign(o.s, x, true); await sign(t.s, x, true); } else await older.execute(admin, { type: "void", ...x, reason: "Fixture" });
    const replace = () => older.execute(admin, { type: "replace", ...x, body: "Fixture", deadline: later() }), was = await all(x), before = mails;
    for (const [what, change] of [["an occupant", role("occupant")], ["a guarantor", role("guarantor")], ["a tenant who left", (h: Home, _o: Party, t: Party) => off(h, t)], ["an owner until today", dates(`effective_to=${TODAY}`)], ["an owner from tomorrow", dates(`effective_from=${TODAY}+1`)]] as const) {
      await change(h, o, t);
      await assert.rejects(replace(), (e: unknown) => e instanceof EsignDenied && "leaseId" in e && e.leaseId === h.lease, what);
      assert.equal(await all(x), was, what); assert.equal(mails, before, what); await back(h, o, t);
    }
    await replace(); assert.equal(mails, before + 2);
    const next = { caseId: x.caseId, versionId: (await query<{ id: string }>("SELECT id::text FROM esign_versions WHERE case_id=$1 AND id<>$2", [x.caseId, x.versionId])).rows[0].id };
    await sign(o.s, next, true); await sign(t.s, next, true); assert.equal(await reads(t.s.userId, next), "fully_signed+final" + OWN);
    assert.equal(await reads(t.s.userId, x), complete ? "superseded+final" + OWN : "voided" + OWN);
  }
  await modern(true);
});

const FUNCTIONS = ["app.signing_signer_reads(uuid,uuid,text,text,uuid,text,timestamptz)", "app.esign_can_read(uuid)", "app.esign_can_read_version(uuid)"] as const;
test("each part of the rule is needed: the table above notices when one is left out", { timeout: 300_000 }, async t => {
  const wrong: [string, typeof FUNCTIONS[number], string, string][] = [
    ["a version asks the rule", FUNCTIONS[2], "AND app.signing_signer_reads(", "AND true OR app.signing_signer_reads("],
    ["a case asks the rule", FUNCTIONS[1], "AND app.signing_signer_reads(", "AND true OR app.signing_signer_reads("],
    ["a complete lease is kept", FUNCTIONS[0], "p_signed_at IS NOT NULL", "false"], ["only a complete version is kept", FUNCTIONS[0], "p_status IN ('fully_signed', 'superseded') AND", ""],
    ["a superseded lease is kept", FUNCTIONS[0], ", 'superseded'", ""], ["a cancelled join ends it", FUNCTIONS[0], "NOT app.plt77_lease_lost(p_org, p_lease, p_user, p_role)", "true"],
    ["an archived contact is no party", FUNCTIONS[0], "AND c.archived_at IS NULL", ""], ["an occupant is no party", FUNCTIONS[0], "AND t.role IN ('primary', 'co_tenant')", ""],
    ["an owner from the first day", FUNCTIONS[0], "w.effective_from <= d.today AND", ""], ["an owner until the last day", FUNCTIONS[0], "AND (w.effective_to IS NULL OR w.effective_to > d.today)", ""],
    ["a party of this lease", FUNCTIONS[0], "lp.lease_id = p_lease AND", ""]];
  for (const row of table) assert.equal(await reads(row.user, row.x), row.want, row.what);
  for (const [name, fn, from, to] of wrong) {
    const text = (await query<{ d: string }>("SELECT pg_get_functiondef($1::regprocedure) AS d", [fn])).rows[0].d, changed: string[] = [];
    assert.ok(text.includes(from), name); await query(text.replace(from, to));
    try { for (const row of table) if (await reads(row.user, row.x) !== row.want) changed.push(row.what); } finally { await query(text); }
    assert.ok(changed.length > 0, name);
  }
  t.diagnostic(`${wrong.length} parts, each one needed`);
});

test("the read rules reach each table by a key: twice the leases, twice the pages read, with statistics that know one row", { timeout: 300_000 }, async t => {
  const db = new Client({ connectionString: clone.url }); await db.connect();
  const TABLES = ["properties", "units", "leases", "contacts", "lease_parties", "property_owners", "esign_cases", "esign_versions", "esign_signers"];
  try {
    const p = await contact("tenant"), o = await contact("owner");
    for (const name of TABLES) await db.query(`ALTER TABLE ${name} SET (autovacuum_enabled=false)`);
    /** One person on every lease, so that each row of the list asks the whole rule. */
    const leases = async (count: number) => {
      for (const name of TABLES) await db.query(`ALTER TABLE ${name} DISABLE TRIGGER USER`);
      try {
        const at = [ORG_ID, count, p.contact, o.contact, p.s.userId, o.s.userId];
        await db.query("CREATE TEMP TABLE made ON COMMIT PRESERVE ROWS AS SELECT gen_random_uuid() pr,gen_random_uuid() un,gen_random_uuid() l,gen_random_uuid() ca,gen_random_uuid() ve FROM generate_series(1,$1::int)", [count]);
        await db.query("INSERT INTO properties(id,org_id,name,country_code,currency,timezone) SELECT pr,$1,'Fixture '||pr,'TW','TWD','Asia/Taipei' FROM made", at.slice(0, 1));
        await db.query("INSERT INTO units(id,org_id,property_id,label) SELECT un,$1,pr,'A' FROM made", at.slice(0, 1));
        await db.query("INSERT INTO leases(id,org_id,property_id,unit_id,target_unit_id,status,start_date,currency,rent_amount_minor) SELECT l,$1,pr,un,un,'draft','2026-01-01','TWD',0 FROM made", at.slice(0, 1));
        await db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) SELECT $1,l,$2,'primary' FROM made", [ORG_ID, p.contact]);
        await db.query("INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from) SELECT $1,pr,$2,'2026-01-01' FROM made", [ORG_ID, o.contact]);
        await db.query("INSERT INTO esign_cases(id,org_id,lease_id,created_by,retention_until) SELECT ca,$1,l,$2,'infinity' FROM made", [ORG_ID, admin.userId]);
        await db.query("INSERT INTO esign_versions(id,case_id,status,body,pdf_bytes,content_digest,state,retention_until) SELECT ve,ca,'sent','Fixture','x',encode(sha256('x'),'hex'),'{}','infinity' FROM made");
        await db.query("INSERT INTO esign_signers(version_id,id,party_role,email,state) SELECT ve,w.id,w.role,'fixture@example.invalid','{}' FROM made,(VALUES($1::uuid,'tenant'),($2::uuid,'owner')) w(id,role)", [p.s.userId, o.s.userId]);
        await db.query("DROP TABLE made");
      } finally { for (const name of TABLES) await db.query(`ALTER TABLE ${name} ENABLE TRIGGER USER`); }
    };
    const pages = (user: string) => tx(user, async c => {
      const plan = (await c.query("EXPLAIN (ANALYZE,BUFFERS,TIMING OFF,FORMAT JSON) SELECT id,status FROM esign_versions")).rows[0]["QUERY PLAN"][0];
      const rows = (await c.query("SELECT count(*)::int n FROM esign_versions")).rows[0].n as number;
      return { rows, pages: plan.Plan["Shared Hit Blocks"] + plan.Plan["Shared Read Blocks"] as number, ms: Math.round(plan["Execution Time"]) };
    }, { pin: false });
    // The statistics are taken while each table has the few rows of the tests above.
    for (const name of TABLES) await db.query(`ANALYZE ${name}`);
    for (const [who, user] of [["tenant", p.s.userId], ["owner", o.s.userId]] as const) {
      await leases(500); const few = await pages(user); await leases(500); const many = await pages(user);
      t.diagnostic(`${who}: ${JSON.stringify(few)}, ${JSON.stringify(many)}`);
      assert.equal(many.rows - few.rows, 500); assert.ok(many.pages <= few.pages * 2.5, `${who}: from ${few.pages} to ${many.pages} pages`); assert.ok(many.pages / many.rows < 100, `${who}: ${many.pages} pages for ${many.rows} versions`);
    }
  } finally { await db.end(); }
});
