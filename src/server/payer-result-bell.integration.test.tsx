import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import test, { mock } from "node:test";
import nextHeaders from "next/headers";
import React from "react";
import { prerenderToNodeStream } from "react-dom/static";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { Client } from "pg";
import { POST as openEntry } from "../app/api/notification-center/open/route";
import EndedLeasePage from "../app/t/history/[leaseId]/page";
import TenantPayPage from "../app/t/pay/page";
import { rejectReport } from "./b169-reject";
import { buildStoredConsent } from "./consent";
import { confirmPayment, recordPayment, reversePayment } from "./domain";
import { ORG2_ID, ORG_ID, USERS } from "./ids";
import { centerSessionItems, centerSessionOpen, centerSessionPage } from "./notification-center";
import { resetAndSeed } from "./seed";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import { tenantPaymentHistory } from "./tenant-payment-history";
import type { Session } from "./types";

// TEN-53-AC7 with 2A: whoever reported a payment reads its result in the bell, also as an occupant, and the entry opens a page they
// can read: the real open route and the real pages. Nobody else gets an entry. Synthetic data only.
disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const origin = "http://127.0.0.1:43124", LINE = 'data-testid="notification-context"', DEEP = 'data-testid="notification-denied"';
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
type Person = { s: Session; contact: string; cookie: string };
type Role = "primary" | "co_tenant" | "occupant";
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined, db: Client, manager: Session;
const jar = new Map<string, string>(), mocks: { mock: { restore(): void } }[] = [];
const runtime = globalThis as typeof globalThis & { React?: typeof React }, previousReact = runtime.React;
const q = async <T extends object>(sql: string, values: unknown[] = []) => (await db.query(sql, values)).rows as T[];
const add = async (sql: string, values: unknown[]) => (await q<{ id: string }>(`${sql} RETURNING id::text`, values))[0].id;

async function person(userId: string, contact: string, kind: "tenant" | "staff", role: Session["role"] = null, orgId = ORG_ID): Promise<Person> {
  const cookie = randomUUID(), sessionId = randomUUID(), consent = buildStoredConsent(kind === "staff" ? "signup" : "portal");
  await q("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '2 hours')", [sessionId, userId, sha(cookie)]);
  await q("INSERT INTO consents(user_id,accepted_at,terms_version,privacy_version,source) VALUES($1,$2,$3,$4,$5)", [userId, consent.accepted_at, consent.terms_version, consent.privacy_version, consent.source]);
  return { cookie, contact, s: { userId, sessionId, email: "", name: "Synthetic", kind, role, orgId, liveOrgId: orgId, environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null, consent } };
}
async function tenant(orgId = ORG_ID): Promise<Person> {
  const user = randomUUID();
  await q("INSERT INTO auth.users(id,email,role,aud) VALUES($1,$2,'authenticated','authenticated')", [user, `${user}@example.test`]);
  return person(user, await add("INSERT INTO contacts(org_id,user_id,is_tenant,display_name) VALUES($1,$2,true,'Synthetic tenant')", [orgId, user]), "tenant", null, orgId);
}
/** One running lease with a main tenant, a second signer and two occupants, and a bill of NT$9,000. */
async function home() {
  const property = await add("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,$2,'TW','TWD','Asia/Taipei')", [ORG_ID, `Synthetic home ${randomUUID().slice(0, 8)}`]);
  const unit = await add("INSERT INTO units(org_id,property_id,label) VALUES($1,$2,'3F')", [ORG_ID, property]);
  const lease = await add("INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,end_date,currency,rent_amount_minor) VALUES($1,$2,$3,$3,'active','imported','2026-01-01','2090-12-31','TWD',0)", [ORG_ID, property, unit]);
  const who = { main: await tenant(), signer: await tenant(), occupant: await tenant(), roommate: await tenant() };
  for (const [name, role] of [["main", "primary"], ["signer", "co_tenant"], ["occupant", "occupant"], ["roommate", "occupant"]] as [keyof typeof who, Role][])
    await q("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,$4)", [ORG_ID, lease, who[name].contact, role]);
  const bill = await add("INSERT INTO invoices(org_id,property_id,lease_id,invoice_number,currency,due_date,period_start,period_end,status) VALUES($1,$2,$3,$4,'TWD','2026-04-05','2026-04-01','2026-04-30','open')", [ORG_ID, property, lease, randomUUID()]);
  await q("INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor) VALUES($1,$2,1,'rent','Synthetic rent',900000,900000)", [ORG_ID, bill]);
  return { ...who, lease, property };
}
// Every report has its own amount and day: equal ones within a week are asked about (MGT-226).
let day = 0;
const report = async (p: Person, leaseId: string, amountMajor: number) => (await recordPayment(p.s, { leaseId, amountMajor, paidOn: new Date(Date.UTC(2026, 0, 1 + 9 * day++)).toISOString().slice(0, 10), last5: "12345", reference: "" })).paymentId;
const confirm = (id: string) => confirmPayment(manager, id);
let accountant: Session;
const takeBack = (id: string) => reversePayment(accountant, id, "Synthetic reason");
const refuse = async (id: string) => assert.deepEqual(await rejectReport(manager, { paymentId: id, reason: "Synthetic reason" }), { ok: true });
/** What the bell's tables hold about a payment. */
const entries = (payment: string) => q<{ kind: string; persona: string; contact: string }>(`SELECT e.kind,r.persona,r.contact_id::text AS contact FROM app.b017_occurrences o
  JOIN app.b028_center_events e ON e.org_id=o.org_id AND e.neutral_source_id=o.id JOIN app.b028_center_recipients r ON r.org_id=e.org_id AND r.event_id=e.id WHERE o.payment_id=$1 ORDER BY e.occurred_at`, [payment]);
