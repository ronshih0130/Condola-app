// What 「核對費用」 books: the amount saved on the repair, for whoever is chosen, and only once. On a disposable clone, with the real writers.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { staffRepairTodayTurns } from "./b3-repair-turns";
import { loadTicketRelay } from "./b3-ticket-relay";
import { completeVendorCase } from "./b097-vendor-close";
import { query } from "./db";
import { closeMonth } from "./domain";
import { voidExpense } from "./expenses";
import { ORG_ID, USERS } from "./ids";
import { saveRepairRecord } from "./repairs";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";
import { confirmCost } from "./confirm-cost-fixture";
import { confirmVendorCost, loadVendorDispatch, submitVendorReport } from "./vendor-repair";
import { hashVendorToken, newVendorToken } from "./vendor-repair-rules";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const originalUrl = process.env.DATABASE_URL!;
const staff: Session = { userId: USERS.admin, sessionId: randomUUID(), email: "admin@example.invalid", name: "Synthetic", kind: "staff", role: "admin", orgId: ORG_ID,
  liveOrgId: ORG_ID, environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null };
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;
let property: string;
const insert = async (sql: string, values: unknown[]) => (await query<{ id: string }>(`${sql} RETURNING id::text`, values)).rows[0].id;

test.before(async () => {
  clone = await cloneTestDatabase(); process.env.DATABASE_URL = clone.url;
  await query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 day')", [staff.sessionId, staff.userId, randomUUID()]);
  await query(`UPDATE organizations SET plan_tier='beta',feature_flags=feature_flags||'{"vendor_dispatch":true,"vendor_link":true,"brand_v2":true,"brand_v3":true,"vendor_job_v3":true,"repair_approvals":false}'::jsonb WHERE id=$1`, [ORG_ID]);
  for (const key of ["vendor_link", "vendor_job_v3"]) await query(`INSERT INTO platform_settings(key,value) VALUES($1,jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($2::text)))
    ON CONFLICT (key) DO UPDATE SET value=excluded.value`, [key, ORG_ID]);
  property = await insert("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,'Synthetic home','TW','TWD','Asia/Taipei')", [ORG_ID]);
});
test.after(async () => { try { await clone?.cleanup(); } finally { process.env.DATABASE_URL = originalUrl; } });

/** A repair whose vendor has accepted, put an after-photo on it and reported NT$1,800. */
async function reported(before: (ticket: string) => Promise<unknown> = async () => {}, home = property) {
  const token = newVendorToken();
  const vendor = await insert("INSERT INTO contacts(org_id,is_vendor,display_name,phone_e164,vendor_trade) VALUES($1,true,$2,'+886900000218','plumbing')", [ORG_ID, `Synthetic vendor ${randomUUID()}`]);
  const ticket = await insert(`INSERT INTO maintenance_tickets(org_id,ticket_number,property_id,category,priority,status,title,currency,assigned_vendor_contact_id)
    VALUES($1,(SELECT coalesce(max(ticket_number),0)+1 FROM maintenance_tickets WHERE org_id=$1),$2,'other','normal','assigned','Synthetic repair','TWD',$3)`, [ORG_ID, home, vendor]);
  const job = await insert(`INSERT INTO repair_vendor_jobs(org_id,ticket_id,vendor_name,vendor_phone,contact_window,token_hash,expires_at,scope,sharing_approved_at,shared_description,vendor_contact_id)
    VALUES($1,$2,'Synthetic vendor','+886900000218','daytime',$3,now()+interval '1 day','case_collaboration',now(),'Synthetic repair',$4)`, [ORG_ID, ticket, hashVendorToken(token), vendor]);
  await query("INSERT INTO app.b105_vendor_job_decisions(vendor_job_id,org_id,ticket_id,decision,request_id) VALUES($1,$2,$3,'accepted',$4)", [job, ORG_ID, ticket, randomUUID()]);
  const file = randomUUID();
  await query("INSERT INTO files(id,org_id,storage_bucket,storage_path,file_name,mime_type,size_bytes) VALUES($1,$2,'ticket-photos-private',$3,'after.jpg','image/jpeg',100)", [file, ORG_ID, `org/${ORG_ID}/tickets/${ticket}/${file}.jpg`]);
  await query("INSERT INTO ticket_attachments(org_id,ticket_id,file_id,is_internal,vendor_job_id,phase) VALUES($1,$2,$3,false,$4,'after')", [ORG_ID, ticket, file, job]);
  await before(ticket);
  await submitVendorReport(token, { done: true, cost: "1800" });
  return { ticket, job, token };
}
const done = async (f: { token: string }) => assert.equal((await completeVendorCase(f.token, { requestId: randomUUID(), note: null })).status, "recorded");
const booked = async (ticket: string) => (await query(`SELECT amount_minor::text AS amount, status::text, bill_to::text FROM expenses WHERE org_id=$1 AND ticket_id=$2`, [ORG_ID, ticket])).rows;
const refused = (key: string) => (error: unknown) => (error as { key?: string }).key === key;

