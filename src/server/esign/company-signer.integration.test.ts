// MGT-158-AC6 / AC15 / AC16 / AC23, TEN-60-AC2/AC14: the company's named signer signs inside the staff app.
// Synthetic rows in a disposable clone, a local PDF and captured verification codes only.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { PDFDocument } from "pdf-lib";
import { brandV3ReadForOrg } from "../brand-v3";
import { buildStoredConsent } from "../consent";
import { query, withClient } from "../db";
import { ORG_ID } from "../ids";
import { cancelLease } from "../mgt190";
import { readMgt180Lease } from "../mgt180-lease-page";
import { insertTestAuthSession } from "../test-auth-session";
import { cloneTestDatabase } from "../test-database-clone";
import { disposableDbUrl } from "../test-disposable-db";
import type { Session } from "../types";
import { esignAvailableFor, esignEnabled } from "./access";
import { EsignFlow } from "./flow";
import { testMailCatalog } from "./mail-v3-fixture";
import * as signerUi from "./signer-ui";
import { EsignFlowV3, type OpenSigningRow } from "./v3";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
process.env.ESIGN_ENABLED = "true";
process.env.ESIGN_V3_MAIL_ENABLED = "true";
let clone: Awaited<ReturnType<typeof cloneTestDatabase>>;
const mails: { to: string; code: string }[] = [];
const flow = new EsignFlowV3({
  secret: randomUUID(), catalog: { code: testMailCatalog.code, signing: null },
  font: () => readFile(new URL("../../../public/fonts/DroidSansFallback-subset.ttf", import.meta.url)),
  mail: async message => {
    mails.push({ to: String(message.to), code: /TEST (\d{6})/.exec(message.text ?? "")![1] });
    return { ok: true, provider: "cloudflare", messageId: randomUUID() };
  },
});
const content = new EsignFlow();
const strokes = [[{ x: 0, y: 0 }, { x: 10, y: 10 }, { x: 20, y: 5 }]];
/** The page's real admission (e-sign switch, org rollout, brand_v3) around the injected mail transport. */
const deps = (link: string | null = null) => ({ enabled: esignEnabled, brand: brandV3ReadForOrg, available: esignAvailableFor, flow, link: async () => link });
const page = (s: Session, leaseId: string, link: string | null = null) => signerUi.companySigningUI3(s, leaseId, deps(link));
const today = (s: Session) => signerUi.companySigningsToday3(s, deps());

const FLAGS = '{"esign":true,"brand_v2":true,"brand_v3":true,"id_sign_gate_v2":true}';
test.before(async () => {
  clone = await cloneTestDatabase();
  await query(`UPDATE organizations SET feature_flags=feature_flags || $2::jsonb,
    settings=coalesce(settings,'{}') || '{"collect_id":false,"require_id_before_sign":false}'::jsonb WHERE id=$1`, [ORG_ID, FLAGS]);
  await query(`UPDATE platform_settings SET value=jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text)) WHERE key='id_sign_gate_v2'`, [ORG_ID]);
});
test.after(async () => { await clone?.cleanup(); });

