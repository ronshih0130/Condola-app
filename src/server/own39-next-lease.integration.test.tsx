// OWN-39-AC1…AC5: the lease an owner has signed, from the signature to the start date. The real signing flow, readers,
// pages and download routes, in a cloned disposable database. Only the request's cookies, the mail and its copy are test ones.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import test, { mock } from "node:test";
import nextHeaders from "next/headers";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { PDFDocument } from "pdf-lib";
import { Client } from "pg";
import React from "react";
import { prerenderToNodeStream } from "react-dom/static";
import { GET as signedFile } from "../app/api/esign/[caseId]/[versionId]/route";
import { GET as paperFile } from "../app/api/paper-contract/[leaseId]/[fileId]/route";
import OwnerSigningPage from "../app/o/leases/[id]/esign/page";
import OwnerOverviewPage from "../app/o/overview/page";
import OwnerHomePage from "../app/o/page";
import OwnerUnitPage from "../app/o/units/[unitId]/page";
import { ownerUnit } from "./b092-owner-unit";
import { ownerUnits } from "./b092-owner-units";
import { buildStoredConsent } from "./consent";
import { query, svc } from "./db";
import { testMailCatalog } from "./esign/mail-v3-fixture";
import { EsignFlow } from "./esign/flow";
import { EsignRepo } from "./esign/repo";
import { EsignFlowV3 } from "./esign/v3";
import { ORG_ID, USERS } from "./ids";
import * as mail from "./mail";
import { nextLeases } from "./own39-next-lease";
import * as paper from "./paper-contract-v3";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const SECRET = "own39-synthetic-email-secret-0123456789abcdef"; // a made-up test value
const ENV = { ESIGN_ENABLED: "true", ESIGN_V3_MAIL_ENABLED: "true", ESIGN_EMAIL_SECRET: SECRET, MAIL_PROVIDER: "cloudflare", PAPER_CONTRACT_V3_ENABLED: "true" };
const FONT = readFile(new URL("../../public/fonts/DroidSansFallback-subset.ttf", import.meta.url)).then(b => new Uint8Array(b));
const jar = new Map<string, string>(), tokens = new Map<string, string>(), mails: string[] = [];
const deps = { enabled: () => true, secret: SECRET, font: () => FONT };
const v3 = new EsignFlowV3({ ...deps, catalog: { code: testMailCatalog.code, signing: null },
  mail: async (m: { text?: string }) => { mails.push(m.text ?? ""); return { ok: true } as never; } } as never);
const viewer = new EsignFlow({ enabled: () => true, secret: deps.secret });