/** What the repair's own form sends. */
const save = (ticket: string, status: string, finalCost: string, costBearer: string, postExpense = false) =>
  saveRepairRecord(staff, ticket, { status, note: "", internal: false, estimated: "", finalCost, costBearer, scheduledOn: "", completedOn: "", postExpense });
const stored = async (ticket: string) => Object.values((await query("SELECT status::text, final_cost_minor::text, cost_bearer::text FROM maintenance_tickets WHERE id=$1", [ticket])).rows[0]);
/** What the vendor card gets: "check" while 「核對費用」 waits. */
const card = async (ticket: string) => (await loadVendorDispatch(staff, ticket, "https://example.invalid"))?.job?.cost;
/** 「核對費用」 in the row of steps on the repair. */
async function costStep(ticket: string) {
  const read = await loadTicketRelay(staff, ticket);
  assert.ok(read.state === "ready", read.state);
  return read.relay?.nodes?.find(node => node.step === "confirm_cost")?.state;
}
/** Whether the repair stands in 「待你處理」 on 今天. */
async function yourTurn(ticket: string) {
  const turns = await staffRepairTodayTurns(staff);
  assert.ok(turns.state === "ready", turns.state);
  return turns.mine.some(row => row.ticketId === ticket);
}
/** An expense exists, a draft too: the button books nothing beside it, whoever is chosen. */
async function refusedBeside(f: { ticket: string; job: string }) {
  const before = await stored(f.ticket), expenses = await booked(f.ticket);
  assert.equal(await card(f.ticket), "done");
  for (const payer of ["owner", "tenant"]) await assert.rejects(confirmCost(staff, f.ticket, f.job, payer), refused("errors.expenseState"), "a second expense");
  assert.deepEqual([await stored(f.ticket), await booked(f.ticket)], [before, expenses], "nothing is written");
}

// Spec-Change: MGT-218-AC1 and AC2, the button now books for the payer that was saved. It was refused ("payer", errors.expenseState), and closing
// the repair with 租客 cleared the cost without an expense ("done").
test("staff saved 租客 before the vendor reported: it waits until it is booked for 租客, and the owner isn't charged", async () => {
  const f = await reported(ticket => save(ticket, "assigned", "", "tenant"));
  assert.deepEqual(await stored(f.ticket), ["resolved", "180000", "tenant"]);
  assert.deepEqual([await card(f.ticket), await yourTurn(f.ticket)], ["check", true]);
  await save(f.ticket, "closed", "1800", "tenant");
  assert.deepEqual([await yourTurn(f.ticket), await costStep(f.ticket), await card(f.ticket), await booked(f.ticket)], [false, "next", "check", []]);
  await confirmCost(staff, f.ticket, f.job, "tenant");
  assert.deepEqual([await costStep(f.ticket), await stored(f.ticket), await booked(f.ticket)],
    ["done", ["closed", "180000", "tenant"], [{ amount: "180000", status: "posted", bill_to: "tenant" }]]);
  await refusedBeside(f);
});

