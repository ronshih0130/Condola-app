import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { respondTime } from "./b088-visit";
import { tenantRepairView } from "./b090-tenant-lease-repair";
import { loadStaffVisit, proposeVendorVisit, recordStaffAgreement } from "./b095-vendor-visit";
import { removeCoTenant } from "./cotenants";
import { rejectPayment } from "./domain";
import { ORG_ID, USERS } from "./ids";
import { loadStaffAnswer, recordStaffAnswer } from "./staff-visit-answer";
import { admin, allowPeople, appointment, askLine, at, cancelTheJoin, confirm, confirmed, coTenant, cutOff, day, db, earlierReports, failing, handover, it, LATE1, LATE2, lease, leaseIs, line, lineNowWorld, link, linkIs, linkIsWell, nameOf, nextRun, noPlace,
  note, NOT_SENT, ON, orgFlags, paid, payLine, payment, people, person, propose, recordLine, rejected, renewed, repair, reporting, rows, run, sentence, setPlatform, settled, staffPhone, toTenant, toVendor, visitLine, type Repair } from "./test-line-now";

// PLT-55 / G4: which tenant a message is for, and what staff read when that person gets none. A visit is a matter of whoever
// reported the repair, for as long as the app accepts their answer; a payment one of whoever paid.
lineNowWorld();
type Payer = Awaited<ReturnType<typeof coTenant>>;
const to = (who: { contact: string }) => line.pushes.filter(p => p.to === people.get(who.contact)).map(sentence);
const visits = (r: Repair) => rows({ ticket: r.ticket }, "tenant");
/** 11:00 in Taipei in two days: inside the hours the tenant offered, so it counts as agreed. */
const SOON = `${day(2)}T03:00:00.000Z`;

test("somebody who is only allowed to live there reads the question about their repair, and answers it on the page the button opens", async () => {
  const t = await coTenant("occupant"), session = await person(t.user, "tenant", null, lease.id);
  try {
    const r = await reporting(t, () => repair());
    const id = await propose(r, LATE1);
    await settled();
    assert.deepEqual(to(t), [`${it.company}安排的師傅希望於 ${await at(LATE1)} 到場處理「漏水」，請確認是否方便。`]);
    assert.equal(line.pushes.length, 1, "nobody else on the lease gets a copy");
    const next = new URL(line.pushes[0].text.split("\n").find(l => l.startsWith("https://"))!).searchParams.get("next")!;
    assert.equal(new URL(next, "https://staging.condola.app").searchParams.get("id") ?? next.split("/").pop(), r.ticket);
    const page = await tenantRepairView(session, lease.id, r.ticket);
    assert.ok(page.state === "progress" && page.repair.visit?.state === "question", "the page shows the question");
    line.pushes = [];
    assert.equal(await respondTime(session, { ticketId: r.ticket, requestId: randomUUID(), appointmentId: id, response: "accepted", slots: [] }), "recorded");
    await settled();
    assert.deepEqual(toVendor(r).map(sentence), [await confirmed(LATE1)]);
    assert.deepEqual(await visits(r), ["visit_proposed:sent"]);
  } finally { await t.leave(); }
});

test("somebody who is only allowed to live there reads the agreed time and the result of their payment", async () => {
  const t = await coTenant("occupant");
  try {
    const r = await reporting(t, () => repair());
    await propose(r, SOON);
    await settled();
    assert.deepEqual(to(t), [await confirmed(SOON)]);
    await staffPhone(r, LATE1);
    await settled();
    assert.deepEqual(to(t), [await confirmed(SOON), await confirmed(LATE1)]);
    const yes = await paid(t), no = await rejected(t);
    assert.deepEqual([await rows({ source: yes }), await rows({ source: no })], [["payment_confirmed:sent"], ["payment_rejected:sent"]]);
    assert.equal(to(t).length, 4);
    assert.equal(toTenant().length, 0);
    const held = await noPlace(() => paid(t));
    assert.equal(await note.payment(held), payLine(NOT_SENT, t.name));
    await nextRun({ source: held });
    assert.equal(await note.payment(held), undefined);
    assert.equal(to(t).length, 5);
  } finally { await t.leave(); }
});

