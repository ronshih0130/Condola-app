import assert from "node:assert/strict";
import { provedJoin } from "./join-code-test-helper";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { PDFDocument } from "pdf-lib";
import { Client } from "pg";
import { issue, meta, password, setup, staff, web, type Fixture } from "./b005-s2b-test-fixture";
import { acceptInvite, describeInviteForPage } from "./auth";
import { tenantHomeRead } from "./b090-tenant-home-reader";
import { tenantPayView } from "./b090-tenant-pay";
import { tenantPayRead } from "./b090-tenant-pay-reader";
import { tenantLeaseView, tenantRepairView } from "./b090-tenant-lease-repair";
import { buildStoredConsent } from "./consent";
import { answerRenewal, readTenantIntent } from "./b089-tenant-intent";
import { tenantRecordedAnswer } from "./b088-visit";
import { conversationMessages } from "./conversations";
import { addCoTenant, coTenantOptions, removeCoTenant, type AddCoTenant } from "./cotenants";
import { query, svc, tx, withClient } from "./db";
import { confirmPayment, createTicket, postMessage, recordPayment } from "./domain";
import { testMailCatalog } from "./esign/mail-v3-fixture";
import { EsignFlow } from "./esign/flow";
import { EsignFlowV3 } from "./esign/v3";
import { ORG_ID, ORG2_ID } from "./ids";
import { commitImportBatch } from "./import-batch";
import { useEmailBinding as setMailBinding } from "./mail";
import { readMgt180Lease } from "./mgt180-lease-page";
import { centerSessionOpen, centerSessionPage } from "./notification-center";
import { requireOrgScope } from "./org-guard";
import { paperContractFile3, recordPaperContract3, stagePaperFile3 } from "./paper-contract-v3";
import { runRentReminderMail } from "./rent-reminder-mail";
import { MAIL_DAILY_KEY } from "./mail-limit";
import { leaseTenants } from "./staff-visit-answer";
import { tenantHomeLeases } from "./tenant-account";
import { tenantPaymentHistory } from "./tenant-payment-history";
import { tenantOwnLease } from "./tenant-own-lease";
import { insertTestAuthSession } from "./test-auth-session";
import { cloneTestDatabase } from "./test-database-clone";
import type { Session } from "./types";

// MGT-204-AC3 to AC6, AC10, AC11: a co-tenant on a lease that already exists. Synthetic data in a private clone, real readers.
let clone: Awaited<ReturnType<typeof cloneTestDatabase>>, cleanup: Awaited<ReturnType<typeof setup>>;
let manager: Session, pdf: Uint8Array;
const prior = { paper: process.env.PAPER_CONTRACT_V3_ENABLED, esign: process.env.ESIGN_ENABLED, mail: process.env.ESIGN_V3_MAIL_ENABLED };
let code = "";
const flow = new EsignFlowV3({ font: () => readFile("public/fonts/DroidSansFallback-subset.ttf"), enabled: () => true, secret: randomUUID(),
  catalog: { code: testMailCatalog.code, signing: null }, mail: async message => { code = /TEST (\d{6})/.exec(message.text ?? "")?.[1] ?? code; return { ok: true, provider: "cloudflare", messageId: randomUUID() }; } });
const one = async (sql: string, args: unknown[] = []) => (await query(sql, args)).rows[0];
const id = async (sql: string, args: unknown[] = []) => (await one(sql, args)).id as string;
const flag = (on: boolean) => query("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object('cotenant_portal_invite',$2::boolean) WHERE id=$1", [ORG_ID, on]);

async function login(role: Session["role"] = null, orgId = ORG_ID): Promise<Session> {
  const userId = randomUUID(), email = `${userId}@example.com`;
  await query(`INSERT INTO auth.users(id,email,raw_user_meta_data,email_confirmed_at,last_sign_in_at,role,aud) VALUES($1,$2,'{}',now(),now(),'authenticated','authenticated')`, [userId, email]);
  await query("INSERT INTO profiles(id,display_name) VALUES($1,'Fixture') ON CONFLICT(id) DO NOTHING", [userId]);
  const consent = buildStoredConsent("reconsent");
  await query("INSERT INTO consents(user_id,accepted_at,terms_version,privacy_version,source) VALUES($1,$2,$3,$4,$5)", [userId, consent.accepted_at, consent.terms_version, consent.privacy_version, consent.source]);
  if (role) await query("INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,$3,'active')", [orgId, userId, role]);
  return { ...staff, userId, email, kind: role ? "staff" : "tenant", role, orgId, liveOrgId: orgId, consent, sessionId: await withClient(c => insertTestAuthSession(c, userId)) };
}
/** The account somebody made with their invitation link. */
async function portalPerson(contactId: string, leaseId: string): Promise<Session> {
  const { user, email } = await one('SELECT c.user_id::text AS "user", u.email FROM contacts c JOIN auth.users u ON u.id=c.user_id WHERE c.id=$1', [contactId]);
  return { ...staff, userId: user, email, kind: "tenant", role: null, leaseId, sessionId: await withClient(c => insertTestAuthSession(c, user)) };
}
type Person = { contact: string; name: string; phone: string; email: string; s: Session | null };
let seq = 0;
async function contact(joined: boolean, orgId = ORG_ID): Promise<Person> {
  const n = ++seq, s = joined ? await login(null, orgId) : null, name = `Private person ${n}`, phone = `+8869${String(10000000 + n)}`, email = s?.email ?? `private-${n}-${randomUUID()}@example.com`;
  return { s, name, phone, email, contact: await id("INSERT INTO contacts(org_id,user_id,is_tenant,display_name,phone_e164,email) VALUES($1,$2,true,$3,$4,$5) RETURNING id::text", [orgId, s?.userId ?? null, name, phone, email]) };
}
type Made = { id: string; property: string; main: Person };
async function lease(over: { status?: string; esign?: string; joined?: boolean } = {}): Promise<Made> {
  const property = await id("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,'Fixture','TW','TWD','Asia/Taipei') RETURNING id::text", [ORG_ID]);
  const unit = await id("INSERT INTO units(org_id,property_id,label) VALUES($1,$2,'A') RETURNING id::text", [ORG_ID, property]);
  const made = await id(`INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,end_date,currency,rent_amount_minor,deposit_amount_minor,deposit_months,due_day)
    VALUES($1,$2,$3,$3,$4,$5,current_date-30,current_date+335,'TWD',1200000,2400000,2,5) RETURNING id::text`, [ORG_ID, property, unit, over.status ?? "active", over.esign ?? "imported"]);
  const main = await contact(over.joined ?? true);
  await query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [ORG_ID, made, main.contact]);
  if (main.s) main.s.leaseId = made;
  return { id: made, property, main };
}
const fresh = () => { const n = ++seq; return { name: `Added person ${n}`, phone: `+8869${String(20000000 + n)}`, email: `added-${n}-${randomUUID()}@example.com` }; };
const input = (l: Made | string, who: { contactId: string; confirmedJoined?: boolean } | ReturnType<typeof fresh>): AddCoTenant =>
  ({ leaseId: typeof l === "string" ? l : l.id, idempotencyKey: randomUUID(), ...who });