async function person(name: string) {
  const userId = randomUUID(), email = userId + "@example.invalid";
  await query(`INSERT INTO auth.users(id,email,raw_user_meta_data,email_confirmed_at,last_sign_in_at,role,aud)
    VALUES($1,$2,'{}',now(),now(),'authenticated','authenticated')`, [userId, email]);
  await query("INSERT INTO profiles(id,display_name) VALUES($1,$2) ON CONFLICT(id) DO UPDATE SET display_name=EXCLUDED.display_name", [userId, name]);
  return { userId, email };
}
async function session(p: { userId: string; email: string }, kind: Session["kind"], role: Session["role"], orgId = ORG_ID): Promise<Session> {
  return { userId: p.userId, sessionId: await withClient(c => insertTestAuthSession(c, p.userId)), orgId, liveOrgId: orgId,
    environment: "live", email: p.email, name: "Fixture", locale: "zh-TW", calendar: "gregorian", leaseId: null, kind, role,
    consent: buildStoredConsent("reconsent") };
}
async function staff(name: string, role: NonNullable<Session["role"]>, orgId = ORG_ID) {
  const p = await person(name);
  await query("INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,$3,'active')", [orgId, p.userId, role]);
  return session(p, "staff", role, orgId);
}
async function lease() {
  const property = randomUUID(), unit = randomUUID(), id = randomUUID(), contact = randomUUID();
  await query("INSERT INTO properties(id,org_id,name,country_code,currency,timezone) VALUES($1,$2,'信義路','TW','TWD','Asia/Taipei')", [property, ORG_ID]);
  await query("INSERT INTO units(id,org_id,property_id,label) VALUES($1,$2,$3,'2 樓')", [unit, ORG_ID, property]);
  await query(`INSERT INTO leases(id,org_id,property_id,unit_id,target_unit_id,status,start_date,end_date,currency,rent_amount_minor,deposit_amount_minor)
    VALUES($1,$2,$3,$4,$4,'pending_signature',current_date,current_date+365,'TWD',0,0)`, [id, ORG_ID, property, unit]);
  const p = await person("陳怡君");
  await query("INSERT INTO contacts(id,org_id,user_id,email,is_owner,is_tenant,display_name) VALUES($1,$2,$3,$4,false,true,'陳怡君')", [contact, ORG_ID, p.userId, p.email]);
  await query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [ORG_ID, id, contact]);
  return { id, tenant: await session(p, "tenant", null) };
}
async function pdf() { const d = await PDFDocument.create(); d.addPage(); return new Uint8Array(await d.save()); }
async function send(from: Session, leaseId: string, companySignerId?: string) {
  return flow.send(from, { leaseId, pair: "company_tenant", pdf: await pdf(), foreign: [], ...(companySignerId ? { companySignerId } : {}) } as never);
}
type Sent = { caseId: string; versionId: string };
const digestOf = async (sent: Sent) => (await query<{ d: string }>("SELECT content_digest AS d FROM esign_versions WHERE id=$1", [sent.versionId])).rows[0].d;
/** Every step a signer can send, in order. */
const steps = {
  consent: (s: Session, x: Sent) => flow.step(s, { ...x, type: "consent" }),
  email: (s: Session, x: Sent) => flow.step(s, { ...x, type: "email" }),
  confirm: (s: Session, x: Sent, response = mails.at(-1)?.code ?? "000000") => flow.step(s, { ...x, type: "confirm", response }),
  review: async (s: Session, x: Sent) => { await content.pdf(s, x.caseId, x.versionId, false, 1); return flow.step(s, { ...x, type: "review" }); },
  sign: async (s: Session, x: Sent) => flow.step(s, { ...x, type: "sign", digest: await digestOf(x), strokes, ip: "127.0.0.1", userAgent: "fixture" }),
  object: (s: Session, x: Sent) => flow.step(s, { ...x, type: "object" }),
};
const trim = ({ caseId, versionId }: Sent): Sent => ({ caseId, versionId });
async function signAll(s: Session, x: Sent) {
  let last: Awaited<ReturnType<typeof steps.sign>> | undefined;
  for (const step of ["consent", "email", "confirm", "review", "sign"] as const) last = await steps[step](s, x) as typeof last;
  return last;
}
const state = async (x: Sent) => (await query<{ v: string; l: string }>(`SELECT v.status AS v, l.status::text AS l FROM esign_versions v
  JOIN esign_cases ec ON ec.id=v.case_id JOIN leases l ON l.id=ec.lease_id WHERE v.id=$1`, [x.versionId])).rows[0];
const fingerprint = async (x: Sent) => (await query<{ f: string }>(`SELECT md5(v.state::text || coalesce((SELECT string_agg(s.state::text,'|' ORDER BY s.id)
  FROM esign_signers s WHERE s.version_id=v.id),'') || (SELECT count(*) FROM esign_audit_events a WHERE a.version_id=v.id)
  || (SELECT count(*) FROM esign_signature_images i WHERE i.version_id=v.id)) AS f FROM esign_versions v WHERE v.id=$1`, [x.versionId])).rows[0].f;
/** MGT-210: this lease's rows on 今天, as whose turn it is and which colleague is missing. */
const waiting = async (s: Session, leaseId: string) => {
  const read = await today(s); assert.ok(read.state === "ready");
  return read.rows.filter(row => row.leaseId === leaseId).map(row => [row.mine, row.companySigner]);
};
/** Every signer command is refused and nothing is written or mailed. */
async function refusesEverything(s: Session, x: Sent, label: string) {
  const before = await fingerprint(x), sent = mails.length;
  for (const step of ["consent", "email", "confirm", "sign", "object"] as const) await assert.rejects(steps[step](s, x), Error, `${label}: ${step}`);
  await assert.rejects(flow.step(s, { ...x, type: "review" }), Error, `${label}: review`);
  assert.equal(await fingerprint(x), before, `${label}: nothing written`);
  assert.equal(mails.length, sent, `${label}: no code sent`);
}