let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;
let admin: Session;
const before: Record<string, string | undefined> = {}, spies: { mock: { restore(): void } }[] = [];
const runtime = globalThis as typeof globalThis & { React?: typeof React }, previousReact = runtime.React;
const flag = (name: string, on: boolean) => query("UPDATE organizations SET feature_flags=feature_flags || jsonb_build_object($2::text,$3::boolean) WHERE id=$1", [ORG_ID, name, on]);
const setting = (name: string, on: boolean) => query("UPDATE organizations SET settings=coalesce(settings,'{}'::jsonb) || jsonb_build_object($2::text,$3::boolean) WHERE id=$1", [ORG_ID, name, on]);
test.before(async () => {
  clone = await cloneTestDatabase();
  for (const [key, value] of Object.entries(ENV)) { before[key] = process.env[key]; process.env[key] = value; }
  runtime.React = React;
  spies.push(mock.method(nextHeaders, "cookies", async () => ({ get: (key: string) => jar.has(key) ? { value: jar.get(key)! } : undefined,
    set() {}, delete() {}, has: (key: string) => jar.has(key), getAll: () => [] }) as never),
    mock.method(nextHeaders, "headers", async () => new Headers({ "x-pathname": "/o" }) as never));
  for (const name of ["esign", "brand_v2", "brand_v3", "paper_contract_v3"]) await flag(name, true);
  // ID photos stay off, as for a company that doesn't collect them; the pages may offer the Email code, and no mail leaves.
  await flag("id_sign_gate_v2", true);
  await query(`UPDATE platform_settings SET value=jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text)) WHERE key='id_sign_gate_v2'`, [ORG_ID]);
  for (const name of ["collect_id", "require_id_before_sign"]) await setting(name, false);
  mail.useEmailBinding({ send: async () => assert.fail("no real mail in this file") } as never);
  admin = await session(USERS.admin, "staff", "admin");
});
test.after(async () => {
  for (const spy of spies) spy.mock.restore();
  mail.useEmailBinding(null);
  for (const [key, value] of Object.entries(before)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  runtime.React = previousReact;
  await clone?.cleanup();
});

async function session(userId: string, kind: Session["kind"], role: Session["role"] = null): Promise<Session> {
  const sessionId = randomUUID(), token = randomUUID(), consent = buildStoredConsent(kind === "staff" ? "signup" : "portal");
  await query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')", [sessionId, userId, createHash("sha256").update(token).digest("hex")]);
  await query("INSERT INTO consents(user_id,accepted_at,terms_version,privacy_version,source) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING",
    [userId, consent.accepted_at, consent.terms_version, consent.privacy_version, consent.source]);
  tokens.set(sessionId, token);
  return { userId, sessionId, orgId: ORG_ID, liveOrgId: ORG_ID, environment: "live", kind, role, email: "", name: "Synthetic", locale: "zh-TW", calendar: "gregorian", leaseId: null, consent };
}
async function person(kind: "owner" | "tenant", name: string) {
  const user = randomUUID(), email = `${user}@example.com`;
  await query("INSERT INTO auth.users(id,email,raw_user_meta_data,email_confirmed_at,last_sign_in_at,role,aud) VALUES($1,$2,'{}'::jsonb,now(),now(),'authenticated','authenticated')", [user, email]);
  await query("INSERT INTO profiles(id,display_name) VALUES($1,$2) ON CONFLICT (id) DO UPDATE SET display_name=EXCLUDED.display_name", [user, name]);
  const contact = (await query<{ id: string }>("INSERT INTO contacts(org_id,display_name,email,user_id,is_owner,is_tenant) VALUES($1,$2,$3,$4,$5,$6) RETURNING id::text", [ORG_ID, name, email, user, kind === "owner", kind === "tenant"])).rows[0].id;
  return { contact, email, session: await session(user, kind) };
}
type Person = Awaited<ReturnType<typeof person>>;
const day = async (offset: number) => (await query<{ day: string }>("SELECT ((clock_timestamp() AT TIME ZONE 'Asia/Taipei')::date + $1::int)::text AS day", [offset])).rows[0].day;
async function owns(property: string, contact: string, from = "2000-01-01", to: string | null = null) {
  await query("INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from,effective_to) VALUES($1,$2,$3,$4,$5)", [ORG_ID, property, contact, from, to]);
}
/** A property with one space and its owner. */
async function place(name = `OWN39 ${randomUUID().slice(0, 8)}`) {
  const property = (await query<{ id: string }>("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,$2,'TW','TWD','Asia/Taipei') RETURNING id::text", [ORG_ID, name])).rows[0].id;
  const unit = (await query<{ id: string }>("INSERT INTO units(org_id,property_id,label,rental_mode) VALUES($1,$2,'1F','whole_unit') RETURNING id::text", [ORG_ID, property])).rows[0].id;
  const owner = await person("owner", "林屋主");
  await owns(property, owner.contact);
  return { property, unit, owner };
}
async function lease(at: { property: string; unit: string }, start: string, tenants: string[], values: { status?: string; esign?: string; end?: string } = {}) {
  const id = (await query<{ id: string }>(`INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,end_date,currency,rent_amount_minor,deposit_amount_minor)
    VALUES($1,$2,$3,$3,$4,$5,$6,$7,'TWD',1850000,0) RETURNING id::text`, [ORG_ID, at.property, at.unit, values.status ?? "pending_signature", values.esign ?? "sent", start, values.end ?? "2099-12-31"])).rows[0].id;
  for (const [i, contact] of tenants.entries())
    await query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,$4::lease_party_role)", [ORG_ID, id, contact, i ? "co_tenant" : "primary"]);
  return id;
}
async function send(leaseId: string, pair: "owner_tenant" | "company_tenant" = "owner_tenant") {
  const pdf = await PDFDocument.create(); pdf.addPage();
  return v3.send(admin, { leaseId, pair, pdf: new Uint8Array(await pdf.save()), foreign: [], signBy: await day(7) } as never);
}
type Sent = Awaited<ReturnType<typeof send>>;
async function sign(s: Session, { caseId, versionId }: Sent) {
  await v3.step(s, { type: "consent", caseId, versionId });
  await v3.step(s, { type: "email", caseId, versionId });
  await v3.step(s, { type: "confirm", caseId, versionId, response: /TEST ([0-9]{6})/.exec(mails.at(-1)!)![1] });
  await viewer.pdf(s, caseId, versionId, false, 1);
  await v3.step(s, { type: "review", caseId, versionId });
  const digest = (await query<{ d: string }>("SELECT content_digest AS d FROM esign_versions WHERE id=$1", [versionId])).rows[0].d;
  await v3.step(s, { type: "sign", caseId, versionId, digest, ip: "127.0.0.1", userAgent: "own39-test", strokes: [[{ x: 0, y: 0 }, { x: 10, y: 10 }, { x: 20, y: 5 }]] });
}

