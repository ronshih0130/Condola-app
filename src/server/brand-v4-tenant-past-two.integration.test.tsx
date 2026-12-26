import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import test, { mock } from "node:test";
import nextHeaders from "next/headers";
import { PDFDocument } from "pdf-lib";
import React from "react";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { prerenderToNodeStream } from "react-dom/static";
import { GET as signedOnline } from "../app/api/esign/[caseId]/[versionId]/route";
import { GET as signedOnPaper } from "../app/api/paper-contract/[leaseId]/[fileId]/route";
import TenantHistoryPage from "../app/t/history/[leaseId]/page";
import TenantHistoryListPage from "../app/t/history/page";
import TenantMessagesPage from "../app/t/messages/page";
import TenantHomePage from "../app/t/page";
import { buildStoredConsent } from "./consent";
import { withClient } from "./db";
import { EsignFlow } from "./esign/flow";
import { testMailCatalog } from "./esign/mail-v3-fixture";
import { EsignFlowV3 } from "./esign/v3";
import { ORG_ID } from "./ids";
import { ensureThread } from "./move-in-invoice";
import { recordPaperContract3, stagePaperFile3 } from "./paper-contract-v3";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";

// Brand 4.0, a lease that has ended (hub wave6 DECISIONS 6, 7, 8; CoS and Dev, 2026-12-26): what this person signed, the old conversation to
// read, and the day of moving out. The real pages and download addresses on a cloned disposable database. Synthetic data only, no mail leaves.
disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const ENV: Record<string, string> = { ESIGN_ENABLED: "true", ESIGN_V3_MAIL_ENABLED: "true", PAPER_CONTRACT_V3_ENABLED: "true" }, before: Record<string, string | undefined> = {};
const sql = (q: string, values: unknown[] = []) => withClient(client => client.query(q, values));
const id = async (q: string, values: unknown[] = []) => (await sql(q, values)).rows[0].id as string;
const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const jar = new Map<string, string>(), mails: string[] = [];
const flow = new EsignFlowV3({ enabled: () => true, secret: randomUUID(), catalog: { code: testMailCatalog.code, signing: null },
  font: () => readFile(new URL("../../public/fonts/DroidSansFallback-subset.ttf", import.meta.url)),
  mail: async message => { mails.push(/TEST (\d{6})/.exec(message.text ?? "")![1]); return { ok: true, provider: "cloudflare", messageId: randomUUID() }; } });
const reader = new EsignFlow({ enabled: () => true });
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined, company: Person, member: string;
const runtime = globalThis as typeof globalThis & { React?: typeof React }, previousReact = runtime.React, brandEnv = process.env.BRAND_V2;