test("one place decides whether LINE is asked for somebody who is only allowed to live there: without it staff read the line instead", async () => {
  const t = await coTenant("occupant"), signature = "app.line_now_writes_to(app.b120_handoff_events,uuid)";
  try {
    await failing(signature, async () => {
      await db.query(`CREATE FUNCTION app.line_now_writes_to(e app.b120_handoff_events,p_contact uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
        SELECT NOT EXISTS(SELECT 1 FROM public.lease_parties lp WHERE lp.org_id=e.org_id AND lp.lease_id=e.lease_id AND lp.contact_id=p_contact AND lp.role='occupant') $$`);
      try {
        const [asked, picked] = await reporting(t, async () => [await repair(), await repair()]);
        await propose(asked, LATE1);
        await propose(picked, SOON);
        await settled();
        const id = await paid(t);
        assert.deepEqual(line.pushes, []);
        assert.deepEqual([await note.question(asked), await note.visit(picked), await note.payment(id)], [askLine(NOT_SENT, t.name), visitLine(NOT_SENT, t.name), payLine(NOT_SENT, t.name)]);
        await paid();
        assert.equal(toTenant().length, 1, "the main tenant's message goes out as before");
      } finally { await db.query(`DROP FUNCTION ${signature}`); }
    });
  } finally { await t.leave(); }
});

test("a guarantor gets no message about a payment or a repair", async () => {
  const t = await coTenant("guarantor");
  try {
    const id = await paid(t), r = await reporting(t, () => repair());
    // The app asks the vendor for a time only once staff have written down when somebody who lives there is home.
    assert.equal(await recordStaffAnswer(admin, { ticketId: r.ticket, requestId: randomUUID(), contactId: lease.contact, reopenId: null, slots: ["weekday_day"] }), "recorded");
    await propose(r, LATE1);
    await settled();
    assert.deepEqual(line.pushes, []);
    assert.deepEqual([await rows({ source: id }), await visits(r)], [[], []]);
  } finally { await t.leave(); }
});

/** Whoever is asked about a message: the run, the save that changes the matter, the gate before each request, and the staff line. */
const gate = async (id: string) => (await db.query(`SELECT app.line_now_open(d.org_id,d.recipient_id) open FROM app.b120_handoff_deliveries d JOIN app.b120_handoff_recipients r ON r.id=d.recipient_id
  JOIN app.b120_handoff_events e ON e.id=r.event_id WHERE $1 IN (e.source_id,e.ticket_id) AND r.persona='tenant'`, [id])).rows.map(r => r.open as boolean);
for (const role of ["co_tenant", "occupant"] as const) test(`whoever reported the repair moves out while the question is held back: every place that asks says no (${role})`, async () => {
  for (const by of ["the run", "the save"] as const) {
    const t = await coTenant(role), r = await reporting(t, () => repair());
    await noPlace(async () => { await propose(r, LATE1); await settled(); });
    assert.deepEqual([await gate(r.ticket), await note.question(r), await visits(r)], [[true], askLine(NOT_SENT, t.name), ["visit_proposed:pending"]]);
    await t.leave();
    assert.deepEqual([await gate(r.ticket), await note.question(r)], [[false], undefined]);
    if (by === "the run") await run(); else await db.query("UPDATE maintenance_tickets SET status=status WHERE id=$1", [r.ticket]);
    assert.deepEqual(await visits(r), ["visit_proposed:suppressed/not_needed"], by);
  }
  assert.deepEqual(line.pushes, []);
});
for (const role of ["co_tenant", "occupant"] as const) test(`whoever pays the last bill after moving out still gets the result (${role})`, async () => {
  const t = await coTenant(role), ended = "status='ended',end_date=current_date-3";
  try {
    const id = await leaseIs(ended, async () => {
      assert.equal((await db.query("SELECT app.b088_lives_there($1,$2,$3) yes", [ORG_ID, lease.id, t.contact])).rows[0].yes, false);
      const held = await noPlace(() => paid(t));
      assert.deepEqual([await gate(held), await note.payment(held)], [[true], payLine(NOT_SENT, t.name)]);
      await nextRun({ source: held });
      const no = await rejected(t);
      assert.deepEqual([await rows({ source: held }), await rows({ source: no })], [["payment_confirmed:sent"], ["payment_rejected:sent"]]);
      return noPlace(() => paid(t));
    });
    // Off the lease altogether: it isn't their matter any more.
    await t.leave();
    assert.deepEqual([await gate(id), await note.payment(id)], [[false], undefined]);
    await run();
    assert.deepEqual(await rows({ source: id }), ["payment_confirmed:suppressed/not_needed"]);
  } finally { await t.leave(); }
});