for (const first of ["company", "tenant"] as const) test(`MGT-158-AC6: ${first} signs first; both finish the four steps and the lease completes`, async () => {
  const signer = await staff("王怡君", "manager"), l = await lease(), x = trim(await send(signer, l.id));
  const company = async () => {
    // The page's own state decides each step (TEN-60-AC2).
    const at = async () => { const v = await page(signer, l.id); assert.ok(v && "versionId" in v); return v; };
    assert.deepEqual([(await at()).status, (await at()).versionId, (await at()).needsIdPhotos], ["pending_consent", x.versionId, undefined]);
    await steps.consent(signer, x); assert.equal((await at()).status, "pending_identity");
    await steps.email(signer, x); assert.equal(mails.at(-1)!.to, signer.email, "MGT-158-AC23: the login email");
    await steps.confirm(signer, x); assert.equal((await at()).status, "pending_review");
    await steps.review(signer, x); assert.equal((await at()).status, "pending_signature");
    return steps.sign(signer, x);
  };
  const order = first === "company" ? [company, () => signAll(l.tenant, x)] : [() => signAll(l.tenant, x), company];
  assert.equal((await order[0]())!.completion, "done");
  assert.deepEqual(await state(x), { v: "partially_signed", l: "pending_signature" });
  assert.equal((await order[1]())!.completion, "complete");
  assert.deepEqual(await state(x), { v: "fully_signed", l: "active" });

  // AC15 / AC16: the evidence says who signed for which company.
  const org = (await query<{ name: string }>("SELECT name FROM organizations WHERE id=$1", [ORG_ID])).rows[0].name;
  const row = (await query<{ id: string; state: { represents: { orgId: string; name: string } }; identity_method: string }>(
    "SELECT id::text, state, identity_method FROM esign_signers WHERE version_id=$1 AND party_role='company'", [x.versionId])).rows;
  assert.equal(row.length, 1);
  assert.deepEqual([row[0].id, row[0].state.represents, row[0].identity_method], [signer.userId, { orgId: ORG_ID, name: org }, "email"]);
  const log = (await flow.log(signer, x.caseId, x.versionId)).find(r => r.role === "company")!;
  assert.equal(log.userId, signer.userId); assert.ok(log.openedAt && log.signedAt && log.ip && log.identity === "email");
  const card = await flow.view(signer, l.id);
  assert.ok(card.mode === "online" && card.signers.some(s => s.role === "company" && s.name === "王怡君" && s.represents === org));
  // Finished: the page state is no longer a step; the lease card takes over.
  const after = await page(signer, l.id);
  assert.ok(after && "versionId" in after && after.versionStatus === "completed");
});

test("a tenant whose first device cannot show the contract reads and signs it on another one: no new code, and neither device blocks the other", async () => {
  const signer = await staff("王怡君", "manager"), l = await lease(), x = trim(await send(signer, l.id)), first = l.tenant;
  const at = async (s: Session) => { const v = await signerUi.signerLeaseUI3(s, l.id, deps()); assert.ok(v); return v.status; };
  await steps.consent(first, x); await steps.email(first, x); await steps.confirm(first, x);
  assert.equal(await at(first), "pending_review");
  const codes = mails.length, second = await session({ userId: first.userId, email: first.email }, "tenant", null);
  assert.notEqual(second.sessionId, first.sessionId, "a sign-in of its own");
  assert.equal(await at(second), "pending_review", "it opens at the reading step");
  await steps.review(second, x);
  assert.equal(await at(first), "pending_signature", "the first device is still signed in and sees the same step");
  await steps.sign(second, x);
  const card = await flow.view(signer, l.id);
  assert.ok(card.mode === "online" && card.signers.some(s => s.userId === first.userId && s.status === "signed"));
  assert.equal(mails.length, codes, "no second code was sent");
});