async function add(l: Made | string, who: Parameters<typeof input>[1], by = staff) {
  const saved = await addCoTenant(by, input(l, who));
  assert.equal(saved.state, "saved", JSON.stringify(saved));
  return saved.state === "saved" ? saved.contactId : assert.fail();
}
const remove = (l: Made | string, contactId: string, by = staff, key: string = randomUUID()) => removeCoTenant(by, { leaseId: typeof l === "string" ? l : l.id, contactId, idempotencyKey: key });
const people = async (l: string) => (await query("SELECT contact_id::text AS c, role::text FROM lease_parties WHERE lease_id=$1 ORDER BY lease_parties.role, created_at, contact_id", [l])).rows as { c: string; role: string }[];
const card = async (l: string, by = staff) => { const page = await readMgt180Lease(by, l); assert.equal(page.state, "ready"); return page.state === "ready" ? page.lease : assert.fail(); };
/** The tenant's own database role and rules, as every page and route has them. */
const rows = (who: Session, sql: string, args: unknown[]) => tx(who.userId, async c => (await c.query(sql, args)).rows, requireOrgScope(who));
const flowError = (key: string) => (error: unknown) => (error as { key?: string }).key === key || assert.fail(String((error as Error)?.message));
const send = async (l: Made) => ({ leaseId: l.id, pair: "company_tenant" as const, foreign: [], pdf, preparedTerms: (await flow.sendForm(staff, l.id)).preparedTerms });
/** A signing that was started and never sent. */
async function draft(l: Made, c: Pick<Client, "query">) {
  const caseId = (await c.query("INSERT INTO esign_cases(org_id,lease_id,created_by,retention_until) VALUES($1,$2,$3,'infinity') RETURNING id::text", [ORG_ID, l.id, staff.userId])).rows[0].id, version = randomUUID();
  const bytes = Buffer.from("Fixture"), digest = createHash("sha256").update(bytes).digest("hex");
  await c.query("INSERT INTO esign_versions(id,case_id,body,pdf_bytes,content_digest,state,retention_until) VALUES($1,$2,'Fixture',$3,$4,$5::jsonb,'infinity')",
    [version, caseId, bytes, digest, JSON.stringify({ id: version, body: "Fixture", documentDigest: digest, status: "draft" })]);
}
/** A real signing between the company and the lease's tenants, as far as `status`. */
async function signing(l: Made, status: "sent" | "partially_signed" | "voided") {
  await flow.send(staff, await send(l));
  const made = await one(`SELECT c.id::text AS "caseId", v.id::text AS "versionId" FROM esign_versions v JOIN esign_cases c ON c.id=v.case_id WHERE c.lease_id=$1`, [l.id]) as { caseId: string; versionId: string };
  if (status === "voided") await flow.step(staff, { ...made, type: "void", reason: "Fixture" });
  if (status === "partially_signed") {
    await flow.step(staff, { ...made, type: "consent" });
    await flow.step(staff, { ...made, type: "email" });
    await flow.step(staff, { ...made, type: "confirm", response: code });
    const { digest } = await new EsignFlow({ enabled: () => true }).pdf(staff, made.caseId, made.versionId, false, 1);
    await flow.step(staff, { ...made, type: "review" });
    await flow.step(staff, { ...made, type: "sign", digest, ip: "127.0.0.1", userAgent: "fixture", strokes: [[{ x: 0, y: 0 }, { x: 10, y: 10 }, { x: 20, y: 5 }]] });
  }
  assert.equal((await one("SELECT status FROM esign_versions WHERE id=$1", [made.versionId])).status, status);
}
/** The rows a tenant's photo leaves (handover.ts, publish), without a reply to the record. */
async function handoverPhoto(l: Made, who: Session) {
  const record = await id("INSERT INTO app.handover_records(org_id,lease_id,phase) VALUES($1,$2,'move_in') RETURNING id::text", [ORG_ID, l.id]);
  const version = await id("INSERT INTO app.handover_versions(org_id,lease_id,record_id,revision,note,created_by) VALUES($1,$2,$3,1,'Fixture',$4) RETURNING id::text", [ORG_ID, l.id, record, staff.userId]);
  const intent = await id("INSERT INTO app.handover_upload_intents(org_id,lease_id,version_id,actor_id,session_id,file_name,mime,size_bytes,storage_path,status) VALUES($1,$2,$3,$4,$5,'a.jpg','image/jpeg',6,$6,'attached') RETURNING id::text", [ORG_ID, l.id, version, who.userId, who.sessionId, randomUUID()]);
  await query("INSERT INTO app.handover_attachments(org_id,lease_id,intent_id,file_name,mime,size_bytes,sha256,storage_path,created_by) VALUES($1,$2,$3,'a.jpg','image/jpeg',6,$4,$5,$6)", [ORG_ID, l.id, intent, "a".repeat(64), randomUUID(), who.userId]);
}
/** Waits until something is really blocked by this connection. */
async function waiting(c: Client) {
  const pid = (c as unknown as { processID: number }).processID;
  for (let i = 0; i < 400; i++) {
    if ((await one("SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND $1=ANY(pg_blocking_pids(pid))) AS yes", [pid])).yes) return;
    await new Promise(done => setTimeout(done, 25));
  }
  assert.fail("nobody is waiting");
}
/** Runs `first` in an open transaction, starts `second`, sees it wait, then commits. */
async function during<T>(first: (c: Client) => Promise<unknown>, second: () => Promise<T>): Promise<T> {
  const c = new Client({ connectionString: clone.url });
  await c.connect();
  try {
    await c.query("BEGIN");
    await first(c);
    const later = second();
    later.catch(() => {});
    await waiting(c);
    await c.query("COMMIT");
    return await later;
  } finally { await c.end(); }
}

test.before(async () => {
  clone = await cloneTestDatabase();
  cleanup = await setup();
  process.env.ESIGN_ENABLED = process.env.ESIGN_V3_MAIL_ENABLED = process.env.PAPER_CONTRACT_V3_ENABLED = "true";
  staff.consent = buildStoredConsent("reconsent");
  await query(`UPDATE organizations SET feature_flags=feature_flags||'{"brand_v2":true,"brand_v3":true,"esign":true,"paper_contract_v3":true,"tenant_visit":true}'::jsonb,
    settings=coalesce(settings,'{}')||'{"collect_id":false,"require_id_before_sign":false}'::jsonb WHERE id=$1`, [ORG_ID]);
  await query("INSERT INTO platform_settings(key,value) VALUES('tenant_visit',$1::jsonb) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value", [JSON.stringify({ enabled: true, allowed_org_ids: [ORG_ID] })]);
  manager = await login("manager");
  const doc = await PDFDocument.create();
  doc.addPage();
  pdf = await doc.save();
});
test.after(async () => {
  for (const [key, value] of [["PAPER_CONTRACT_V3_ENABLED", prior.paper], ["ESIGN_ENABLED", prior.esign], ["ESIGN_V3_MAIL_ENABLED", prior.mail]] as const) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  try { await cleanup?.(); } finally { await clone?.cleanup(); }
});

test("MGT-204-AC3/AC6: a new person and an existing one become co-tenants; the main tenant stays; nothing is sent", async () => {
  const l = await lease(), notices = (await one("SELECT count(*)::int AS n FROM notifications")).n;
  const typed = fresh(), first = await add(l, typed, manager), old = await contact(false), second = await add(l, { contactId: old.contact });
  assert.equal(second, old.contact);
  assert.deepEqual(await people(l.id), [{ c: l.main.contact, role: "primary" }, { c: first, role: "co_tenant" }, { c: second, role: "co_tenant" }]);
  const saved = await one("SELECT display_name AS name, phone_e164 AS phone, email::text, is_tenant FROM contacts WHERE id=$1", [first]);
  assert.deepEqual(saved, { ...typed, is_tenant: true });
  assert.equal((await one("SELECT count(*)::int AS n FROM invitations WHERE lease_id=$1", [l.id])).n, 0, "the link is made on the card");
  assert.equal((await one("SELECT count(*)::int AS n FROM notifications")).n, notices);
  // Each has a card of their own (MGT-160-AC7), the page offers both actions, and the lease's terms haven't moved.
  const page = await card(l.id);
  assert.deepEqual(page.coTenants, { add: { paper: true }, remove: { [first]: "allowed", [second]: "allowed" }, invited: [] });
  await issue({ contact: first, lease: l.id, kind: "tenant" } as Fixture);
  assert.deepEqual((await card(l.id)).coTenants?.invited, [first]);
  assert.deepEqual(await one("SELECT rent_amount_minor::int AS rent, deposit_amount_minor::int AS deposit, status::text FROM leases WHERE id=$1", [l.id]), { rent: 1200000, deposit: 2400000, status: "active" });
});

test("MGT-204-AC3: what is typed is checked, and an Email that is taken is said", async () => {
  const l = await lease(), typed = fresh(), taken = await contact(false);
  for (const [over, key] of [[{ name: " " }, "errors.required"], [{ phone: "" }, "errors.required"], [{ phone: "abc" }, "errors.phone"], [{ email: "abc" }, "errors.email"], [{ email: taken.email }, "errors.tenantExists"]] as const)
    await assert.rejects(addCoTenant(staff, input(l, { ...typed, ...over })), flowError(key), JSON.stringify(over));
  assert.deepEqual(await addCoTenant(staff, input(l, { contactId: l.main.contact })), { state: "exists", name: l.main.name });
  assert.equal((await people(l.id)).length, 1);
});

test("MGT-204-AC4/AC5: which leases take another tenant, and the one reason why not", async () => {
  const cases: [string, Made, Awaited<ReturnType<typeof card>>["coTenants"]][] = [
    ["not sent yet", await lease({ status: "draft", esign: "not_sent" }), { add: { paper: false }, remove: {}, invited: [] }],
    ["not sent, as the wizard saves it", await lease({ status: "pending_signature", esign: "sent" }), { add: { paper: false }, remove: {}, invited: [] }],
    ["imported", await lease(), { add: { paper: true }, remove: {}, invited: [] }],
  ];
  for (const status of ["draft", "sent", "partially_signed"] as const) {
    const l = await lease({ status: "pending_signature", esign: "sent" });
    if (status === "draft") await withClient(c => draft(l, c)); else await signing(l, status);
    cases.push([`signing ${status}`, l, { add: { blocked: "unfinished", paper: false }, remove: {}, invited: [] }]);
  }
  const voided = await lease({ status: "pending_signature", esign: "sent" }); await signing(voided, "voided");
  cases.push(["voided", voided, { add: { paper: false }, remove: {}, invited: [] }]);
  const signed = await lease({ esign: "fully_signed" });
  cases.push(["signed online", signed, { add: { blocked: "online", paper: false }, remove: {}, invited: [] }]);
  const paper = await lease({ esign: "fully_signed" });
  await query(`INSERT INTO audit_log(org_id,table_name,row_id,action,event_type,new_row) VALUES($1,'lease_paper_contracts',$2,'insert','paper_contract_recorded',jsonb_build_object('leaseId',$3::text))`, [ORG_ID, randomUUID(), paper.id]);
  cases.push(["signed on paper", paper, { add: { paper: true }, remove: {}, invited: [] }]);
  for (const [label, l, expected] of cases) {
    assert.deepEqual((await card(l.id)).coTenants, expected, label);
    const blocked = expected?.add?.blocked, result = await addCoTenant(staff, input(l, fresh()));
    assert.equal(result.state, blocked ?? "saved", label);
    assert.equal((await people(l.id)).length, blocked ? 1 : 2, label);
  }
  for (const status of ["ended", "terminated", "cancelled"]) {
    const l = await lease(); await query("UPDATE leases SET status=$2 WHERE id=$1", [l.id, status]);
    assert.equal((await card(l.id)).coTenants, undefined, status);
    await assert.rejects(addCoTenant(staff, input(l, fresh())), flowError("errors.notFound"), status);
  }
  const gone = await lease(); await query("UPDATE leases SET moved_out_on=current_date-3 WHERE id=$1", [gone.id]);
  assert.equal((await card(gone.id)).coTenants, undefined, "moved out");
});