test("a payer who moved out gets the result; join cancelled and still on the lease: staff read the line; taken off the lease: no message and no line", async () => {
  const moved = await coTenant(), t = await coTenant();
  const off = () => removeCoTenant(admin, { leaseId: lease.id, contactId: t.contact, idempotencyKey: randomUUID() });
  const signed = (how: "imported" | "fully_signed") => db.query("UPDATE leases SET esign_status=$2 WHERE id=$1", [lease.id, how]);
  /** Staff confirm the one report and refuse the other: how each message ended, and the line staff read. */
  const results = async (yes: string, no: string) => {
    assert.equal((await confirm(yes)).status, "confirmed");
    await rejectPayment(admin, no, "Synthetic reason", { quiet: true, bell: true });
    await settled();
    return [await rows({ source: yes }), await rows({ source: no }), await note.payment(yes), await note.payment(no)];
  };
  try {
    const gone = [await payment(moved), await payment(moved)] as const, cancelled = [await payment(t), await payment(t)] as const, removed = [await payment(t), await payment(t)] as const;
    assert.deepEqual(await leaseIs("status='ended',end_date=current_date-3", () => results(...gone)), [["payment_confirmed:sent"], ["payment_rejected:sent"], undefined, undefined]);
    assert.equal(to(moved).length, 2);

    // The app takes nobody off a lease that was signed in the app.
    assert.deepEqual(await off(), { state: "stale" });
    await signed("imported");
    assert.deepEqual(await off(), { state: "joined", name: t.name }, "staff can't take off somebody who reported a payment");
    await cancelTheJoin(t.contact);
    const left = payLine(NOT_SENT, t.name);
    assert.deepEqual(await results(...cancelled), [["payment_confirmed:withheld/line_not_sent"], ["payment_rejected:withheld/line_not_sent"], left, left]);

    assert.deepEqual(await off(), { state: "saved" });
    assert.deepEqual(await results(...removed), [[], [], undefined, undefined]);
    assert.equal(line.pushes.length, 2, "only whoever moved out got messages");
  } finally { await signed("fully_signed"); await moved.leave(); await t.leave(); }
});

// No page would open, or staff put the contact away: no message, and staff read the line ----------------------------------------------
const without = (change: string) => (_who: { contact: string }, work: () => Promise<void>) => leaseIs(change, work);
/** Terminated, and its last day is over by the property's own calendar: on that day itself the tenant still lives there. The database's
 * `current_date` is the day before or the same day, depending on the hour. */
const ENDED_EARLY = "status='terminated',terminated_on=(SELECT (clock_timestamp() AT TIME ZONE p.timezone)::date-1 FROM properties p WHERE p.id=leases.property_id)";
const NO_PAGE = [["the lease was terminated early", without(ENDED_EARLY)], ["the lease was cancelled", without("status='cancelled'")],
  ["staff put the contact away, and the lease still names it", async (who: { contact: string }, work: () => Promise<void>) => {
    await db.query("UPDATE contacts SET archived_at=now() WHERE id=$1", [who.contact]);
    try { await work(); } finally { await db.query("UPDATE contacts SET archived_at=NULL WHERE id=$1", [who.contact]); }
  }]] as const;
for (const [what, during] of NO_PAGE) for (const role of ["primary", "co_tenant", "occupant"] as const) test(`the result of a payment, ${what} (${role}): no message, and staff read the line, in both orders`, async () => {
  const t = role === "primary" ? { contact: lease.contact, user: lease.user, name: await nameOf(), leave: async () => {} } : await coTenant(role);
  try {
    for (const kind of ["confirmed", "rejected"] as const) for (const first of [true, false]) {
      const id = await payment(t), name = `${kind}, ${first ? "before the result" : "while it waits"}`;
      const decide = async () => { if (kind === "confirmed") assert.equal((await confirm(id)).status, "confirmed"); else await rejectPayment(admin, id, "Synthetic reason", { quiet: true, bell: true }); await settled(); };
      if (!first) await noPlace(decide);
      await during(t, async () => {
        if (first) await decide(); else { await earlierReports(id); await nextRun({ source: id }); }
        assert.deepEqual([line.pushes, await rows({ source: id }), await note.payment(id)], [[], [`payment_${kind}:withheld/line_not_sent`], payLine(NOT_SENT, t.name)], name);
      });
      await earlierReports(id);
    }
    // Their own no still counts.
    await linkIs("notification_opt_in=false", t.contact);
    await during(t, async () => {
      const id = await paid(t);
      assert.deepEqual([await rows({ source: id }), await note.payment(id)], [["payment_confirmed:suppressed/turned_off"], undefined], "said no");
    });
    assert.deepEqual(line.pushes, []);
  } finally { await linkIsWell(t.contact); await t.leave(); }
});

