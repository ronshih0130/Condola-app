import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { ORG_ID, ORG2_ID, USERS } from "./ids";
import { resetAndSeed } from "./seed";
import { CenterDeniedError, centerSessionOpen, centerSessionPage } from "./notification-center";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";

// Spec-Change: J7 step 5 (OWN-29, MGT-26): owner bell row for a new report version.
// Cloned disposable database; synthetic data only. Nothing is sent: this kind never gets a delivery row.
disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;
let db: Client;
const brandEnv = process.env.BRAND_V2;
const PUSH = ["notification_delivery_v2", "line_repair_push", "line_dispatch_push", "line_rent_push"];
type Owner = { contact: string; user: string; property: string; propertyName: string; session: Session };

async function setPlatform(key: string, value: unknown) {
  await db.query(`INSERT INTO public.platform_settings(key,value) VALUES($1,$2::jsonb) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value`,
    [key, JSON.stringify(value)]);
}
async function orgFlags(org: string, patch: Record<string, unknown>) {
  await db.query("UPDATE public.organizations SET feature_flags=feature_flags||$2::jsonb WHERE id=$1", [org, JSON.stringify(patch)]);
}
async function flag(key: string, enabled: boolean, org = ORG_ID) {
  await setPlatform(key, { enabled, allowed_org_ids: [org] });
  await orgFlags(org, { [key]: enabled });
}
async function noticeFlags(enabled: boolean, push = false) {
  for (const key of ["handoff_notifications_v3", "notification_center_v2"]) await flag(key, enabled);
  for (const key of PUSH) await flag(key, push);
}
async function ownerSession(user: string, org = ORG_ID): Promise<Session> {
  const sessionId = randomUUID();
  await db.query("INSERT INTO public.auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')",
    [sessionId, user, sha(randomUUID())]);
  return { userId: user, sessionId, kind: "owner", role: null, orgId: org, liveOrgId: org, environment: "live", locale: "zh-TW",
    calendar: "gregorian", leaseId: null, email: "owner@example.test", name: "Synthetic owner" } as Session;
}
async function owners(org = ORG_ID): Promise<Owner[]> {
  const rows = (await db.query<{ contact: string; user: string; property: string; name: string }>(
    `SELECT DISTINCT ON (c.id) c.id::text contact,c.user_id::text "user",p.id::text property,p.name
       FROM public.property_owners po JOIN public.contacts c ON c.org_id=po.org_id AND c.id=po.owner_contact_id
       JOIN public.properties p ON p.org_id=po.org_id AND p.id=po.property_id
      WHERE po.org_id=$1 AND c.user_id IS NOT NULL AND c.is_owner AND c.archived_at IS NULL
        AND po.effective_from<=current_date AND (po.effective_to IS NULL OR po.effective_to>current_date)
      ORDER BY c.id,p.name,p.id`, [org])).rows;
  const out: Owner[] = [];
  for (const r of rows) {
    await db.query("UPDATE public.contacts SET locale='zh-TW' WHERE id=$1", [r.contact]);
    out.push({ contact: r.contact, user: r.user, property: r.property, propertyName: r.name, session: await ownerSession(r.user, org) });
  }
  return out;
}
let year = 2090;
/** An issued owner report (version 1), inserted the way generateStatement writes it; lines name its properties. */
async function issue(owner: { contact: string }, properties: string[], org = ORG_ID, status = "issued") {
  year += 1;
  const id = (await db.query<{ id: string }>(`INSERT INTO public.owner_statements(org_id,owner_contact_id,currency,period_start,period_end,status,
      opening_balance_minor,closing_balance_minor,issued_at)
    VALUES($1,$2,'TWD',make_date($3,10,1),make_date($3,10,31),$4::statement_status,0,0,CASE WHEN $5 THEN now() END) RETURNING id::text`,
  [org, owner.contact, year, status, status === "issued"])).rows[0].id;
  for (const property of properties) {
    await db.query(`INSERT INTO public.owner_statement_lines(org_id,statement_id,property_id,line_type,description,amount_minor)
      VALUES($1,$2,$3,'rent','Synthetic',1000)`, [org, id, property]);
  }
  return id;
}
async function version(statement: string, no = 2, org = ORG_ID) {
  const actor = (await db.query<{ id: string }>("SELECT user_id::text id FROM public.org_members WHERE org_id=$1 AND status='active' ORDER BY id LIMIT 1", [org])).rows[0].id;
  return (await db.query<{ id: string }>(`INSERT INTO app.b014_statement_versions(org_id,statement_id,version_no,request_id,reason,actor_user_id,snapshot,closing_minor,fingerprint)
    VALUES($1,$2,$3,gen_random_uuid(),'Synthetic correction',$4,'{}'::jsonb,0,'fp') RETURNING id::text`, [org, statement, no, actor])).rows[0].id;
}
async function events(statement: string) {
  return (await db.query<{ id: string; source_table: string; kind: string }>(
    `SELECT e.id::text,e.source_table,e.kind FROM app.b120_handoff_events e
      WHERE e.source_id=$1 OR e.source_id IN (SELECT v.id FROM app.b014_statement_versions v WHERE v.statement_id=$1) ORDER BY e.admitted_at,e.id`, [statement])).rows;
}
async function recipients(event: string) {
  return (await db.query<{ id: string; persona: string; contact_id: string; principal_id: string | null; preference_key: string }>(
    "SELECT id::text,persona,contact_id::text,principal_id::text,preference_key FROM app.b120_handoff_recipients WHERE event_id=$1", [event])).rows;
}
async function bellRows(event: string) {
  return (await db.query<{ id: string; persona: string; principal: string }>(
    `SELECT ent.id::text,ent.persona,ent.principal_user_id::text principal FROM app.b028_center_recipients ent
      JOIN app.b028_center_events ce ON ce.id=ent.event_id AND ce.org_id=ent.org_id WHERE ce.b120_event_id=$1`, [event])).rows;
}
async function outbound(event: string) {
  const deliveries = (await db.query<{ n: number }>(`SELECT count(*)::int n FROM app.b120_handoff_deliveries d
    JOIN app.b120_handoff_recipients r ON r.org_id=d.org_id AND r.id=d.recipient_id WHERE r.event_id=$1`, [event])).rows[0].n;
  const deliverable = (await db.query<{ n: number }>(`SELECT count(*)::int n FROM app.b120_handoff_recipients r
    WHERE r.event_id=$1 AND app.b120_deliverable(r.org_id,r.id,false)`, [event])).rows[0].n;
  return { deliveries, deliverable };
}
const itemFor = async (owner: Owner, recipient: string) => (await centerSessionPage(owner.session)).items.find(i => i.recipient_id === recipient);