test("MGT-204-AC9/AC9b, PLT-60-AC14f: an existing account sees the lease at once and nothing from before; the first tenant learns nothing new", async () => {
  const l = await lease(), main = l.main.s!, other = await contact(true), him = other.s!;
  const thread = await id("INSERT INTO message_threads(org_id,kind,lease_id,property_id) VALUES($1,'lease',$2,$3) RETURNING id::text", [ORG_ID, l.id, l.property]);
  await query("INSERT INTO thread_participants(org_id,thread_id,contact_id) VALUES($1,$2,$3) ON CONFLICT DO NOTHING", [ORG_ID, thread, l.main.contact]);
  await postMessage(main, thread, "Private earlier message");
  const ticket = await createTicket(main, { leaseId: l.id, category: "plumbing", title: "Private earlier repair", description: "Private description" }, { choice: "authorised_entry", slots: [], requestId: randomUUID() });
  const bill = async (to: string | null, amount: number) => {
    const made = await id("INSERT INTO invoices(org_id,property_id,lease_id,bill_to_contact_id,invoice_number,currency,due_date,status) VALUES($1,$2,$3,$4,$5,'TWD',current_date+10,'open') RETURNING id::text", [ORG_ID, l.property, l.id, to, randomUUID()]);
    await query("INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor) VALUES($1,$2,1,'rent','Fixture',$3::bigint,$3::bigint)", [ORG_ID, made, amount]);
    return made;
  };
  const addressed = await bill(l.main.contact, 80000), shared = await bill(null, 20000);
  const payment = await id(`INSERT INTO payments(org_id,property_id,lease_id,payer_contact_id,currency,amount_minor,paid_on,method,payer_account_last5,reference,status,source,submitted_by)
    VALUES($1,$2,$3,$4,'TWD',1000,current_date,'bank_transfer','98765','private-ref','submitted','tenant_portal',$5) RETURNING id::text`, [ORG_ID, l.property, l.id, l.main.contact, main.userId]);
  // An earlier month the first tenant has paid.
  const earlier = await bill(l.main.contact, 5000), settled = await id(`INSERT INTO payments(org_id,property_id,lease_id,payer_contact_id,currency,amount_minor,paid_on,method,payer_account_last5,status,source,submitted_by,confirmed_by,confirmed_at)
    VALUES($1,$2,$3,$4,'TWD',5000,current_date-20,'bank_transfer','98765','confirmed','tenant_portal',$5,$6,now()) RETURNING id::text`, [ORG_ID, l.property, l.id, l.main.contact, main.userId, staff.userId]);
  await query("INSERT INTO payment_allocations(org_id,payment_id,invoice_id,amount_minor) VALUES($1,$2,$3,5000)", [ORG_ID, settled, earlier]);
  assert.deepEqual(await rows(him, "SELECT id FROM leases WHERE id=$1", [l.id]), [], "before: no lease");

  // The page says what will happen first; without that the row isn't written.
  assert.deepEqual(await addCoTenant(staff, input(l, { contactId: other.contact })), { state: "joins", name: other.name });
  assert.equal((await people(l.id)).length, 1);
  await add(l, { contactId: other.contact, confirmedJoined: true });
  him.leaseId = l.id;

  assert.ok((await tenantHomeLeases(him, true)).leases.some(x => x.lease_id === l.id), "the lease is there on the next page load");
  assert.deepEqual((await conversationMessages(him, thread)).map(m => m.body), []);
  assert.deepEqual(await rows(him, "SELECT body FROM messages WHERE thread_id=$1", [thread]), []);
  const repair = await tenantRepairView(him, l.id, ticket);
  assert.ok(repair.state === "list");
  for (const [table, column, key] of [["maintenance_tickets", "id", ticket], ["contacts", "id", l.main.contact], ["lease_parties", "contact_id", l.main.contact], ["payments", "id", payment], ["invoices", "id", addressed],
    ["invoice_lines", "invoice_id", addressed]] as const) assert.deepEqual(await rows(him, `SELECT ${column} FROM ${table} WHERE ${column}=$1`, [key]), [], table);
  // Bills as today for a second signer: the lease's total, and a bill that names nobody.
  const total = "SELECT balance_minor::text AS balance FROM app.f20_lease_due($1,$2)";
  assert.deepEqual(await rows(him, total, [ORG_ID, l.id]), [{ balance: "100000" }]);
  assert.equal((await rows(him, "SELECT id FROM invoices WHERE id=$1", [shared])).length, 1);
  // TEN-52-AC3: a payment of an earlier month is an amount and a month, never whose or when.
  const history = await rows(him, "SELECT kind, status, payment_id, amount_minor::text AS amount, paid_on, submitted_at, reason FROM app.tenant_lease_payments($1,$2)", [ORG_ID, l.id]);
  assert.deepEqual(history, [{ kind: "roommate", status: "confirmed", payment_id: null, amount: "5000", paid_on: null, submitted_at: null, reason: null }]);
  // PLT-60-AC14f-4: of an earlier repair only category, progress and visit time, in the server's answer too.
  assert.deepEqual(repair.shared?.map(x => Object.keys(x).sort()), [["category", "repairCategory", "stage", "steps", "when"]]);
  assert.ok(!JSON.stringify(repair).includes(ticket));
  const told = JSON.stringify([await tenantHomeLeases(him, true), repair, history]);
  for (const hidden of [l.main.name, l.main.phone, l.main.email, "98765", "private-ref", "Private earlier", "Private description"]) assert.ok(!told.includes(hidden), hidden);

  // The first tenant: nothing about the new person, and their own things as before.
  for (const [table, column] of [["contacts", "id"], ["lease_parties", "contact_id"]]) assert.deepEqual(await rows(main, `SELECT ${column} FROM ${table} WHERE ${column}=$1`, [other.contact]), [], table);
  const mine = JSON.stringify([await tenantHomeLeases(main, true), await tenantRepairView(main, l.id, ticket), await conversationMessages(main, thread)]);
  for (const hidden of [other.name, other.phone, other.email]) assert.ok(!mine.includes(hidden), hidden);
  assert.equal((await tenantRepairView(main, l.id, ticket)).state, "progress");
  assert.equal((await one("SELECT bill_to_contact_id::text AS c FROM invoices WHERE id=$1", [addressed])).c, l.main.contact, "whom a bill is addressed to doesn't change");
  assert.deepEqual(await rows(main, total, [ORG_ID, l.id]), [{ balance: "100000" }]);
  // From now on both are in the conversation.
  await postMessage(staff, thread, "Later message");
  assert.deepEqual((await conversationMessages(him, thread)).map(m => m.body), ["Later message"]);

  // AC10: taken out again, everything is closed on the next page load, and the main tenant keeps theirs.
  assert.equal((await remove(l, other.contact)).state, "saved");
  assert.ok(!(await tenantHomeLeases(him, true)).leases.some(x => x.lease_id === l.id));
  for (const [table, key] of [["leases", l.id], ["invoices", shared], ["message_threads", thread]]) assert.deepEqual(await rows(him, `SELECT id FROM ${table} WHERE id=$1`, [key]), [], table);
  assert.deepEqual(await rows(him, "SELECT id FROM messages WHERE thread_id=$1", [thread]), []);
  await assert.rejects(postMessage(him, thread, "Again"));
  assert.equal((await conversationMessages(main, thread)).length, 2);
  assert.equal((await one("SELECT count(*)::int AS n FROM contacts WHERE id=$1 AND archived_at IS NULL AND is_tenant", [other.contact])).n, 1, "the contact stays");
});