test("a payer who never joined: staff read the line about both results", async () => {
  const contact = (await db.query("INSERT INTO contacts(org_id,is_tenant,display_name,locale) VALUES($1,true,'Synthetic','zh-TW') RETURNING id::text", [ORG_ID])).rows[0].id as string;
  await db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'co_tenant')", [ORG_ID, lease.id, contact]);
  try {
    const id = await payment({ contact, user: USERS.admin }), no = await payment({ contact, user: USERS.admin });
    await db.query("UPDATE payments SET source='manager_entry' WHERE id=ANY($1::uuid[])", [[id, no]]);
    assert.equal((await confirm(id)).status, "confirmed");
    await rejectPayment(admin, no, "Synthetic reason", { quiet: true, bell: true });
    await settled();
    assert.deepEqual([line.pushes, await rows({ source: id }), await rows({ source: no })], [[], ["payment_confirmed:withheld/line_not_sent"], ["payment_rejected:withheld/line_not_sent"]]);
    assert.deepEqual([await note.payment(id), await note.payment(no)], Array(2).fill(payLine(NOT_SENT, "Synthetic")));
  } finally { await db.query("DELETE FROM lease_parties WHERE lease_id=$1 AND contact_id=$2", [lease.id, contact]); }
});

test("the second signer paid: the result is theirs alone, the main tenant gets no copy", async () => {
  const t = await coTenant();
  try {
    const both = [await paid(t), await rejected(t)];
    assert.deepEqual(line.pushes.map(p => p.to), Array(2).fill(people.get(t.contact)));
    for (const id of both) assert.equal((await rows({ source: id })).length, 1);
  } finally { await t.leave(); }
});

test("the second signer reported the repair: the question and both agreed times are theirs alone, the main tenant gets no copy", async () => {
  const t = await coTenant();
  try {
    const all = await reporting(t, async () => [await repair(), await repair(), await repair()]);
    await propose(all[0], LATE1); await propose(all[1], SOON); await staffPhone(all[2], LATE1);
    await settled();
    assert.deepEqual([to(t).length, toTenant().length], [3, 0]);
    assert.deepEqual(await Promise.all(all.map(r => visits(r))), [["visit_proposed:sent"], ["visit_agreed_in_slots:sent"], ["visit_agreed:sent"]]);
  } finally { await t.leave(); }
});