test.before(async () => {
  clone = await cloneTestDatabase();
  db = new Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  const demo = process.env.DEMO_MODE, key = process.env.ID_DOC_ENCRYPTION_KEY;
  try {
    process.env.DEMO_MODE = "true";
    process.env.ID_DOC_ENCRYPTION_KEY = randomBytes(32).toString("hex");
    await resetAndSeed();
  } finally {
    if (demo === undefined) delete process.env.DEMO_MODE; else process.env.DEMO_MODE = demo;
    if (key === undefined) delete process.env.ID_DOC_ENCRYPTION_KEY; else process.env.ID_DOC_ENCRYPTION_KEY = key;
  }
  delete process.env.BRAND_V2;
  for (const org of [ORG_ID, ORG2_ID]) await orgFlags(org, { brand_v2: true, brand_v3: true });
});
test.after(async () => {
  if (brandEnv === undefined) delete process.env.BRAND_V2; else process.env.BRAND_V2 = brandEnv;
  try { if (db) await db.end(); } finally { await clone?.cleanup(); }
});

test("J7.5: issuing a report gives its owner one bell row 「{M} 月月報已出」 that opens that month's report; never LINE or Email", async () => {
  await noticeFlags(true, true); // every push and Email gate ON: the kind must still have no delivery row
  const [owner] = await owners();
  assert.ok(owner, "seed has a signed-up owner with a current property");
  const statement = await issue(owner, [owner.property]);
  const [event, ...more] = await events(statement);
  assert.equal(more.length, 0);
  assert.equal(event.kind, "report_version_recorded");
  assert.equal(event.source_table, "owner_statements");
  const rs = await recipients(event.id);
  assert.deepEqual(rs.map(r => [r.persona, r.contact_id, r.principal_id, r.preference_key]), [["owner", owner.contact, owner.user, "handoff_result"]]);
  assert.deepEqual(await outbound(event.id), { deliveries: 0, deliverable: 0 });
  for (const env of [false, true]) {
    assert.equal((await db.query("SELECT app.b120_recipient_current($1,$2,$3,true) ok", [ORG_ID, rs[0].id, env])).rows[0].ok, false, "never outbound-current");
    assert.equal((await db.query("SELECT app.b120_deliverable($1,$2,$3) ok", [ORG_ID, rs[0].id, env])).rows[0].ok, false);
  }
  assert.equal((await db.query("SELECT count(*)::int n FROM public.notifications WHERE recipient_contact_id=$1 OR recipient_user_id=$2", [owner.contact, owner.user])).rows[0].n, 0);
  const bell = await bellRows(event.id);
  assert.deepEqual(bell.map(b => [b.persona, b.principal]), [["owner", owner.user]]);
  const item = await itemFor(owner, bell[0].id);
  assert.ok(item);
  assert.equal(item.kind, "report_version_recorded");
  assert.equal(item.title, "10 月月報已出");
  assert.equal(item.place, owner.propertyName);
  assert.equal(item.read_at, null);
  const opened = await centerSessionOpen(owner.session, bell[0].id);
  assert.ok(opened?.destination);
  assert.equal(opened.destination.kind, "report");
  assert.equal(opened.destination.ref, statement);
  assert.equal(opened.destination.month, `${year}-10`);
  assert.ok((await itemFor(owner, bell[0].id))?.read_at, "opening marks it read");
});