async function bell(p: Person) {
  const page = (await centerSessionPage(p.s)).items, older = (await centerSessionItems(p.s)).items;
  assert.deepEqual(older.map((i) => i.recipient_id), page.map((i) => i.recipient_id), "the older list has the same entries");
  return page;
}
async function html(node: unknown) {
  const router = { back() {}, forward() {}, refresh() {}, push() {}, replace() {}, prefetch() {} } as never;
  const { prelude } = await prerenderToNodeStream(<AppRouterContext.Provider value={router}>{node as React.ReactNode}</AppRouterContext.Provider>);
  let out = ""; for await (const chunk of prelude) out += chunk.toString(); return out;
}
/** Presses the entry as this person and follows it to the page it ends on. */
async function press(p: Person, recipient: string) {
  jar.clear(); jar.set("condola_session", p.cookie); jar.set("condola_org", ORG_ID); jar.set("condola_portal_role", "tenant");
  const response = await openEntry(new Request(`${origin}/api/notification-center/open`, { method: "POST", headers: { origin, "content-type": "application/x-www-form-urlencoded" }, body: `recipientId=${recipient}` }), undefined as never);
  assert.equal(response.status, 303);
  for (const cookie of response.headers.getSetCookie()) { const [pair] = cookie.split(";"), [k, v] = pair.split("="); jar.set(k, decodeURIComponent(v)); }
  let location = response.headers.get("location")!;
  for (let hop = 0; hop < 3; hop++) {
    const url = new URL(location, origin), searchParams = Promise.resolve(Object.fromEntries(url.searchParams)), ended = /^\/t\/history\/([0-9a-f-]+)$/.exec(url.pathname);
    if (!ended && url.pathname !== "/t/pay") return { location, page: "" };
    try { return { location, page: await html(ended ? await EndedLeasePage({ params: Promise.resolve({ leaseId: ended[1] }), searchParams }) : await TenantPayPage({ searchParams } as never)) }; } catch (error) {
      const to = /^NEXT_REDIRECT;[a-z]+;([^;]+);\d+;$/.exec(String((error as { digest?: string }).digest));
      if (!to) throw error;
      location = to[1];
    }
  }
  throw new Error("too many redirects");
}
/** The person has exactly these results, and each entry opens a page with the amount of that payment. */
async function reads(p: Person, wanted: { payment: string; kind: string; amount: string }[], notAmounts: string[] = [], at = "/t/pay") {
  const page = await bell(p);
  wanted = [...wanted].reverse(); // Spec-Change: PLT-43-AC9, the newest stands first; the calls name them as they happened.
  assert.deepEqual(page.map((i) => i.kind), wanted.map((w) => w.kind), "the results this person reads");
  for (const [i, item] of page.entries()) {
    assert.deepEqual([item.title, item.lines, item.unit_label], [undefined, undefined, null], "the entry has the fixed sentence, the home's name and the time, no amount and no person");
    const dest = (await centerSessionOpen(p.s, item.recipient_id))?.destination;
    assert.deepEqual([dest?.kind, dest?.ref], ["payment", wanted[i].payment]);
    const opened = await press(p, item.recipient_id);
    assert.ok(new URL(opened.location, origin).pathname.startsWith(at), `opens ${at}`);
    assert.ok(opened.page.includes(LINE) || wanted[i].kind === "payment_rejected", "the page says what it was opened for");
    assert.ok(!opened.page.includes(DEEP) && opened.page.includes(wanted[i].amount), "the page shows the payment the entry is about");
    for (const other of notAmounts) assert.ok(!opened.page.includes(other), `nobody else's ${other}`);
  }
}
const FLAGS = ["notification_center_v2", "brand_v2", "brand_v3", "tenant_payment_history", "handoff_notifications_v3", "notification_events_v2"];
test.before(async () => {
  clone = await cloneTestDatabase(); db = new Client({ connectionString: process.env.DATABASE_URL }); await db.connect();
  // Before the first row: statistics the database takes by itself in between change its plans, and with them the rows the last test counts.
  for (const { t } of await q<{ t: string }>("SELECT c.oid::regclass::text t FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE c.relkind='r' AND n.nspname IN ('app','public')")) await q(`ALTER TABLE ${t} SET (autovacuum_enabled=false)`);
  const demo = process.env.DEMO_MODE, key = process.env.ID_DOC_ENCRYPTION_KEY; delete process.env.BRAND_V2;
  try { process.env.DEMO_MODE = "true"; process.env.ID_DOC_ENCRYPTION_KEY = randomBytes(32).toString("hex"); await resetAndSeed(); } finally {
    if (demo === undefined) delete process.env.DEMO_MODE; else process.env.DEMO_MODE = demo; if (key === undefined) delete process.env.ID_DOC_ENCRYPTION_KEY; else process.env.ID_DOC_ENCRYPTION_KEY = key;
  }
  // Taken while the company has almost no payments: with these, a careless question goes through all of the company's payments.
  await q("ANALYZE");
  for (const key2 of FLAGS) {
    await q("INSERT INTO platform_settings(key,value) VALUES($1,jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($2::text,$3::text))) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value", [key2, ORG_ID, ORG2_ID]);
    await q("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object($2::text,true),plan_tier='beta' WHERE id=ANY($1::uuid[])", [[ORG_ID, ORG2_ID], key2]);
  }
  await results(true);
  manager = (await person(USERS.manager, "", "staff", "manager")).s; accountant = (await person(USERS.accountant, "", "staff", "accountant")).s;
  mocks.push(mock.method(nextHeaders, "cookies", async () => ({ get: (k: string) => jar.has(k) ? { value: jar.get(k)! } : undefined, set() {}, delete() {}, has: (k: string) => jar.has(k), getAll: () => [] }) as never),
    mock.method(nextHeaders, "headers", async () => new Headers({ "x-pathname": "/t" }) as never));
  runtime.React = React;
});
test.after(async () => { runtime.React = previousReact; for (const m of mocks) m.mock.restore(); try { await db?.end(); } finally { await clone?.cleanup(); } });

