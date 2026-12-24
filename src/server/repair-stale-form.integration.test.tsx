// Partner walk 2026-12, section 5: 「修繕紀錄」 saved from a page left open must not undo what was saved meanwhile. The fields are
// read out of the real page, as a browser sends them, and go through the real form action, in 2.0, 3.0 and 4.0, on a disposable clone.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test, { mock } from "node:test";
import nextHeaders from "next/headers";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import React from "react";
import { prerenderToNodeStream } from "react-dom/static";
import TicketPage from "../app/m/tickets/[id]/page";
import { actionSaveRepair } from "./actions";
import { actionApproveExpense, actionVoidExpense } from "./auth-actions";
import { buildStoredConsent } from "./consent";
import { query } from "./db";
import { ORG_ID, USERS } from "./ids";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";
import { approveVendorSharing, dispatchVendor, submitVendorReport } from "./vendor-repair";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined, property = "", vendor = "", other = "", today = "";
const token = randomUUID(), spies: { mock: { restore(): void } }[] = [];
const runtime = globalThis as typeof globalThis & { React?: typeof React }, previousReact = runtime.React;
const admin: Session = { userId: USERS.admin, sessionId: randomUUID(), email: "admin@example.invalid", name: "Synthetic", kind: "staff", role: "admin",
  orgId: ORG_ID, liveOrgId: ORG_ID, environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null };
const insert = async (sql: string, values: unknown[]) => (await query<{ id: string }>(`${sql} RETURNING id::text`, values)).rows[0].id;

test.before(async () => {
  clone = await cloneTestDatabase();
  runtime.React = React;
  const consent = buildStoredConsent("signup"), jar = new Map([["condola_session", token], ["condola_org", ORG_ID], ["condola_portal_role", "staff"]]);
  await query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')", [admin.sessionId, USERS.admin, createHash("sha256").update(token).digest("hex")]);
  await query("INSERT INTO consents(user_id,accepted_at,terms_version,privacy_version,source) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING",
    [USERS.admin, consent.accepted_at, consent.terms_version, consent.privacy_version, consent.source]);
  await query(`UPDATE organizations SET plan_tier='beta',feature_flags=feature_flags||'{"vendor_dispatch":true,"vendor_link":true,"brand_v2":true,"vendor_job_v3":true,"repair_approvals":false}'::jsonb WHERE id=$1`, [ORG_ID]);
  for (const key of ["vendor_link", "vendor_job_v3"]) await query(`INSERT INTO platform_settings(key,value) VALUES($1,jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($2::text)))
    ON CONFLICT (key) DO UPDATE SET value=excluded.value`, [key, ORG_ID]);
  spies.push(mock.method(nextHeaders, "cookies", async () => ({ get: (key: string) => jar.has(key) ? { value: jar.get(key)! } : undefined,
    set() {}, delete() {}, has: (key: string) => jar.has(key), getAll: () => [] }) as never),
    mock.method(nextHeaders, "headers", async () => new Headers({ "x-pathname": "/m/tickets" }) as never));
  property = await insert("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,'Synthetic place','TW','TWD','Asia/Taipei')", [ORG_ID]);
  const owner = await insert("INSERT INTO contacts(org_id,display_name,is_owner) VALUES($1,'Synthetic owner',true)", [ORG_ID]);
  await query("INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from) VALUES($1,$2,$3,'2020-01-01')", [ORG_ID, property, owner]);
  [vendor, other] = [await insert("INSERT INTO contacts(org_id,is_vendor,display_name,phone_e164,vendor_trade) VALUES($1,true,'Synthetic vendor','+886900000218','plumbing')", [ORG_ID]),
    await insert("INSERT INTO contacts(org_id,is_vendor,display_name,phone_e164,vendor_trade) VALUES($1,true,'Other vendor','+886900000219','plumbing')", [ORG_ID])];
  today = (await query<{ d: string }>("SELECT to_char(clock_timestamp() AT TIME ZONE 'Asia/Taipei','YYYY-MM-DD') AS d")).rows[0].d;
});
test.after(async () => {
  for (const spy of spies) spy.mock.restore();
  runtime.React = previousReact;
  await clone?.cleanup();
});

const designs = ["2.0", "3.0", "4.0"] as const;
let design: (typeof designs)[number] = "3.0";
const use = async (next: typeof design) => { design = next;
  await query("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object('brand_v3',$2::boolean,'brand_v4',$3::boolean) WHERE id=$1", [ORG_ID, next !== "2.0", next === "4.0"]); };