test("J7.5: a recorded version 2 adds a second row 「{M} 月月報已更新」; several properties read 「{n} 個物件」; replays add nothing", async () => {
  await noticeFlags(true);
  const [owner] = await owners();
  const other = (await db.query<{ id: string }>("SELECT id::text FROM public.properties WHERE org_id=$1 AND id<>$2 ORDER BY id LIMIT 1", [ORG_ID, owner.property])).rows[0].id;
  const statement = await issue(owner, [owner.property, other]);
  const v2 = await version(statement, 2);
  const evs = await events(statement);
  assert.deepEqual(evs.map(e => e.source_table), ["owner_statements", "b014_statement_versions"]);
  const updated = (await bellRows(evs[1].id))[0];
  const item = await itemFor(owner, updated.id);
  assert.equal(item?.title, "10 月月報已更新");
  assert.equal(item?.place, "2 個物件");
  assert.equal((await itemFor(owner, (await bellRows(evs[0].id))[0].id))?.title, "10 月月報已出");
  // Replays: the same status write, the same producer calls.
  await db.query("UPDATE public.owner_statements SET status='issued' WHERE id=$1", [statement]);
  assert.equal((await db.query("SELECT app.b120_emit($1,'owner_statements',$2,false) id", [ORG_ID, statement])).rows[0].id, null);
  assert.equal((await db.query("SELECT app.b120_emit($1,'b014_statement_versions',$2,false) id", [ORG_ID, v2])).rows[0].id, null);
  assert.equal((await events(statement)).length, 2);
  assert.equal((await bellRows(evs[0].id)).length + (await bellRows(evs[1].id)).length, 2);
});