// The same home, the next lease. A repair stays on the lease it was reported on, and only a running lease opens it --------------------
test("the lease was renewed: the question comes while both leases run; once the old one has ended, no message and staff read the line", () => renewed([lease.contact], async () => {
  const name = await nameOf(), r = await repair(), waiting = await repair();
  await propose(r, LATE1);
  await settled();
  assert.deepEqual([toTenant().length, await visits(r)], [1, ["visit_proposed:sent"]]);
  await noPlace(async () => { await propose(waiting, LATE1); await settled(); });
  const m = await everyKind(() => db.query("UPDATE leases SET status='ended' WHERE id=$1", [lease.id]));
  await nextRun({ ticket: waiting.ticket });
  assert.equal((await db.query("SELECT app.b088_lives_there($1,$2,$3) yes", [ORG_ID, lease.id, lease.contact])).rows[0].yes, true, "the tenant still lives there");
  assert.deepEqual([await visits(waiting), await visits(m.asked), await visits(m.picked), await visits(m.phoned)],
    [["visit_proposed:withheld/line_not_sent"], ["visit_proposed:withheld/line_not_sent"], ["visit_agreed_in_slots:withheld/line_not_sent"], ["visit_agreed:suppressed/not_needed"]]);
  assert.deepEqual([await note.question(waiting), ...(await m.notes()).slice(0, 3)], [askLine(NOT_SENT, name), askLine(NOT_SENT, name), visitLine(NOT_SENT, name), undefined]);
  assert.deepEqual([toTenant().length, await rows({ source: m.id })], [2, ["payment_confirmed:sent"]], "one question, and the result of the payment on the ended lease");
}));
for (const other of [true, false]) test(`no page opens for a time from a phone call: ${other ? "staff agreed it with somebody else, so they read the line about whoever reported the repair" : "staff agreed it with whoever reported the repair, so nothing"}`, async () => {
  const t = await coTenant(), agreed = await coTenant();
  try {
    await renewed([lease.contact, t.contact, agreed.contact], async () => {
      // Staff wrote the repair down for its reporter, and the main tenant wrote on it too: then the time can be agreed with either of them.
      const r = await reporting(t, () => repair({ entered: true }));
      await db.query("INSERT INTO ticket_comments(org_id,ticket_id,author_user_id,body) VALUES($1,$2,$3,'Synthetic')", [ORG_ID, r.ticket, lease.user]);
      assert.equal(await recordStaffAnswer(admin, { ticketId: r.ticket, requestId: randomUUID(), contactId: agreed.contact, reopenId: null, slots: ["weekday_day"] }), "recorded");
      await staffPhone(r, LATE1);
      await settled();
      // Whoever agreed to the visit has left, so staff agree a new time with somebody who lives there.
      await agreed.leave();
      await db.query("UPDATE leases SET status='ended' WHERE id=$1", [lease.id]);
      line.pushes = [];
      await appointment(recordStaffAgreement(admin, { ticketId: r.ticket, requestId: randomUUID(), start: LATE2, answer: { contactId: other ? lease.contact : t.contact, slots: ["weekday_day"] } }));
      await settled();
      assert.deepEqual([to(t), toTenant()], [[], []]);
      assert.equal((await visits(r)).at(-1), other ? "visit_agreed:withheld/line_not_sent" : "visit_agreed:suppressed/not_needed");
      assert.equal(await note.visit(r), other ? visitLine(NOT_SENT, t.name) : undefined);
    });
  } finally { await agreed.leave(); await t.leave(); }
});

test("the lease is past its end date: a time the vendor picked and a time from a phone call reach the tenant too", () => leaseIs("end_date=current_date-20", async () => {
  const m = await everyKind(async () => {});
  assert.deepEqual([await visits(m.picked), await visits(m.phoned)], [["visit_agreed_in_slots:sent"], ["visit_agreed:sent"]]);
  assert.equal(toTenant().length, 4);
}));

test("the lease is past its end date and the tenant still lives there: the question comes, and the answer counts", () => leaseIs("end_date=current_date-20", async () => {
  const r = await repair(), id = await propose(r, LATE1), session = await person(lease.user, "tenant", null, lease.id);
  await settled();
  assert.equal(toTenant().length, 1);
  assert.equal(await respondTime(session, { ticketId: r.ticket, requestId: randomUUID(), appointmentId: id, response: "accepted", slots: [] }), "recorded");
}));

for (const before of [true, false]) test(`whoever reported the repair has left and others live there: ${before ? "before" : "after"} the vendor asks, no message and no line, and the page names whom to tell`, async () => {
  const reporter = await coTenant(), r = await reporting(reporter, () => repair()), stays = await nameOf();
  const saidByAnother = async () => assert.equal(await recordStaffAnswer(admin, { ticketId: r.ticket, requestId: randomUUID(), contactId: lease.contact, reopenId: null, slots: ["weekday_day"] }), "recorded");
  if (before) { await reporter.leave(); await saidByAnother(); }
  await cutOff(() => propose(r, LATE1));
  if (!before) { await reporter.leave(); }
  await run();
  assert.deepEqual(line.pushes, []);
  assert.deepEqual(await visits(r), before ? [] : ["visit_proposed:suppressed/not_needed"]);
  assert.equal(await note.question(r), undefined);
  // The question ends with the person who was asked. It is open again only once staff have written down when somebody else is home.
  if (!before) {
    assert.notEqual((await loadStaffVisit(admin, r.ticket))?.state, "question");
    await saidByAnother();
    await cutOff(() => propose(r, LATE2));
    await run();
    assert.deepEqual(line.pushes, []);
  }
  assert.equal((await loadStaffVisit(admin, r.ticket))?.state, "question");
  const page = await loadStaffAnswer(admin, r.ticket);
  assert.deepEqual([page?.recordedForOther, page?.recorded?.name], [true, stays]);
});

