// Vendors with the same name and different phone numbers stay separate, through the commands of 新增廠商 and 派工, on a disposable clone.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { ORG_ID, scheduleHarness, USERS } from "./r34-handover-schedule-fixtures";
import type { Session } from "./types";
import { confirmCost } from "./confirm-cost-fixture";
import { addVendor, dispatchVendor, loadVendorDispatch } from "./vendor-repair";

let h: Awaited<ReturnType<typeof scheduleHarness>>, admin: Session, property = "";
const ORIGIN = "https://example.invalid";
const insert = async (sql: string, values: unknown[]) => (await h.db.query(`${sql} RETURNING id::text`, values)).rows[0].id as string;
test.before(async () => {
  h = await scheduleHarness();
  admin = { userId: USERS.admin, sessionId: h.sessions.admin, email: "admin@example.invalid", name: "Synthetic", kind: "staff", role: "admin", orgId: ORG_ID, liveOrgId: ORG_ID,
    environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null } as Session;
  await h.db.query(`UPDATE organizations SET plan_tier='beta', feature_flags=feature_flags||'{"vendor_dispatch":true}'::jsonb WHERE id=$1`, [ORG_ID]);
  property = await insert("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,'Synthetic place','TW','TWD','Asia/Taipei')", [ORG_ID]);
});
test.after(async () => { await h?.cleanup(); });

const repair = () => insert(`INSERT INTO maintenance_tickets(org_id,ticket_number,property_id,category,priority,status,title,currency)
  VALUES($1,(SELECT coalesce(max(ticket_number),0)+1 FROM maintenance_tickets WHERE org_id=$1),$2,'other','normal','open','Synthetic repair','TWD')`, [ORG_ID, property]);
const someone = () => `Synthetic ${randomUUID().slice(0, 8)}`;
/** A saved vendor in full, the change date included: equal before and after means that nothing touched it. */
const saved = async (name: string) => (await h.db.query("SELECT to_jsonb(c) AS row FROM contacts c WHERE org_id=$1 AND display_name=$2 ORDER BY created_at, id", [ORG_ID, name])).rows.map(({ row }) => row as Record<string, unknown>);
const typed = (name: string, phone: string, trade = "water") => ({ vendorName: name, vendorPhone: phone, vendorTrade: trade, contactWindow: "daytime" });
const given = async (ticket: string) => (await h.db.query("SELECT vendor_contact_id::text AS id, vendor_phone AS phone FROM repair_vendor_jobs WHERE ticket_id=$1 AND active", [ticket])).rows[0] as { id: string; phone: string };

test("新增廠商: the same name with another phone is a vendor of its own, and the first one stays as it was", async () => {
  const name = someone(), ticket = await repair(), first = await addVendor(admin, ticket, { name, phone: "0912000111", trade: "water" }), before = await saved(name);
  const second = await addVendor(admin, ticket, { name, phone: "0912000222", trade: "lock" }), after = await saved(name);
  assert.notEqual(second, first);
  assert.deepEqual(after.find(row => row.id === first), before[0]);
  assert.deepEqual(after.map(row => [row.id, row.phone_e164, row.vendor_trade]).sort(), [[first, "+886912000111", "water"], [second, "+886912000222", "lock"]].sort());
});

test("派工 with a typed name and another phone goes to the new vendor, not to the one saved before", async () => {
  const name = someone(), first = await addVendor(admin, await repair(), { name, phone: "0912000111", trade: "water" }), before = await saved(name), ticket = await repair();
  await dispatchVendor(admin, ticket, typed(name, "0912000222"), ORIGIN);
  const job = await given(ticket), after = await saved(name);
  assert.notEqual(job.id, first);
  assert.equal(job.phone, "+886912000222");
  assert.deepEqual(after.find(row => row.id === first), before[0]);
  assert.equal((await h.db.query("SELECT assigned_vendor_contact_id::text AS id FROM maintenance_tickets WHERE id=$1", [ticket])).rows[0].id, job.id);
});

test("the same name and phone, however it is written, is the same vendor, and the trade may change", async () => {
  const name = someone(), ticket = await repair(), first = await addVendor(admin, ticket, { name, phone: "0912000111", trade: "water" });
  await addVendor(admin, ticket, { name, phone: "0912000222", trade: "water" });
  for (const phone of ["0912-000-111", "+886912000111"]) assert.equal(await addVendor(admin, ticket, { name, phone, trade: "lock" }), first);
  await dispatchVendor(admin, ticket, typed(name, "0912000111", "climate"), ORIGIN);
  assert.equal((await given(ticket)).id, first);
  assert.deepEqual((await saved(name)).map(row => [row.phone_e164, row.vendor_trade]).sort(), [["+886912000111", "climate"], ["+886912000222", "water"]]);
});