test("管理公司 or 分攤 saved: booked by the draft with that payer, once, and the repair needs nobody any more", async () => {
  for (const payer of ["manager", "split"]) {
    const f = await reported(ticket => save(ticket, "assigned", "", payer));
    // Spec-Change: MGT-218-AC1, the button may book it too: "check", was "payer".
    assert.equal(await card(f.ticket), "check");
    await save(f.ticket, "resolved", "1800", payer, true);
    assert.deepEqual(await booked(f.ticket), [{ amount: "180000", status: "draft", bill_to: payer }]);
    assert.equal(await yourTurn(f.ticket), false);
    await refusedBeside(f);
    await save(f.ticket, "closed", "1800", payer, true);
    assert.deepEqual([(await booked(f.ticket)).length, await costStep(f.ticket)], [1, "done"]);
  }
});

// Spec-Change: MGT-218-AC1, the button books the corrected amount. It was refused ("amount", errors.expenseState).
test("a corrected amount isn't overwritten: booked with that amount, by the button or by the draft", async () => {
  const g = await reported();
  await save(g.ticket, "resolved", "2000", "undecided");
  assert.equal(await card(g.ticket), "check");
  await confirmCost(staff, g.ticket, g.job);
  assert.deepEqual([await stored(g.ticket), await booked(g.ticket)], [["closed", "200000", "owner"], [{ amount: "200000", status: "posted", bill_to: "owner" }]]);
  const f = await reported();
  await save(f.ticket, "resolved", "2000", "undecided");
  await save(f.ticket, "resolved", "2000", "owner", true);
  assert.deepEqual(await booked(f.ticket), [{ amount: "200000", status: "draft", bill_to: "owner" }]);
  await refusedBeside(f);
  assert.equal(await yourTurn(f.ticket), false);
  await save(f.ticket, "closed", "2000", "owner");
  assert.deepEqual([await stored(f.ticket), (await booked(f.ticket)).length, await costStep(f.ticket)], [["closed", "200000", "owner"], 1, "done"]);
});

// Spec-Change: MGT-218-AC4, a reported cost waits until it is booked, whoever pays: ["next", "check"], was ["done", "done"]. 今天 and 月結 as before.
test("closed with an own amount and 租客 while the vendor's cost is unconfirmed: it waits on the repair, and the month can be closed", async () => {
  const f = await reported();
  await done(f);
  assert.deepEqual([await costStep(f.ticket), await card(f.ticket)], ["next", "check"], "nothing else saved: the cost still waits");
  await save(f.ticket, "closed", "1500", "tenant");
  assert.deepEqual([await stored(f.ticket), await booked(f.ticket)], [["closed", "150000", "tenant"], []]);
  assert.deepEqual([await yourTurn(f.ticket), await costStep(f.ticket), await card(f.ticket)], [false, "next", "check"]);
  const month = (await query<{ month: string }>("SELECT to_char(date_trunc('month',now() AT TIME ZONE 'Asia/Taipei')-interval '1 month','YYYY-MM') AS month")).rows[0].month;
  await query("UPDATE maintenance_tickets SET created_at=created_at-interval '1 month', completed_on=($2||'-20')::date WHERE id=$1", [f.ticket, month]);
  await closeMonth(staff, month, "");
  assert.equal((await query("SELECT 1 FROM month_closes WHERE org_id=$1 AND period_month=($2||'-01')::date", [ORG_ID, month])).rowCount, 1);
});

