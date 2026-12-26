// Vendors with the same name and different phone numbers stay separate, through the commands of 新增廠商 and 派工, on a disposable clone.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { ORG_ID, scheduleHarness, USERS } from "./r34-handover-schedule-fixtures";
import type { Session } from "./types";
import { confirmCost } from "./confirm-cost-fixture";
import { createExpense, expenseFormOptions, getExpense, updateExpense } from "./expenses";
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
  // 修改支出 afterwards, with only another note.
  const expense = (await h.db.query("SELECT id::text FROM expenses WHERE ticket_id=$1", [ticket])).rows[0].id as string;
  await save(expense, await page(expense), { description: "another note" });
  assert.equal(await payee(expense), second, "a new note leaves the cost with the vendor who did the job");
});

/** What the page of an expense sends back when nothing on it was changed. */
async function page(expense: string) {
  const row = (await getExpense(admin, expense))! as NonNullable<Awaited<ReturnType<typeof getExpense>>> & { vendor_id?: string | null }, { vendors } = await expenseFormOptions(admin, expense);
  const name = row.vendor_name ?? "", id = row.vendor_id ?? "";
  return { vendors, sent: { propertyId: row.property_id, unitId: row.unit_id ?? "", category: row.category, amountText: String(Number(row.amount_minor) / 100), incurredOn: row.incurred_on, description: row.description,
    vendorName: name, vendorId: id, vendorShown: { id, name } as { id: string; name: string } | undefined } };
}
const save = (expense: string, opened: Awaited<ReturnType<typeof page>>, change: Partial<typeof opened.sent>) => updateExpense(admin, expense, { ...opened.sent, ...change });
const payee = async (expense: string) => (await h.db.query("SELECT vendor_contact_id::text AS id FROM expenses WHERE id=$1", [expense])).rows[0].id as string | null;
const called = async (name: string) => (await h.db.query("SELECT count(*)::int AS n FROM contacts WHERE org_id=$1 AND display_name LIKE $2||'%'", [ORG_ID, name])).rows[0].n as number;
/** Two vendors with one name; the cost belongs to the one saved later. */
async function costOfSecond() {
  const name = someone(), ticket = await repair(), first = await addVendor(admin, ticket, { name, phone: "0912000111", trade: "water" }), second = await addVendor(admin, ticket, { name, phone: "0912000222", trade: "water" });
  const expense = await insert(`INSERT INTO expenses(org_id,property_id,vendor_contact_id,category,description,currency,amount_minor,incurred_on,paid_by,bill_to,status)
    VALUES($1,$2,$3,'repair','Synthetic','TWD',240000,'2099-06-15','manager_firm','owner','draft')`, [ORG_ID, property, second]);
  return { name, first, second, expense };
}

test("修改支出 says which of two with the same name it is, and moves the cost only when staff choose the other one", async () => {
  const { name, first, second, expense } = await costOfSecond(), opened = await page(expense);
  assert.deepEqual(opened.vendors.filter(v => v.name === name), [{ id: first, name, label: `${name} …0111・水電` }, { id: second, name, label: `${name} …0222・水電` }]);
  // As 派工 lists them, with the digits after the name also when the trades differ.
  await h.db.query("UPDATE contacts SET vendor_trade='lock' WHERE id=$1", [first]);
  assert.deepEqual((await page(expense)).vendors.filter(v => v.name === name).map(v => (v as { label?: string }).label), [`${name} …0111・門窗門鎖`, `${name} …0222・水電`]);
  // The month is this company's own last repair.
  await h.db.query("UPDATE maintenance_tickets SET assigned_vendor_contact_id=$1, scheduled_on='2026-11-03' WHERE id=$2", [first, await repair()]);
  assert.ok((await page(expense)).vendors.some(v => v.id === first && (v as { label?: string }).label?.endsWith("上次合作 2026年11月")));
  await save(expense, opened, { vendorId: first });
  assert.equal(await payee(expense), first);
  await save(expense, await page(expense), { vendorId: second });
  assert.equal(await payee(expense), second);
  await save(expense, await page(expense), { vendorId: undefined, vendorShown: undefined, description: "a page from before this release" });
  assert.equal(await payee(expense), second);
  assert.equal(await called(name), 2, "nobody was added");
  await save(expense, await page(expense), { vendorName: "", vendorId: "" });
  assert.equal(await payee(expense), null, "an emptied field takes the vendor away");
  await assert.rejects(save(expense, await page(expense), { vendorName: name, vendorId: "" }), (error: unknown) => (error as { key?: string }).key === "errors.vendorChoose" && [first, second].includes(String((error as { vars?: { vendor?: string } }).vars?.vendor)), "nobody guesses which one");
  const other = someone();
  await save(expense, await page(expense), { vendorName: other, vendorId: "" });
  assert.equal(await payee(expense), (await saved(other))[0].id, "a new name is a new vendor, as before");
});