test("everybody who reported a payment reads its result, and only theirs", async () => {
  const f = await home(), far = await tenant(ORG2_ID);
  const paid = { main: await report(f.main, f.lease, 1111), signer: await report(f.signer, f.lease, 1222), occupant: await report(f.occupant, f.lease, 1333) };
  await confirm(paid.main); await refuse(paid.signer); await confirm(paid.occupant);
  assert.deepEqual(await entries(paid.occupant), [{ kind: "payment_confirmed", persona: "tenant", contact: f.occupant.contact }], "the occupant who reported the payment gets the entry");
  assert.deepEqual(await entries(paid.main), [{ kind: "payment_confirmed", persona: "tenant", contact: f.main.contact }]);
  assert.deepEqual(await entries(paid.signer), [{ kind: "payment_rejected", persona: "tenant", contact: f.signer.contact }]);
  await reads(f.main, [{ payment: paid.main, kind: "payment_confirmed", amount: "1,111" }]);
  await reads(f.signer, [{ payment: paid.signer, kind: "payment_rejected", amount: "1,222" }]);
  // 2A: an occupant reads their own payment and the total due, no amount of anybody else.
  await reads(f.occupant, [{ payment: paid.occupant, kind: "payment_confirmed", amount: "1,333" }], ["1,111", "1,222"]);
  assert.deepEqual(await bell(f.roommate), [], "another occupant of the same home");
  assert.deepEqual(await bell(far), [], "another company");
  // The entry of one person can't be opened by another, in the same home or in another company.
  const [mine] = await bell(f.occupant);
  for (const other of [f.main, f.signer, f.roommate, far]) assert.equal(await centerSessionOpen(other.s, mine.recipient_id), null);
});