// Spec-Change: MGT-218-AC4, on a closed repair only an expense settles a reported cost. An amount with 租客, 管理公司 or 分攤 did too ("done"),
// also after voiding, and the card said "payer" or "amount" where it now offers 「核對費用」 ("check").
test("「核對費用」 on a closed repair is done only with an expense, whoever pays", async () => {
  const rows = [["tenant", "1500"], ["tenant", "1800"], ["tenant", ""], ["manager", "1800"], ["split", "1800"], ["owner", "2000"], ["undecided", "2000"], ["undecided", "1800"], ["undecided", ""]];
  for (const [payer, cost] of rows) {
    const f = await reported(), row = `${payer} ${cost || "no amount"}`;
    await save(f.ticket, "closed", cost, payer);
    assert.deepEqual([await costStep(f.ticket), await card(f.ticket)], ["next", "check"], row);
    if (payer === "undecided") continue;
    // Booked by 「記入支出草稿」: done. Voided again: as before it.
    await save(f.ticket, "closed", cost || "1800", payer, true);
    assert.deepEqual([await costStep(f.ticket), await card(f.ticket), (await booked(f.ticket)).length], ["done", "done", 1], `${row}, booked`);
    const { id } = (await query<{ id: string }>("SELECT id::text FROM expenses WHERE org_id=$1 AND ticket_id=$2", [ORG_ID, f.ticket])).rows[0];
    await voidExpense(staff, id, "Synthetic: entered by mistake");
    assert.deepEqual([await costStep(f.ticket), await card(f.ticket)], ["next", "check"], `${row}, voided`);
  }
});

test("the vendor waives the cost: a typed 0 on a closed repair is done whoever pays, an empty amount isn't 0, and 0 changes nothing that is booked", async () => {
  const cost = async (ticket: string) => (await stored(ticket))[1];
  for (const payer of ["owner", "undecided", "tenant"]) {
    const f = await reported();
    await save(f.ticket, "resolved", "0", payer);
    // Spec-Change: MGT-218-AC1, "check" whoever pays (was "payer" or "amount"); the card then says why there is no button.
    assert.deepEqual([await cost(f.ticket), await card(f.ticket)], ["0", "check"], payer);
    await assert.rejects(confirmCost(staff, f.ticket, f.job), refused("errors.expenseAmount"), "0 is no expense");
    await save(f.ticket, "closed", "0", payer);
    assert.equal(await costStep(f.ticket), "done", payer);
    assert.deepEqual([await card(f.ticket), await booked(f.ticket)], ["done", []], payer);
    // Emptied, and the closed form saved again for the payer and for a note: stored as empty, never as 0.
    await save(f.ticket, "closed", "", payer);
    await save(f.ticket, "closed", "", "undecided");
    await saveRepairRecord(staff, f.ticket, { status: "closed", note: "Synthetic note", internal: true, estimated: "", finalCost: "", costBearer: payer, scheduledOn: "", completedOn: "", postExpense: false });
    assert.deepEqual([await cost(f.ticket), await costStep(f.ticket)], [null, "next"], payer);
  }
  const f = await reported();
  await confirmCost(staff, f.ticket, f.job);
  const before = await booked(f.ticket);
  await save(f.ticket, "closed", "0", "owner");
  // Spec-Change: MGT-218-AC5, a booked cost stays on the repair whatever the form sends: "180000", was "0".
  assert.deepEqual([await cost(f.ticket), await booked(f.ticket), before.length, await costStep(f.ticket)], ["180000", before, 1, "done"]);
});

test("booked with the button and then voided: 核對費用 is open again, the card names no voided expense, and the draft books it once", async () => {
  const f = await reported();
  await confirmCost(staff, f.ticket, f.job);
  const shown = async () => (await loadVendorDispatch(staff, f.ticket, "https://example.invalid"))?.job?.expenseId;
  const { id } = (await query<{ id: string }>("SELECT id::text FROM expenses WHERE org_id=$1 AND ticket_id=$2", [ORG_ID, f.ticket])).rows[0];
  assert.deepEqual([await costStep(f.ticket), await shown()], ["done", id]);
  await voidExpense(staff, id, "Synthetic: entered by mistake");
  assert.deepEqual([await costStep(f.ticket), await shown(), await booked(f.ticket)], ["next", null, []]);
  await save(f.ticket, "closed", "1800", "owner", true);
  assert.deepEqual([await costStep(f.ticket), await shown(), await booked(f.ticket)], ["done", null, [{ amount: "180000", status: "draft", bill_to: "owner" }]]);
});

