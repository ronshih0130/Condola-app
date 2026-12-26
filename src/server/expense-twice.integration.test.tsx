import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { Client } from "pg";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { ExpenseForm } from "../components/expense-form";
import { LocaleProvider } from "../components/locale";
import { tx } from "./db";
import { FlowError } from "./errors";
import { createExpense, expenseFormOptions, getExpense, updateExpense, voidExpense } from "./expenses";
import { ORG_ID, USERS } from "./ids";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { OrgRole, Session } from "./types";

// Made-up data only. The real form, the real actions and the real writes; only the sign-in, the consent page and the redirect are replaced.
disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
Object.assign(globalThis, { React });
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;
const query = <R extends object>(sql: string, values: unknown[] = []) => tx(USERS.admin, async client => (await client.query<R>(sql, values)).rows);
let home: { property: string; unit: string; other: string };
test.before(async () => {
  clone = await cloneTestDatabase();
  await query(`UPDATE organizations SET feature_flags = feature_flags || '{"brand_v2":true,"brand_v3":true}'::jsonb WHERE id = $1`, [ORG_ID]);
  [home] = await query<typeof home>(`SELECT p.id::text AS property, u.id::text AS unit, (SELECT q.id::text FROM properties q WHERE q.org_id = p.org_id AND q.id <> p.id AND q.archived_at IS NULL ORDER BY q.id LIMIT 1) AS other
    FROM properties p JOIN units u ON u.property_id = p.id AND u.archived_at IS NULL WHERE p.org_id = $1 AND p.archived_at IS NULL ORDER BY p.id, u.id LIMIT 1`, [ORG_ID]);
});
test.after(async () => { await clone?.cleanup(); });

const staff = (userId: string, role: OrgRole): Session => ({ userId, sessionId: "expense-twice", email: `${role}@example.test`, name: role, kind: "staff", role, orgId: ORG_ID, liveOrgId: ORG_ID, environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null });
const ann = staff(USERS.manager, "manager"), ben = staff(USERS.accountant, "accountant");
const DAY = "2099-06-15";
const draft = (more: object = {}) => ({ propertyId: home.property, unitId: home.unit, category: "repair", amountText: "1000", incurredOn: DAY, vendorName: "", description: "示範", ...more });

const requireHere = createRequire(import.meta.url);
function action(file: string, name: string, who: Session, more: Record<string, unknown> = {}) {
  const code = ts.transpileModule(readFileSync(new URL(file, import.meta.url), "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const went = { to: "" }, exports: Record<string, unknown> = {};
  const mocks: Record<string, unknown> = {
    "./session": { getSession: async () => who }, "./consent-gate": { requireCurrentConsent: async () => {} }, "next/headers": {}, "next/cache": { revalidatePath() {} },
    "next/navigation": { redirect: (href: string) => { went.to = href; throw Object.assign(new Error("redirect"), { digest: "NEXT_REDIRECT;replace;/;307;" }); } }, ...more,
  };
  new Function("require", "exports", code)((id: string) => mocks[id] ?? requireHere(id.startsWith("@/") ? id.replace("@/", "../") : id), exports);
  return { run: exports[name] as (form: FormData) => Promise<unknown>, went };
}

/** What the browser sends from 「修改」 as `who` sees it now. */
async function open(who: Session, id: string) {
  const row = (await getExpense(who, id))!, form = new FormData(), { vendors } = await expenseFormOptions(who, id);
  const html = renderToStaticMarkup(<LocaleProvider locale="zh-TW"><ExpenseForm action={() => {}} properties={[{ id: row.property_id, name: "A" }]} units={[]} vendors={vendors} categories={[]} lockFinancial={row.on_issued} submitLabel="儲存" locale="zh-TW"
    defaults={{ id: row.id, propertyId: row.property_id, unitId: row.unit_id ?? "", category: row.category, amount: String(Number(row.amount_minor) / 100), incurredOn: row.incurred_on, vendorId: row.vendor_id ?? "", vendorName: row.vendor_name ?? "", note: row.description }} /></LocaleProvider>);
  for (const [, name, value] of html.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)"/g)) form.set(name, value);
  const which = /<select[^>]*name="vendorId"[^>]*>.*?<option value="([^"]*)" selected=""/.exec(html); if (which) form.set("vendorId", which[1]);
  for (const [name, value] of Object.entries({ propertyId: row.property_id, unitId: row.unit_id ?? "", category: row.category, amount: String(Number(row.amount_minor) / 100), incurredOn: row.incurred_on, vendorName: row.vendor_name ?? "", note: row.description })) form.set(name, value);
  return form;
}
async function save(who: Session, form: FormData) {
  const { run, went } = action("./auth-actions.ts", "actionUpdateExpense", who);
  await assert.rejects(run(form), /redirect/);
  return went.to;
}
const now = async (id: string) => { const row = (await getExpense(ann, id))!; return [row.property_id, row.unit_id, row.category, Number(row.amount_minor), row.incurred_on, row.description]; };