test.before(async () => {
  clone = await cloneTestDatabase();
  for (const [key, value] of Object.entries(ENV)) { before[key] = process.env[key]; process.env[key] = value; }
  delete process.env.BRAND_V2; runtime.React = React;
  mock.method(nextHeaders, "cookies", async () => ({ get: (key: string) => jar.has(key) ? { value: jar.get(key)! } : undefined,
    set: () => {}, delete: () => {}, has: (key: string) => jar.has(key), getAll: () => [] }) as never);
  mock.method(nextHeaders, "headers", async () => new Headers({ "x-pathname": "/t/history" }) as never);
  await sql(`UPDATE organizations SET feature_flags=feature_flags||'{"brand_v2":true,"brand_v3":true,"esign":true,"paper_contract_v3":true,"id_sign_gate_v2":true}'::jsonb,
    settings=coalesce(settings,'{}'::jsonb)||'{"collect_id":false,"require_id_before_sign":false}'::jsonb,contact_phone='02-0000-1234',contact_email='company@example.invalid' WHERE id=$1`, [ORG_ID]);
  await sql("UPDATE platform_settings SET value=jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text)) WHERE key='id_sign_gate_v2'", [ORG_ID]);
  company = await person("合成經辦人", "staff");
  member = await id("INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,'admin','active') RETURNING id::text", [ORG_ID, company.s.userId]);
});
test.after(async () => {
  mock.restoreAll(); runtime.React = previousReact;
  for (const [key, value] of Object.entries(before)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  if (brandEnv === undefined) delete process.env.BRAND_V2; else process.env.BRAND_V2 = brandEnv;
  await clone?.cleanup();
});
const look = (v4: boolean) => sql("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object('brand_v4',$2::boolean) WHERE id=$1", [ORG_ID, v4]);

type Person = { s: Session; token: string; contact: string; name: string };
async function person(name: string, kind: "tenant" | "staff" = "tenant"): Promise<Person> {
  const user = randomUUID(), token = randomUUID(), sessionId = randomUUID(), email = `${user}@example.invalid`, consent = buildStoredConsent(kind === "staff" ? "signup" : "portal");
  await sql(`INSERT INTO auth.users(id,email,raw_user_meta_data,email_confirmed_at,last_sign_in_at,role,aud) VALUES($1,$2,'{}',now(),now(),'authenticated','authenticated')`, [user, email]);
  await sql("INSERT INTO profiles(id,display_name) VALUES($1,$2) ON CONFLICT(id) DO UPDATE SET display_name=EXCLUDED.display_name", [user, name]);
  await sql("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')", [sessionId, user, sha(token)]);
  await sql("INSERT INTO consents(user_id,accepted_at,terms_version,privacy_version,source) VALUES($1,$2,$3,$4,$5)", [user, consent.accepted_at, consent.terms_version, consent.privacy_version, consent.source]);
  const contact = kind === "staff" ? "" : await id("INSERT INTO contacts(org_id,user_id,email,is_tenant,display_name) VALUES($1,$2,$3,true,$4) RETURNING id::text", [ORG_ID, user, email, name]);
  return { token, contact, name, s: { userId: user, sessionId, email, name, kind, role: kind === "staff" ? "admin" : null, orgId: ORG_ID, liveOrgId: ORG_ID, environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null, consent } };
}
type Room = { property: string; unit: string; room: string };
async function room(): Promise<Room> {
  const property = await id("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,'合成物件信義','TW','TWD','Asia/Taipei') RETURNING id::text", [ORG_ID]);
  const unit = await id("INSERT INTO units(org_id,property_id,label,rental_mode) VALUES($1,$2,'5F','by_room') RETURNING id::text", [ORG_ID, property]);
  return { property, unit, room: await id("INSERT INTO rooms(org_id,unit_id,label) VALUES($1,$2,'A') RETURNING id::text", [ORG_ID, unit]) };
}
type Role = "primary" | "co_tenant" | "occupant" | "guarantor";
/** From `from` to `to` days from today, both the company's own day. */
async function lease(at: Room, people: [Person, Role][], status: string, from: number, to: number) {
  const made = await id(`INSERT INTO leases(org_id,property_id,unit_id,target_room_id,status,start_date,end_date,currency,rent_amount_minor,deposit_amount_minor)
    VALUES($1,$2,$3,$4,$5::lease_status,current_date+$6::int,current_date+$7::int,'TWD',0,0) RETURNING id::text`, [ORG_ID, at.property, at.unit, at.room, status, from, to]);
  for (const [who, role] of people) await sql("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,$4::lease_party_role)", [ORG_ID, made, who.contact, role]);
  return made;
}
/** The company recorded that they moved out yesterday, long before the contract's last day. */
const end = (leaseId: string) => sql("UPDATE leases SET status='ended',moved_out_on=(now() AT TIME ZONE 'Asia/Taipei')::date-1 WHERE id=$1", [leaseId]);
const takeOff = (leaseId: string, who: Person) => sql("DELETE FROM lease_parties WHERE lease_id=$1 AND contact_id=$2", [leaseId, who.contact]);
const archive = (who: Person) => sql("UPDATE contacts SET archived_at=now() WHERE id=$1", [who.contact]);

const as = (who: Person) => { jar.clear(); jar.set("condola_session", who.token); jar.set("condola_org", ORG_ID); jar.set("condola_portal_role", "tenant"); };
/** Where a page sent the browser, or the page's markup. */
async function outcome(work: () => Promise<unknown>): Promise<string> {
  try {
    const node = await work(), router = { back() {}, forward() {}, refresh() {}, push() {}, replace() {}, prefetch() {} } as never;
    const { prelude } = await prerenderToNodeStream(<AppRouterContext.Provider value={router}>{node as React.ReactNode}</AppRouterContext.Provider>);
    let out = ""; for await (const chunk of prelude) out += chunk.toString(); return out;
  } catch (error) {
    const digest = String((error as { digest?: string }).digest), redirect = /^NEXT_REDIRECT;[a-z]+;([^;]+);\d+;$/.exec(digest);
    if (redirect) return `redirect ${redirect[1]}`;
    if (digest === "NEXT_HTTP_ERROR_FALLBACK;404") return "404";
    throw error;
  }
}
const past = (leaseId: string) => outcome(() => TenantHistoryPage({ params: Promise.resolve({ leaseId }), searchParams: Promise.resolve({}) }));
const list = () => outcome(() => TenantHistoryListPage({ searchParams: Promise.resolve({}) }));
const talk = () => outcome(() => TenantMessagesPage({ searchParams: Promise.resolve({}) }));
const home = () => outcome(() => TenantHomePage({}));
/** A download by its address, as the browser asks for it. `to`: somebody without any tenant record left is sent away before the file is looked up. */
async function download(work: () => Promise<Response>): Promise<{ status: number; pdf: boolean; to?: string }> {
  try { const answer = await work(), body = Buffer.from(await answer.arrayBuffer()); return { status: answer.status, pdf: body.includes("%PDF") }; }
  catch (error) {
    const digest = String((error as { digest?: string }).digest), redirect = /^NEXT_REDIRECT;[a-z]+;([^;]+);(\d+);$/.exec(digest);
    if (redirect) return { status: Number(redirect[2]), pdf: false, to: redirect[1] };
    if (digest === "NEXT_HTTP_ERROR_FALLBACK;404") return { status: 404, pdf: false }; throw error;
  }
}
/** An archived contact has no tenant page left and is sent to the sign-in; for the others the file isn't there. */
const refused = (answer: { status: number; pdf: boolean; to?: string }, why: string) =>
  assert.deepEqual(answer, why === "archived contact" ? { status: 307, pdf: false, to: "/login" } : { status: 404, pdf: false }, why);
type Signed = { caseId: string; versionId: string };
const onlineFile = (x: Signed) => download(() => signedOnline(new Request(`http://127.0.0.1/api/esign/${x.caseId}/${x.versionId}?final=1`), { params: Promise.resolve(x) }));
const paperFile = (leaseId: string, fileId: string) => download(() => signedOnPaper(new Request(`http://127.0.0.1/api/paper-contract/${leaseId}/${fileId}`), { params: Promise.resolve({ leaseId, fileId }) }));

async function sendContract(leaseId: string): Promise<Signed> {
  const document = await PDFDocument.create(); document.addPage();
  const { caseId, versionId } = await flow.send(company.s, { leaseId, pair: "company_tenant", pdf: new Uint8Array(await document.save()), foreign: [] });
  return { caseId, versionId };
}
/** Everybody goes through the real four steps, the company last. */
async function signContract(leaseId: string, tenants: Person[]): Promise<Signed> {
  const x = await sendContract(leaseId), digest = (await sql("SELECT content_digest AS d FROM esign_versions WHERE id=$1", [x.versionId])).rows[0].d as string;
  for (const { s } of [...tenants, company]) {
    await flow.step(s, { ...x, type: "consent" }); await flow.step(s, { ...x, type: "email" }); await flow.step(s, { ...x, type: "confirm", response: mails.at(-1)! });
    await reader.pdf(s, x.caseId, x.versionId, false, 1); await flow.step(s, { ...x, type: "review" });
    await flow.step(s, { ...x, type: "sign", digest, ip: "127.0.0.1", userAgent: "fixture", strokes: [[{ x: 0, y: 0 }, { x: 10, y: 10 }, { x: 20, y: 5 }]] });
  }
  assert.equal((await sql("SELECT status::text AS s FROM esign_versions WHERE id=$1", [x.versionId])).rows[0].s, "fully_signed");
  return x;
}
/** Two who signed and still have it, and the six who must get nothing. */
async function eight() {
  const [first, second, left, archived, occupant, guarantor, next, stranger] = await Promise.all(["甲一", "乙二", "丙三", "丁四", "戊五", "己六", "庚七", "辛八"].map(name => person(`合成租客${name}`)));
  return { signers: [first, second], left, archived, occupant, guarantor, next, stranger, nobody: { "taken off the lease": left, "archived contact": archived, "lived there": occupant, guarantor, "next tenant": next, stranger } };
}
const party = (p: Awaited<ReturnType<typeof eight>>): [Person, Role][] => [[p.signers[0], "primary"], [p.signers[1], "co_tenant"], [p.left, "co_tenant"], [p.archived, "co_tenant"], [p.occupant, "occupant"], [p.guarantor, "guarantor"]];

test("signed online: after the end each signer still has the version they signed; six others get neither the link nor the file", async () => {
  await look(true);
  const p = await eight(), at = await room(), old = await lease(at, party(p), "pending_signature", 0, 300), x = await signContract(old, [...p.signers, p.left, p.archived]);
  // Everybody who signed had the file while the lease ran, so the two who lose it know its address.
  for (const who of [...p.signers, p.left, p.archived]) { as(who); assert.deepEqual([(await onlineFile(x)).status, (await onlineFile(x)).pdf], [200, true], who.name); }
  await end(old); await takeOff(old, p.left); await archive(p.archived);
  // Renewed: a contract of its own, for the days after the first one.
  const renewed = await lease(at, [[p.signers[0], "primary"], [p.signers[1], "co_tenant"]], "pending_signature", 301, 600), y = await signContract(renewed, p.signers);
  await lease(at, [[p.next, "primary"]], "active", 601, 900);
  const link = `/api/esign/${x.caseId}/${x.versionId}?final=1`;
  for (const who of p.signers) {
    as(who); const page = await past(old);
    assert.ok(page.includes(link), who.name); assert.ok(!page.includes(y.caseId) && !page.includes(y.versionId), "the renewed lease's contract isn't on this page");
    assert.match(page, /data-testid="past-moved-out"/); assert.match(await list(), /\u00a0搬離</);
    const file = await onlineFile(x); assert.deepEqual([file.status, file.pdf], [200, true]);
  }
  for (const [why, who] of Object.entries(p.nobody)) {
    as(who); const page = await past(old);
    assert.ok(!page.includes("/api/esign/") && !page.includes(x.caseId) && !page.includes("下載已簽署的租約"), why);
    refused(await onlineFile(x), why);
  }
  // 3.0's page stays as it is: this gap is closed in 4.0 only.
  await look(false); as(p.signers[0]); assert.ok(!(await past(old)).includes("/api/esign/"));
});

test("a signing that the company stopped leaves no link after the end, and no error", async () => {
  await look(true);
  const who = await person("合成租客壬九"), old = await lease(await room(), [[who, "primary"]], "pending_signature", 0, 300), x = await sendContract(old);
  await flow.step(company.s, { ...x, type: "void", reason: "改約" });
  await end(old); as(who); const page = await past(old);
  assert.ok(!page.includes("/api/esign/")); assert.doesNotMatch(page, /data-testid="past-signed"|role="alert"/); assert.equal((await onlineFile(x)).status, 404);
});

test("signed on paper: the same two people have the files after the end, the same six have nothing", async () => {
  await look(true);
  const p = await eight(), at = await room(), old = await lease(at, party(p), "active", 0, 300);
  const staged = await stagePaperFile3(company.s, { requestId: randomUUID(), leaseId: old, fileName: "合成租約.pdf", bytes: new Uint8Array(Buffer.from("%PDF-1.4\nsynthetic\n%%EOF\n")) });
  assert.ok(staged.ok, JSON.stringify(staged));
  const day = (await sql("SELECT (now() AT TIME ZONE 'Asia/Taipei')::date::text AS d")).rows[0].d as string;
  const recorded = await recordPaperContract3(company.s, { requestId: randomUUID(), leaseId: old, signedOn: day, stagedIds: [staged.ok ? staged.stagedId : ""] });
  assert.ok(recorded.ok, JSON.stringify(recorded));
  const file = await id("SELECT f.id::text FROM app.lease_paper_contract_files f JOIN app.lease_paper_contracts c ON c.id=f.contract_id WHERE c.lease_id=$1", [old]);
  for (const who of [p.left, p.archived]) { as(who); assert.equal((await paperFile(old, file)).pdf, true, `${who.name} had it while the lease ran`); }
  await end(old); await takeOff(old, p.left); await archive(p.archived); await lease(at, [[p.next, "primary"]], "active", 301, 600);
  for (const who of p.signers) { as(who); assert.ok((await past(old)).includes(`/api/paper-contract/${old}/${file}`), who.name); assert.equal((await paperFile(old, file)).pdf, true); }
  for (const [why, who] of Object.entries(p.nobody)) {
    as(who); const page = await past(old); assert.ok(!page.includes("/api/paper-contract/") && !page.includes(file) && !page.includes("合成租約.pdf"), why);
    refused(await paperFile(old, file), why);
  }
});

test("the old conversation: to read only, also what the company wrote the day after the end; nothing after the day for somebody taken off, nothing for the next tenant", async () => {
  await look(true);
  const first = await person("合成租客子甲"), second = await person("合成租客丑乙"), left = await person("合成租客寅丙"), next = await person("合成租客卯丁"), at = await room();
  const start = async (leaseId: string) => withClient(client => ensureThread(client, leaseId));
  const says = (thread: string, body: string, who: Person | null) => sql(`INSERT INTO messages(org_id,thread_id,sender_user_id,sender_contact_id,sender_member_id,body) VALUES($1,$2,$3,$4,$5,$6)`,
    [ORG_ID, thread, (who ?? company).s.userId, who?.contact ?? null, who ? null : member, body]);
  const old = await lease(at, [[first, "primary"], [second, "co_tenant"], [left, "co_tenant"]], "active", -300, 65), thread = await start(old);
  const EARLY = "合成訊息：燈不亮", REPLY = "合成訊息：會派人", LATE = "合成訊息：離開後才寫的", AFTER = "合成訊息：結束次日寫的", THEIRS = "合成訊息：下一位租客寫的";
  await says(thread, EARLY, first); await says(thread, REPLY, null);
  as(left); const then = await talk(); assert.ok(then.includes(EARLY) && then.includes(REPLY), "read along while on the lease");
  await takeOff(old, left); await says(thread, LATE, second);
  // `end` records yesterday as the last day, so this one is written the day after.
  await end(old); await says(thread, AFTER, null);
  const now = await lease(at, [[next, "primary"]], "active", 66, 400), other = await start(now); await says(other, THEIRS, next);

  for (const [who, mate] of [[first, second], [second, first]]) {
    as(who); const page = await talk();
    for (const text of [EARLY, REPLY, LATE, AFTER]) assert.ok(page.includes(text), `${who.name}: ${text}`);
    assert.ok(!page.includes(THEIRS) && !page.includes(next.name) && !page.includes(other) && !page.includes(mate.name), "nothing of the next tenant, and a roommate's name is masked");
    assert.doesNotMatch(page, /<textarea|<form|name="threadId"/); assert.ok(!page.includes(thread), "the conversation's own address isn't given out");
    assert.match(page, /此租約已結束，無法在此傳送訊息。/); assert.match(page, /href="tel:0200001234"/); assert.match(page, /href="mailto:company@example\.invalid"/);
  }
  as(left); for (const [where, page] of Object.entries({ messages: await talk(), home: await home(), list: await list(), lease: await past(old) }))
    for (const text of [EARLY, REPLY, LATE, AFTER, THEIRS]) assert.ok(!page.includes(text), `taken off, ${where}: ${text}`);
  as(next); const theirs = await talk(); assert.ok(theirs.includes(THEIRS)); assert.match(theirs, /<textarea/);
  for (const text of [EARLY, REPLY, LATE, AFTER, first.name, second.name, left.name, old, thread]) assert.ok(!theirs.includes(text), `next tenant: ${text}`);
  // Without 4.0 the page is today's: an ended lease has no conversation there.
  await look(false); as(first); const three = await talk(); for (const text of [EARLY, REPLY, LATE, AFTER]) assert.ok(!three.includes(text));
});