// Spec-Change: MGT-218-AC1, the changed amount is booked as saved (NT$2,000 for 屋主). It was refused until staff changed it back to NT$1,800.
test("closed by the vendor's 回報完工: the button and the draft both still work there", async () => {
  const back = await reported();
  await done(back);
  await save(back.ticket, "closed", "2000", "undecided");
  assert.deepEqual([await costStep(back.ticket), await card(back.ticket)], ["next", "check"]);
  await confirmCost(staff, back.ticket, back.job);
  assert.deepEqual(await booked(back.ticket), [{ amount: "200000", status: "posted", bill_to: "owner" }]);
  // 「記入支出草稿」 on a closed repair.
  const draft = await reported();
  await done(draft);
  await save(draft.ticket, "closed", "2000", "undecided");
  await save(draft.ticket, "closed", "2000", "tenant", true);
  assert.deepEqual([await booked(draft.ticket), await costStep(draft.ticket)], [[{ amount: "200000", status: "draft", bill_to: "tenant" }], "done"]);
});

test("nothing else saved: booked for 屋主 as before, with nobody chosen before, with 屋主, without an amount, and after the change was taken back", async () => {
  const ways: ((f: { ticket: string }) => Promise<unknown>)[] = [async () => {}, f => save(f.ticket, "resolved", "1800", "owner"), f => save(f.ticket, "resolved", "", "undecided"),
    async f => { await save(f.ticket, "resolved", "2000", "tenant"); await save(f.ticket, "resolved", "1800", "owner"); }];
  for (const way of ways) {
    const f = await reported();
    await way(f);
    // Spec-Change: MGT-218-AC1, the card's word for a waiting cost is "check", was "book".
    assert.equal(await card(f.ticket), "check");
    await confirmCost(staff, f.ticket, f.job);
    assert.deepEqual([await stored(f.ticket), await booked(f.ticket)], [["closed", "180000", "owner"], [{ amount: "180000", status: "posted", bill_to: "owner" }]]);
  }
});

test("staff save another payer between opening the page and pressing the button: the row the server holds locked decides", async () => {
  const f = await reported(), other = new Client({ connectionString: clone!.url });
  await other.connect();
  try {
    await other.query("BEGIN");
    await other.query("UPDATE maintenance_tickets SET cost_bearer='tenant' WHERE id=$1", [f.ticket]);
    const pressed = confirmVendorCost(staff, f.ticket, f.job, { payer: "owner", seenPayer: "undecided", seenCost: "180000" });
    pressed.catch(() => {});
    for (let i = 0; ; i++) {
      if ((await query<{ n: number }>("SELECT count(*)::int AS n FROM pg_stat_activity a WHERE a.datname=current_database() AND $1=ANY(pg_blocking_pids(a.pid))",
        [(other as unknown as { processID: number }).processID])).rows[0].n) break;
      assert.ok(i < 100, "the button never waited"); await new Promise(resolve => setTimeout(resolve, 20));
    }
    await other.query("COMMIT");
    // Spec-Change: MGT-218-AC1, the refusal has its own sentence: errors.expensePayerChanged, was errors.expenseState.
    await assert.rejects(pressed, refused("errors.expensePayerChanged"));
  } finally { await other.end(); }
  assert.deepEqual([await stored(f.ticket), await booked(f.ticket)], [["resolved", "180000", "tenant"], []]);
});

test("the button and the draft at the same time make one expense", async () => {
  for (let round = 0; round < 3; round++) {
    const f = await reported();
    await Promise.allSettled([confirmCost(staff, f.ticket, f.job), save(f.ticket, "resolved", "1800", "owner", true)]);
    assert.equal((await booked(f.ticket)).length, 1);
  }
});