test("an edit page that was open while somebody else changed the figures saves nothing, and says so", async () => {
  const { expenseId } = await createExpense(ann, draft());
  const old = await open(ann, expenseId);
  await updateExpense(ben, expenseId, draft({ amountText: "1500" }));
  old.set("note", "只改備註");
  assert.equal(await save(ann, old), `/m/expenses/${expenseId}?error=errors.expenseChanged`);
  assert.deepEqual(await now(expenseId), [home.property, home.unit, "repair", 150000, DAY, "示範"]);
  // Opened again, it shows the present amount and is saved.
  const fresh = await open(ann, expenseId); fresh.set("note", "只改備註");
  assert.equal(await save(ann, fresh), `/m/expenses/${expenseId}?saved=1`);
  assert.deepEqual(await now(expenseId), [home.property, home.unit, "repair", 150000, DAY, "只改備註"]);
});

test("each of the figures counts: property, unit, category and date as well", async () => {
  for (const change of [{ propertyId: home.other, unitId: "" }, { unitId: "" }, { category: "cleaning" }, { incurredOn: "2099-06-16" }]) {
    const { expenseId } = await createExpense(ann, draft());
    const old = await open(ann, expenseId);
    await updateExpense(ben, expenseId, draft(change));
    const kept = await now(expenseId);
    old.set("note", "只改備註");
    assert.equal(await save(ann, old), `/m/expenses/${expenseId}?error=errors.expenseChanged`, JSON.stringify(change));
    assert.deepEqual(await now(expenseId), kept);
  }
});

test("a change of the note alone is no clash, a second press of the same change is none, and a page from before the release saves as before", async () => {
  const { expenseId } = await createExpense(ann, draft());
  const old = await open(ann, expenseId);
  await updateExpense(ben, expenseId, draft({ description: "Ben" }));
  old.set("amount", "1200");
  assert.equal(await save(ann, old), `/m/expenses/${expenseId}?saved=1`);
  assert.equal(await save(ann, old), `/m/expenses/${expenseId}?saved=1`, "the answer was lost and the same change is sent again");
  assert.equal((await now(expenseId))[3], 120000);
  const without = await open(ann, expenseId); without.delete("seen"); without.set("amount", "1300");
  assert.equal(await save(ann, without), `/m/expenses/${expenseId}?saved=1`);
  await voidExpense(ann, expenseId, "示範");
  assert.equal(await save(ann, old), `/m/expenses/${expenseId}?error=errors.expenseVoid`);
});

test("the form says which vendor it showed: another note alone keeps a vendor who was archived meanwhile", async () => {
  const { expenseId } = await createExpense(ann, draft({ vendorName: `示範廠商 ${randomUUID().slice(0, 8)}` })), of = async () => (await query<{ id: string }>("SELECT vendor_contact_id::text AS id FROM expenses WHERE id = $1", [expenseId]))[0].id;
  const old = await open(ann, expenseId), vendor = await of();
  await query("UPDATE contacts SET archived_at = now() WHERE id = $1", [vendor]);
  old.set("note", "只改備註");
  assert.equal(await save(ann, old), `/m/expenses/${expenseId}?saved=1`);
  assert.equal(await of(), vendor);
});

/** Random ids, and the eight random characters behind a made-up vendor name, can hold the digits of a phone number by chance. Nothing else is left out. */
const PHONE = /\+?886\d|09\d{8}|phone/i, withoutIds = (text: string) => text.replace(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, "id").replace(/廠商 ?[0-9a-f]{8}(?![0-9a-z])/g, "廠商");

test("the look for a phone number leaves out random ids and still finds a number", () => {
  assert.doesNotMatch(withoutIds('[{"id":"f3879ed1-7c52-4a43-80f8-195b48865d7c","name":"示範廠商 88651ac9","label":"示範廠商 88651ac9 …45678"}]'), PHONE);
  for (const found of ["示範廠商 0912345678", "示範廠商 +886912345678", "示範廠商 81b92ac9 0912345678", "示範廠商 81b92ac9 …886912345678", '"phone":""']) assert.match(withoutIds(found), PHONE);
});

