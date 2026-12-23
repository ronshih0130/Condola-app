/** 編輯物件 shows the last Taipower bill, whatever its month. Saving the page without changing it must not register it again. Disposable DB only. */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { ORG_ID, USERS } from "./ids";
import { updateProperty } from "./portfolio";
import { propertyEditor } from "./queries";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>>, db: Client;
const admin: Session = { userId: USERS.admin, sessionId: randomUUID(), orgId: ORG_ID, liveOrgId: ORG_ID, environment: "live", kind: "staff",
  role: "admin", locale: "zh-TW", calendar: "gregorian", leaseId: null, email: "synthetic@example.test", name: "Synthetic" };
const insert = async (sql: string, values: unknown[]) => (await db.query<{ id: string }>(`${sql} RETURNING id::text`, values)).rows[0].id;

test.before(async () => {
  clone = await cloneTestDatabase(); db = new Client({ connectionString: clone.url }); await db.connect();
  await db.query(`INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 day')`, [admin.sessionId, admin.userId, randomUUID()]);
});
test.after(async () => { await db?.end(); await clone?.cleanup(); });

/** A property with one unit, an address and an owner. */
async function home() {
  const owner = await insert("INSERT INTO contacts(org_id,is_owner,display_name) VALUES($1,true,'Synthetic owner')", [ORG_ID]);
  const id = await insert("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,'Synthetic home','TW','TWD','Asia/Taipei')", [ORG_ID]);
  await db.query("INSERT INTO units(org_id,property_id,label) VALUES($1,$2,'1F')", [ORG_ID, id]);
  return { id, owner };
}
type Home = Awaited<ReturnType<typeof home>>;
/** Opens the page and sends it: the fields as they are shown, with the last bill as it was shown, except for what is typed. */
async function open(f: Home) {
  const shown = await propertyEditor(admin, f.id), bill = shown?.bill_minor ? String(Number(shown.bill_minor) / 100) : "", usage = shown?.usage ?? "";
  return (typed: { name?: string; bill?: string; usage?: string } = {}) => updateProperty(admin, f.id, { name: typed.name ?? "Synthetic home", city: "台北市", district: "信義區", street: "範例路1號", ownerContactId: f.owner,
    electricity: { serial: "SYN", split: "even", bill: typed.bill ?? bill, usage: typed.usage ?? usage, rate: "5.5", opened: { bill, usage } } });
}
/** The property's bills: how many months ago, the amount and the kWh. */
const bills = async (f: Home) => (await db.query<{ ago: number; amount: string; usage: number }>(`SELECT
    (extract(year FROM age(date_trunc('month', now() AT TIME ZONE 'Asia/Taipei'), b.period_start)) * 12 + extract(month FROM age(date_trunc('month', now() AT TIME ZONE 'Asia/Taipei'), b.period_start)))::int AS ago,
    b.total_amount_minor::text AS amount, b.total_usage::float8 AS usage
  FROM utility_bills b JOIN meters m ON m.id=b.meter_id WHERE m.property_id=$1 ORDER BY b.period_start`, [f.id])).rows.map(row => [row.ago, row.amount, row.usage]);
/** A month passes. */
const later = (f: Home) => db.query("UPDATE utility_bills SET period_start=(period_start - interval '1 month')::date, period_end=(period_end - interval '1 month')::date WHERE meter_id IN (SELECT id FROM meters WHERE property_id=$1)", [f.id]);

test("a save in a later month that leaves the bill alone registers no bill for this month", async () => {
  const f = await home();
  await (await open(f))({ bill: "3000.5", usage: "600" });
  assert.deepEqual(await bills(f), [[0, "300050", 600]]);
  await later(f);
  await (await open(f))({ name: "Another name" });
  assert.deepEqual(await bills(f), [[1, "300050", 600]], "LAST_BILL_REGISTERED_AGAIN");
  assert.equal((await propertyEditor(admin, f.id))?.bill_minor, "300050", "the page still shows the last bill");
});

test("a changed amount or a changed kWh is this month's bill, and last month's stays", async () => {
  for (const [typed, now] of [[{ bill: "3100" }, ["310000", 600]], [{ usage: "650" }, ["300000", 650]]] as const) {
    const f = await home();
    await (await open(f))({ bill: "3000", usage: "600" });
    await later(f);
    await (await open(f))(typed);
    assert.deepEqual(await bills(f), [[1, "300000", 600], [0, ...now]]);
    await (await open(f))({ bill: "3200", usage: "700" });
    assert.deepEqual(await bills(f), [[1, "300000", 600], [0, "320000", 700]], "a second change in the same month corrects it");
  }
});

test("the page was open while somebody else registered this month's bill: an unchanged field doesn't put the old one back", async () => {
  const f = await home();
  await (await open(f))({ bill: "3000", usage: "600" });
  await later(f);
  const stale = await open(f);
  await (await open(f))({ bill: "3100", usage: "620" });
  await stale({ name: "Another name" });
  assert.deepEqual(await bills(f), [[1, "300000", 600], [0, "310000", 620]], "LAST_BILL_REGISTERED_AGAIN");
});

test("emptied fields and the first bill work as before", async () => {
  const f = await home();
  await (await open(f))();
  assert.deepEqual(await bills(f), []);
  await (await open(f))({ bill: "0", usage: "10" });
  assert.deepEqual(await bills(f), [[0, "0", 10]]);
  await (await open(f))({ bill: "", usage: "" });
  assert.deepEqual(await bills(f), [[0, "0", 10]]);
});