test("only the named signer: other staff, administrators, other roles, another company and a deactivated member are refused on read and action", async () => {
  const sender = await staff("王怡君", "admin"), named = await staff("陳志明", "manager"), l = await lease();
  const x = trim(await send(sender, l.id, named.userId));
  assert.ok(await page(named, l.id));
  const other = randomUUID();
  await query("INSERT INTO organizations(id,name,country_code,default_currency,timezone,feature_flags) VALUES($1,'另一家公司','TW','TWD','Asia/Taipei',$2::jsonb)", [other, FLAGS]);
  const others: [string, Session][] = [
    ["the sender, an administrator", sender], ["another administrator", await staff("林管理", "admin")], ["another manager", await staff("林經理", "manager")],
    ["accountant", await staff("林會計", "accountant")], ["maintenance", await staff("黃維修", "maintenance")],
    ["another company's administrator", await staff("外部管理", "admin", other)],
    ["the named signer's id under another company", { ...named, orgId: other, liveOrgId: other }],
    ["the named signer with a forged role", { ...named, role: "admin" }],
  ];
  for (const [label, s] of others) {
    assert.equal(await page(s, l.id), null, `${label}: read`);
    assert.equal(await page(s, l.id, `${x.caseId}/${x.versionId}`), null, `${label}: read with the mail link`);
    await refusesEverything(s, x, label);
  }
  // MGT-210-AC1: the named signer's turn; the sender and every other administrator or manager see who has to sign; nobody else reads it.
  const turn = async (s: Session) => { const read = await today(s); return read.state === "ready" ? read.rows.filter(row => row.leaseId === l.id) : read.state; };
  const [mine] = await turn(named) as OpenSigningRow[];
  assert.deepEqual([mine.mine, mine.companySigner, mine.place, mine.tenantName, mine.missing], [true, null, "信義路 2 樓", "陳怡君", [{ role: "tenant", name: "陳怡君" }]]);
  for (const [label, s] of others.slice(0, 3)) assert.deepEqual((await turn(s) as OpenSigningRow[]).map(row => [row.mine, row.companySigner]), [[false, "陳志明"]], label);
  await query("UPDATE profiles SET display_name=' ' WHERE display_name='陳志明'");
  assert.deepEqual((await turn(others[0][1]) as OpenSigningRow[]).map(row => row.companySigner), [""], "no name, and no id in its place");
  await query("UPDATE profiles SET display_name='陳志明' WHERE display_name=' '");
  for (const [label, s] of others.slice(3, 5)) assert.equal(await turn(s), "off", label);
  assert.deepEqual(await turn(others[5][1]), [], "another company's administrator");
  assert.equal(await turn(others[6][1]), "off", "the named signer's id under another company");

  // Deactivated midway: gone from the page, 今天 and every action at once; back only when the membership is.
  await steps.consent(named, x);
  await query("UPDATE org_members SET status='suspended' WHERE org_id=$1 AND user_id=$2", [ORG_ID, named.userId]);
  assert.equal(await page(named, l.id), null);
  assert.notEqual((await today(named)).state, "ready");
  await refusesEverything(named, x, "deactivated");
  await query("UPDATE org_members SET status='active' WHERE org_id=$1 AND user_id=$2", [ORG_ID, named.userId]);
  assert.ok(await page(named, l.id));
  // Still a member, but in a role that may not sign.
  await query("UPDATE org_members SET status='active',role='accountant' WHERE org_id=$1 AND user_id=$2", [ORG_ID, named.userId]);
  assert.equal(await page(named, l.id), null);
  assert.equal(await page({ ...named, role: "accountant" }, l.id), null);
  await refusesEverything(named, x, "demoted");
  await refusesEverything({ ...named, role: "accountant" }, x, "demoted, new session role");
});

test("AC23: void and send again with another signer: the first loses access at once; a revoked session never reads", async () => {
  const admin = await staff("王怡君", "admin"), first = await staff("陳志明", "manager"), second = await staff("林經理", "manager"), l = await lease();
  const a = trim(await send(admin, l.id, first.userId));
  await steps.consent(first, a); await steps.email(first, a); await steps.confirm(first, a); await steps.review(first, a);
  await flow.step(admin, { ...a, type: "void", reason: "fixture" });
  const b = trim(await send(admin, l.id, second.userId));
  assert.equal(await page(first, l.id), null, "no longer named on the current version");
  assert.deepEqual(await waiting(first, l.id), [[false, "林經理"]], "MGT-210-AC1: the turn moved to the other signer");
  await refusesEverything(first, a, "replaced, old version"); await refusesEverything(first, b, "replaced, current version");
  // The old mail link shows the same company-only notice a tenant gets (TEN-60-AC14), never the document.
  const old = await page(first, l.id, `${a.caseId}/${a.versionId}`);
  assert.ok(old && !("versionId" in old) && old.versionStatus === "voided" && !old.cancelled);
  assert.deepEqual(Object.keys(old).sort(), ["cancelled", "company", "versionStatus"]);
  assert.equal(await page(second, l.id, `${a.caseId}/${a.versionId}`).then(v => v && "versionId" in v), true);
  await signAll(second, b); await signAll(l.tenant, b);
  assert.deepEqual(await state(b), { v: "fully_signed", l: "active" });
  await query("UPDATE auth_sessions SET revoked_at=now() WHERE id=$1", [second.sessionId]);
  assert.equal(await page(second, l.id), null);
});