const as = (s: Session) => { jar.clear(); jar.set("condola_session", tokens.get(s.sessionId)!); jar.set("condola_org", ORG_ID); jar.set("condola_portal_role", s.kind); };
/** What a person gets at an address: the markup, or 404. */
async function open(s: Session, address: string): Promise<string> {
  as(s);
  const url = new URL(address.replaceAll("&amp;", "&"), "http://127.0.0.1:43124"), searchParams = Promise.resolve(Object.fromEntries(url.searchParams));
  const unit = /^\/o\/units\/([^/]+)$/.exec(url.pathname)?.[1], signing = /^\/o\/leases\/([^/]+)\/esign$/.exec(url.pathname)?.[1];
  try {
    const node = url.pathname === "/o" ? await OwnerHomePage({ searchParams } as never)
      : url.pathname === "/o/overview" ? await (OwnerOverviewPage as (p: never) => unknown)({ searchParams } as never)
      : unit ? await (OwnerUnitPage as (p: never) => unknown)({ params: Promise.resolve({ unitId: unit }), searchParams } as never)
      : signing ? await OwnerSigningPage({ params: Promise.resolve({ id: signing }) }) : assert.fail(address);
    const router = { back() {}, forward() {}, refresh() {}, push() {}, replace() {}, prefetch() {} } as never;
    const { prelude } = await prerenderToNodeStream(<AppRouterContext.Provider value={router}>{node as React.ReactNode}</AppRouterContext.Provider>);
    let out = ""; for await (const chunk of prelude) out += chunk.toString();
    return out.replaceAll("<!-- -->", "");
  } catch (error) {
    if (String((error as { digest?: string }).digest) === "NEXT_HTTP_ERROR_FALLBACK;404") return "404";
    throw error;
  }
}
async function download(s: Session, address: string) {
  as(s);
  const url = new URL(address.replaceAll("&amp;", "&"), "http://127.0.0.1:43124"), [, , kind, a, b] = url.pathname.split("/");
  const response = kind === "esign" ? await signedFile(new Request(url), { params: Promise.resolve({ caseId: a, versionId: b }) })
    : await paperFile(new Request(url), { params: Promise.resolve({ leaseId: a, fileId: b }) });
  return { status: response.status, bytes: Buffer.from(await response.arrayBuffer()) };
}
/** The space's own line in 我的物件. */
const line = (html: string, unit: string) => {
  const rows = [...html.matchAll(/<li [^>]*owner-units-line[^>]*>([\s\S]*?)<\/li>/g)].map(found => found[1]);
  return rows.find(row => row.includes(unit)) ?? rows[0] ?? assert.fail("no line in 我的物件");
};
const next = async (s: Session, unit: string) => {
  const units = await ownerUnits(s), one = await ownerUnit(s, unit, null);
  const row = units.state === "ready" ? units.rows.find(r => r.unitId === unit) : undefined, detail = one.state === "ready" ? one.unit.next : undefined;
  assert.deepEqual(detail, row?.next, "the list and the unit's page read the same lease");
  return row?.next;
};
const href = (html: string, pattern: RegExp) => { const found = pattern.exec(html); assert.ok(found, `no link ${pattern}`); return found[1]; };