test("J7.5: with the B-120 notice flags OFF nothing is created; a draft report notifies only once it is issued", async () => {
  await noticeFlags(false);
  const [owner] = await owners();
  const off = await issue(owner, [owner.property]);
  assert.equal((await events(off)).length, 0);
  await noticeFlags(true);
  const draft = await issue(owner, [owner.property], ORG_ID, "draft");
  assert.equal((await events(draft)).length, 0);
  await db.query("UPDATE public.owner_statements SET status='issued',issued_at=now() WHERE id=$1", [draft]);
  assert.equal((await events(draft)).length, 1);
});

test("J7.5: a void report, a sold property, or an owner without an account withholds the row", async () => {
  await noticeFlags(true);
  const [owner] = await owners();
  const statement = await issue(owner, [owner.property]);
  const [event] = await events(statement);
  const bell = (await bellRows(event.id))[0];
  assert.ok(await itemFor(owner, bell.id));
  await db.query("UPDATE public.owner_statements SET status='void' WHERE id=$1", [statement]);
  assert.equal(await itemFor(owner, bell.id), undefined);
  assert.equal(await centerSessionOpen(owner.session, bell.id), null);
  assert.equal((await db.query("SELECT count(*)::int n FROM app.b120_bell_content($1,ARRAY[$2]::uuid[],NULL)", [ORG_ID, bell.id])).rows[0].n, 0);

  // The owner no longer owns any property the report covers: hidden, cannot be opened.
  const second = await issue(owner, [owner.property]);
  const row = (await bellRows((await events(second))[0].id))[0];
  await db.query("UPDATE public.property_owners SET effective_to=current_date WHERE org_id=$1 AND owner_contact_id=$2 AND property_id=$3", [ORG_ID, owner.contact, owner.property]);
  try {
    assert.equal(await itemFor(owner, row.id), undefined);
    assert.equal(await centerSessionOpen(owner.session, row.id), null);
  } finally {
    await db.query("UPDATE public.property_owners SET effective_to=NULL WHERE org_id=$1 AND owner_contact_id=$2 AND property_id=$3", [ORG_ID, owner.contact, owner.property]);
  }

  // An owner contact with no account: a recipient snapshot without a principal, and no bell row.
  const contact = (await db.query<{ id: string }>(`INSERT INTO public.contacts(org_id,is_owner,display_name,locale) VALUES($1,true,'J7 屋主','zh-TW') RETURNING id::text`, [ORG_ID])).rows[0].id;
  const unclaimed = await issue({ contact }, [owner.property]);
  const [ev] = await events(unclaimed);
  assert.deepEqual((await recipients(ev.id)).map(r => r.principal_id), [null]);
  assert.equal((await bellRows(ev.id)).length, 0);
});

test("J7.5: only the report's own owner sees it; another owner, a tenant and another org get nothing", async () => {
  await noticeFlags(true);
  const all = await owners();
  assert.ok(all.length >= 2, "seed has two signed-up owners");
  const [mine, theirs] = all;
  const statement = await issue(mine, [mine.property]);
  const bell = (await bellRows((await events(statement))[0].id))[0];
  assert.ok(await itemFor(mine, bell.id));
  assert.equal(await itemFor(theirs, bell.id), undefined);
  assert.equal(await centerSessionOpen(theirs.session, bell.id), null);
  assert.equal((await db.query("SELECT count(*)::int n FROM app.b028_center_recipients WHERE event_id=(SELECT event_id FROM app.b028_center_recipients WHERE id=$1)", [bell.id])).rows[0].n, 1);

  // A signed-in tenant's page and open never reach the owner row.
  const tenant = { ...(await ownerSession(USERS.tenant)), kind: "tenant" as const, email: "tenant@example.test" };
  const tenantPage = await centerSessionPage(tenant);
  assert.equal(tenantPage.items.some(i => i.recipient_id === bell.id), false);
  assert.equal(await centerSessionOpen(tenant, bell.id), null);

  // Another org: its report raises nothing for ORG_ID's owner, and nothing at all while ORG2's flags are off.
  const foreign = (await owners(ORG2_ID))[0];
  if (foreign) {
    const ext = await issue(foreign, [foreign.property], ORG2_ID);
    assert.equal((await events(ext)).length, 0);
    for (const key of ["handoff_notifications_v3", "notification_center_v2"]) await flag(key, true, ORG2_ID);
    const ext2 = await issue(foreign, [foreign.property], ORG2_ID);
    const [ev] = await events(ext2);
    assert.ok(ev);
    const rows = await bellRows(ev.id);
    assert.deepEqual(rows.map(r => r.principal), [foreign.user]);
    assert.equal(await itemFor(mine, rows[0].id), undefined);
    assert.equal(await centerSessionOpen(mine.session, rows[0].id), null);
  }
});