// Joined, but LINE can't be asked for them: which kind has a line ----------------------------------------------------------------
const notListed = () => setPlatform("line_push", { ...ON, allowed_contact_ids: [randomUUID()] });
const disconnect = () => linkIs("status='unlinked',unlinked_at=now(),notification_opt_in=false");
const connect = () => link(lease.contact, lease.user, "tenant");
/** One message of each kind: the question, the time the vendor picked, the time from a phone call, the payment. */
async function everyKind(cannot: () => Promise<unknown>) {
  const asked = await repair(), picked = await repair(), phoned = await repair();
  await cannot();
  await propose(asked, LATE1);
  await propose(picked, SOON);
  await staffPhone(phoned, LATE1);
  await settled();
  const id = await paid();
  return { asked, picked, phoned, id, notes: async () => [await note.question(asked), await note.visit(picked), await note.visit(phoned), await note.payment(id)] };
}
for (const [name, end, no, yes] of [["not connected", "not_connected", disconnect, connect], ["not on the list", "not_allowed", notListed, () => allowPeople()]] as const)
  test(`joined, but ${name}: a line for the question, the time the vendor picked and the payment, none for a phone call`, async () => {
    try {
      const m = await everyKind(no), name = await nameOf();
      assert.deepEqual(toTenant(), []);
      assert.deepEqual([await visits(m.asked), await visits(m.picked), await visits(m.phoned)],
        [["visit_proposed:withheld/line_not_sent"], ["visit_agreed_in_slots:withheld/line_not_sent"], [`visit_agreed:suppressed/${end}`]]);
      assert.deepEqual(await m.notes(), [askLine(NOT_SENT, name), visitLine(NOT_SENT, name), undefined, payLine(NOT_SENT, name)]);
      // Once the visit has begun nobody needs the lines about it.
      await db.query("ALTER TABLE app.b013_repair_appointments DISABLE TRIGGER USER");
      try { await db.query("UPDATE app.b013_repair_appointments SET proposed_start=clock_timestamp()-interval '1 minute' WHERE ticket_id=ANY($1::uuid[])", [[m.asked.ticket, m.picked.ticket]]); }
      finally { await db.query("ALTER TABLE app.b013_repair_appointments ENABLE TRIGGER USER"); }
      assert.deepEqual((await m.notes()).slice(0, 3), [undefined, undefined, undefined]);
    } finally { await yes(); }
    await run();
    assert.deepEqual(toTenant(), []);
  });

test("never joined: the page has its own sentence, so no line about a visit", async () => {
  const contact = (await db.query("INSERT INTO contacts(org_id,is_tenant,display_name,locale) VALUES($1,true,'Synthetic','zh-TW') RETURNING id::text", [ORG_ID])).rows[0].id as string;
  await db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'co_tenant')", [ORG_ID, lease.id, contact]);
  try {
    // Staff entered the repairs and the hours for them.
    const [asked, picked] = await reporting({ contact, user: admin.userId }, async () => [await repair(), await repair()]);
    await propose(asked, LATE1);
    await propose(picked, SOON);
    await settled();
    assert.deepEqual(line.pushes, []);
    assert.deepEqual([await note.question(asked), await note.visit(picked)], [undefined, undefined]);
  } finally { await db.query("DELETE FROM lease_parties WHERE lease_id=$1 AND contact_id=$2", [lease.id, contact]); }
});

for (const [name, no, yes] of [
  ["the company doesn't use LINE", async () => { await orgFlags({ line_push: false }); await disconnect(); }, async () => { await orgFlags({ line_push: true }); await connect(); }],
  ["the tenant said no", () => linkIs("notification_opt_in=false"), () => linkIsWell()],
] as [string, () => Promise<unknown>, () => Promise<unknown>][]) test(`no line at all: ${name}`, async () => {
  try {
    const m = await everyKind(no);
    assert.deepEqual(line.pushes.filter(p => p.to === people.get(lease.contact)), []);
    assert.deepEqual(await m.notes(), [undefined, undefined, undefined, undefined]);
  } finally { await yes(); }
});