test("修改支出 with only another note keeps a vendor who was renamed or archived, before the page was opened or while it was open", async () => {
  for (const change of ["display_name=display_name||' new'", "archived_at=now()"]) for (const open of [false, true]) {
    const { name, second, expense } = await costOfSecond(), before = await page(expense);
    await h.db.query(`UPDATE contacts SET ${change} WHERE id=$1`, [second]);
    await save(expense, open ? before : await page(expense), { description: "another note" });
    assert.equal(await payee(expense), second, `${change}, page open: ${open}`);
    assert.equal(await called(name), 2, "nobody was added");
  }
});

test("somebody else gave the cost to the other vendor meanwhile: a page left open with only another note doesn't take that back", async () => {
  const { first, expense } = await costOfSecond(), before = await page(expense);
  await h.db.query("UPDATE expenses SET vendor_contact_id=$2 WHERE id=$1", [expense, first]);
  await save(expense, before, { description: "another note" });
  assert.equal(await payee(expense), first);
});

test("新增支出: each of two with the same name can be chosen, also with the very same number; without a choice nothing is recorded", async () => {
  const { name, first, second } = await costOfSecond();
  const add = async (vendorId: string, requestId = randomUUID()) => payee((await createExpense(admin, { propertyId: property, category: "repair", amountText: "2400", incurredOn: "2099-06-15", vendorName: name, vendorId, requestId })).expenseId);
  assert.equal(await add(second), second, "the one saved later"); assert.equal(await add(first), first, "the one saved first");
  await h.db.query("UPDATE contacts SET phone_e164=NULL WHERE id=ANY($1::uuid[])", [[first, second]]);
  assert.deepEqual((await expenseFormOptions(admin)).vendors.filter(v => v.name === name).map(v => [v.id, (v as { label?: string }).label]), [[first, `${name} (1)・水電`], [second, `${name} (2)・水電`]]);
  assert.equal(await add(second), second);
  const count = async () => (await h.db.query("SELECT count(*)::int AS n FROM expenses WHERE vendor_contact_id=ANY($1::uuid[])", [[first, second]])).rows[0].n, before = await count();
  await assert.rejects(add(""), (error: unknown) => (error as { key?: string }).key === "errors.vendorChoose"); assert.equal(await count(), before);
  // The same press again is the same expense; with the other vendor chosen it isn't.
  const press = randomUUID();
  assert.deepEqual([await add(first, press), await add(first, press), await add(second, press)], [first, first, second]); assert.equal(await count(), before + 2);
  assert.equal(await called(name), 2, "nobody was added");
});

test("a vendor is chosen and a colleague renames or archives it before the form is saved: the chosen one is saved, once", async () => {
  for (const change of ["display_name=display_name||' new'", "archived_at=now()"]) {
    const { name, first, second, expense } = await costOfSecond(), opened = await page(expense), press = randomUUID();
    const input = { propertyId: property, category: "repair", amountText: "2400", incurredOn: "2099-06-15", vendorName: name, vendorId: first, vendorFor: name, requestId: press };
    const before = (await createExpense(admin, input)).expenseId;
    await h.db.query(`UPDATE contacts SET ${change} WHERE id=$1`, [first]);
    assert.equal((await createExpense(admin, input)).expenseId, before, "the same press again");
    assert.equal(await payee((await createExpense(admin, { ...input, requestId: randomUUID() })).expenseId), first, change);
    await save(expense, opened, { vendorId: first });
    assert.equal(await payee(expense), first, change);
    assert.equal(await called(name), 2, "nobody was added");
    // The choice was for another text of the field: the text counts.
    const other = someone();
    await save(expense, await page(expense), { vendorName: other, vendorId: second, vendorFor: name } as never);
    assert.equal(await payee(expense), (await saved(other))[0].id);
  }
});

test("the vendor of another company is never taken by its id", async () => {
  const other = await insert("INSERT INTO organizations(name,country_code,default_currency) VALUES('Synthetic other',$1,'TWD')", ["TW"]), name = someone();
  const foreign = await insert("INSERT INTO contacts(org_id,is_vendor,display_name) VALUES($1,true,$2)", [other, name]);
  const input = { propertyId: property, category: "repair", amountText: "2400", incurredOn: "2099-06-15", vendorName: name, vendorId: foreign, vendorFor: name, requestId: randomUUID() };
  const { expenseId } = await createExpense(admin, input); assert.equal((await createExpense(admin, input)).expenseId, expenseId, "the same press again");
  assert.equal(await payee(expenseId), (await saved(name))[0].id); assert.notEqual(await payee(expenseId), foreign);
});