const repair = (status = "open") => insert(`INSERT INTO maintenance_tickets(org_id,ticket_number,property_id,category,priority,status,title,currency)
  VALUES($1,(SELECT coalesce(max(ticket_number),0)+1 FROM maintenance_tickets WHERE org_id=$1),$2,'other','normal',$3,'Synthetic repair','TWD')`, [ORG_ID, property, status]);
const send = (ticket: string, vendorId = vendor) => dispatchVendor(admin, ticket, { vendorId, vendorName: "", vendorPhone: "", contactWindow: "daytime" }, "https://example.invalid");
/** The vendor accepts, adds a photo and reports NT$1,800, as in the walk. */
async function finish(ticket: string, link: string) {
  const job = (await query<{ id: string }>("SELECT id::text FROM repair_vendor_jobs WHERE ticket_id=$1 AND active", [ticket])).rows[0].id, file = randomUUID();
  await approveVendorSharing(admin, ticket, job, { description: "Synthetic repair", attachmentIds: [] });
  await query("INSERT INTO app.b105_vendor_job_decisions(vendor_job_id,org_id,ticket_id,decision,request_id) VALUES($1,$2,$3,'accepted',$4) ON CONFLICT DO NOTHING", [job, ORG_ID, ticket, randomUUID()]);
  await query("INSERT INTO files(id,org_id,storage_bucket,storage_path,file_name,mime_type,size_bytes) VALUES($1,$2,'ticket-photos-private',$3,'after.jpg','image/jpeg',100)", [file, ORG_ID, `org/${ORG_ID}/tickets/${ticket}/${file}.jpg`]);
  await query("INSERT INTO ticket_attachments(org_id,ticket_id,file_id,is_internal,vendor_job_id,phase) VALUES($1,$2,$3,false,$4,'after')", [ORG_ID, ticket, file, job]);
  await submitVendorReport(link.split("/").pop()!, { done: true, cost: "1800" });
}
type Row = { status: string; vendor: string | null; name: string | null; estimated: string | null; cost: string | null; payer: string; scheduled: string | null; completed: string | null; notes: number; moves: string };
const stored = async (ticket: string) => (await query<Row>(`SELECT t.status::text, t.assigned_vendor_contact_id::text AS vendor, t.vendor_name AS name, t.estimated_cost_minor::text AS estimated,
  t.final_cost_minor::text AS cost, t.cost_bearer::text AS payer, t.scheduled_on::text AS scheduled, t.completed_on::text AS completed,
  (SELECT count(*)::int FROM ticket_comments c WHERE c.ticket_id=t.id AND c.body IS NOT NULL) AS notes,
  coalesce((SELECT string_agg(c.status_to::text, ',' ORDER BY c.created_at) FROM ticket_comments c WHERE c.ticket_id=t.id AND c.status_to IS NOT NULL),'') AS moves
  FROM maintenance_tickets t WHERE t.id=$1`, [ticket])).rows[0];
const expenses = async (ticket: string) => (await query<{ id: string; status: string; amount: string }>("SELECT id::text, status::text, amount_minor::text AS amount FROM expenses WHERE ticket_id=$1 AND status<>'void'", [ticket])).rows;

async function page(address: string) {
  const url = new URL(address, "http://127.0.0.1:43124");
  if (design === "4.0" && !url.searchParams.has("error")) url.searchParams.set("sheet", "record");
  const node = await TicketPage({ params: Promise.resolve({ id: url.pathname.split("/")[3] }), searchParams: Promise.resolve(Object.fromEntries(url.searchParams)) } as never);
  const router = { back() {}, forward() {}, refresh() {}, push() {}, replace() {}, prefetch() {} } as never;
  const { prelude } = await prerenderToNodeStream(<AppRouterContext.Provider value={router}>{node}</AppRouterContext.Provider>);
  let out = ""; for await (const chunk of prelude) out += chunk.toString();
  out = out.replaceAll("<!-- -->", "");
  assert.equal(/data-testid="staff-repair-v4"/.test(out), design === "4.0");
  return out;
}
/** Opens the repair and returns its form as a browser would send it. */
async function open(ticket: string) {
  const form = /<form[^>]*data-testid="repair-record"[\s\S]*?<\/form>/.exec(await page(`/m/tickets/${ticket}`))![0], fields: Record<string, string> = {};
  const attr = (tag: string, name: string) => new RegExp(`\\s${name}="([^"]*)"`).exec(tag)?.[1];
  for (const [tag] of form.matchAll(/<input[^>]*>/g)) if (attr(tag, "type") !== "checkbox" && attr(tag, "name")) fields[attr(tag, "name")!] = attr(tag, "value") ?? "";
  for (const [, name, body] of form.matchAll(/<select[^>]*\sname="([^"]+)"[^>]*>([\s\S]*?)<\/select>/g)) {
    const options = [...body.matchAll(/<option[^>]*>/g)].map(m => m[0]);
    fields[name] = attr(options.find(o => /\sselected=/.test(o)) ?? options[0], "value")!;
  }
  for (const [, name] of form.matchAll(/<textarea[^>]*\sname="([^"]+)"/g)) fields[name] = "";
  return fields;
}
async function press(action: (form: FormData) => Promise<unknown>, fields: Record<string, string>) {
  const form = new FormData(); for (const [name, value] of Object.entries(fields)) form.set(name, value);
  try { await action(form); } catch (error) {
    const [kind, , address] = String((error as { digest?: string }).digest).split(";");
    if (kind === "NEXT_REDIRECT") return address;
    throw error;
  }
  return assert.fail("no redirect");
}
const save = (fields: Record<string, string>, typed: Record<string, string> = {}) => press(actionSaveRepair, { ...fields, ...typed });
const saves = (address: string) => assert.match(address, /\?saved=\d+/);
const refuses = (address: string) => assert.equal(new URL(address, "http://x").searchParams.get("error"), "errors.repairChanged");
const sentence = "此筆報修在你開啟頁面後已有變動";