test("OWN-39 handoff: the owner signs, goes home, sees who is missing; the tenant signs; the owner opens the row and downloads", async () => {
  const at = await place(), tenant = await person("tenant", "陳承租"), start = await day(30);
  const id = await lease(at, start, [tenant.contact]), owner = at.owner.session;
  assert.match(line(await open(owner, "/o"), at.unit), /待出租/, "AC4: day 0, before anything is sent");
  const sent = await send(id);
  const asked = await open(owner, "/o");
  const signing = href(asked, /href="(\/o\/leases\/[^"]+\/esign)"/);
  assert.match(line(asked, at.unit), /待出租/, "the row speaks once this owner has signed");
  assert.equal(await next(owner, at.unit), undefined);

  await sign(owner, sent);
  const after = await open(owner, signing);
  assert.match(after, /<h1>租約與合約<\/h1><h2>等待簽署<\/h2>/); assert.doesNotMatch(after, /目前租約/);
  const home = await open(owner, href(after, /href="(\/o)"/)), waiting = line(home, at.unit);
  assert.match(waiting, /陳承租・NT\$18,500/); assert.match(waiting, /你已簽署，等待陳承租簽署/);
  assert.doesNotMatch(waiting, /待出租|空租/);
  const unitPage = href(waiting, /href="(\/o\/units\/[^"]+)"/);
  const pending = await open(owner, unitPage);
  assert.match(pending, /你已簽署，等待陳承租簽署/); assert.match(pending, /陳承租/); assert.match(pending, /NT\$18,500/);
  assert.doesNotMatch(pending, /下載已簽署的租約|下一份租約|owner-unit-phone/);

  await sign(tenant.session, sent);
  const signed = line(await open(owner, "/o"), at.unit);
  assert.match(signed, /陳承租・NT\$18,500/); assert.match(signed, /已簽約・[^<]+起租/); assert.doesNotMatch(signed, /等待|空租|待出租/);
  const page = await open(owner, href(signed, /href="(\/o\/units\/[^"]+)"/));
  assert.match(page, /已簽約・[^<]+起租/); assert.doesNotMatch(page, /下一份租約/);
  const file = await download(owner, href(page, /href="([^"]+)"[^>]*>下載已簽署的租約/));
  assert.equal(file.status, 200); assert.equal(file.bytes.subarray(0, 4).toString(), "%PDF");
  assert.deepEqual(file.bytes, (await query<{ b: Buffer }>("SELECT final_pdf_bytes AS b FROM esign_versions WHERE id=$1", [sent.versionId])).rows[0].b);
  assert.deepEqual(await next(owner, at.unit), { leaseId: id, state: "signed", waitingFor: null, current: false, tenant: "陳承租", startDate: start, endDate: "2099-12-31", rentMinor: "1850000", currency: "TWD" });

  // From the start date on it is the running lease, with its payment status.
  await query("UPDATE leases SET start_date=$2 WHERE id=$1", [id, await day(0)]);
  assert.equal(await next(owner, at.unit), undefined);
  assert.doesNotMatch(line(await open(owner, "/o"), at.unit), /已簽約|空租|待出租/);
});