test("MGT-204-AC4: on a lease signed on paper the added tenant reads the uploaded contract, as every signer, until they are taken out", async () => {
  const l = await lease({ status: "pending_signature", esign: "sent" }), p = await contact(true), out = await contact(true);
  const stage = await stagePaperFile3(staff, { leaseId: l.id, requestId: randomUUID(), fileName: "contract.pdf", bytes: pdf });
  assert.ok(stage.ok);
  const day = (await one("SELECT (now() AT TIME ZONE 'Asia/Taipei')::date::text AS day")).day;
  assert.ok((await recordPaperContract3(staff, { leaseId: l.id, requestId: randomUUID(), signedOn: day, stagedIds: [stage.stagedId] })).ok);
  const file = await id("SELECT f.id::text FROM app.lease_paper_contract_files f JOIN app.lease_paper_contracts c ON c.id=f.contract_id WHERE c.lease_id=$1", [l.id]);
  const read = (who: Person) => paperContractFile3(who.s!, l.id, file).catch(() => null);
  assert.deepEqual((await card(l.id)).coTenants?.add, { paper: true });
  assert.equal(await read(p), null);
  await add(l, { contactId: p.contact, confirmedJoined: true });
  assert.ok(await read(p));
  assert.equal(await read(out), null, "somebody who isn't on the lease");
  assert.equal((await remove(l, p.contact)).state, "saved");
  assert.equal(await read(p), null);
});

test("MGT-204-AC10: the wrong account, added by mistake and taken out: nothing of this lease is left for them, their own leases are untouched", async () => {
  const keys = ["tenant_payment_history", "notification_center_v2", "notification_delivery_v2", "handoff_notifications_v3", "rent_reminder_mail"];
  for (const key of keys) await query("INSERT INTO platform_settings(key,value) VALUES($1,$2::jsonb) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value", [key, JSON.stringify({ enabled: true, allowed_org_ids: [ORG_ID] })]);
  await query("UPDATE organizations SET feature_flags=feature_flags||(SELECT jsonb_object_agg(k,true) FROM unnest($2::text[]) k) WHERE id=$1", [ORG_ID, keys]);
  await query("INSERT INTO reminder_rules(org_id,event_type,offsets_days,channels,is_enabled) VALUES($1,'rent_due','{-3}','{email}',true) ON CONFLICT(org_id,event_type) DO UPDATE SET offsets_days=excluded.offsets_days,channels=excluded.channels,is_enabled=true", [ORG_ID]);
  await query("UPDATE invoices SET due_date=due_date-400 WHERE due_date>now()::date-60");

  // Their own two leases: one with this company, one with another.
  const own = await lease(), wrong = own.main, him = wrong.s!, l = await lease({ status: "pending_signature", esign: "sent" }), main = l.main;
  const abroad = await contact(false, ORG2_ID);
  await query("UPDATE contacts SET user_id=$2 WHERE id=$1", [abroad.contact, him.userId]);
  const place = await id("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,'Fixture','TW','TWD','Asia/Taipei') RETURNING id::text", [ORG2_ID]);
  const unit = await id("INSERT INTO units(org_id,property_id,label) VALUES($1,$2,'A') RETURNING id::text", [ORG2_ID, place]);
  const theirs = await id("INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,end_date,currency,rent_amount_minor) VALUES($1,$2,$3,$3,'active','imported',current_date-30,current_date+335,'TWD',100) RETURNING id::text", [ORG2_ID, place, unit]);
  await query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [ORG2_ID, theirs, abroad.contact]);

  const stage = await stagePaperFile3(staff, { leaseId: l.id, requestId: randomUUID(), fileName: "contract.pdf", bytes: pdf });
  assert.ok(stage.ok);
  const day = (await one("SELECT (now() AT TIME ZONE 'Asia/Taipei')::date::text AS day")).day;
  assert.ok((await recordPaperContract3(staff, { leaseId: l.id, requestId: randomUUID(), signedOn: day, stagedIds: [stage.stagedId] })).ok);
  await query("UPDATE leases SET status='active' WHERE id=$1 AND status<>'active'", [l.id]);
  const file = await id("SELECT f.id::text FROM app.lease_paper_contract_files f JOIN app.lease_paper_contracts c ON c.id=f.contract_id WHERE c.lease_id=$1", [l.id]);
  const bill = async (at: Made, days = 3, month = "2026-04-01") => {
    const made = await id(`INSERT INTO invoices(org_id,property_id,lease_id,invoice_number,currency,due_date,period_start,period_end,status,source)
      SELECT $1,$2,$3,$4,'TWD',(now() AT TIME ZONE timezone)::date+$5::int,$6::date,($6::date+interval '1 month -1 day')::date,'open','one_off' FROM organizations WHERE id=$1 RETURNING id::text`, [ORG_ID, at.property, at.id, randomUUID(), days, month]);
    await query("INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor) VALUES($1,$2,1,'rent','Rent',1850000,1850000)", [ORG_ID, made]);
    return made;
  };
  const paid = await id("INSERT INTO payments(org_id,property_id,lease_id,payer_contact_id,currency,amount_minor,paid_on,method,source,status,confirmed_by,confirmed_at) VALUES($1,$2,$3,$4,'TWD',100,current_date,'cash','manager_entry','confirmed',$5,now()) RETURNING id::text", [ORG_ID, l.property, l.id, main.contact, staff.userId]);

  const before = { ...process.env }, mails: { to: string; text?: string }[] = [];
  await query("DELETE FROM app.b033_line_limits WHERE key_hash=$1", [MAIL_DAILY_KEY]); // Earlier suites may have used up the day's mails; the copy takes their count along.
  Object.assign(process.env, { CONDOLA_ENV: "staging", MAIL_PROVIDER: "cloudflare", MAIL_ALLOWED_RECIPIENTS: `${main.email},${wrong.email}`, MAIL_ALLOWED_UNTIL: new Date(Date.now() + 86_400_000).toISOString(), MAIL_DAILY_LIMIT: "30" });
  setMailBinding({ async send(message) { mails.push(message as { to: string; text?: string }); return { messageId: randomUUID() }; } });
  try {
    await add(l, { contactId: wrong.contact, confirmedJoined: true });
    him.leaseId = l.id;
    const first = await bill(l);
    const sent = await runRentReminderMail();
    assert.deepEqual(mails.map(m => m.to).sort(), [main.email, wrong.email].sort(), `while they are on the lease: ${JSON.stringify(sent)}`);
    const link = new URL(/https?:\/\/[^\s)]+/.exec(mails.find(m => m.to === wrong.email)!.text!)![0]);
    assert.deepEqual([link.pathname, link.search, link.hash], ["/t/pay", `?lease=${l.id}&via=n&invoice=${first}`, ""], "TEN-64-AC7, TEN-68-AC1: the mail names the lease and the bill, and carries no key of its own");
    // A notice in the bell, as the reminder writes it.
    const c = new Client({ connectionString: clone.url });
    await c.connect();
    let bell = "";
    try {
      await c.query("BEGIN");
      const source = (await c.query("INSERT INTO app.b010_source_events(org_id,lease_id,invoice_id,kind,occurrence_key,local_date) VALUES($1,$2,$3,'rent_due',$4,current_date) RETURNING id::text,created_at::text", [ORG_ID, l.id, first, randomUUID()])).rows[0];
      const event = (await c.query("INSERT INTO app.b028_center_events(org_id,kind,b010_event_id,occurred_at) VALUES($1,'rent_due',$2,$3) RETURNING id::text", [ORG_ID, source.id, source.created_at])).rows[0].id;
      bell = (await c.query("INSERT INTO app.b028_center_recipients(org_id,event_id,persona,principal_user_id,contact_id) VALUES($1,$2,'tenant',$3,$4) RETURNING id::text", [ORG_ID, event, him.userId, wrong.contact])).rows[0].id;
      await c.query("COMMIT");
    } finally { await c.end(); }
    const reads = async () => ({
      mail: (await tenantOwnLease(him, link.searchParams.get("lease")!))?.leaseId ?? null,
      page: (await tenantLeaseView(him, l.id)).state, home: (await tenantHomeRead(him, l.id)).state, pay: (await tenantPayRead(him, l.id)).state,
      history: (await tenantPaymentHistory(him, l.id, { view: "current" })).state, listed: (await tenantHomeLeases(him, true)).leases.some(x => x.lease_id === l.id),
      file: Boolean(await paperContractFile3(him, l.id, file).catch(() => null)), bell: (await centerSessionPage(him)).items.some(x => x.recipient_id === bell),
      opened: (await centerSessionOpen(him, bell))?.destination?.lease ?? null,
      rows: (await rows(him, "SELECT id FROM leases WHERE id=$1 UNION ALL SELECT id FROM invoices WHERE lease_id=$1 UNION ALL SELECT id FROM payments WHERE lease_id=$1", [l.id])).length > 0,
    });
    assert.deepEqual(await reads(), { mail: l.id, page: "ready", home: "ready", pay: "ready", history: "ready", listed: true, file: true, bell: true, opened: l.id, rows: true });
    // TEN-68-AC1: the bill's id from the mail, by the two readers of the page, also beside the id of their own lease.
    const bills = async () => {
      const named = link.searchParams.get("invoice")!;
      const page = async (at: string, ended = false) => { const read = await tenantPayRead(him, at, ended, named); return read.state === "ready" ? read.named?.month ?? null : read.state; };
      return { signer: (await rows(him, "SELECT state FROM app.signer_reminder_bill($1,$2,$3)", [ORG_ID, l.id, named])).map(x => x.state), page: await page(l.id), ended: await page(l.id, true),
        besideOwn: await page(own.id), row: (await rows(him, "SELECT id FROM invoices WHERE id=$1", [named])).length };
    };
    assert.deepEqual(await bills(), { signer: ["due"], page: "2026-04", ended: "unavailable", besideOwn: null, row: 1 }, "TEN-68-AC1: while they are on the lease");
    const mine = async () => JSON.stringify([await tenantLeaseView(him, own.id), (await tenantHomeLeases(him, true)).leases.filter(x => x.lease_id !== l.id),
      await rows({ ...him, orgId: ORG2_ID, liveOrgId: ORG2_ID }, "SELECT id, status::text FROM leases WHERE id=$1", [theirs])]);
    const untouched = await mine();
    assert.ok(untouched.includes(own.id) && untouched.includes(theirs));

    // The same signed-in session, with the page still open.
    assert.equal((await remove(l, wrong.contact)).state, "saved");
    assert.deepEqual(await reads(), { mail: null, page: "empty", home: "unavailable", pay: "unavailable", history: "unavailable", listed: false, file: false, bell: false, opened: null, rows: false });
    assert.deepEqual(await bills(), { signer: [], page: "unavailable", ended: "unavailable", besideOwn: null, row: 0 }, "TEN-68-AC1: the bill's id from the mail opens nothing either");
    assert.equal(await mine(), untouched, "their own leases");
    assert.deepEqual(await rows(him, "SELECT id FROM payments WHERE id=$1", [paid]), []);

    mails.length = 0;
    const later = await bill(l, 3, "2026-05-01"); await bill(own);
    await runRentReminderMail();
    assert.equal(mails.filter(m => m.to === main.email).length, 1, "the tenant of the lease");
    assert.equal(mails.filter(m => m.to === wrong.email).length, 1, "only for their own lease");
    assert.equal((await one("SELECT count(*)::int AS n FROM notifications WHERE recipient_contact_id=$1 AND lease_id=$2 AND status='queued'", [wrong.contact, l.id])).n, 0);

    // TEN-68-AC1: the whole link from the mail, opened by what the page itself calls, and the same link with a bill issued after the removal.
    const opens = (who: Session, named = link.searchParams.get("invoice")!, at = link.searchParams.get("lease")!) => tenantPayView(who, at, {}, false, named);
    for (const [named, month] of [[first, "2026-04"], [later, "2026-05"]]) {
      const seen = await opens(main.s!, named);
      assert.ok(seen.state === "ready", "somebody still on the lease opens the same link");
      assert.deepEqual([seen.detail?.named?.month, seen.detail?.rows.filter(row => row.month === month).map(row => row.amountMinor)], [month, [1850000]], "and sees the bill that it names");
    }
    const foreign = await lease(), foreignBill = await bill(foreign);
    assert.equal((await opens(foreign.main.s!, foreignBill, foreign.id)).state, "ready");
    const notTheirs = await opens(him, foreignBill, foreign.id);
    assert.deepEqual(notTheirs, { state: "error" }, "a lease that isn't theirs: no bill, no amount, no month");
    assert.deepEqual(await opens(him), notTheirs, "the link from their mail, after they were taken out");
    assert.deepEqual(await opens(him, later), notTheirs, "a bill issued after they were taken out");
  } finally { setMailBinding(undefined); for (const key of Object.keys(process.env)) if (!(key in before)) delete process.env[key]; Object.assign(process.env, before); }
});