/** `payment_results_v2` decides which older messages go out beside the bell; the first partner has it on. */
async function results(on: boolean) {
  await q("UPDATE platform_settings SET value=jsonb_build_object('enabled',$1::boolean,'allowed_org_ids',jsonb_build_array($2::text)) WHERE key='payment_results_v2'", [on, ORG_ID]);
  await q("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object('payment_results_v2',$2::boolean) WHERE id=$1", [ORG_ID, on]);
}
for (const on of [false, true]) test(`two results in a row: one entry each and none twice, payment_results_v2 ${on ? "on" : "off"}`, async () => {
  await results(on);
  try {
    const f = await home(), first = await report(f.occupant, f.lease, 1444), tables = ["app.b017_occurrences", "app.b028_center_events", "app.b028_center_recipients"];
    const count = () => Promise.all(tables.map(async (t) => (await q<{ n: number }>(`SELECT count(*)::int AS n FROM ${t}`))[0].n));
    const start = await count();
    await refuse(first); await refuse(first);
    const second = await report(f.occupant, f.lease, 1555);
    await confirm(second); await confirm(second);
    const end = await count();
    assert.deepEqual(end.map((n, k) => n - start[k]), [2, 2, 2], "two results: two rows in each of the bell's tables");
    // The older notice goes to the main tenant, as before.
    assert.deepEqual(await q("SELECT id FROM public.notifications WHERE lease_id=$1 AND recipient_contact_id<>$2", [f.lease, f.main.contact]), []);
    await reads(f.occupant, [{ payment: first, kind: "payment_rejected", amount: "1,444" }, { payment: second, kind: "payment_confirmed", amount: "1,555" }]);
    // Two people press at the same moment: one result, one entry.
    const third = await report(f.occupant, f.lease, 1666);
    await Promise.allSettled([confirm(third), confirm(third)]);
    if ((await entries(third)).length === 0) await confirm(third);
    assert.equal((await entries(third)).length, 1);
  } finally { await results(true); }
});

test("after the lease has ended: an entry that opens the ended lease's own page; none where no page opens", async () => {
  const f = await home(), of = { signer: await report(f.signer, f.lease, 1777), occupant: await report(f.occupant, f.lease, 1888) };
  await q("UPDATE leases SET status='ended' WHERE id=$1", [f.lease]);
  await confirm(of.signer); await refuse(of.occupant);
  await reads(f.signer, [{ payment: of.signer, kind: "payment_confirmed", amount: "1,777" }], [], `/t/history/${f.lease}`);
  await reads(f.occupant, [{ payment: of.occupant, kind: "payment_rejected", amount: "1,888" }], ["1,777"], `/t/history/${f.lease}`);
  // A lease that was cut short has no payment page: an occupant gets no entry that leads nowhere, and the older one goes.
  const cut = await home(), before = await report(cut.occupant, cut.lease, 1999), later = await report(cut.occupant, cut.lease, 2111);
  await confirm(before); assert.equal((await bell(cut.occupant)).length, 1);
  await q("UPDATE leases SET status='terminated' WHERE id=$1", [cut.lease]);
  await confirm(later);
  assert.deepEqual([await entries(later), await bell(cut.occupant)], [[], []]);
});