test("OWN-39-AC5: another owner, a former and a future owner get nothing of it, in the readers, the pages and the file", async () => {
  const at = await place(), elsewhere = await place(), tenant = await person("tenant", "陳承租"), id = await lease(at, await day(30), [tenant.contact]), sent = await send(id);
  await sign(at.owner.session, sent); await sign(tenant.session, sent);
  const page = await open(at.owner.session, `/o/units/${at.unit}`), file = href(page, /href="([^"]+)"[^>]*>下載已簽署的租約/);
  const former = await person("owner", "前屋主"), future = await person("owner", "後屋主");
  await owns(at.property, former.contact, "2000-01-01", await day(-1)); await owns(at.property, future.contact, await day(5));
  const SHOWN = /陳承租|已簽約|你已簽署|18,500|下載已簽署的租約|\/api\/esign/;
  for (const [who, s] of [["another owner", elsewhere.owner.session], ["a former owner", former.session], ["a future owner", future.session], ["the tenant", tenant.session]] as const) {
    const units = await ownerUnits(s);
    assert.ok(units.state !== "ready" || units.rows.every(row => row.unitId !== at.unit && !row.next), who);
    assert.equal((await ownerUnit(s, at.unit, null)).state, "forbidden", who);
    if (s.kind !== "owner") continue;
    for (const address of ["/o", `/o/units/${at.unit}`, `/o/leases/${id}/esign`]) assert.doesNotMatch(await open(s, address), SHOWN, `${who} at ${address}`);
    assert.equal((await download(s, file)).status, 404, who);
  }
  assert.equal((await download(at.owner.session, file)).status, 200);
  // The unit has no such room, so the address of one shows nothing either.
  assert.doesNotMatch(await open(at.owner.session, `/o/units/${at.unit}?room=${elsewhere.unit}`), SHOWN);
  await query("UPDATE properties SET archived_at=now() WHERE id=$1", [at.property]);
  assert.doesNotMatch(await open(at.owner.session, "/o") + await open(at.owner.session, `/o/units/${at.unit}`), SHOWN, "an archived property");
});

test("OWN-39-AC5: the read itself keeps the ownership dates, without the gateway before it", async () => {
  const at = await place(), tenant = await person("tenant", "陳承租"), sent = await send(await lease(at, await day(30), [tenant.contact]));
  const former = await person("owner", "前屋主"), future = await person("owner", "後屋主"), today = await day(0);
  await owns(at.property, former.contact, "2000-01-01", today); await owns(at.property, future.contact, await day(1));
  const read = (s: Session) => svc(s.userId, async client => {
    await client.query("SELECT set_config('app.active_org_id',$1,true),set_config('app.env',$2,true)", [s.orgId, s.environment]);
    return (await nextLeases(client, s, at.unit)).size + (await nextLeases(client, s)).size;
  });
  await sign(at.owner.session, sent);
  for (const signed of [false, true]) {
    if (signed) await sign(tenant.session, sent);
    assert.deepEqual([await read(at.owner.session), await read(former.session), await read(future.session)], [2, 0, 0], signed ? "signed" : "waiting");
  }
});

test("OWN-39: with signing off for the company nothing of an online signing shows; on again, it is back; a paper copy has its own switch", async () => {
  const at = await place(), tenant = await person("tenant", "陳承租"), owner = at.owner.session, id = await lease(at, await day(30), [tenant.contact]), sent = await send(id);
  const onPaper = await place(), paperLease = await lease(onPaper, await day(30), [tenant.contact], { esign: "not_sent" });
  const staged = await paper.stagePaperFile3(admin, { requestId: randomUUID(), leaseId: paperLease, fileName: "signed.pdf", bytes: Buffer.from("%PDF-1.4 synthetic") });
  assert.ok(staged.ok);
  assert.ok((await paper.recordPaperContract3(admin, { requestId: randomUUID(), leaseId: paperLease, signedOn: await day(-1), stagedIds: [staged.stagedId] })).ok);
  const nothing = async (s: Session, unit: string, why: string) => {
    assert.equal(await next(s, unit), undefined, why);
    const row = line(await open(s, "/o"), unit);
    assert.match(row, /待出租/, why); assert.doesNotMatch(row, /已簽約|你已簽署|href=/, why);
    assert.equal(await open(s, `/o/units/${unit}`), "404", why);
  };
  const paperShows = async () => assert.match(await open(onPaper.owner.session, `/o/units/${onPaper.unit}`), /已簽約・.*下載已簽署的租約/);
  await sign(owner, sent);
  for (const [state, shown] of [["partly signed", /你已簽署，等待陳承租簽署/], ["all signed", /已簽約・/]] as const) {
    if (state === "all signed") await sign(tenant.session, sent);
    for (const [off, on] of [[() => flag("esign", false), () => flag("esign", true)],
      [async () => { process.env.ESIGN_ENABLED = "false"; }, async () => { process.env.ESIGN_ENABLED = "true"; }]] as const) {
      await off();
      try { await nothing(owner, at.unit, `off, ${state}`); await paperShows(); } finally { await on(); }
      assert.match(line(await open(owner, "/o"), at.unit), shown, `on again, ${state}`);
      assert.match(await open(owner, `/o/units/${at.unit}`), shown, `on again, ${state}`);
    }
  }
  await flag("paper_contract_v3", false);
  try { await nothing(onPaper.owner.session, onPaper.unit, "paper off"); assert.equal((await next(owner, at.unit))?.state, "signed"); }
  finally { await flag("paper_contract_v3", true); }
  await paperShows();
});