test("two at once make one entry for one name and phone, and two for two phones", async () => {
  const name = someone(), ticket = await repair(), add = (phone: string) => addVendor(admin, ticket, { name, phone, trade: "water" });
  const ids = await Promise.all(Array.from({ length: 6 }, () => add("0912000111")));
  assert.equal(new Set(ids).size, 1);
  assert.equal((await saved(name)).length, 1);
  const other = someone();
  await insert("INSERT INTO contacts(org_id,is_vendor,display_name) VALUES($1,true,$2)", [ORG_ID, other]);
  const pair = await Promise.all(["0912000111", "0912000222"].map(phone => addVendor(admin, ticket, { name: other, phone, trade: "water" })));
  assert.equal(new Set(pair).size, 2);
  assert.deepEqual((await saved(other)).map(row => row.phone_e164).sort(), ["+886912000111", "+886912000222"]);
});

test("a name saved without a phone gets it when it is the only one, never had a job and isn't connected to LINE", async () => {
  const bare = (name: string) => insert("INSERT INTO contacts(org_id,is_vendor,display_name) VALUES($1,true,$2)", [ORG_ID, name]), ticket = await repair();
  const add = (name: string, phone: string) => addVendor(admin, ticket, { name, phone, trade: "water" });
  const name = someone(), kept = await bare(name);
  assert.equal(await add(name, "0912000111"), kept);
  // The only one of that name no longer: the entry without a phone could be either of them, and stays as it is.
  const two = someone(), known = await add(two, "0912000111"), unknown = await bare(two), before = (await saved(two)).find(row => row.id === unknown);
  const third = await add(two, "0912000222");
  assert.equal(new Set([known, unknown, third]).size, 3);
  assert.deepEqual((await saved(two)).find(row => row.id === unknown), before);
  const busy = someone(), had = await add(busy, "0912000333");
  await dispatchVendor(admin, ticket, { vendorId: had, vendorName: "", vendorPhone: "", contactWindow: "daytime" }, ORIGIN);
  await h.db.query("UPDATE contacts SET phone_e164=NULL WHERE id=$1", [had]);
  assert.notEqual(await add(busy, "0912000111"), had);
  const linked = someone(), theirs = await bare(linked);
  await h.db.query("INSERT INTO line_account_links(org_id,contact_id,line_channel_id,status) SELECT $1,$2,id,'pending' FROM line_channels ORDER BY id LIMIT 1", [ORG_ID, theirs]);
  assert.equal((await h.db.query("SELECT count(*)::int AS n FROM line_account_links WHERE contact_id=$1", [theirs])).rows[0].n, 1);
  assert.notEqual(await add(linked, "0912000111"), theirs);
});

test("where staff choose a vendor, two with the same name show the end of the phone; one alone shows only the name", async () => {
  const name = someone(), alone = someone(), ticket = await repair();
  for (const [who, phone] of [[name, "0912000111"], [name, "0912000222"], [alone, "0912000333"]]) await addVendor(admin, ticket, { name: who, phone, trade: "water" });
  const vendors = (await loadVendorDispatch(admin, ticket, ORIGIN))?.vendors ?? [];
  assert.deepEqual(vendors.map(v => v.name).filter(n => n.startsWith(name) || n.startsWith(alone)).sort(), [`${name} …0111`, `${name} …0222`, alone].sort());
});

test("the second of two with the same name, chosen from the list: the job keeps the plain name, and the confirmed cost is booked to that vendor", async () => {
  const name = someone(), ticket = await repair(), first = await addVendor(admin, ticket, { name, phone: "0912000111", trade: "water" });
  const second = await addVendor(admin, ticket, { name, phone: "0912000222", trade: "water" });
  const choice = (await loadVendorDispatch(admin, ticket, ORIGIN))?.vendors.find(v => v.id === second);
  assert.equal(choice?.name, `${name} …0222`);
  // As the lists send it: only the id.
  await dispatchVendor(admin, ticket, { vendorId: second, vendorName: "", vendorPhone: "", contactWindow: "daytime" }, ORIGIN);
  const job = (await h.db.query("SELECT id::text, vendor_name, vendor_contact_id::text AS vendor FROM repair_vendor_jobs WHERE ticket_id=$1 AND active", [ticket])).rows[0];
  assert.deepEqual([job.vendor_name, job.vendor], [name, second]);
  assert.equal((await loadVendorDispatch(admin, ticket, ORIGIN))?.job?.vendorName, name);
  // What the vendor's report leaves behind.
  await h.db.query("UPDATE repair_vendor_jobs SET reported_at=now(), reported_cost_minor=240000 WHERE id=$1", [job.id]);
  await h.db.query("UPDATE maintenance_tickets SET status='resolved', final_cost_minor=240000 WHERE id=$1", [ticket]);
  await confirmCost(admin, ticket, job.id);
  const booked = (await h.db.query("SELECT vendor_contact_id::text AS vendor, amount_minor::int AS amount FROM expenses WHERE ticket_id=$1", [ticket])).rows;
  assert.deepEqual(booked, [{ vendor: second, amount: 240000 }]);
  assert.notEqual(booked[0].vendor, first);
  assert.deepEqual((await saved(name)).map(row => row.display_name), [name, name]);
});