test("removed from the lease: nothing new, and the older entry goes; back on it with another account: nothing of before", async () => {
  for (const name of ["occupant", "signer"] as const) {
    const f = await home(), old = await report(f[name], f.lease, 2222), open = await report(f[name], f.lease, 2333);
    await confirm(old); assert.equal((await bell(f[name])).length, 1);
    await q("DELETE FROM lease_parties WHERE lease_id=$1 AND contact_id=$2", [f.lease, f[name].contact]);
    await confirm(open);
    assert.deepEqual([await entries(open), await bell(f[name])], [[], []], name);
  }
  // Now a tenant's contact belongs to another account: it didn't report the payment, and the page doesn't list it.
  const f = await home(), open = await report(f.occupant, f.lease, 2444), user = randomUUID();
  await q("INSERT INTO auth.users(id,email,role,aud) VALUES($1,$2,'authenticated','authenticated')", [user, `${user}@example.test`]);
  await q("UPDATE contacts SET user_id=$2 WHERE id=$1", [f.occupant.contact, user]);
  await confirm(open);
  assert.deepEqual(await entries(open), []);
});

test("a payment that staff entered or a signer reported gives an occupant nothing, and what the table refuses", async () => {
  const f = await home();
  const byHand = await recordPayment(manager, { leaseId: f.lease, amountMajor: 2555, paidOn: "2026-04-03", last5: "12345", reference: "", requestId: randomUUID() });
  assert.deepEqual(await entries(byHand.paymentId), [{ kind: "payment_confirmed", persona: "tenant", contact: f.main.contact }], "as before: the main tenant");
  assert.deepEqual([(await bell(f.occupant)).length, (await bell(f.signer)).length], [0, 0]);
  await takeBack(byHand.paymentId);
  assert.deepEqual((await entries(byHand.paymentId)).map((e) => [e.kind, e.contact]), [["payment_confirmed", f.main.contact], ["payment_reversed", f.main.contact]]);
  // A signer's report, all three results: the occupants read none of them.
  const one = await report(f.signer, f.lease, 1212), two = await report(f.signer, f.lease, 1313);
  await confirm(one); await takeBack(one); await refuse(two);
  assert.deepEqual((await bell(f.signer)).map((i) => i.kind), ["payment_rejected", "payment_reversed", "payment_confirmed"]); // Spec-Change: PLT-43-AC9, newest first.
  assert.deepEqual([await bell(f.occupant), await bell(f.roommate)], [[], []]);
  // Written past the app, in the transaction of the result: only the person who reported it, only for a result.
  const attempt = async (row: { kind?: string; source?: string; payer?: Person; by?: Person; to?: Person }) => {
    const { kind = "payment_confirmed", source = "tenant_portal", payer = f.occupant, by = payer, to = payer } = row;
    await db.query("BEGIN");
    try {
      const payment = await add("INSERT INTO payments(org_id,property_id,lease_id,payer_contact_id,currency,amount_minor,paid_on,method,status,source,submitted_by,confirmed_by,confirmed_at,rejected_reason) VALUES($1,$2,$3,$4,'TWD',100,'2026-04-03','bank_transfer',$5::payment_status,$6,$7,$8,now(),'Synthetic')",
        [ORG_ID, f.property, f.lease, payer.contact, kind.slice(8), source, by.s.userId, USERS.admin]);
      const [o] = await q<{ id: string; at: string }>("INSERT INTO app.b017_occurrences(org_id,lease_id,payment_id,kind,occurrence_key,actor_id,payer_contact_id,payer_principal_user_id,occurred_at) VALUES($1,$2,$3,$4,$4,$5,$6,$7,clock_timestamp()) RETURNING id::text,occurred_at::text AS at",
        [ORG_ID, f.lease, payment, kind, USERS.admin, payer.contact, payer.s.userId]);
      const event = await add("INSERT INTO app.b028_center_events(org_id,kind,neutral_source_id,occurred_at) VALUES($1,$2,$3,$4)", [ORG_ID, kind, o.id, o.at]);
      await q("INSERT INTO app.b028_center_recipients(org_id,event_id,persona,principal_user_id,contact_id) VALUES($1,$2,'tenant',$3,$4)", [ORG_ID, event, to.s.userId, to.contact]);
      return "written";
    } catch (error) { return `${(error as { code?: string }).code} ${(error as Error).message}`; } finally { await db.query("ROLLBACK"); }
  };
  // With payment_results_v2 on, the database takes a result only from the app itself: off, only the bell's own rule can refuse.
  await results(false);
  try { for (const kind of ["payment_confirmed", "payment_rejected", "payment_reversed"]) {
    assert.equal(await attempt({ kind }), "written", kind);
    assert.equal(await attempt({ kind, payer: f.main, source: "manager_entry", by: { ...f.main, s: manager } }), "written", `${kind}, as before`);
    for (const [what, row] of Object.entries({ "another occupant": { to: f.roommate }, "the main tenant": { to: f.main }, "a signer's report": { payer: f.main, to: f.occupant },
      "entered by staff": { source: "manager_entry" }, "sent by the main tenant": { by: f.main }, "sent by staff": { by: { ...f.main, s: manager } } }))
      assert.equal(await attempt({ kind, ...row }), "23514 Invalid recipient", `${kind}, ${what}`);
  } } finally { await results(true); }
  const may = await q<{ role: string; ok: boolean }>("SELECT r AS role, has_function_privilege(r,'app.occupant_payment_result(uuid,uuid,uuid,uuid)','EXECUTE') AS ok FROM unnest(ARRAY['anon','authenticated','service_role']) r");
  assert.deepEqual(may.map((m) => m.ok), [false, false, false], "nobody else can ask the rule");
});