test("OWN-39-AC1/AC5: a property with two owners: each one's own signature decides", async () => {
  const at = await place(), second = await person("owner", "王屋主"), tenant = await person("tenant", "陳承租");
  await owns(at.property, second.contact);
  const id = await lease(at, await day(30), [tenant.contact]), sent = await send(id), first = at.owner.session;
  await sign(first, sent);
  assert.match(line(await open(first, "/o"), at.unit), /你已簽署，等待其他簽署人簽署/);
  assert.doesNotMatch(await open(first, "/o"), /王屋主/, "another owner is never named");
  assert.equal(await next(second.session, at.unit), undefined);
  const asked = await open(second.session, "/o");
  assert.match(asked, /\/o\/leases\/[^"]+\/esign/); assert.match(line(asked, at.unit), /待出租/);
  assert.doesNotMatch(await open(second.session, `/o/leases/${id}/esign`), /等待簽署/);
  await sign(second.session, sent);
  for (const s of [first, second.session]) assert.match(line(await open(s, "/o"), at.unit), /你已簽署，等待陳承租簽署/);
  await sign(tenant.session, sent);
  for (const s of [first, second.session]) assert.match(await open(s, `/o/units/${at.unit}`), /已簽約・.*下載已簽署的租約/);
});

test("OWN-39-AC1: more than one tenant, and names the company hides, read 「租客」", async () => {
  const at = await place(), one = await person("tenant", "陳承租"), two = await person("tenant", "吳承租"), owner = at.owner.session;
  const id = await lease(at, await day(30), [one.contact, two.contact]), sent = await send(id);
  await sign(owner, sent);
  assert.match(line(await open(owner, "/o"), at.unit), /你已簽署，等待租客簽署/);
  await sign(one.session, sent);
  assert.match(line(await open(owner, "/o"), at.unit), /你已簽署，等待吳承租簽署/);
  const NAMES = /陳承租|吳承租/;
  await setting("show_tenant_name", false);
  try {
    for (const address of ["/o", `/o/units/${at.unit}`, `/o/leases/${id}/esign`]) assert.doesNotMatch(await open(owner, address), NAMES, address);
    const row = line(await open(owner, "/o"), at.unit);
    assert.match(row, /租客・NT\$18,500/); assert.match(row, /你已簽署，等待租客簽署/);
    assert.doesNotMatch(JSON.stringify(await next(owner, at.unit)), NAMES);
    await sign(two.session, sent);
    for (const address of ["/o", `/o/units/${at.unit}`, `/o/leases/${id}/esign`]) assert.doesNotMatch(await open(owner, address), NAMES, address);
    assert.match(line(await open(owner, "/o"), at.unit), /租客・NT\$18,500.*已簽約・/);
    assert.doesNotMatch(JSON.stringify(await next(owner, at.unit)), NAMES);
  } finally { await setting("show_tenant_name", true); }
});

test("OWN-39-AC5: a voided, declined, expired or cancelled signing returns the row to what it was", async () => {
  // A sent deadline is a date and doesn't change, so a short one goes in where instants are stored.
  let deadline = 0;
  const sendUntil = async (leaseId: string, owner: Person, tenant: Person): Promise<Sent> => {
    const sent = { leaseId, caseId: randomUUID(), versionId: randomUUID() }, repo = new EsignRepo({ check: async () => true }), pdf = await PDFDocument.create();
    pdf.addPage(); deadline = Date.now() + 8000;
    const signBy = new Date(deadline).toISOString(), signer = (p: Person, role: "owner" | "tenant") =>
      ({ id: p.session.userId, role, email: p.email, identityMethods: ["email" as const], documentCheckRequired: false, contactId: p.contact });
    await repo.createCase3(admin, { ...sent, newCase: true, previousVersionId: null, body: "Expiry fixture", pdfBytes: new Uint8Array(await pdf.save()),
      signingPair: "owner_tenant", signBy, pending: [], signers: [signer(tenant, "tenant"), signer(owner, "owner")] });
    await repo.apply(admin, sent.caseId, { type: "send", versionId: sent.versionId, at: new Date().toISOString(), termsVersion: "esign-explicit-v1", presumedConsentDeadline: signBy });
    return sent;
  };
  const signedByOwner = async (how: (id: string, owner: Person, tenant: Person) => Promise<Sent> = id => send(id)) => {
    const at = await place(), tenant = await person("tenant", "陳承租"), id = await lease(at, await day(30), [tenant.contact]), sent = await how(id, at.owner, tenant);
    await sign(at.owner.session, sent);
    assert.equal((await next(at.owner.session, at.unit))?.state, "waiting");
    return { ...at, id, sent, tenant: tenant.session, owner: at.owner.session };
  };
  const empty = async (f: Awaited<ReturnType<typeof signedByOwner>>, why: string) => {
    assert.equal(await next(f.owner, f.unit), undefined, why);
    const row = line(await open(f.owner, "/o"), f.unit);
    assert.match(row, /待出租/, why); assert.doesNotMatch(row, /已簽約|你已簽署|href=/, why);
    assert.equal(await open(f.owner, `/o/units/${f.unit}`), "404", why);
    assert.doesNotMatch(await open(f.owner, `/o/leases/${f.id}/esign`), /等待簽署<|已簽約/, why);
  };
  const voided = await signedByOwner();
  await v3.step(admin, { type: "void", ...voided.sent, reason: "Fixture" });
  await empty(voided, "voided");
  const again = await send(voided.id);
  await empty(voided, "sent again, this owner hasn't signed the new one");
  await sign(voided.owner, again);
  assert.equal((await next(voided.owner, voided.unit))?.state, "waiting");

  const declined = await signedByOwner();
  await v3.step(declined.tenant, { type: "object", ...declined.sent });
  await empty(declined, "declined");

  const expired = await signedByOwner(sendUntil);
  await new Promise(resolve => setTimeout(resolve, Math.max(0, deadline - Date.now()) + 300));
  await empty(expired, "expired");

  const cancelled = await signedByOwner();
  await query("UPDATE leases SET status='cancelled' WHERE id=$1", [cancelled.id]);
  await empty(cancelled, "cancelled while waiting");
  const complete = await signedByOwner();
  await sign(complete.tenant, complete.sent);
  assert.equal((await next(complete.owner, complete.unit))?.state, "signed");
  for (const status of ["cancelled", "terminated"]) {
    await query("UPDATE leases SET status=$2 WHERE id=$1", [complete.id, status]);
    assert.equal(await next(complete.owner, complete.unit), undefined, status);
    assert.doesNotMatch(await open(complete.owner, "/o"), /已簽約/, status);
    assert.equal(await open(complete.owner, `/o/units/${complete.unit}`), "404", status);
  }
});

test("OWN-39-AC1: the company signs instead of the owner: nothing until everybody has signed", async () => {
  const at = await place(), tenant = await person("tenant", "陳承租"), owner = at.owner.session, id = await lease(at, await day(30), [tenant.contact]);
  const sent = await send(id, "company_tenant");
  for (const signer of [null, tenant.session]) {
    if (signer) await sign(signer, sent);
    assert.equal(await next(owner, at.unit), undefined);
    assert.match(line(await open(owner, "/o"), at.unit), /待出租/);
    assert.equal(await open(owner, `/o/units/${at.unit}`), "404");
  }
  await sign(admin, sent);
  assert.match(line(await open(owner, "/o"), at.unit), /已簽約・/);
  assert.equal((await download(owner, href(await open(owner, `/o/units/${at.unit}`), /href="([^"]+)"[^>]*>下載已簽署的租約/))).status, 200);
});

test("OWN-39-AC1/AC2: a recorded paper copy counts as signed until it is voided, on an imported lease too", async () => {
  for (const [status, esign] of [["pending_signature", "not_sent"], ["active", "imported"]] as const) {
    const at = await place(), tenant = await person("tenant", "陳承租"), owner = at.owner.session, id = await lease(at, await day(30), [tenant.contact], { status, esign });
    assert.equal(await next(owner, at.unit), undefined, esign);
    const staged = await paper.stagePaperFile3(admin, { requestId: randomUUID(), leaseId: id, fileName: "signed.pdf", bytes: Buffer.from("%PDF-1.4 synthetic") });
    assert.ok(staged.ok, JSON.stringify(staged));
    const saved = await paper.recordPaperContract3(admin, { requestId: randomUUID(), leaseId: id, signedOn: await day(-1), stagedIds: [staged.stagedId] });
    assert.ok(saved.ok, JSON.stringify(saved));
    assert.equal((await next(owner, at.unit))?.state, "signed", esign);
    const link = href(await open(owner, `/o/units/${at.unit}`), /href="([^"]+)"[^>]*>下載已簽署的租約/), stranger = await place();
    assert.equal((await download(owner, link)).bytes.toString(), "%PDF-1.4 synthetic");
    assert.equal((await download(stranger.owner.session, link)).status, 404);
    const voided = await paper.voidPaperContract3(admin, { requestId: randomUUID(), leaseId: id, contractId: saved.contractId, reason: "Fixture" });
    assert.ok(voided.ok, JSON.stringify(voided));
    assert.equal(await next(owner, at.unit), undefined, `${esign}: voided`);
    assert.doesNotMatch(line(await open(owner, "/o"), at.unit), /已簽約/);
  }
});

test("OWN-39-AC2/AC4: the running lease comes first with 「下一份租約」 below; a signed next lease isn't an empty space in 總覽", async () => {
  const at = await place(), now = await person("tenant", "現租客"), tenant = await person("tenant", "陳承租"), owner = at.owner.session;
  const running = await lease(at, await day(-100), [now.contact], { status: "active", esign: "imported", end: await day(20) });
  const sent = await send(await lease(at, await day(30), [tenant.contact]));
  const plain = line(await open(owner, "/o"), at.unit);
  await sign(owner, sent);
  assert.equal(line(await open(owner, "/o"), at.unit), plain, "the row keeps the running lease's payment status");
  assert.match(await open(owner, `/o/units/${at.unit}`), /現租客.*下一份租約<\/h3>.*你已簽署，等待陳承租簽署/);
  await sign(tenant.session, sent);
  assert.equal(line(await open(owner, "/o"), at.unit), plain);
  assert.match(await open(owner, `/o/units/${at.unit}`), /現租客.*下一份租約<\/h3>.*已簽約・.*陳承租.*下載已簽署的租約/);

  await flag("owner_home_v1", true);
  await query(`UPDATE platform_settings SET value=jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text)) WHERE key='owner_home_v1'`, [ORG_ID]);
  try {
    const other = (await query<{ id: string }>("INSERT INTO units(org_id,property_id,label,rental_mode) VALUES($1,$2,'2F','whole_unit') RETURNING id::text", [ORG_ID, at.property])).rows[0].id;
    await query("UPDATE leases SET status='terminated', end_date=$2 WHERE id=$1", [running, await day(-3)]);
    const overview = await open(owner, "/o/overview");
    assert.match(line(overview, at.unit), /已簽約・/);
    const vacant = /owner-overview-rows">([\s\S]*?)<\/ul>/.exec(overview)?.[1] ?? "";
    assert.match(vacant, /2F/); assert.match(vacant, /待出租/); assert.doesNotMatch(vacant, /1F|已簽約/);
    const sent = mock.method(Client.prototype, "query");
    const home = await open(owner, "/o");
    const reads = sent.mock.calls.filter(call => String((call.arguments as unknown[])[0]).includes("app.b092_owner_units(")).length;
    sent.mock.restore();
    assert.equal(reads, 1, "首頁 and its summary row share one read of 我的物件");
    assert.match(home, new RegExp(at.unit)); assert.doesNotMatch(home, new RegExp(other), "首頁 lists only the spaces with a next lease");
  } finally { await flag("owner_home_v1", false); }
});