test("J7.5: archived, demoted or relinked owner contacts lose the row; one property sold of two keeps it; no lines falls back to ownership", async () => {
  await noticeFlags(true);
  const [owner] = await owners();
  const other = (await db.query<{ id: string }>("SELECT id::text FROM public.properties WHERE org_id=$1 AND id<>$2 ORDER BY id LIMIT 1", [ORG_ID, owner.property])).rows[0].id;
  const statement = await issue(owner, [owner.property, other]);
  const bell = (await bellRows((await events(statement))[0].id))[0];
  // An archived or demoted owner contact loses the owner center itself (the existing persona gate refuses the session):
  // that is a withhold too. Only that refusal counts as not visible; any other error fails the test.
  const visible = async () => {
    try { return Boolean(await itemFor(owner, bell.id)); }
    catch (error) { if (error instanceof CenterDeniedError) return false; throw error; }
  };
  assert.equal(await visible(), true);
  for (const [change, undo] of [
    ["UPDATE public.contacts SET archived_at=now() WHERE id=$1", "UPDATE public.contacts SET archived_at=NULL WHERE id=$1"],
    ["UPDATE public.contacts SET is_owner=false WHERE id=$1", "UPDATE public.contacts SET is_owner=true WHERE id=$1"],
  ] as const) {
    await db.query(change, [owner.contact]);
    try { assert.equal(await visible(), false, change); } finally { await db.query(undo, [owner.contact]); }
    assert.equal(await visible(), true, undo);
  }
  // Relinked to another account: the snapshot principal no longer matches.
  const elsewhere = USERS.tenant; // a real account with no owner contact in this org (one owner contact per user)
  assert.notEqual(elsewhere, owner.user);
  await db.query("UPDATE public.contacts SET user_id=$2 WHERE id=$1", [owner.contact, elsewhere]);
  try { assert.equal((await db.query("SELECT app.b120_recipient_current($1,(SELECT b120_recipient_id FROM app.b028_center_recipients WHERE id=$2),false,false) ok", [ORG_ID, bell.id])).rows[0].ok, false); }
  finally { await db.query("UPDATE public.contacts SET user_id=$2 WHERE id=$1", [owner.contact, owner.user]); }
  assert.equal(await visible(), true);
  // The second property is not the owner's: still visible through the first; two properties covered.
  assert.equal((await itemFor(owner, bell.id))?.place, "2 個物件");
  // No lines: the report covers the owner's properties during the period.
  const bare = await issue(owner, []);
  const bareBell = (await bellRows((await events(bare))[0].id))[0];
  const owned = (await db.query<{ n: number }>(`SELECT count(DISTINCT property_id)::int n FROM public.property_owners WHERE org_id=$1 AND owner_contact_id=$2
    AND effective_from<=make_date($3,10,31) AND (effective_to IS NULL OR effective_to>make_date($3,10,1))`, [ORG_ID, owner.contact, year])).rows[0].n;
  const item = await itemFor(owner, bareBell.id);
  assert.ok(item);
  assert.equal(item.place, owned === 1 ? owner.propertyName : `${owned} 個物件`);
});