for (const look of designs) {
  test(`${look}: the estimate saved after 指派 keeps 已指派 and the vendor`, async () => {
    await use(look);
    const ticket = await repair(), left = await open(ticket);
    await send(ticket);
    const before = await stored(ticket);
    assert.deepEqual([before.status, before.vendor], ["assigned", vendor]);
    saves(await save(left, { estimated: "900" }));
    assert.deepEqual(await stored(ticket), { ...before, estimated: "90000" });
  });

  test(`${look}: a save after the vendor finished keeps the status, the completion date and the reported cost`, async () => {
    await use(look);
    const ticket = await repair(), { url } = await send(ticket), left = await open(ticket);
    await finish(ticket, url);
    const before = await stored(ticket);
    assert.deepEqual([before.status, before.completed, before.cost], ["resolved", today, "180000"]);
    saves(await save(left, { estimated: "900", note: "Synthetic note" }));
    assert.deepEqual(await stored(ticket), { ...before, estimated: "90000", notes: before.notes + 1 });
    assert.doesNotMatch(await page(`/m/tickets/${ticket}`), new RegExp(sentence));
  });

  test(`${look}: two people, one after the other`, async () => {
    await use(look);
    const ticket = await repair("assigned"), first = await open(ticket), second = await open(ticket);
    saves(await save(first, { scheduledOn: "2027-01-15", costBearer: "owner" }));
    // Another field: both stay.
    saves(await save(second, { estimated: "900" }));
    const both = await stored(ticket);
    assert.deepEqual([both.scheduled, both.payer, both.estimated], ["2027-01-15", "owner", "90000"]);
    // The same field: nothing of the second save is stored, and the page says so and shows what is there now.
    const address = await save(second, { scheduledOn: "2027-01-20", status: "on_hold", note: "Synthetic note" });
    refuses(address);
    assert.deepEqual(await stored(ticket), both);
    assert.match(await page(address), new RegExp(sentence));
    const now = await open(ticket);
    assert.deepEqual([now.scheduledOn, now.seenScheduledOn, now.estimated], ["2027-01-15", "2027-01-15", "900"]);
    saves(await save(now, { scheduledOn: "2027-01-20", status: "on_hold" }));
    const after = await stored(ticket);
    assert.deepEqual([after.scheduled, after.status], ["2027-01-20", "on_hold"]);
    // Both chose the same: no reason to stop.
    saves(await save(now, { scheduledOn: "2027-01-20", status: "on_hold" }));
    assert.deepEqual(await stored(ticket), after);
  });
}

test("the same moment: of two different statuses one is stored and the other refused", async () => {
  await use("3.0");
  const ticket = await repair("assigned"), left = await open(ticket);
  const answers = await Promise.all([save(left, { status: "on_hold" }), save(left, { status: "in_progress" })]);
  assert.deepEqual(answers.map(a => new URL(a, "http://x").searchParams.has("saved")).sort(), [false, true]);
  refuses(answers.find(a => a.includes("error="))!);
  assert.equal((await stored(ticket)).status, answers[0].includes("saved=") ? "on_hold" : "in_progress");
});

test("a status changed by both is refused; a date that no longer fits says the same", async () => {
  await use("3.0");
  const ticket = await repair(), { url } = await send(ticket), left = await open(ticket);
  await finish(ticket, url);
  const before = await stored(ticket);
  refuses(await save(left, { status: "on_hold" }));
  refuses(await save(left, { scheduledOn: "2099-01-01" }));
  refuses(await save(left, { finalCost: "1500", costBearer: "owner" }));
  assert.deepEqual(await stored(ticket), before);
});