test("MGT-204, TEN-59-AC2: of an older cancelled bill the added tenant reads the month and the amount, never a name or the reason, and nothing after being taken out", async () => {
  const l = await lease(), main = l.main.s!, wrong = await contact(true), him = wrong.s!;
  const reason = "Private reason", number = randomUUID();
  const stopped = async (to: string | null, month: string, status: string, amount: number) => {
    const made = await id(`INSERT INTO invoices(org_id,property_id,lease_id,bill_to_contact_id,invoice_number,currency,due_date,period_start,period_end,status)
      VALUES($1,$2,$3,$4,$5,'TWD',$6::date+4,$6::date,$6::date+27,'open') RETURNING id::text`, [ORG_ID, l.property, l.id, to, `${number}-${month}-${status}`, `${month}-01`]);
    await query("INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor) VALUES($1,$2,1,'rent',$4,$3::bigint,$3::bigint)", [ORG_ID, made, amount, reason]);
    // As app.b124_stop_bill does it, which refuses a lease that goes on: a bill stops only with its record, in one transaction.
    const c = new Client({ connectionString: clone.url }), request = randomUUID(), at = [ORG_ID, staff.userId, request, l.id, `${month}-01`, status];
    await c.connect();
    try {
      await c.query("BEGIN");
      await c.query("INSERT INTO app.b124_stop_commands(org_id,actor_id,request_id,lease_id,bill_month,kind,reason_digest,invoice_ids,outcome) VALUES($1,$2,$3,$4,$5,$6,encode(sha256(convert_to($7,'UTF8')),'hex'),ARRAY[$8::uuid],'stopped')", [...at, reason, made]);
      await c.query("INSERT INTO app.b124_invoice_stops(org_id,actor_id,request_id,lease_id,bill_month,kind,reason,invoice_id,amount_minor,currency,tx_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'TWD',txid_current())", [...at, reason, made, amount]);
      await c.query("UPDATE invoices SET status=$2::invoice_status, void_reason=$3 WHERE id=$1", [made, status, reason]);
      await c.query("COMMIT");
    } finally { await c.end(); }
  };
  await stopped(null, "2026-02", "void", 41000); await stopped(null, "2026-01", "written_off", 42000);
  await stopped(l.main.contact, "2025-12", "void", 43000); // Addressed to the first tenant: nobody else reads it.
  await add(l, { contactId: wrong.contact, confirmedJoined: true });
  him.leaseId = l.id;
  const pay = await tenantPayView(him, l.id);
  assert.ok(pay.state === "ready");
  assert.deepEqual(pay.stopped, [{ month: "2026-02", kind: "void", amountMinor: 41000 }, { month: "2026-01", kind: "written_off", amountMinor: 42000 }]);
  const told = JSON.stringify(pay);
  for (const hidden of [reason, number, l.main.name, l.main.phone, l.main.email, l.main.contact]) assert.ok(!told.includes(hidden), hidden);
  const his = await tenantPayView(main, l.id);
  assert.ok(his.state === "ready");
  assert.deepEqual(his.stopped?.map(b => b.month), ["2026-02", "2026-01", "2025-12"], "the first tenant reads their own as well");

  assert.equal((await remove(l, wrong.contact)).state, "saved");
  const gone = await tenantPayView(him, l.id);
  assert.notEqual(gone.state, "ready");
  assert.ok(!/stopped|2026-0[12]|4[12]000/.test(JSON.stringify(gone)));
  assert.deepEqual(await rows(him, "SELECT id FROM invoices WHERE lease_id=$1", [l.id]), []);
});

test("MGT-204-AC10: only this lease's invitation stops; one for another lease keeps working", async () => {
  const here = await lease(), there = await lease(), typed = await contact(false);
  await add(here, { contactId: typed.contact });
  const f = { contact: typed.contact, lease: here.id, kind: "tenant" } as Fixture, sent = await issue(f);
  assert.ok(!sent.activated);
  await query(`INSERT INTO notifications(org_id,event_type,template_key,locale,recipient_contact_id,lease_id,status,dedupe_key) VALUES($1,'message','fixture','zh-TW',$2,$3,'queued',$4)`, [ORG_ID, typed.contact, here.id, randomUUID()]);
  assert.equal((await remove(here, typed.contact)).state, "saved");
  assert.equal((await describeInviteForPage(sent.token)).view.state, "revoked");
  assert.deepEqual((await query("SELECT status::text FROM notifications WHERE recipient_contact_id=$1 AND lease_id=$2", [typed.contact, here.id])).rows, [{ status: "cancelled" }]);

  await add(there, { contactId: typed.contact });
  const other = await issue({ ...f, lease: there.id });
  assert.ok(!other.activated);
  await add(here, { contactId: typed.contact });
  assert.equal((await remove(here, typed.contact)).state, "saved");
  assert.equal((await describeInviteForPage(other.token)).view.state, "ready", "the other lease's link");
  assert.equal((await people(there.id)).length, 2);
});