/** The newest entry about each payment, and the state the payment page shows for it. */
async function newestAndPage(p: Person, lease: string) {
  const newest: Record<string, string> = {}, page: Record<string, string> = {};
  for (const item of await bell(p)) newest[(await centerSessionOpen(p.s, item.recipient_id))!.destination!.ref] ??= item.kind.slice(8); // Newest first (PLT-43-AC9).
  const history = await tenantPaymentHistory(p.s, lease, { view: "current" });
  assert.equal(history.state, "ready"); if (history.state === "ready") for (const r of history.reports) page[r.id] = r.status;
  return { newest, page };
}
test("taken back and confirmed again: the newest entry about each payment is what the page says", async () => {
  // The same payment is never confirmed twice: the tenant reports it again.
  const f = await home(), first = await report(f.occupant, f.lease, 3111);
  await confirm(first); await takeBack(first);
  await assert.rejects(confirm(first)); assert.equal((await entries(first)).length, 2, "no third entry about it");
  const again = await report(f.occupant, f.lease, 3111); await confirm(again);
  assert.deepEqual(await newestAndPage(f.occupant, f.lease), { newest: { [first]: "reversed", [again]: "confirmed" }, page: { [first]: "reversed", [again]: "confirmed" } });
  await reads(f.occupant, [{ payment: first, kind: "payment_confirmed", amount: "3,111" }, { payment: first, kind: "payment_reversed", amount: "3,111" }, { payment: again, kind: "payment_confirmed", amount: "3,111" }]);
  assert.equal((await bell(f.occupant))[0].kind, "payment_confirmed"); // Spec-Change: PLT-43-AC9, the newest is the first, not the last.
  // The other way round: the second report is confirmed before the first one is taken back.
  const g = await home(), a = await report(g.occupant, g.lease, 3222), b = await report(g.occupant, g.lease, 3333);
  await confirm(a); await confirm(b); await takeBack(a);
  assert.deepEqual(await newestAndPage(g.occupant, g.lease), { newest: { [a]: "reversed", [b]: "confirmed" }, page: { [a]: "reversed", [b]: "confirmed" } });
});