test("voided, cancelled and expired midway: the tenant's states, and the pending signature is refused", async () => {
  const admin = await staff("王怡君", "admin"), org = (await query<{ name: string }>("SELECT name FROM organizations WHERE id=$1", [ORG_ID])).rows[0].name;
  const ready = async () => {
    const signer = await staff("陳志明", "manager"), l = await lease(), x = trim(await send(admin, l.id, signer.userId));
    await steps.consent(signer, x); await steps.email(signer, x); await steps.confirm(signer, x); await steps.review(signer, x);
    return { signer, l, x };
  };
  const voided = await ready();
  await flow.step(admin, { ...voided.x, type: "void", reason: "fixture" });
  await refusesEverything(voided.signer, voided.x, "voided");
  assert.deepEqual(await page(voided.signer, voided.l.id), { company: org, cancelled: false, versionStatus: "voided" });
  assert.deepEqual(await signerUi.signerVoidedUI3(voided.l.tenant, voided.l.id, deps()), { company: org, cancelled: false, versionStatus: "voided" }, "same as the tenant");
  assert.equal(await page(admin, voided.l.id), null, "a voided signing is still not another member's");
  for (const s of [voided.signer, admin]) assert.deepEqual(await waiting(s, voided.l.id), [], "a voided signing leaves 今天");

  const gone = await ready(), read = await readMgt180Lease(admin, gone.l.id);
  const offer = read.state === "ready" ? read.lease.cancel : undefined;
  assert.ok(offer && "version" in offer);
  await cancelLease(admin, { leaseId: gone.l.id, reason: "fixture", version: offer.version, idempotencyKey: randomUUID() });
  await refusesEverything(gone.signer, gone.x, "cancelled");
  assert.deepEqual(await page(gone.signer, gone.l.id), { company: org, cancelled: true, versionStatus: "voided" });
  assert.deepEqual(await signerUi.signerVoidedUI3(gone.l.tenant, gone.l.id, deps()), { company: org, cancelled: true, versionStatus: "voided" }, "same as the tenant");
  assert.deepEqual(await waiting(gone.signer, gone.l.id), [], "so does a cancelled lease's");

  const expired = await ready();
  const late = new EsignFlowV3({ secret: randomUUID(), now: () => new Date(Date.now() + 40 * 86_400_000) });
  const view = await late.signerView(expired.signer, expired.x.caseId, expired.x.versionId);
  assert.equal(view.expired, true);
  const before = await fingerprint(expired.x);
  await assert.rejects(late.step(expired.signer, { ...expired.x, type: "sign", digest: view.digest, strokes, ip: "127.0.0.1", userAgent: "fixture" }));
  assert.equal(await fingerprint(expired.x), before, "no signature, no event");
  assert.deepEqual(await waiting(expired.signer, expired.l.id), [[true, null]]);
  await steps.object(expired.l.tenant, expired.x);
  assert.deepEqual(await waiting(expired.signer, expired.l.id), [], "a signing stopped by an objection leaves 今天 too");
});

test("MGT-210: the sender who signs has the row until they have signed, then it waits for the tenant; ID photos are never asked of the company signer", async () => {
  await query(`UPDATE organizations SET settings=settings || '{"collect_id":true,"require_id_before_sign":true}'::jsonb WHERE id=$1`, [ORG_ID]);
  const signer = await staff("王怡君", "admin"), l = await lease(), x = trim(await send(signer, l.id));
  const view = await page(signer, l.id);
  assert.ok(view && "versionId" in view && !view.needsIdPhotos);
  const row = async (s: Session) => { const read = await today(s); assert.ok(read.state === "ready"); return read.rows.filter(r => r.leaseId === l.id).map(r => [r.mine, r.companySigner, r.missing.map(m => m.name)]); };
  assert.deepEqual(await row(signer), [[true, null, ["陳怡君"]]]);
  const card = await flow.view(signer, l.id);
  assert.ok(card.mode === "online" && card.selfSign, "the lease card asks the sender to sign");
  await signAll(signer, x);
  assert.equal((await state(x)).v, "partially_signed");
  assert.deepEqual(await row(signer), [[false, null, ["陳怡君"]]], "MGT-210-AC2: now the tenant");
  assert.deepEqual(await row(await staff("林管理", "admin")), [[false, null, ["陳怡君"]]]);
  await query(`UPDATE organizations SET settings=settings || '{"collect_id":false,"require_id_before_sign":false}'::jsonb WHERE id=$1`, [ORG_ID]);
  await signAll(l.tenant, x);
  assert.deepEqual(await row(signer), [], "everyone has signed");
});