// The switches count as they were at the save ------------------------------------------------------------------------------------
/** Saved while everything is on, but the look at the save raises an error. So the next run is the first to look. */
const notLooked = <T>(save: () => Promise<T>) => failing("app.line_now_end(uuid)", save);
test("saved while LINE is on, not looked at, then the company turns LINE off: staff read the line about the payment", async () => {
  // The refused report has a month of its own. Among bills of one month its row goes by a random number, and on the confirmed payment's
  // bill it would end that payment's line.
  const id = await notLooked(() => paid()), no = await notLooked(() => rejected({ periods: ["2020-01-01"] })), r = await repair();
  await notLooked(async () => { await propose(r, LATE1); await settled(); });
  await orgFlags({ line_push: false });
  try {
    await run();
    assert.deepEqual([await rows({ source: id }), await rows({ source: no }), await visits(r)],
      [["payment_confirmed:withheld/line_not_sent"], ["payment_rejected:withheld/line_not_sent"], ["visit_proposed:suppressed/turned_off"]]);
    assert.deepEqual([await note.payment(id), await note.payment(no)], Array(2).fill(payLine(NOT_SENT, await nameOf())));
  } finally { await orgFlags({ line_push: true }); }
  await nextRun({ source: id });
  assert.deepEqual(line.pushes, []);
});
for (const back of [true, false]) test(`saved while LINE is on, not looked at, then our switch goes off: held back with the line, ${back ? "and sent when it is on again in time" : "and ended with the line when its time is over"}`, async () => {
  const id = await notLooked(() => paid());
  await setPlatform("line_rent_push", { ...ON, enabled: false });
  try {
    await run();
    assert.deepEqual(await rows({ source: id }), ["payment_confirmed:pending"]);
    assert.equal(await note.payment(id), payLine(NOT_SENT, await nameOf()));
    if (!back) {
      await db.query("UPDATE app.b120_handoff_deliveries SET close_at=clock_timestamp()-interval '1 second' WHERE status='pending'");
      await run();
      assert.deepEqual(await rows({ source: id }), ["payment_confirmed:withheld/line_not_sent"]);
      assert.equal(await note.payment(id), payLine(NOT_SENT, await nameOf()));
    }
  } finally { await setPlatform("line_rent_push", ON); }
  await nextRun({ source: id });
  assert.equal(line.pushes.length, back ? 1 : 0);
});
for (const [name, no, yes] of [["the company's", () => orgFlags({ line_push: false }), () => orgFlags({ line_push: true })],
  ["ours", () => setPlatform("line_rent_push", { ...ON, enabled: false }), () => setPlatform("line_rent_push", ON)]] as [string, () => Promise<unknown>, () => Promise<unknown>][])
  test(`saved while a switch is off (${name}), not looked at, then on: it stays as at the save`, async () => {
    await no();
    let id = "";
    try { id = await notLooked(() => paid()); } finally { await yes(); }
    await run();
    assert.deepEqual(await rows({ source: id }), ["payment_confirmed:suppressed/line_off"]);
    assert.deepEqual(line.pushes, []);
    assert.equal(await note.payment(id), undefined);
  });

for (const [what, during] of NO_PAGE.slice(0, 2)) for (const role of ["primary", "co_tenant", "occupant"] as const) test(`a visit, ${what} (${role}): no message and no line, in both orders`, async () => {
  const t = role === "primary" ? { contact: lease.contact, user: lease.user, leave: async () => {} } : await coTenant(role);
  try {
    const [asked, picked, phoned, late] = await reporting(t, async () => [await repair(), await repair(), await repair(), await repair()]);
    await noPlace(async () => { await propose(asked, LATE1); await propose(picked, SOON); await staffPhone(phoned, LATE1); await settled(); });
    assert.deepEqual([await visits(asked), await visits(picked), await visits(phoned)], [["visit_proposed:pending"], ["visit_agreed_in_slots:pending"], ["visit_agreed:pending"]]);
    await during(t, async () => {
      for (const r of [asked, picked, phoned]) await nextRun({ ticket: r.ticket });
      assert.deepEqual([await visits(asked), await visits(picked), await visits(phoned)], [["visit_proposed:suppressed/not_needed"], ["visit_agreed_in_slots:suppressed/not_needed"], ["visit_agreed:suppressed/not_needed"]]);
      // Asked only now: nobody lives there who could answer, so there is no message at all.
      await proposeVendorVisit(late.token, { requestId: randomUUID(), start: LATE1, reason: null });
      await settled();
      assert.deepEqual(await visits(late), []);
      assert.deepEqual([await note.question(asked), await note.visit(picked), await note.visit(phoned), await note.question(late)], Array(4).fill(undefined));
    });
    assert.deepEqual([to(t), toTenant()], [[], []]);
  } finally { await t.leave(); }
});