test("the same second, and entries written in another order than the results: the list goes by when it happened", async () => {
  const f = await home(), at = (ms: number) => `2026-12-23 12:00:00.${String(ms).padStart(3, "0")}+00`, payments: string[] = [];
  const put = (payment: string, kind: string, ms: number) => q(`WITH o AS (INSERT INTO app.b017_occurrences(org_id,lease_id,payment_id,kind,occurrence_key,actor_id,payer_contact_id,payer_principal_user_id,occurred_at) VALUES($1,$2,$3,$4,$4,$5,$6,$7,$8) RETURNING id,occurred_at)
    SELECT id::text FROM o`, [ORG_ID, f.lease, payment, `payment_${kind}`, USERS.admin, f.occupant.contact, f.occupant.s.userId, at(ms)]).then(async ([o]) => {
      const event = await add("INSERT INTO app.b028_center_events(org_id,kind,neutral_source_id,occurred_at) VALUES($1,$2,$3,$4)", [ORG_ID, `payment_${kind}`, (o as { id: string }).id, at(ms)]);
      await q("INSERT INTO app.b028_center_recipients(org_id,event_id,persona,principal_user_id,contact_id) VALUES($1,$2,'tenant',$3,$4)", [ORG_ID, event, f.occupant.s.userId, f.occupant.contact]);
    });
  // An entry is only accepted in the transaction that gives the payment this result (b017_occurrence_commit_valid), so one payment's
  // entries can't be written in the wrong order; those about two payments can. The app's own guard on results is off for this.
  const together = async (work: () => Promise<void>) => { await db.query("BEGIN"); try { await work(); await db.query("COMMIT"); } catch (error) { await db.query("ROLLBACK"); throw error; } };
  await results(false);
  try {
    await together(async () => {
      for (const n of [1, 2]) payments.push(await add("INSERT INTO payments(org_id,property_id,lease_id,payer_contact_id,currency,amount_minor,paid_on,method,status,source,submitted_by,submitted_at,confirmed_by,confirmed_at) VALUES($1,$2,$3,$4,'TWD',$5,'2026-04-03','bank_transfer','confirmed','tenant_portal',$6,now(),$7,now())",
        [ORG_ID, f.property, f.lease, f.occupant.contact, n * 100, f.occupant.s.userId, USERS.admin]));
      await put(payments[1], "confirmed", 300); await put(payments[0], "confirmed", 100);
    });
    await together(async () => { await q("UPDATE payments SET status='reversed' WHERE id=$1", [payments[0]]); await put(payments[0], "reversed", 200); });
  } finally { await results(true); }
  assert.deepEqual((await bell(f.occupant)).map((i) => i.kind), ["payment_confirmed", "payment_reversed", "payment_confirmed"]);
  assert.deepEqual(await newestAndPage(f.occupant, f.lease), { newest: { [payments[0]]: "reversed", [payments[1]]: "confirmed" }, page: { [payments[0]]: "reversed", [payments[1]]: "confirmed" } });
});

test("the list reads only the payments its entries are about, however many the company has", async () => {
  const f = await home(), mine: string[] = [];
  for (const amount of [1011, 1022, 1033]) { mine.push(await report(f.occupant, f.lease, amount)); await confirm(mine[mine.length - 1]); }
  const read = async () => {
    await db.query("BEGIN");
    try {
      await db.query("SELECT set_config('request.jwt.claim.sub',$1,true)", [f.occupant.s.userId]);
      const rows = async () => Number((await q<{ n: string }>("SELECT coalesce(sum(seq_tup_read+idx_tup_fetch),0) AS n FROM pg_stat_xact_all_tables WHERE relid='public.payments'::regclass"))[0].n), from = await rows();
      const list = await q("SELECT * FROM app.b064_center_session($1,$1,'live',$2,'tenant',NULL)", [ORG_ID, f.occupant.s.sessionId]);
      return { entries: list.length, payments: (await rows()) - from };
    } finally { await db.query("ROLLBACK"); }
  };
  await q("INSERT INTO payments(org_id,property_id,lease_id,payer_contact_id,currency,amount_minor,paid_on,method,status,source,submitted_by) SELECT $1,$2,$3,$4,'TWD',100,date '2026-01-01','bank_transfer','submitted','tenant_portal',$5 FROM generate_series(1,3000)", [ORG_ID, f.property, f.lease, f.main.contact, f.main.s.userId]);
  for (const statistics of ["old", "fresh"]) {
    if (statistics === "fresh") await q("ANALYZE payments");
    const seen = await read(); assert.equal(seen.entries, 3); assert.ok(seen.payments <= 6, `${statistics} statistics: ${seen.payments} payments read for 3 entries`);
  }
});