test("an expense is made only from the cost and the payer that stood on the page", async () => {
  await use("3.0");
  const ticket = await repair("in_progress");
  saves(await save(await open(ticket), { finalCost: "3500", costBearer: "owner" }));
  const left = await open(ticket), meanwhile = await open(ticket);
  saves(await save(meanwhile, { finalCost: "5000" }));
  refuses(await save(left, { postExpense: "on" }));
  assert.deepEqual([await expenses(ticket), (await stored(ticket)).cost], [[], "500000"]);
  saves(await save(await open(ticket), { postExpense: "on" }));
  assert.deepEqual((await expenses(ticket)).map(e => [e.status, e.amount]), [["draft", "500000"]]);
});

for (const look of ["3.0", "4.0"] as const) test(`${look}: a booked cost and its payer stay, whichever page was open`, async () => {
  await use(look);
  const ticket = await repair("in_progress");
  saves(await save(await open(ticket), { finalCost: "3500", costBearer: "owner", postExpense: "on" }));
  const left = await open(ticket), [draft] = await expenses(ticket);
  await press(actionApproveExpense, { expenseId: draft.id, seenPayer: "owner", ownerPart: "" });
  assert.deepEqual((await expenses(ticket)).map(e => e.status), ["posted"]);
  // Opened before the booking: another field is saved, a new cost or payer is refused and not dropped without a word.
  saves(await save(left, { estimated: "900" }));
  refuses(await save({ ...left, seenEstimated: "900", estimated: "900" }, { finalCost: "1" }));
  refuses(await save({ ...left, seenEstimated: "900", estimated: "900" }, { costBearer: "tenant" }));
  const kept = await stored(ticket);
  assert.deepEqual([kept.cost, kept.payer, kept.estimated], ["350000", "owner", "90000"]);
  // Opened while it was booked, saved after 作廢: that page has neither field, so both stay.
  const booked = await open(ticket);
  assert.ok(!("finalCost" in booked) && !("costBearer" in booked) && !("seenFinalCost" in booked));
  await press(actionVoidExpense, { expenseId: draft.id, reason: "Synthetic" });
  saves(await save(booked, { status: "on_hold" }));
  assert.deepEqual(await stored(ticket), { ...kept, status: "on_hold", moves: `${kept.moves}${kept.moves ? "," : ""}on_hold` });
});

test("2.0: the vendor's name is a field there; left alone it keeps a newer vendor, changed by both it is refused", async () => {
  await use("2.0");
  const ticket = await repair();
  await send(ticket);
  const left = await open(ticket);
  assert.equal(left.vendorName, "Synthetic vendor");
  await send(ticket, other);
  saves(await save(left, { estimated: "900" }));
  const kept = await stored(ticket);
  assert.deepEqual([kept.vendor, kept.name], [other, "Other vendor"]);
  refuses(await save(left, { vendorName: "Third vendor" }));
  assert.deepEqual(await stored(ticket), kept);
  saves(await save(await open(ticket), { vendorName: "Synthetic vendor" }));
  assert.equal((await stored(ticket)).vendor, vendor);
});

test("an archived place takes no new status, date or vendor name from the form, whatever its hidden fields say; the rest is saved as before", async () => {
  await use("2.0");
  const ticket = await repair("in_progress"), left = await open(ticket), before = await stored(ticket);
  const notFound = (address: string) => assert.equal(new URL(address, "http://x").searchParams.get("error"), "errors.notFound");
  await query("UPDATE properties SET archived_at=clock_timestamp() WHERE id=$1", [property]);
  try {
    for (const typed of [{ status: "on_hold" }, { scheduledOn: "2027-01-15" }, { vendorName: "Synthetic vendor" }, { vendorName: "New name" }] as Record<string, string>[]) notFound(await save(left, typed));
    notFound(await save(left, { seenStatus: "assigned", status: "on_hold" }));
    assert.deepEqual(await stored(ticket), before);
    saves(await save(left, { estimated: "900" }));
    assert.deepEqual(await stored(ticket), { ...before, estimated: "90000" });
  } finally { await query("UPDATE properties SET archived_at=NULL WHERE id=$1", [property]); }
});

test("dates in the wrong order are called that when nobody else changed the repair", async () => {
  await use("3.0");
  const ticket = await repair("in_progress"), left = await open(ticket), before = await stored(ticket);
  const address = await save(left, { scheduledOn: "2027-01-15", completedOn: "2027-01-10", status: "resolved" });
  assert.equal(new URL(address, "http://x").searchParams.get("error"), "errors.date");
  assert.deepEqual(await stored(ticket), before);
});