test("MGT-204-AC10: who can't be taken out: the main tenant, somebody who joined here, somebody with an account who did something here", async () => {
  const l = await lease();
  assert.deepEqual(await remove(l, l.main.contact), { state: "stale" });
  const typed = fresh(), joined = await add(l, typed), sent = await issue({ contact: joined, lease: l.id, kind: "tenant" } as Fixture);
  assert.ok(!sent.activated);
  assert.equal((await web({ token: sent.token } as Fixture)).ok, true);
  assert.equal((await card(l.id)).coTenants?.remove[joined], "joined");
  assert.deepEqual(await remove(l, joined), { state: "joined", name: typed.name });

  const thread = await id("INSERT INTO message_threads(org_id,kind,lease_id,property_id) VALUES($1,'lease',$2,$3) RETURNING id::text", [ORG_ID, l.id, l.property]);
  const did: [string, (p: Person) => Promise<unknown>][] = [
    ["wrote a message", p => postMessage(p.s!, thread, "Fixture")],
    ["reported a repair", p => createTicket(p.s!, { leaseId: l.id, category: "other", title: "Fixture", description: "Fixture" }, { choice: "authorised_entry", slots: [], requestId: randomUUID() })],
    ["reported a payment", p => query("INSERT INTO payments(org_id,property_id,lease_id,payer_contact_id,currency,amount_minor,paid_on,method,status,source,submitted_by) VALUES($1,$2,$3,$4,'TWD',100,current_date,'bank_transfer','submitted','tenant_portal',$5)", [ORG_ID, l.property, l.id, p.contact, p.s!.userId])],
    ["added a photo to the handover record", p => handoverPhoto(l, p.s!)],
  ];
  for (const [label, act] of did) {
    const p = await contact(true);
    await add(l, { contactId: p.contact, confirmedJoined: true });
    p.s!.leaseId = l.id;
    assert.equal((await card(l.id)).coTenants?.remove[p.contact], "allowed", `before: ${label}`);
    await act(p);
    assert.equal((await card(l.id)).coTenants?.remove[p.contact], "joined", label);
    assert.deepEqual(await remove(l, p.contact), { state: "joined", name: p.name }, label);
    assert.ok((await people(l.id)).some(x => x.c === p.contact), label);
  }
  // A signing from before 3.0 names its signers itself, and they can still open it after it was voided.
  const old = await lease({ status: "pending_signature", esign: "sent" }), signer = await contact(true), other = await contact(true);
  for (const p of [signer, other]) await add(old, { contactId: p.contact, confirmedJoined: true });
  await withClient(c => draft(old, c));
  const version = await id("SELECT v.id::text FROM esign_versions v JOIN esign_cases c ON c.id=v.case_id WHERE c.lease_id=$1", [old.id]);
  await query("INSERT INTO esign_signers(version_id,id,party_role,email,state) VALUES($1,$2,'tenant',$3,$4::jsonb)", [version, signer.s!.userId, signer.email, JSON.stringify({ id: signer.s!.userId, role: "tenant" })]);
  await svc(staff.userId, c => c.query(`UPDATE esign_versions SET status='voided',void_reason='Fixture',voided_by=$2::uuid,voided_at=now(),state=state||jsonb_build_object('status','voided','voided_by',$2::text) WHERE id=$1`, [version, staff.userId]));
  assert.deepEqual([(await remove(old, signer.contact)).state, (await remove(old, other.contact)).state], ["joined", "saved"]);

  // A 3.0 signing names everybody with an account when it is sent. Voided, it keeps only whoever opened the contract.
  const sent3 = await lease({ status: "pending_signature", esign: "sent" }), opened = await contact(true), unopened = await contact(true);
  for (const p of [opened, unopened]) { await add(sent3, { contactId: p.contact, confirmedJoined: true }); p.s!.leaseId = sent3.id; }
  await signing(sent3, "voided");
  const v3 = await one("SELECT c.id::text AS c, v.id::text AS v FROM esign_versions v JOIN esign_cases c ON c.id=v.case_id WHERE c.lease_id=$1", [sent3.id]);
  assert.equal((await one("SELECT count(*)::int AS n FROM esign_signers WHERE version_id=$1 AND id=ANY($2::uuid[])", [v3.v, [opened.s!.userId, unopened.s!.userId]])).n, 2);
  const contract = (who: Session) => new EsignFlow({ enabled: () => true }).pdf(who, v3.c, v3.v, false, 1);
  assert.ok((await contract(opened.s!)).bytes.length);
  assert.ok(await flow.signerLeaseVersion(unopened.s!, sent3.id), "before the removal");
  assert.deepEqual((await card(sent3.id)).coTenants?.remove, { [opened.contact]: "joined", [unopened.contact]: "allowed" });
  assert.deepEqual([(await remove(sent3, opened.contact)).state, (await remove(sent3, unopened.contact)).state], ["joined", "saved"]);
  assert.ok(!await flow.signerLeaseVersion(unopened.s!, sent3.id));
  await assert.rejects(contract(unopened.s!));

  const blocked = await lease({ status: "pending_signature", esign: "sent" }), waitingFor = await add(blocked, fresh());
  await issue({ contact: waitingFor, lease: blocked.id, kind: "tenant" } as Fixture);
  await signing(blocked, "sent");
  assert.deepEqual(await remove(blocked, waitingFor), { state: "stale" }, "an unfinished signing names them");
});

test("MGT-204-AC10: an answer about renewing keeps its person on the lease; the main tenant's answer keeps nobody else", async () => {
  const keys = ["tenant_intent", "move_out_notice"], before = process.env.MOVE_OUT_NOTICE_ENABLED;
  for (const key of keys) await query("INSERT INTO platform_settings(key,value) VALUES($1,$2::jsonb) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value", [key, JSON.stringify({ enabled: true, allowed_org_ids: [ORG_ID] })]);
  await query("UPDATE organizations SET feature_flags=feature_flags||(SELECT jsonb_object_agg(k,true) FROM unnest($2::text[]) k) WHERE id=$1", [ORG_ID, keys]);
  process.env.MOVE_OUT_NOTICE_ENABLED = "true";
  try {
    const soon = async () => { const l = await lease(); await query("UPDATE leases SET end_date=current_date+40 WHERE id=$1", [l.id]); return l; };
    const read = (who: Person, l: Made) => readTenantIntent(who.s!, () => l.id) as Promise<{ status: string; revision: number; fingerprint: string; choice: string | null; notice: { planned_on: string | null } }>;
    const answer = async (who: Person, l: Made, choice: "renew" | "decline", plannedOn?: string, transaction?: typeof svc) => {
      const now = await read(who, l);
      return (await answerRenewal(who.s!, () => ({ leaseId: l.id, requestId: randomUUID(), expectedRevision: now.revision, fingerprint: now.fingerprint, choice, plannedOn }), { transaction })).status;
    };
    const kept = (l: string) => one(`SELECT h.answerer_contact_id::text AS who, v.choice, v.revision, v.recorded_at::text AS at, n.planned_move_out_on::text AS planned FROM app.lease_party_intents h
      JOIN app.lease_party_intent_versions v ON v.lease_id=h.lease_id AND v.party_key=h.party_key AND v.revision=h.current_revision
      LEFT JOIN app.lease_move_out_notice_versions n ON n.lease_id=h.lease_id WHERE h.lease_id=$1`, [l]);

    // Somebody who already had an account answers, with a moving-out date: staff can't take them out, and nothing of the answer moves.
    const l = await soon(), p = await contact(true), leaves = (await one("SELECT (current_date+20)::text AS day")).day;
    await add(l, { contactId: p.contact, confirmedJoined: true });
    p.s!.leaseId = l.id;
    assert.equal((await card(l.id)).coTenants?.remove[p.contact], "allowed", "before the answer");
    assert.equal(await answer(p, l, "decline", leaves), "saved");
    const said = await kept(l.id);
    assert.deepEqual([said.who, said.choice, said.planned], [p.contact, "decline", leaves]);
    assert.equal((await card(l.id)).coTenants?.remove[p.contact], "joined");
    assert.deepEqual(await remove(l, p.contact), { state: "joined", name: p.name });
    assert.deepEqual(await kept(l.id), said);
    assert.equal((await people(l.id)).length, 2);

    // The main tenant answered and the added person did nothing: they can be taken out, and the answer stays.
    const other = await soon(), q = await contact(true);
    await add(other, { contactId: q.contact, confirmedJoined: true });
    q.s!.leaseId = other.id;
    assert.equal(await answer(other.main, other, "renew"), "saved");
    const main = await kept(other.id);
    assert.deepEqual([main.who, main.choice], [other.main.contact, "renew"]);
    assert.equal((await remove(other, q.contact)).state, "saved");
    assert.deepEqual(await kept(other.id), main);
    assert.equal((await read(other.main, other)).choice, "renew");
    await assert.rejects(answer(q, other, "decline", leaves), "taken out: no answer from them any more");

    // At the same moment, on two connections: the answer is written and not yet committed while staff press 「移除」.
    const third = await soon(), r = await contact(true);
    await add(third, { contactId: r.contact, confirmedJoined: true });
    r.s!.leaseId = third.id;
    let out: ReturnType<typeof remove> | undefined;
    const slow = ((user: string | null, work: (c: Client) => Promise<unknown>) => svc(user, async c => {
      const saved = await work(c);
      out = remove(third, r.contact);
      out.catch(() => {});
      await waiting(c);
      return saved;
    })) as typeof svc;
    assert.equal(await answer(r, third, "renew", undefined, slow), "saved");
    assert.deepEqual(await out, { state: "joined", name: r.name });
    assert.equal((await kept(third.id)).who, r.contact);
    // Staff were first in the line for the lease, the answer behind them: one of the two wins, never an answer without its person.
    for (let i = 0; i < 4; i++) {
      const l4 = await soon(), x = await contact(true);
      await add(l4, { contactId: x.contact, confirmedJoined: true });
      x.s!.leaseId = l4.id;
      const now = await read(x, l4);
      let said4: Promise<string> | undefined;
      const removed = await during(async c => { await c.query("SELECT 1 FROM leases WHERE id=$1 FOR UPDATE", [l4.id]); }, () => {
        const first = remove(l4, x.contact);
        said4 = new Promise<void>(done => setTimeout(done, 100)).then(() => answerRenewal(x.s!, () => ({ leaseId: l4.id, requestId: randomUUID(), expectedRevision: now.revision, fingerprint: now.fingerprint, choice: "renew" })))
          .then(v => v.status, () => "refused");
        return first;
      });
      const on = (await people(l4.id)).some(row => row.c === x.contact), who = (await kept(l4.id))?.who ?? null;
      assert.deepEqual([on, who, await said4 === "saved"], removed.state === "saved" ? [false, null, false] : [true, x.contact, true], `round ${i}: ${removed.state}`);
    }

    // Another company's lease or person is a no; the answer itself is never told.
    const says = async (org: string, on: string, who: string) => (await one("SELECT app.mgt204_renewal_answered($1,$2,$3) AS yes", [org, on, who])).yes;
    assert.deepEqual([await says(ORG_ID, l.id, p.contact), await says(ORG2_ID, l.id, p.contact), await says(ORG_ID, l.id, l.main.contact), await says(ORG_ID, other.id, p.contact)], [true, false, false, false]);
    // The code is live and the function isn't there yet: the page opens with its tenants, both actions are gone, nobody is taken out.
    await query("ALTER FUNCTION app.mgt204_renewal_answered(uuid,uuid,uuid) RENAME TO mgt204_not_there");
    try {
      const page = await card(l.id);
      assert.equal(page.id, l.id);
      assert.equal(page.coTenants, undefined);
      await assert.rejects(remove(l, p.contact));
      assert.equal((await people(l.id)).length, 2);
    } finally { await query("ALTER FUNCTION app.mgt204_not_there(uuid,uuid,uuid) RENAME TO mgt204_renewal_answered"); }

    // The function answers the server only.
    const allowed = async (role: string) => (await one("SELECT has_function_privilege($1,'app.mgt204_renewal_answered(uuid,uuid,uuid)','EXECUTE') AS yes", [role])).yes;
    assert.deepEqual([await allowed("anon"), await allowed("authenticated"), await allowed("service_role")], [false, false, true]);
  } finally { if (before === undefined) delete process.env.MOVE_OUT_NOTICE_ENABLED; else process.env.MOVE_OUT_NOTICE_ENABLED = before; }
});

