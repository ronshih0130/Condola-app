/** 編輯物件 shows the last Taipower bill, whatever its month. Saving the page without changing it must not register it again. Disposable DB only. */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { FlowError } from "./errors";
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
/** Opens the page and sends it: the fields as they are shown, with the last bill as it was shown, except for what is typed.
 * `sends` false: the page is from before it sent the last bill along. */
async function open(f: Home, sends = true) {
  const shown = await propertyEditor(admin, f.id), bill = shown?.bill_minor ? String(Number(shown.bill_minor) / 100) : "", usage = shown?.usage ?? "";
  return (typed: { name?: string; bill?: string; usage?: string } = {}) => updateProperty(admin, f.id, { name: typed.name ?? "Synthetic home", city: "台北市", district: "信義區", street: "範例路1號", ownerContactId: f.owner,
    electricity: { serial: "SYN", split: "even", bill: typed.bill ?? bill, usage: typed.usage ?? usage, rate: "5.5", ...(sends ? { opened: { bill, usage } } : {}) } });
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

const changed = (error: unknown) => error instanceof FlowError && error.key === "errors.taipowerBillChanged" && error.vars?.field === "bill";
/** Everything the page can write, without the bills. */
const rest = async (f: Home) => (await db.query(`SELECT to_jsonb(p) AS property, (SELECT jsonb_agg(to_jsonb(m)) FROM meters m WHERE m.property_id=p.id) AS meters,
  (SELECT jsonb_agg(to_jsonb(u)) FROM units u WHERE u.property_id=p.id) AS units, (SELECT jsonb_agg(to_jsonb(o)) FROM property_owners o WHERE o.property_id=p.id) AS owners FROM properties p WHERE p.id=$1`, [f.id])).rows;

test("the last bill changed while the page was open: changing one figure is refused and nothing is saved, never a mix of two bills", async () => {
  for (const typed of [{ usage: "650" }, { bill: "3050" }, { bill: "3050", usage: "650" }]) {
    const f = await home();
    await (await open(f))({ bill: "3000", usage: "600" });
    await later(f);
    const stale = await open(f);
    await (await open(f))({ bill: "3100", usage: "620" });
    const before = await rest(f);
    await assert.rejects(() => stale({ name: "Another name", ...typed }), changed, "TWO_BILLS_MIXED");
    assert.deepEqual([await bills(f), await rest(f)], [[[1, "300000", 600], [0, "310000", 620]], before], "TWO_BILLS_MIXED");
    // The other fields alone aren't stopped, and neither are the colleague's own figures.
    await stale({ name: "Another name" });
    await stale({ name: "Third name", bill: "3100", usage: "620" });
    assert.deepEqual([await bills(f), (await propertyEditor(admin, f.id))?.name], [[[1, "300000", 600], [0, "310000", 620]], "Third name"]);
    // After loading the page again the change is taken.
    await (await open(f))(typed);
    assert.deepEqual((await bills(f))[1], [0, typed.bill ? "305000" : "310000", typed.usage ? 650 : 620]);
  }
  // The first bill was registered in the meantime.
  const f = await home(), stale = await open(f);
  await (await open(f))({ bill: "3100", usage: "620" });
  await assert.rejects(() => stale({ bill: "3000", usage: "600" }), changed, "TWO_BILLS_MIXED");
  assert.deepEqual(await bills(f), [[0, "310000", 620]]);
});

test("a page from before this change: its figures are the last bill's, so the rest is saved; otherwise it is refused", async () => {
  const f = await home();
  await (await open(f))({ bill: "3000", usage: "600" });
  await later(f);
  const old = await open(f, false);
  await old({ name: "Another name" });
  assert.deepEqual([await bills(f), (await propertyEditor(admin, f.id))?.name], [[[1, "300000", 600]], "Another name"], "OLD_PAGE_REGISTERED_THE_LAST_BILL");
  await (await open(f))({ bill: "3100", usage: "620" });
  const before = await rest(f);
  await assert.rejects(() => old({ name: "Third name" }), changed, "OLD_PAGE_REGISTERED_THE_LAST_BILL");
  assert.deepEqual([await bills(f), await rest(f)], [[[1, "300000", 600], [0, "310000", 620]], before]);
  await old({ name: "Third name", bill: "", usage: "" });
  assert.equal((await propertyEditor(admin, f.id))?.name, "Third name", "without figures there is no bill to compare");
});

test("two bills that end on the same day: the page may show either, and both can be changed", async () => {
  const f = await home();
  await (await open(f))({ bill: "3000", usage: "600" });
  await db.query(`INSERT INTO utility_bills(org_id,meter_id,provider,period_start,period_end,currency,total_amount_minor,total_usage)
    SELECT org_id,meter_id,'meter',period_start - 30,period_end,currency,50000,111 FROM utility_bills WHERE meter_id IN (SELECT id FROM meters WHERE property_id=$1)`, [f.id]);
  await (await open(f))({ bill: "3200", usage: "700" });
  assert.deepEqual((await bills(f)).at(-1), [0, "320000", 700]);
});

test("two pages save different figures at the same moment: one is taken, the other is refused", async () => {
  const f = await home();
  await (await open(f))({ bill: "3000", usage: "600" });
  await later(f);
  const pages = [await open(f), await open(f)];
  const results = await Promise.allSettled([pages[0]({ bill: "3100", usage: "620" }), pages[1]({ usage: "650" })]);
  const failed = results.filter((result) => result.status === "rejected");
  assert.equal(failed.length, 1); assert.ok(changed(failed[0].reason));
  assert.deepEqual((await bills(f))[1], results[0].status === "fulfilled" ? [0, "310000", 620] : [0, "300000", 650]);
});