test("what a manager and an accountant receive about two vendors with the same name: a few digits, never a phone number; the chosen one is saved", async () => {
  const name = `示範廠商 ${randomUUID().slice(0, 8)}`, ids: string[] = [];
  for (const phone of ["+886912345678", "+886912995678", "+886933000999"]) ids.push((await query<{ id: string }>("INSERT INTO contacts(org_id,is_vendor,display_name,phone_e164) VALUES($1,true,$2,$3) RETURNING id::text", [ORG_ID, phone.endsWith("999") ? `${name} B` : name, phone]))[0].id);
  for (const who of [ann, ben]) {
    const { expenseId } = await createExpense(who, draft({ vendorName: name, vendorId: ids[1] }));
    for (const id of [undefined, expenseId]) {
      const { vendors } = await expenseFormOptions(who, id), text = JSON.stringify(vendors);
      assert.deepEqual(vendors.filter(v => v.name.startsWith(name)), [{ id: ids[0], name, label: `${name} …45678` }, { id: ids[1], name, label: `${name} …95678` }, { id: ids[2], name: `${name} B` }]);
      assert.doesNotMatch(withoutIds(text), PHONE); assert.ok(!withoutIds(text).includes("000999"));
    }
    const { vendors } = await expenseFormOptions(who, expenseId), row = (await getExpense(who, expenseId))!;
    const html = renderToStaticMarkup(<LocaleProvider locale="zh-TW"><ExpenseForm action={() => {}} properties={[]} units={[]} vendors={vendors} categories={[]} lockFinancial={false} submitLabel="儲存" locale="zh-TW"
      defaults={{ id: row.id, propertyId: row.property_id, unitId: "", category: row.category, amount: "1000", incurredOn: row.incurred_on, vendorId: row.vendor_id ?? "", vendorName: row.vendor_name ?? "", note: "" }} /></LocaleProvider>);
    assert.match(html, new RegExp(`<option value="${ids[1]}" selected="">${name} …95678</option>`)); assert.doesNotMatch(html, /\+886|09\d{8}/);
    const form = await open(who, expenseId); form.set("vendorId", ids[0]);
    assert.equal(await save(who, form), `/m/expenses/${expenseId}?saved=1`);
    assert.equal((await getExpense(who, expenseId))!.vendor_id, ids[0]);
    // Nobody said which: nothing is saved, and the form opens again with that name, so the choice stands there. The address has an id, no name.
    const { expenseId: plain } = await createExpense(who, draft()), unsaid = await open(who, plain); unsaid.set("vendorName", name);
    unsaid.delete("vendorId"); unsaid.delete("vendorFor");
    assert.equal(await save(who, unsaid), `/m/expenses/${plain}?edit=1&vendor=${ids[0]}&error=errors.vendorChoose`);
    assert.equal((await getExpense(who, plain))!.vendor_id, null);
    // The choice of an earlier text doesn't count: the page still holds the id, the field says another name.
    const stale = await open(who, expenseId), other = `示範廠商 ${randomUUID().slice(0, 8)}`; assert.equal(stale.get("vendorFor"), name); assert.equal(stale.get("vendorId"), ids[0]);
    stale.set("vendorName", other); assert.equal(await save(who, stale), `/m/expenses/${expenseId}?saved=1`);
    assert.equal((await getExpense(who, expenseId))!.vendor_name, other);
    // 「新增支出」 itself: asked, then answered.
    const count = async () => (await query<{ n: number }>("SELECT count(*)::int AS n FROM expenses WHERE org_id = $1", [ORG_ID]))[0].n, before = await count();
    const fresh = new FormData(); for (const [key, value] of Object.entries({ propertyId: home.property, unitId: home.unit, category: "repair", amount: "1000", incurredOn: DAY, vendorName: name, note: "示範", requestId: randomUUID() })) fresh.set(key, value);
    const press = async () => { const { run, went } = action("./auth-actions.ts", "actionCreateExpense", who); await assert.rejects(run(fresh), /redirect/); return went.to; };
    assert.equal(await press(), `/m/expenses/new?vendor=${ids[0]}&error=errors.vendorChoose`); assert.equal(await count(), before);
    fresh.set("vendorId", ids[1]); fresh.set("vendorFor", name); const saved = await press();
    assert.match(saved, /^\/m\/expenses\/[0-9a-f-]{36}\?saved=1$/); assert.equal(await press(), saved, "the same press again"); assert.equal(await count(), before + 1);
    assert.equal((await getExpense(who, saved.slice(12, 48)))!.vendor_id, ids[1]);
  }
});