test("MGT-204-AC11: only an administrator or manager of this company, with the switch on; who and when are kept", async () => {
  const l = await lease(), typed = await contact(false), key = randomUUID();
  const strangers: [string, Session][] = [["accountant", await login("accountant")], ["maintenance", await login("maintenance")], ["another company", await login("admin", ORG2_ID)], ["the tenant", l.main.s!]];
  for (const [label, who] of strangers) {
    await assert.rejects(addCoTenant(who, input(l, { contactId: typed.contact })), label);
    if (who.orgId === ORG_ID) await assert.rejects(coTenantOptions(who, l.id), label);
    else assert.ok(!(await coTenantOptions(who, l.id)).tenants.some(t => [typed.contact, l.main.contact].includes(t.id)), label);
    await assert.rejects(remove(l, typed.contact, who), label);
  }
  assert.equal((await card(l.id, strangers[0][1])).coTenants, undefined);
  const foreign = await contact(false, ORG2_ID);
  await assert.rejects(addCoTenant(staff, input(l, { contactId: foreign.contact })), flowError("errors.notFound"));
  await flag(false);
  try {
    assert.equal((await card(l.id)).coTenants?.add, undefined);
    await assert.rejects(addCoTenant(staff, input(l, { contactId: typed.contact })), flowError("errors.notFound"));
  } finally { await flag(true); }
  assert.equal((await people(l.id)).length, 1);

  await add(l, { contactId: typed.contact }, manager);
  assert.equal((await remove(l, typed.contact, staff, key)).state, "saved");
  assert.equal((await remove(l, typed.contact, staff, key)).state, "saved", "pressed twice");
  const kept = (await query("SELECT action::text, actor_user_id::text AS who, occurred_at IS NOT NULL AS dated FROM audit_log WHERE table_name='lease_parties' AND coalesce(new_row,old_row)->>'lease_id'=$1 AND coalesce(new_row,old_row)->>'contact_id'=$2 ORDER BY id", [l.id, typed.contact])).rows;
  assert.deepEqual(kept, [{ action: "insert", who: manager.userId, dated: true }, { action: "delete", who: staff.userId, dated: true }]);
  const options = await coTenantOptions(manager, l.id);
  assert.deepEqual(options.tenants.find(t => t.id === typed.contact), { id: typed.contact, name: typed.name, phone: typed.phone, email: typed.email, joined: false });
  assert.equal(options.tenants.find(t => t.id === l.main.contact)?.joined, true);
});

test("MGT-204-AC11: pressing twice, or two people at once, adds one person", async () => {
  const l = await lease(), typed = fresh(), same = input(l, typed);
  const [a, b] = await Promise.all([addCoTenant(staff, same), addCoTenant(staff, same)]);
  assert.deepEqual(a, b);
  assert.equal((await people(l.id)).length, 2);
  assert.equal((await one("SELECT count(*)::int AS n FROM contacts WHERE email=$1", [typed.email])).n, 1);
  const picked = await contact(false);
  const both = await Promise.all([addCoTenant(staff, input(l, { contactId: picked.contact })), addCoTenant(manager, input(l, { contactId: picked.contact }))]);
  assert.deepEqual(both.map(x => x.state).sort(), ["exists", "saved"]);
  assert.equal((await people(l.id)).length, 3);
});

test("MGT-204-AC5: adding while a signing is being sent: whichever is first wins, and no signing goes out without a tenant", async () => {
  const first = await lease({ status: "pending_signature", esign: "sent" }), prepared = await send(first);
  await add(first, fresh());
  await assert.rejects(flow.send(staff, prepared), "the text was prepared for one tenant");
  assert.equal((await one("SELECT count(*)::int AS n FROM esign_versions v JOIN esign_cases c ON c.id=v.case_id WHERE c.lease_id=$1 AND v.status<>'draft'", [first.id])).n, 0);

  const second = await lease({ status: "pending_signature", esign: "sent" });
  await flow.send(staff, await send(second));
  assert.equal((await addCoTenant(staff, input(second, fresh()))).state, "unfinished");
  // Sent while the addition waits for the lease: the addition reads the facts again and adds nobody.
  const third = await lease({ status: "pending_signature", esign: "sent" });
  const late = await during(async c => {
    await c.query("SELECT 1 FROM leases WHERE id=$1 FOR UPDATE", [third.id]);
    await draft(third, c);
  }, () => addCoTenant(staff, input(third, fresh())));
  assert.equal(late.state, "unfinished");
  assert.equal((await people(third.id)).length, 1);
});

test("MGT-204-AC10: removing while the person joins, or writes: they keep the lease; removed first, the link is dead", async () => {
  const l = await lease();
  for (let i = 0; i < 4; i++) {
    const typed = await contact(false);
    await add(l, { contactId: typed.contact });
    const sent = await issue({ contact: typed.contact, lease: l.id, kind: "tenant" } as Fixture);
    assert.ok(!sent.activated);
    const [join, out] = await Promise.all([web({ token: sent.token } as Fixture).catch(() => ({ ok: false })), remove(l, typed.contact)]);
    const on = (await people(l.id)).some(x => x.c === typed.contact), used = (await one("SELECT status::text FROM invitations WHERE contact_id=$1", [typed.contact])).status;
    assert.deepEqual([out.state, on, used], join.ok ? ["joined", true, "accepted"] : ["saved", false, "revoked"], `round ${i}`);
  }
  const p = await contact(true), thread = await id("INSERT INTO message_threads(org_id,kind,lease_id,property_id) VALUES($1,'lease',$2,$3) RETURNING id::text", [ORG_ID, l.id, l.property]);
  await add(l, { contactId: p.contact, confirmedJoined: true });
  const out = await during(c => c.query("INSERT INTO messages(org_id,thread_id,sender_user_id,sender_contact_id,body) VALUES($1,$2,$3,$4,'Fixture')", [ORG_ID, thread, p.s!.userId, p.contact]), () => remove(l, p.contact));
  assert.equal(out.state, "joined", "a message being written counts");
});