// The handover record: the main tenant and the second signer are named on it, whatever became of the lease. LINE isn't asked about it --
/** Each person's message about this version. */
const recordFor = async (version: string) => Object.fromEntries((await db.query(`SELECT r.contact_id::text c,d.status||'/'||d.reason AS state FROM app.b120_handoff_recipients r JOIN app.b120_handoff_events e ON e.id=r.event_id
  JOIN app.b120_handoff_deliveries d ON d.recipient_id=r.id WHERE e.source_id=$1`, [version])).rows.map(r => [r.c, r.state]));
const AFTER = [["the lease is running", async (work: () => Promise<void>) => work()], ["the lease has ended and they moved out", (work: () => Promise<void>) => leaseIs("status='ended',end_date=current_date-3", work)],
  ["the lease was terminated early", (work: () => Promise<void>) => leaseIs(ENDED_EARLY, work)], ["the lease was cancelled", (work: () => Promise<void>) => leaseIs("status='cancelled'", work)]] as const;
for (const [what, during] of AFTER) test(`a handover record, ${what}: a line for the main tenant and one for the second signer, nothing for an occupant and a guarantor`, async () => {
  const second = await coTenant(), lives = await coTenant("occupant"), vouches = await coTenant("guarantor"), main = await nameOf();
  try {
    const earlier = await handover(), both = [recordLine(main), recordLine(second.name)].sort();
    assert.deepEqual((await note.handover(earlier)).sort(), both);
    await during(async () => {
      assert.deepEqual((await note.handover(earlier)).sort(), both, "the one from before");
      const version = await handover();
      await settled();
      assert.deepEqual(await recordFor(version), { [lease.contact]: "withheld/line_not_sent", [second.contact]: "withheld/line_not_sent" });
      assert.deepEqual((await note.handover(version)).sort(), both);
    });
    assert.deepEqual(line.pushes, []);
  } finally { await second.leave(); await lives.leave(); await vouches.leave(); }
});
test("a handover record of a renewed lease: the same two lines, while both leases run and once the old one has ended", async () => {
  const second = await coTenant(), main = await nameOf();
  try {
    await renewed([lease.contact, second.contact], async () => {
      for (const ended of [false, true]) {
        if (ended) await db.query("UPDATE leases SET status='ended' WHERE id=$1", [lease.id]);
        const version = await handover();
        await settled();
        assert.deepEqual(await recordFor(version), { [lease.contact]: "withheld/line_not_sent", [second.contact]: "withheld/line_not_sent" });
        assert.deepEqual((await note.handover(version)).sort(), [recordLine(main), recordLine(second.name)].sort());
      }
    });
    assert.deepEqual(line.pushes, []);
  } finally { await second.leave(); }
});
for (const [what, off, then] of [["the second signer's join was cancelled", (t: Payer) => cancelTheJoin(t.contact), "suppressed/not_connected"], ["the second signer was taken off the lease", (t: Payer) => t.leave(), undefined]] as const)
  test(`a handover record, ${what}: nothing for them, before and after, and the main tenant's line stays`, async () => {
    const second = await coTenant(), main = await nameOf();
    try {
      const earlier = await handover();
      await off(second);
      assert.deepEqual(await note.handover(earlier), [recordLine(main)], "the one from before");
      const version = await handover();
      await settled();
      assert.deepEqual(await recordFor(version), { [lease.contact]: "withheld/line_not_sent", ...(then ? { [second.contact]: then } : {}) });
      assert.deepEqual(await note.handover(version), [recordLine(main)]);
      assert.deepEqual(line.pushes, []);
    } finally { await second.leave(); }
  });