const ask = async (who: Session, more: Record<string, string> = {}) => {
  const form = new FormData();
  for (const [name, value] of Object.entries({ propertyId: home.property, unitId: home.unit, category: "repair", amount: "2,345", incurredOn: DAY, vendorName: "", note: "", ...more })) form.set(name, value);
  return await action("./taipower-action.ts", "actionSameTaipowerBill", who).run(form) as string | null | { failed: true };
};
test("the answer was lost and the same expense is entered again: it is asked before it is saved twice", async () => {
  assert.equal(await ask(ann), null, "nothing recorded yet");
  const { expenseId } = await createExpense(ann, draft({ amountText: "2345", requestId: randomUUID() }));
  const asked = await ask(ann);
  assert.ok(asked, "the same expense, recorded a moment ago, is named before saving");
  assert.ok(typeof asked === "string" && asked.includes("2,345") && asked.includes("2099"), JSON.stringify(asked));
  assert.ok(await ask(ann, { note: "另一個備註" }), "a different note is still the same expense");
  assert.equal(await ask(ben), null, "somebody else's");
  for (const more of [{ amount: "2346" }, { unitId: "" }, { category: "cleaning" }, { incurredOn: "2099-06-16" }, { propertyId: home.other, unitId: "" }, { amount: "" }, { amount: "0" }, { incurredOn: "" }] as Record<string, string>[]) assert.equal(await ask(ann, more), null, JSON.stringify(more));
  await query("UPDATE expenses SET created_at = now() - interval '11 minutes' WHERE id = $1", [expenseId]);
  assert.equal(await ask(ann), null, "longer than 10 minutes ago");
  await query("UPDATE expenses SET created_at = now() - interval '9 minutes' WHERE id = $1", [expenseId]);
  assert.ok(await ask(ann));
  await voidExpense(ann, expenseId, "示範");
  assert.equal(await ask(ann), null, "voided");
});

test("an expense for the whole property is found too, and who may not record expenses is told nothing", async () => {
  await createExpense(ann, draft({ amountText: "777", unitId: "" }));
  assert.ok(await ask(ann, { amount: "777", unitId: "" }));
  assert.equal(await ask({ ...ann, userId: USERS.maintenance, role: "maintenance" }, { amount: "777", unitId: "" }), null);
  await assert.rejects(updateExpense(staff(USERS.maintenance, "maintenance"), randomUUID(), draft()), (error: unknown) => error instanceof FlowError && error.key === "errors.forbidden");
});

test("saving a new expense: after an answer that got lost the same request opens the expense that is there, and a refusal comes back to the form with nothing saved", async () => {
  const count = async () => (await query<{ n: number }>("SELECT count(*)::int AS n FROM expenses WHERE org_id = $1", [ORG_ID]))[0].n, before = await count();
  const form = (more: Record<string, string> = {}) => { const out = new FormData(); for (const [name, value] of Object.entries({ propertyId: home.property, unitId: home.unit, category: "repair", amount: "3,210", incurredOn: DAY, vendorName: "", note: "示範", requestId: randomUUID(), ...more })) out.set(name, value); return out; };
  const press = async (what: FormData, more?: Record<string, unknown>) => { const { run, went } = action("./auth-actions.ts", "actionCreateExpense", ann, more); return await run(what).catch((error: { digest?: string }) => { if (!error.digest) throw error; return went.to; }); };
  // Really saved; then what the server says when the answer to COMMIT gets lost.
  let saved = "";
  const lost = { "./expenses": { ...requireHere("./expenses"), createExpense: async (...of: Parameters<typeof createExpense>) => { saved = (await createExpense(...of)).expenseId; throw new FlowError("errors.generic"); } } };
  const first = form();
  assert.deepEqual(await press(first, lost), { error: "errors.generic" }); assert.equal(await count(), before + 1);
  for (let n = 0; n < 2; n++) assert.equal(await press(first), `/m/expenses/${saved}?saved=1`);
  assert.equal(await count(), before + 1);
  // Not saved the first time: the same request saves it, once.
  const second = form({ note: "示範二" }), never = { "./expenses": { ...requireHere("./expenses"), createExpense: async () => { throw new Error("the connection ended"); } } };
  assert.deepEqual(await press(second, never), { error: "errors.generic" }); assert.equal(await count(), before + 1);
  const opened = await press(second); assert.match(String(opened), /^\/m\/expenses\/[0-9a-f-]{36}\?saved=1$/); assert.equal(await press(second), opened); assert.equal(await count(), before + 2);
  assert.deepEqual(await press(form({ amount: "0" })), { error: "errors.expenseAmount" }); assert.equal(await count(), before + 2);
});