test("MGT-204-AC10: sent in the instant of the removal: a payment still counts, a message still arrives, a repair is refused, and the person can open none of it", async () => {
  const l = await lease(), p = await contact(true), c = new Client({ connectionString: clone.url });
  await add(l, { contactId: p.contact, confirmedJoined: true });
  p.s!.leaseId = l.id;
  const invoice = await id(`INSERT INTO invoices(org_id,property_id,lease_id,invoice_number,currency,due_date,period_start,period_end,status,source)
    VALUES($1,$2,$3,$4,'TWD',current_date+3,'2026-04-01','2026-04-30','open','one_off') RETURNING id::text`, [ORG_ID, l.property, l.id, randomUUID()]);
  await query("INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor) VALUES($1,$2,1,'rent','Rent',1850000,1850000)", [ORG_ID, invoice]);
  const thread = await id("INSERT INTO message_threads(org_id,kind,lease_id,property_id) VALUES($1,'lease',$2,$3) RETURNING id::text", [ORG_ID, l.id, l.property]);
  await query("INSERT INTO thread_participants(org_id,thread_id,contact_id) VALUES($1,$2,$3) ON CONFLICT DO NOTHING", [ORG_ID, thread, p.contact]);
  const day = (await one("SELECT (now() AT TIME ZONE 'Asia/Taipei')::date::text AS day")).day;
  await c.connect();
  let results: PromiseSettledResult<unknown>[];
  try {
    // The removal holds the lease and stops at the person's row; the three are past their first check and wait for the lease.
    await c.query("BEGIN");
    await c.query("SELECT 1 FROM lease_parties WHERE lease_id=$1 AND contact_id=$2 FOR SHARE", [l.id, p.contact]);
    const removing = remove(l, p.contact);
    removing.catch(() => {});
    await waiting(c);
    const sent = Promise.allSettled([
      recordPayment(p.s!, { leaseId: l.id, amountMajor: 18500, paidOn: day, last5: "12345", reference: "" }), postMessage(p.s!, thread, "Fixture"),
      createTicket(p.s!, { leaseId: l.id, category: "other", title: "Fixture", description: "Fixture" }),
    ]);
    for (let i = 0, blocked = 0; blocked < 4; i++) {
      assert.ok(i < 200, `${blocked} of 4 wait`);
      blocked = (await one("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=current_database() AND cardinality(pg_blocking_pids(pid))>0")).n;
      await new Promise(done => setTimeout(done, 25));
    }
    await c.query("COMMIT");
    assert.equal((await removing).state, "saved");
    results = await sent;
  } finally { await c.end(); }
  assert.deepEqual(results.map(x => x.status), ["fulfilled", "fulfilled", "rejected"], JSON.stringify(results.map(x => x.status === "rejected" ? String(x.reason?.key ?? x.reason) : "")));
  assert.equal((results[2] as PromiseRejectedResult).reason.key, "errors.forbidden");
  assert.equal((await one("SELECT count(*)::int AS n FROM maintenance_tickets WHERE lease_id=$1", [l.id])).n, 0);

  // The payment is a report like any other: staff see it on this lease and confirm it, and the bill is paid.
  const payment = (results[0] as PromiseFulfilledResult<{ paymentId: string }>).value.paymentId;
  assert.deepEqual(await rows(staff, "SELECT id::text FROM payments WHERE lease_id=$1 AND status='submitted'", [l.id]), [{ id: payment }]);
  await confirmPayment(staff, payment);
  assert.equal((await one("SELECT status::text FROM payments WHERE id=$1", [payment])).status, "confirmed");
  assert.equal((await one("SELECT status::text FROM invoices WHERE id=$1", [invoice])).status, "paid");
  assert.equal((await rows(staff, "SELECT id FROM messages WHERE thread_id=$1", [thread])).length, 1);
  assert.deepEqual(await rows(p.s!, "SELECT id FROM payments WHERE lease_id=$1 UNION ALL SELECT id FROM messages WHERE thread_id=$2 UNION ALL SELECT id FROM invoices WHERE lease_id=$1", [l.id, thread]), []);
  assert.equal((await tenantLeaseView(p.s!, l.id)).state, "empty");
});

test("MGT-204-AC10: the person opens the handover page, which takes the locks in the other order: staff are asked to try again, and then it works", async () => {
  const l = await lease(), p = await contact(true), c = new Client({ connectionString: clone.url });
  await add(l, { contactId: p.contact, confirmedJoined: true });
  await c.connect();
  try {
    await c.query("BEGIN; SET LOCAL deadlock_timeout='30s'");
    await c.query("SELECT 1 FROM lease_parties WHERE lease_id=$1 AND contact_id=$2 FOR SHARE", [l.id, p.contact]);
    const removing = assert.rejects(remove(l, p.contact), flowError("errors.busy"));
    await waiting(c);
    await c.query("SELECT 1 FROM leases WHERE id=$1 FOR SHARE", [l.id]);
    await removing;
    assert.equal((await people(l.id)).length, 2);
    await c.query("COMMIT");
  } finally { await c.end(); }
  assert.equal((await remove(l, p.contact)).state, "saved");
});

test("MGT-204: once a renewal was made from a lease, its people stay as they are and the page offers nothing", async () => {
  const l = await lease(), on = await add(l, fresh());
  await query(`INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,start_date,end_date,currency,rent_amount_minor,previous_lease_id)
    SELECT org_id,property_id,unit_id,target_unit_id,'draft',end_date+1,end_date+365,currency,rent_amount_minor,id FROM leases WHERE id=$1`, [l.id]);
  assert.equal((await card(l.id)).coTenants, undefined);
  await assert.rejects(addCoTenant(staff, input(l, fresh())), flowError("errors.notFound"));
  assert.deepEqual(await remove(l, on), { state: "stale" });
});

test("MGT-204, an imported lease from start to end: import, add, the person joins, both are asked about a vendor's visit", async () => {
  const mark = randomUUID().slice(0, 8);
  const saved = await commitImportBatch(staff, { fileName: `${mark}.csv`, rows: [{ line: 2, propertyName: `合成${mark}`, address: `台北市合成路${mark}號`, ownerName: `屋主${mark}`, ownerEmail: "", rentalMode: "整層", unitLabel: "5F", roomLabel: "",
    roomType: "", area: "", rent: "20000", tenantName: `租客${mark}`, tenantPhone: "0912345678", tenantEmail: "", startDate: "2026-06-01", endDate: "2033-05-31", deposit: "0", dueDay: "5", electricity: "", rate: "", billKwh: "", billAmount: "",
    opening: "", depositReason: "", rateReason: "", notes: "" }] });
  assert.deepEqual([saved.errors.filter(e => e.severity === "error"), saved.created.leases], [[], 1]);
  const l = await one("SELECT l.id::text, l.property_id::text AS property, lp.contact_id::text AS main FROM leases l JOIN properties p ON p.id=l.property_id JOIN lease_parties lp ON lp.lease_id=l.id WHERE p.name=$1", [`合成${mark}`]);
  const join = async (contactId: string, email = "") => {
    const sent = await issue({ contact: contactId, lease: l.id, kind: "tenant" } as Fixture);
    assert.ok(!sent.activated);
    // An imported tenant without an Email types one when they join.
    const joined = await acceptInvite(sent.token, "", password, "", meta, email, "", true, false, await provedJoin(sent.token, email || undefined));
    assert.ok(joined.ok, JSON.stringify(joined));
    return portalPerson(contactId, l.id);
  };
  const main = await join(l.main, `main-${mark}@example.com`), typed = fresh(), added = await add(l.id, typed), other = await join(added);
  for (const who of [main, other]) assert.ok((await tenantHomeLeases(who, true)).leases.some(x => x.lease_id === l.id));
  assert.equal((await tx(staff.userId, async c => (await c.query("SELECT count(*)::int AS n FROM lease_parties WHERE lease_id=$1 AND role IN ('primary','co_tenant')", [l.id])).rows[0].n, requireOrgScope(staff))), 2);
  // MGT-205-AC5: a repair that staff enter asks which of the two called, whoever that is gives the times, and only they see them.
  const names = [{ contactId: l.main, name: `租客${mark}` }, { contactId: added, name: typed.name }];
  assert.deepEqual((await leaseTenants(staff))[l.id], names, "the main tenant first");
  const enter = (contactId: string | null) => createTicket(staff, { leaseId: l.id, category: "plumbing", title: "Fixture", description: "" }, undefined, undefined, { requestId: randomUUID(), contactId, slots: ["weekend"], asked: true });
  await assert.rejects(enter(null), flowError("errors.required"));
  for (const [contactId, theirs, another] of [[l.main, main, other], [added, other, main]] as const) {
    const visit = await enter(contactId);
    assert.deepEqual((await tenantRecordedAnswer(theirs, l.id, visit))?.slots, ["weekend"]);
    await assert.rejects(tenantRecordedAnswer(another, l.id, visit));
  }
  // MGT-204-AC9b: each repair is its own person's.
  const ticket = await createTicket(main, { leaseId: l.id, category: "plumbing", title: "Fixture", description: "Private description" }, { choice: "authorised_entry", slots: [], requestId: randomUUID() });
  assert.equal((await tenantRepairView(main, l.id, ticket)).state, "progress");
  const theirs = await tenantRepairView(other, l.id, ticket);
  assert.equal(theirs.state, "list");
  assert.ok(!JSON.stringify(theirs).includes("Private description"));
});