test("a retry after a lost answer opens the expense this person recorded, whatever it says by now, and records nothing; without the mark, or for somebody else, it is as before", async () => {
  const count = async () => (await query<{ n: number }>("SELECT count(*)::int AS n FROM expenses WHERE org_id = $1", [ORG_ID]))[0].n;
  const charged = async () => (await query<{ n: number }>("SELECT count(*)::int AS n FROM ledger_transactions WHERE org_id = $1 AND source_table = 'expenses'", [ORG_ID]))[0].n;
  const press = async (who: Session, input: ReturnType<typeof draft>, more: Record<string, string>) => {
    const form = new FormData(), { run, went } = action("./auth-actions.ts", "actionCreateExpense", who);
    for (const [name, value] of Object.entries({ propertyId: input.propertyId, unitId: input.unitId, category: input.category, amount: input.amountText, incurredOn: input.incurredOn, vendorName: input.vendorName, note: input.description, ...more })) form.set(name, value);
    return await run(form).catch((error: { digest?: string }) => { if (!error.digest) throw error; return went.to; });
  };
  for (const [what, change] of [
    ["the note", (id: string) => updateExpense(ben, id, draft({ description: "Ben" }))], ["the amount", (id: string) => updateExpense(ben, id, draft({ amountText: "1600" }))], ["voided", (id: string) => voidExpense(ben, id, "示範")],
  ] as const) {
    const requestId = randomUUID(), { expenseId } = await createExpense(ann, draft({ requestId })); assert.equal(expenseId, requestId);
    await change(expenseId);
    const kept = await getExpense(ann, expenseId), before = await count(), posted = await charged();
    for (let n = 0; n < 2; n++) assert.equal(await press(ann, draft(), { requestId, again: "1" }), `/m/expenses/${expenseId}`, `${what}: that expense, without the line that it was saved`);
    assert.deepEqual([await count(), await charged(), await getExpense(ann, expenseId)], [before, posted, kept], what);
    // Without the mark, and for a number that somebody else used: another expense, as before.
    for (const [who, more] of [[ann, {}], [ben, { again: "1" }]] as [Session, Record<string, string>][]) {
      const to = String(await press(who, draft(), { requestId, ...more })), other = to.slice(12, 48); assert.match(other, /^[0-9a-f-]{36}$/);
      assert.equal(to, `/m/expenses/${other}?saved=1${more.again ? "&again=1" : ""}`); assert.notEqual(other, expenseId, what);
    }
    assert.equal(await count(), before + 2, what);
  }
  // Nothing changed: the same expense, said to be saved. Nothing there yet: saved once.
  const requestId = randomUUID(), before = await count();
  for (let n = 0; n < 2; n++) assert.equal(await press(ann, draft(), { requestId, again: "1" }), `/m/expenses/${requestId}?saved=1&again=1`);
  assert.equal(await count(), before + 1);
  // Who may no longer record expenses isn't shown it, and a number of another company opens nothing.
  assert.deepEqual(await press({ ...ann, role: "maintenance" }, draft(), { requestId, again: "1" }), { error: "errors.forbidden" });
  const elsewhere = randomUUID(), db = new Client({ connectionString: clone!.url }); await db.connect();
  try {
    const add = async (sql: string, values: unknown[]) => (await db.query<{ id: string }>(`${sql} RETURNING id::text`, values)).rows[0].id;
    const other = await add("INSERT INTO organizations(name,country_code,default_currency) VALUES('Synthetic other',$1,'TWD')", ["TW"]);
    const property = await add("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,'Synthetic','TW','TWD','Asia/Taipei')", [other]);
    await add("INSERT INTO expenses(id,org_id,property_id,category,currency,amount_minor,incurred_on,paid_by,bill_to,status,created_by) VALUES($1,$2,$3,'repair','TWD',100000,$4,'manager_firm','owner','draft',$5)", [elsewhere, other, property, DAY, ann.userId]);
  } finally { await db.end(); }
  assert.deepEqual(await press(ann, draft(), { requestId: elsewhere, again: "1" }), { error: "errors.generic" }); assert.equal(await count(), before + 1);
});
