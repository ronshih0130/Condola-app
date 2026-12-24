import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { decideBankMatch, importBankFile } from "./bank-matching";
import { svc } from "./db";
import { recordPayment, rejectPayment, reversePayment } from "./domain";
import { asApiRole } from "./esign/line-source-guard.test";
import { ORG_ID, ORG2_ID, USERS } from "./ids";
import { bindFirstReleaseLinePolicy, SHARED_FIRST_RELEASE_LINE_EVENTS } from "./line/first-release-events";
import { runLineNow } from "./line/line-now";
import { P01_HANDOFF_KINDS, runHandoffPushes as olderHandoffPushes } from "./line/test-older-handoff-pushes";
import { createLiveLineTransport } from "./line/live-transport";
import { createLineRecipientResolver } from "./line/recipient";
import { resolveLineAccessToken } from "./line/secrets";
import { createCaptureAdapter, runDeliveryAttempts } from "./notification-delivery";
import { recordingQuestion } from "./recording-question";
import { rejectedReportHistory } from "./b169-history";
import { recordSamePayment } from "./same-payment";
import { decideEstimate, submitEstimate } from "./repair-approval";
import { admin, age, allowPeople, answerAgain, askLine, at, bill, cancelTheJoin, cancelVisit, confirm, coTenant, confirmed, cutOff, daily, day, db, emails, failing, finishAndReopen, FLAGS, it,
  LATE1, LATE2, lease, line, lineNowWorld, link, neverConnected, linkIs, linkIsWell, lost, nameOf, newUser, nextRun, noPlace, note, nothingOwed, NOT_SENT, ON, earlierReports, onItsWay, orgFlags, OUR_SWITCHES, paid, paidThenCutOff, payLine,
  payment, people, person, place, propose, rejected, reopenAndAnswer, repair, reporting, respond, row, rows, run, sentence, setPlatform, settled, shown, staffPhone, tenant, tooMany, toTenant, toVendor, UNSURE, visitLine,
  withEmail, withEnv, type Repair } from "./test-line-now";
import { revokeVendorJob } from "./vendor-repair";

// PLT-55 / G4, parts F to M of the case table: switches, the matter is gone, twice or two at once, when the staff line ends,
// different versions, the lines, the other kinds, what is stored. The name of each test is the name in the table.
/** Moves the visit itself, for example so that it has begun. The tests' clock again; the record can't be changed. */
async function visitStarts(id: string, inside: string) {
  await db.query("ALTER TABLE app.b013_repair_appointments DISABLE TRIGGER USER");
  try { await db.query("UPDATE app.b013_repair_appointments SET proposed_start=clock_timestamp()+$2::interval WHERE id=$1", [id, inside]); }
  finally { await db.query("ALTER TABLE app.b013_repair_appointments ENABLE TRIGGER USER"); }
}

lineNowWorld();
const PAY_NOT_SENT = async () => payLine(NOT_SENT, await nameOf()), PAY_UNSURE = async () => payLine(UNSURE, await nameOf());
const VISIT_NOT_SENT = async () => visitLine(NOT_SENT, await nameOf());
const one = async (id: string, expected: string) => assert.deepEqual(await rows({ source: id }), [`payment_confirmed:${expected}`], JSON.stringify(line.logs));
/** The tenant's messages about one repair, oldest first. */
const visits = (r: Repair) => rows({ ticket: r.ticket }, "tenant");
const phone = async (r: Repair, start: string) => { const id = await staffPhone(r, start); await settled(); return id; };
/** Which times the tenant read, in this order. */
const times = async (...starts: string[]) => assert.deepEqual(toTenant().map(sentence), await Promise.all(starts.map(confirmed)));

// Rule 2: nobody gets an Email ----------------------------------------------------------------------------------------------------

/** What becomes of the Email that a confirmed payment files by itself, for this payer who has an address. */
async function paymentEmail(id: string) {
  const email = createCaptureAdapter("email");
  for (let i = 0; i < 2; i++) await runDeliveryAttempts(ORG_ID, email, 100, { env: process.env });
  const filed = (await db.query(`SELECT a.id::text,a.status,a.failure_code FROM app.b028_delivery_attempts a
    JOIN app.b028_notification_events e ON e.org_id=a.org_id AND e.id=a.source_id
    WHERE a.source_kind='b028_event' AND a.channel='email' AND e.kind='payment_confirmed' AND e.source_row_id=$1`, [id])).rows;
  assert.equal(filed.length, 1, "the Email is filed with the payment");
  return [filed[0].status, filed[0].failure_code, email.captures.filter(c => c.attemptId === filed[0].id).length];
}
const DENIED = ["failed", "b120_policy_denied", 0];
const lastMonths = () => [-1, 0].map(n => { const d = new Date(`${day(0).slice(0, 7)}-01T00:00:00Z`); d.setUTCMonth(d.getUTCMonth() + n); return d.toISOString().slice(0, 10); });
const NO_EMAIL: [string, string, () => Promise<string>][] = [
  ["LINE accepted it", "sent", () => paid()],
  ["LINE refused it", "withheld/line_refused", () => { line.answer = () => 400; return paid(); }],
  ["several months", "sent", () => paid({ periods: lastMonths() })],
  ["it waits for the next run", "pending", () => paidThenCutOff()],
  ["not connected", "withheld/line_not_sent", async () => { await linkIs("status='unlinked',unlinked_at=now(),notification_opt_in=false"); return paid(); }],
  ["they said no", "suppressed/turned_off", async () => { await linkIs("notification_opt_in=false"); return paid(); }],
];
for (const [name, end, save] of NO_EMAIL) test(`rule 2, no Email: ${name}`, () => withEmail(lease.contact, async () => {
  try {
    const id = await save();
    await one(id, end);
    assert.deepEqual(await paymentEmail(id), DENIED);
  } finally { await link(lease.contact, lease.user, "tenant"); }
}));
for (const months of ["one month", "several months", "no bill left"]) for (const result of ["confirmed", "not accepted"]) for (const connected of [true, false]) {
  if (months === "no bill left" && result === "confirmed") continue;
  test(`every result has its message or its line: ${months}, ${result}, ${connected ? "connected" : "not connected"}`, () => withEmail(lease.contact, async () => {
    await nothingOwed();
    const filed = await emails(), periods = months === "one month" ? undefined : lastMonths();
    if (!connected) await linkIs("status='unlinked',unlinked_at=now(),notification_opt_in=false");
    line.pushes = [];
    try {
      const over = months === "no bill left" ? { report: true as const } : { periods };
      const id = result === "confirmed" ? await paid(over) : await rejected(over), kind = result === "confirmed" ? "payment_confirmed" : "payment_rejected";
      const month = `你 ${Number(day(0).slice(5, 7))} 月的`;
      const text = result === "confirmed" ? months === "one month" ? `${it.company}已確認${month}繳款 NT$10。` : `${it.company}已確認你的繳款 NT$20。`
        : `${it.company}未能確認${months === "one month" ? month : "你的"}繳款回報，請查看原因。`;
      assert.deepEqual(await rows({ source: id }), [`${kind}:${connected ? "sent" : "withheld/line_not_sent"}`], JSON.stringify(line.logs));
      assert.deepEqual(line.pushes.map(sentence), connected ? [text] : []);
      assert.equal(await note.payment(id), connected ? undefined : await PAY_NOT_SENT());
      // The older Email is filed with a confirmed payment only, and never goes out.
      if (result === "confirmed") assert.deepEqual(await paymentEmail(id), DENIED);
      else assert.equal((await db.query(`SELECT 1 FROM app.b028_delivery_attempts a JOIN app.b028_notification_events e ON e.org_id=a.org_id AND e.id=a.source_id
        WHERE a.source_kind='b028_event' AND e.source_row_id=$1`, [id])).rowCount, 0);
      assert.equal(await emails(), filed);
    } finally { await link(lease.contact, lease.user, "tenant"); await nothingOwed(); }
  }));
}
// The one exception, on purpose: staff close a report as the same payment that they had already recorded (MGT-226). Nothing was
// refused and the tenant has nothing to do, so there is no message, no Email and no line for staff. That stays so when the recorded
// payment is taken back later.
for (const connected of [true, false]) test(`every result has its message or its line, except a report closed as the same payment: ${connected ? "connected" : "not connected"}`, () => withEmail(lease.contact, async () => {
  await nothingOwed();
  if (!connected) await linkIs("status='unlinked',unlinked_at=now(),notification_opt_in=false");
  let hand = "";
  // A payment that is taken back has its own older Email, as before. It isn't about this report.
  const attempts = async () => (await db.query(`SELECT count(*)::int n FROM app.b028_delivery_attempts a LEFT JOIN app.b028_notification_events e
    ON e.org_id=a.org_id AND e.id=a.source_id WHERE e.source_row_id IS DISTINCT FROM $1::uuid`, [hand])).rows[0].n as number;
  try {
    const report = await payment(), month = day(0).slice(0, 7);
    // Other money on this lease may be the same payment. The page asks, and staff say that it is another one.
    const typed = { leaseId: lease.id, amountMajor: 10, paidOn: day(0) }, asked = await recordingQuestion(admin, typed, "zh-TW");
    hand = (await recordPayment(admin, { ...typed, last5: "12345", reference: "", requestId: randomUUID(), reportsShown: [report], recordedShown: asked?.shown })).paymentId;
    await settled(); await run();
    const filed = await attempts();
    line.pushes = [];
    const nothing = async () => {
      await settled(); await run();
      assert.deepEqual(await rows({ source: report }), []);
      assert.deepEqual([line.pushes, await attempts(), await note.payment(report)], [[], filed, undefined]);
      assert.equal((await db.query("SELECT 1 FROM app.b120_handoff_events WHERE source_id=$1", [report])).rowCount, 0);
    };
    assert.deepEqual(await recordSamePayment(admin, { paymentId: report, recordedShown: await shown(report) }), { ok: true });
    await nothing();
    const history = await rejectedReportHistory(admin, lease.id, month);
    assert.ok(history.state === "ready");
    const closed = history.lines.find(entry => entry.id === report);
    assert.ok(closed?.same, "staff see that it was closed as the same payment");
    assert.equal(closed.lineNote, undefined);
    await reversePayment(admin, hand, "Synthetic");
    await nothing();
    assert.equal((await db.query("SELECT status::text s FROM payments WHERE id=$1", [report])).rows[0].s, "rejected");
  } finally { await link(lease.contact, lease.user, "tenant"); await nothingOwed(); }
}));
for (const [name, no, yes] of [
  ["the notices", () => orgFlags({ handoff_notifications_v3: false }), () => orgFlags({ handoff_notifications_v3: true })],
  ["the LINE messages", () => orgFlags({ line_rent_push: false }), () => orgFlags({ line_rent_push: true })],
] as [string, () => Promise<unknown>, () => Promise<unknown>][]) test(`rule 2: a company that turns off ${name} has the older Email for new results only`, () => withEmail(lease.contact, async () => {
  const older = await paid();
  const waiting = await paidThenCutOff();
  line.pushes = [];
  await no();
  let id = "";
  try {
    id = await paid();
    assert.deepEqual(await rows({ source: id }), name === "the notices" ? [] : ["payment_confirmed:suppressed/line_off"]);
    assert.equal(await note.payment(id), undefined);
    assert.deepEqual(await paymentEmail(id), ["captured", null, 1]);
    for (const old of [older, waiting]) assert.deepEqual(await paymentEmail(old), DENIED);
  } finally { await yes(); }
  await nextRun({ source: id });
  assert.deepEqual(line.pushes.filter(p => !p.text.includes(waiting)), [], "on again: the new result has had its Email");
  assert.deepEqual(await paymentEmail(id), ["captured", null, 0]);
}));

// F. Switches -------------------------------------------------------------------------------------------------------------------

const off = (key: string) => setPlatform(key, { enabled: false, allowed_org_ids: [ORG_ID] });
const COMPANY: [string, () => Promise<unknown>, () => Promise<unknown>] =
  ["the company's switch", () => orgFlags({ line_rent_push: false }), () => orgFlags({ line_rent_push: true })];
const PERSON: typeof COMPANY = ["the person's own setting", () => linkIs("notification_opt_in=false"), linkIsWell];
const PLATFORM: [string, () => Promise<unknown>, () => Promise<unknown>][] = [
  ["the platform's switch", () => off("line_rent_push"), () => setPlatform("line_rent_push", ON)],
  ["the platform's main switch", () => off("line_push"), () => allowPeople()],
];
for (const [name, no, yes] of [COMPANY, PERSON, ...PLATFORM]) test(`F1 saved while off: ${name}`, async () => {
  const end = name === PERSON[0] ? "suppressed/turned_off" : "suppressed/line_off", r = await repair();
  await no();
  let id = "";
  try { id = await paid(); await one(id, end); assert.equal(await note.payment(id), undefined); } finally { await yes(); }
  await nextRun({ source: id });
  await daily();
  assert.deepEqual(line.pushes, []);
  await one(id, end);
  assert.equal(await note.payment(id), undefined);
  // A visit, which never had an older Email.
  await off("line_repair_push");
  try { await propose(r, LATE1); await settled(); } finally { await setPlatform("line_repair_push", ON); }
  assert.deepEqual(await visits(r), ["visit_proposed:suppressed/turned_off"]);
});
for (const key of OUR_SWITCHES) test(`F1 saved while off: the Worker's ${key}`, async () => {
  const id = await withEnv({ [key]: undefined }, () => paid());
  await one(id, "suppressed/line_off");
  await nextRun({ source: id });
  assert.deepEqual(line.pushes, []);
  assert.equal(await note.payment(id), undefined);
});

test(`F2 theirs off: ${PERSON[0]}`, async () => {
  const id = await paidThenCutOff();
  await PERSON[1]();
  try { await run(); await one(id, "suppressed/turned_off"); } finally { await PERSON[2](); }
  await nextRun({ source: id });
  assert.deepEqual(line.pushes, []);
  assert.equal(await note.payment(id), undefined);
});
test(`F2 theirs off: ${COMPANY[0]}`, async () => {
  // Saved while the messages were on: no Email comes for this result any more, so staff read their line.
  const id = await paidThenCutOff();
  await COMPANY[1]();
  try { await run(); await one(id, "withheld/line_not_sent"); assert.equal(await note.payment(id), await PAY_NOT_SENT()); } finally { await COMPANY[2](); }
  await nextRun({ source: id });
  assert.deepEqual(line.pushes, []);
  assert.equal(await note.payment(id), await PAY_NOT_SENT());
});

test("F3 off at the last moment", async () => {
  // The Worker's switch goes off after the place was taken: while the token for LINE is looked up.
  const id = await paidThenCutOff(), tokens = process.env.LINE_MESSAGING_TOKENS, env = { ...process.env } as NodeJS.ProcessEnv;
  const before = (await row({ source: id })).claim_id;
  Object.defineProperty(env, "LINE_MESSAGING_TOKENS", { configurable: true, enumerable: true, get() { env.LINE_LIVE_TRANSPORT = "false"; return tokens; } });
  await runLineNow({ env });
  assert.deepEqual(line.pushes, []);
  assert.equal((await place(before)).status, "released", "its place was taken, and given back");
  await one(id, "pending");
  assert.equal(await note.payment(id), await PAY_NOT_SENT(), "from now on as F5");
  await nextRun({ source: id });
  await one(id, "sent");
  // Another switch goes off while the request is on its way: LINE's yes counts.
  const late = await paidThenCutOff(), answer = onItsWay(200), running = run();
  await answer.asked;
  await off("line_push");
  try { answer.release(); await running; await one(late, "sent"); } finally { await allowPeople(); }
});

test("F4 the person says no after a line", async () => {
  for (const shown of ["unclear", "held back"]) {
    line.pushes = [];
    line.answer = () => 500;
    const id = shown === "unclear" ? await paid() : await noPlace(() => paid());
    assert.equal(await note.payment(id), shown === "unclear" ? await PAY_UNSURE() : await PAY_NOT_SENT());
    const asked = line.pushes.length;
    line.answer = () => 200;
    await linkIs("notification_opt_in=false");
    try {
      assert.equal(await note.payment(id), undefined, "the line goes at once");
      await run();
      await one(id, "suppressed/turned_off");
    } finally { await linkIsWell(); }
    await nextRun({ source: id });
    assert.equal(line.pushes.length, asked, "no repeat");
    assert.equal(await note.payment(id), undefined);
  }
});

for (const [name, end, text] of [["after an unclear answer", "withheld/line_unknown", PAY_UNSURE], ["while held back", "withheld/line_not_sent", PAY_NOT_SENT]] as const)
  test(`F4b the company's switch ${name}`, async () => {
    line.answer = () => 500;
    const id = end === "withheld/line_unknown" ? await paid() : await noPlace(() => paid());
    line.pushes = [];
    line.answer = () => 200;
    await orgFlags({ line_rent_push: false });
    try {
      await run();
      await one(id, end);
      assert.equal(await note.payment(id), await text(), "the line stays");
      assert.deepEqual(line.pushes, []);
    } finally { await orgFlags({ line_rent_push: true }); }
  });
test("F4b on again sends nothing", async () => {
  line.answer = () => 500;
  const asked = await paid(), held = await noPlace(() => paid());
  line.pushes = [];
  line.answer = () => 200;
  // Off and on again between two runs.
  await orgFlags({ line_rent_push: false });
  await orgFlags({ line_rent_push: true });
  for (const id of [asked, held]) await nextRun({ source: id });
  await daily();
  assert.deepEqual(line.pushes, []);
  await one(asked, "withheld/line_unknown");
  await one(held, "withheld/line_not_sent");
  assert.equal(await note.payment(asked), await PAY_UNSURE());
  assert.equal(await note.payment(held), await PAY_NOT_SENT());
});

/** Emergency stop: one of our switches is off while `work` runs. */
const STOPS: [string, <T>(work: () => Promise<T>) => Promise<T>][] = [
  ...OUR_SWITCHES.map((key): [string, <T>(work: () => Promise<T>) => Promise<T>] => [`the Worker's ${key}`, work => withEnv({ [key]: undefined }, work)]),
  ...PLATFORM.map(([name, no, yes]): [string, <T>(work: () => Promise<T>) => Promise<T>] => [name, async work => { await no(); try { return await work(); } finally { await yes(); } }]),
];
for (const [name, stopped] of STOPS) {
  test(`F5 stop shows the line: ${name}`, async () => {
    const id = await paidThenCutOff();
    assert.equal(await note.payment(id), undefined);
    await stopped(async () => {
      await run();
      await one(id, "pending");
      assert.equal(await note.payment(id), await PAY_NOT_SENT());
      assert.deepEqual(line.pushes, []);
    });
  });
  test(`F6 stop is over in time: ${name}`, async () => {
    const id = await paidThenCutOff();
    await stopped(async () => { await run(); await age({ source: id }, "3 hours"); await run(); });
    assert.deepEqual(line.pushes, []);
    await nextRun({ source: id });
    await one(id, "sent");
    assert.equal(await note.payment(id), undefined);
  });
  test(`F7 stop lasts: ${name}`, async () => {
    const never = await paidThenCutOff();
    line.answer = () => 500;
    const asked = await paid();
    line.answer = () => 200;
    line.pushes = [];
    await stopped(async () => {
      for (const id of [never, asked]) await age({ source: id }, "2 days");
      await run();
      await one(never, "withheld/line_not_sent");
      await one(asked, "withheld/line_unknown");
    });
    await run();
    assert.deepEqual(line.pushes, []);
    assert.equal(await note.payment(never), await PAY_NOT_SENT());
    assert.equal(await note.payment(asked), await PAY_UNSURE());
  });
}

test("F8 the switch isn't said", async () => {
  // Confirmed while the notices are off, so the message isn't made yet. Then it is made by a transaction of its own.
  const make = async (say: string) => {
    await orgFlags({ handoff_notifications_v3: false, notification_center_v2: false });
    let id = "";
    try { id = await cutOff(() => paid()); assert.deepEqual(await rows({ source: id }), []); }
    finally { await orgFlags({ handoff_notifications_v3: true, notification_center_v2: true }); }
    await db.query("BEGIN");
    await db.query("SELECT set_config('app.line_switch',$1,true)", [say]);
    await db.query("SELECT app.b120_emit($1,'payments',$2,true)", [ORG_ID, id]);
    await db.query("COMMIT");
    return id;
  };
  const silent = await make(""), said = await make("on");
  await one(silent, "suppressed/line_off");
  assert.equal(await note.payment(silent), undefined);
  await run();
  await one(said, "sent");
  assert.equal(line.pushes.length, 1);
});
test("F8 a payment confirmed by bank matching", async () => {
  await orgFlags({ bank_matching: true });
  await setPlatform("bank_matching", ON);
  const id = await payment(), account = (await db.query("SELECT id FROM bank_accounts WHERE org_id=$1 AND archived_at IS NULL AND (property_id IS NULL OR property_id=$2) AND currency='TWD' ORDER BY id LIMIT 1",
    [ORG_ID, lease.property])).rows[0].id;
  const file = await importBankFile(admin, account, Buffer.from(`date,description,amount\n${day(0)},Synthetic ${randomUUID()},10.00\n`), "utf-8");
  const bank = (await db.query("SELECT id FROM bank_transactions WHERE import_id=$1", [file!.importId])).rows[0].id;
  await decideBankMatch(admin, { bankId: bank, paymentId: id, decision: "match", reason: "other", recordedShown: await shown(id) });
  await settled();
  await one(id, "sent");
  assert.deepEqual(line.pushes.map(p => p.to), [people.get(lease.contact)]);
  // The same payment is one notice in the app.
  assert.equal((await db.query(`SELECT count(*)::int n FROM app.b028_center_recipients r JOIN app.b028_center_events e ON e.id=r.event_id
    LEFT JOIN app.b010_source_events b ON b.id=e.b010_event_id LEFT JOIN app.b017_occurrences o ON o.id=e.neutral_source_id
    WHERE r.contact_id=$1 AND coalesce(b.payment_id,o.payment_id)=$2 AND e.kind='payment_confirmed'`, [lease.contact, id])).rows[0].n, 1);
});

// G. The matter is gone, or the visit is over ---------------------------------------------------------------------------------------

type Gone = [string, (r: Repair) => Promise<string>, (r: Repair, id: string) => Promise<unknown>, "visit" | "question"];
const GONE: Gone[] = [
  ["the question is answered", r => propose(r, LATE1), (r, id) => respond(r, id, "accepted"), "question"],
  ["the vendor asks about another time", r => propose(r, LATE1), r => propose(r, LATE2), "question"],
  ["the visit is changed", r => staffPhone(r, LATE1), r => staffPhone(r, LATE2), "visit"],
  ["the tenant wants another time", r => staffPhone(r, LATE1), (r, id) => respond(r, id, "change_requested"), "visit"],
  ["the visit is cancelled", r => staffPhone(r, LATE1), cancelVisit, "visit"],
  ["the repair is closed", r => staffPhone(r, LATE1), r => db.query("UPDATE maintenance_tickets SET status='cancelled' WHERE id=$1", [r.ticket]), "visit"],
  ["the repair is reopened", r => staffPhone(r, LATE1), finishAndReopen, "visit"],
  ["the job is gone", r => staffPhone(r, LATE1), r => revokeVendorJob(admin, r.ticket, r.job), "visit"],
];
for (const [name, first, then, about] of GONE) for (const unclear of [false, true])
  test(`${unclear ? "G2 not needed after an unclear answer" : "G1 not needed any more"}: ${name}`, async () => {
    const r = await repair();
    line.answer = () => 500;
    const id = unclear ? await first(r) : await noPlace(async () => { const made = await first(r); await settled(); return made; });
    await settled();
    assert.ok(await note[about](r), "a line was shown");
    const asked = toTenant().length, key = toTenant()[0]?.key;
    line.answer = () => 200;
    await cutOff(() => then(r, id));
    assert.equal((await visits(r))[0].split(":")[1], "suppressed/not_needed", "with the save");
    if (about === "question" || !/changed$/.test(name)) assert.equal(await note[about](r), undefined, "the line goes");
    await db.query("UPDATE app.b120_handoff_deliveries d SET next_try_at=NULL WHERE d.status='pending'");
    await run();
    assert.equal(toTenant().filter(p => p.key === key && unclear).length, asked, "not repeated");
  });
test("G1 not needed any more: the payment is corrected", async () => {
  const id = await noPlace(() => paid());
  assert.equal(await note.payment(id), await PAY_NOT_SENT());
  await reversePayment(admin, id, "Synthetic reason");
  await one(id, "suppressed/not_needed");
  assert.equal(await note.payment(id), undefined);
  await nextRun({ source: id });
  assert.deepEqual(line.pushes, []);
});
test("G1 not needed any more: the save can't write it, so the next run does", async () => {
  const r = await repair();
  await cutOff(() => staffPhone(r, LATE1));
  await failing("app.line_now_gone(uuid)", () => cancelVisit(r));
  assert.deepEqual(await visits(r), ["visit_agreed:pending"]);
  await run();
  assert.deepEqual(await visits(r), ["visit_agreed:suppressed/not_needed"]);
  assert.deepEqual(toTenant(), []);
});
test("G1 the same time under a new number", async () => {
  const r = await repair();
  await cutOff(() => staffPhone(r, LATE1));
  await cutOff(() => staffPhone(r, LATE1));
  assert.deepEqual(await visits(r), ["visit_agreed:pending", "visit_agreed:suppressed/already_open"], "the first one is still needed");
  await run();
  assert.equal((await visits(r))[0], "visit_agreed:sent");
  await times(LATE1);
});
test("G2 not needed after an unclear answer: while a request is on its way", async () => {
  for (const [status, end] of [[500, "visit_agreed:suppressed/not_needed"], [200, "visit_agreed:sent"]] as const) {
    const r = await repair(), answer = onItsWay(status, people.get(lease.contact));
    await cutOff(() => staffPhone(r, LATE1));
    const running = run();
    await answer.asked;
    await cancelVisit(r);
    assert.deepEqual(await visits(r), ["visit_agreed:suppressed/not_needed"], "the save doesn't wait for LINE");
    answer.release();
    await running;
    assert.deepEqual(await visits(r), [end], "LINE's yes always wins");
    assert.equal(await note.visit(r), undefined);
  }
});

test("G3 visit over, never asked", async () => {
  const r = await repair(), id = await cutOff(() => staffPhone(r, LATE1));
  await age({ ticket: r.ticket }, "9 days");
  await visitStarts(id, "-1 hour");
  await run();
  assert.deepEqual(await visits(r), ["visit_agreed:withheld/line_not_sent"]);
  assert.equal(await note.visit(r), undefined);
  assert.deepEqual(line.pushes, []);
});

test("G4 no longer the person", async () => {
  for (const leave of [
    (t: Awaited<ReturnType<typeof coTenant>>) => t.leave(),
    // The contact is on somebody else's account now, and staff recorded the payment. A reported one is the next test, a contact without any account is G5.
    (t: Awaited<ReturnType<typeof coTenant>>) => onAccount(t.contact, ""),
  ]) {
    const t = await coTenant(), report = await payment(t);
    if (String(leave).includes("onAccount")) await db.query("UPDATE payments SET source='manager_entry' WHERE id=$1", [report]);
    const id = await noPlace(async () => { assert.equal((await confirm(report)).status, "confirmed"); await settled(); return report; });
    assert.equal(await note.payment(id), payLine(NOT_SENT, t.name));
    await leave(t);
    assert.equal(await note.payment(id), undefined);
    await nextRun({ source: id });
    await one(id, "suppressed/not_needed");
    assert.deepEqual(line.pushes, []);
    await t.leave();
  }
});

/** This contact is on another account from now on (nothing: a new one), connected to LINE. */
async function onAccount(contact: string, user: string) {
  const account = user || await newUser();
  await db.query("UPDATE contacts SET user_id=$2 WHERE id=$1", [contact, account]);
  await link(contact, account, "tenant");
  return account;
}
for (const kind of ["confirmed", "not accepted"] as const) for (const when of ["before the result", "while the result waits", "before the result, and that person said no", "before the result, and back again"] as const)
  test(`G4 a payment that another account reported, ${kind}: the contact changes the account ${when}`, async () => {
    const t = await coTenant(), id = await payment(t);
    const decide = async () => { if (kind === "confirmed") assert.equal((await confirm(id)).status, "confirmed"); else await rejectPayment(admin, id, "Synthetic reason", { quiet: true, bell: true }); await settled(); };
    try {
      if (when === "while the result waits") await noPlace(decide);
      await onAccount(t.contact, "");
      if (when.endsWith("said no")) await linkIs("notification_opt_in=false", t.contact);
      if (when.endsWith("back again")) await onAccount(t.contact, t.user);
      line.pushes = [];
      if (when !== "while the result waits") await decide();
      const back = when.endsWith("back again");
      for (const load of ["at once", "after a run", "after the daily run"]) {
        if (load === "after a run") { await earlierReports(id); await nextRun({ source: id }); }
        if (load === "after the daily run") await daily();
        assert.equal(line.pushes.length, back ? 1 : 0, load);
        assert.deepEqual(await rows({ source: id }), [`payment_${kind === "confirmed" ? "confirmed" : "rejected"}:${back ? "sent" : "withheld/line_not_sent"}`], load);
        assert.equal(await note.payment(id), back ? undefined : payLine(NOT_SENT, t.name), load);
      }
    } finally { await t.leave(); }
  });
test("G4 two rooms in one unit: one message about the repair's room, and none once that room's lease has ended", async () => {
  const before = { ...lease };
  const unit = (await db.query("INSERT INTO units(org_id,property_id,label,rental_mode) VALUES($1,$2,$3,'by_room') RETURNING id::text", [ORG_ID, lease.property, `G4 ${randomUUID().slice(0, 6)}`])).rows[0].id as string;
  const rented = async (label: string) => {
    const room = (await db.query("INSERT INTO rooms(org_id,unit_id,label) VALUES($1,$2,$3) RETURNING id::text", [ORG_ID, unit, label])).rows[0].id as string;
    const id = (await db.query(`INSERT INTO leases(org_id,property_id,unit_id,target_room_id,status,start_date,currency,rent_amount_minor)
      SELECT org_id,property_id,$2,$3,'active',start_date,currency,rent_amount_minor FROM leases WHERE id=$1 RETURNING id::text`, [before.id, unit, room])).rows[0].id as string;
    await db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [ORG_ID, id, lease.contact]);
    return { room, id };
  };
  const a = await rented("A"), b = await rented("B");
  Object.assign(lease, { unit, room: a.room, id: a.id });
  try {
    const both = await repair();
    await propose(both, LATE1);
    await settled();
    assert.equal(toTenant().length, 1);
    assert.ok(sentence(toTenant()[0]).includes(await at(LATE1)));
    // Room A is given up, room B stays. The repair is in room A.
    const gone = await repair();
    await cutOff(() => propose(gone, LATE2));
    await db.query("UPDATE leases SET status='ended' WHERE id=$1", [a.id]);
    await run();
    assert.equal(toTenant().length, 1);
    assert.deepEqual(await visits(gone), ["visit_proposed:suppressed/not_needed"]);
    assert.equal(await note.question(gone), undefined);
  } finally {
    Object.assign(lease, before);
    await db.query("UPDATE leases SET status='ended' WHERE id=ANY($1::uuid[])", [[a.id, b.id]]);
  }
});

// G5: the join is cancelled after the save. A payment result keeps its line for staff, and LINE isn't asked any more.
type Payer = Awaited<ReturnType<typeof coTenant>>;
const G5_WAITING: [string, (t: Payer) => Promise<string>, string, string | undefined][] = [
  ["held back", t => noPlace(() => paid(t)), "payment_confirmed:withheld/line_not_sent", NOT_SENT],
  ["not accepted by staff, held back", t => noPlace(() => rejected(t)), "payment_rejected:withheld/line_not_sent", NOT_SENT],
  ["not looked at yet", t => failing("app.line_now_end(uuid)", () => paidThenCutOff(t)), "payment_confirmed:withheld/line_not_sent", NOT_SENT],
  ["ended with the line", t => { line.answer = () => 400; return paid(t); }, "payment_confirmed:withheld/line_refused", NOT_SENT],
  ["unclear", t => { line.answer = () => 500; return paid(t); }, "payment_confirmed:withheld/line_unknown", UNSURE],
  ["accepted", t => paid(t), "payment_confirmed:sent", undefined],
  ["the tenant said no", async t => { const id = await noPlace(() => paid(t)); await linkIs("notification_opt_in=false", t.contact); return id; }, "payment_confirmed:suppressed/join_cancelled", undefined],
];
for (const [name, save, end, lead] of G5_WAITING) test(`G5 join cancelled after the payment result: ${name}`, async () => {
  const t = await coTenant();
  try {
    const id = await save(t), { claim_id } = await row({ source: id });
    if (name === "unclear") assert.equal((await place(claim_id)).status, "unknown");
    line.pushes = [];
    line.answer = () => 200;
    await cancelTheJoin(t.contact);
    for (const load of ["at once", "after a run"]) {
      if (load === "after a run") await run();
      assert.deepEqual(await rows({ source: id }), [end], load);
      assert.equal(await note.payment(id), lead && payLine(lead, t.name), load);
    }
    if (name === "unclear") assert.equal((await place(claim_id)).status, "expired", "LINE may have used this place, so it stays counted");
    await nextRun({ source: id });
    await daily();
    assert.deepEqual(line.pushes, [], "nothing goes to that account any more, not as a repeat either");
    assert.deepEqual(await rows({ source: id }), [end]);
    // Off the lease as well: staff did that step themselves.
    await t.leave();
    assert.equal(await note.payment(id), undefined);
  } finally { await t.leave(); }
});
for (const status of [200, 400]) test(`G5 join cancelled while LINE is being asked: ${status === 200 ? "a late yes counts" : "without a yes the line stays"}`, async () => {
  const t = await coTenant(), way = onItsWay(status), id = await payment(t);
  try {
    assert.equal((await confirm(id)).status, "confirmed");
    await way.asked;
    await cancelTheJoin(t.contact);
    await one(id, "withheld/line_unknown");
    assert.equal(await note.payment(id), payLine(UNSURE, t.name));
    way.release();
    await settled();
    await one(id, status === 200 ? "sent" : "withheld/line_unknown");
    assert.equal(await note.payment(id), status === 200 ? undefined : payLine(UNSURE, t.name));
    assert.equal(line.pushes.length, 1);
  } finally { way.release(); await t.leave(); }
});
for (const [name, before, end] of [["staff read the line", async () => {}, "payment_confirmed:withheld/line_not_sent"],
  ["the tenant said no: nothing for anybody", t => linkIs("notification_opt_in=false", t.contact), "payment_confirmed:suppressed/join_cancelled"],
  ["the tenant is off the lease: nothing for anybody", t => t.leave(), "payment_confirmed:suppressed/join_cancelled"],
] as [string, (t: Awaited<ReturnType<typeof coTenant>>) => Promise<unknown>, string][]) test(`G5 a run holds the payment result when the join is cancelled, and lets go before the messages are closed: ${name}`, async () => {
  const t = await coTenant(), id = await noPlace(() => paid(t)), { claim_id } = await row({ source: id });
  await before(t);
  const holds = new Client({ connectionString: process.env.DATABASE_URL }), stops = new Client({ connectionString: process.env.DATABASE_URL });
  await holds.connect(); await stops.connect();
  try {
    // What a run takes before it looks at a message (app.line_now_look), until its transaction ends.
    await holds.query("BEGIN");
    await holds.query("SELECT pg_advisory_xact_lock(hashtextextended($1,33))", [claim_id]);
    await holds.query("SELECT 1 FROM app.b120_handoff_deliveries WHERE claim_id=$1 FOR UPDATE", [claim_id]);
    // The cancelling takes the account off first and the connection right after. It stops between the two.
    await stops.query("BEGIN");
    await stops.query("SELECT 1 FROM line_account_links WHERE contact_id=$1 FOR UPDATE", [t.contact]);
    const me = (await stops.query("SELECT pg_backend_pid() pid")).rows[0].pid as number, cancelling = cancelTheJoin(t.contact);
    for (let i = 0; !(await db.query("SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))", [me])).rowCount; i++) {
      assert.ok(i < 200, "the cancelling stops at the connection");
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    await holds.query("COMMIT");
    await stops.query("COMMIT");
    await cancelling;
    for (const load of ["at once", "after a run"]) {
      if (load === "after a run") await run();
      assert.deepEqual(await rows({ source: id }), [end], load);
      assert.equal(await note.payment(id), end.includes("withheld") ? payLine(NOT_SENT, t.name) : undefined, load);
    }
    assert.deepEqual(line.pushes, []);
  } finally { await holds.end(); await stops.end(); await t.leave(); }
});
test("G5 the join is being cancelled when the request is about to leave: it doesn't leave", async () => {
  const t = await coTenant(), id = await noPlace(() => paid(t)), admins = new Client({ connectionString: process.env.DATABASE_URL });
  await admins.connect();
  try {
    await age({ source: id }, "16 minutes");
    const me = (await admins.query("SELECT pg_backend_pid() pid")).rows[0].pid as number;
    await admins.query("BEGIN");
    await admins.query("SELECT 1 FROM contacts WHERE id=$1 FOR UPDATE", [t.contact]);
    const sending = run();
    for (let i = 0; !(await db.query("SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))", [me])).rowCount; i++) {
      assert.ok(i < 100, "the request waits for the cancelling");
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    await admins.query("UPDATE contacts SET user_id=NULL WHERE id=$1", [t.contact]);
    await admins.query("COMMIT");
    await sending;
    assert.deepEqual(line.pushes, []);
    await one(id, "withheld/line_not_sent");
    assert.equal(await note.payment(id), payLine(NOT_SENT, t.name));
  } finally { await admins.end(); await t.leave(); }
});
test("G5 join cancelled while the question about a visit waits: it ends, and the line goes", async () => {
  const t = await coTenant();
  try {
    const r = await reporting(t, () => repair());
    await noPlace(async () => { await propose(r, LATE1); await settled(); });
    assert.equal(await note.question(r), askLine(NOT_SENT, t.name));
    await cancelTheJoin(t.contact);
    assert.deepEqual(await visits(r), ["visit_proposed:suppressed/join_cancelled"]);
    assert.equal(await note.question(r), undefined);
    await run();
    assert.deepEqual(line.pushes, []);
  } finally { await t.leave(); }
});

test("G6 payment corrected", async () => {
  line.answer = () => 400;
  const id = await paid();
  assert.equal(await note.payment(id), await PAY_NOT_SENT());
  await reversePayment(admin, id, "Synthetic reason");
  assert.equal(await note.payment(id), undefined);
  await one(id, "withheld/line_refused");
});

test("G7 the purge isn't blocked", async () => {
  // An applicant whose ninety days are over, and an open message to the same contact.
  const user = randomUUID(), contact = randomUUID(), applicant = randomUUID(), session = randomUUID(), old = "(timezone('UTC',now())-interval '91 days') AT TIME ZONE 'UTC'";
  await db.query("INSERT INTO auth.users(id,email,email_confirmed_at) VALUES($1::uuid,$1::text||'@example.invalid',now())", [user]);
  await db.query("INSERT INTO app.b005_unit_qr_contacts(contact_id) VALUES($1)", [contact]);
  await db.query("INSERT INTO contacts(id,org_id,is_tenant,display_name,phone_e164,locale) VALUES($1,$2,true,'Applicant fixture','+12025550100','zh-TW')", [contact, ORG_ID]);
  await db.query(`INSERT INTO app.b005_unit_qr_applicants(id,org_id,unit_id,user_id,contact_id,submitted_name,submitted_phone,submitted_email,created_at,last_correspondence_at)
    SELECT $1,$2,l.unit_id,$3::uuid,$4,'Applicant fixture','+12025550100',$3::text||'@example.invalid',${old},${old} FROM leases l WHERE l.id=$5`, [applicant, ORG_ID, user, contact, lease.id]);
  await db.query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 day')", [session, USERS.admin, randomUUID()]);
  await db.query("BEGIN");
  await db.query("SELECT set_config('request.jwt.claim.sub',$1,true),set_config('app.active_org_id',$2,true),set_config('app.env','live',true)", [USERS.admin, ORG_ID]);
  await asApiRole(db, "service_role");
  await db.query("SELECT app.set_qr_applicant_retention($1,$2,true)", [ORG_ID, session]);
  await db.query("COMMIT");
  const id = await payment();
  await db.query("ALTER TABLE app.b120_handoff_deliveries DISABLE TRIGGER line_now_saved");
  try {
    await db.query(`WITH e AS (INSERT INTO app.b120_handoff_events(org_id,kind,source_table,source_id,lease_id) VALUES($1,'payment_confirmed','payments',$2,$3) RETURNING id),
      r AS (INSERT INTO app.b120_handoff_recipients(org_id,event_id,persona,contact_id,preference_key) SELECT $1,e.id,'tenant',$4,'handoff_result' FROM e RETURNING id)
      INSERT INTO app.b120_handoff_deliveries(org_id,recipient_id) SELECT $1,r.id FROM r`, [ORG_ID, id, lease.id, contact]);
  } finally { await db.query("ALTER TABLE app.b120_handoff_deliveries ENABLE TRIGGER line_now_saved"); }
  await one(id, "pending");
  await setPlatform("APPLICANT_PURGE_ENABLED", "on");
  try { await svc(null, async c => {
    await c.query("SET LOCAL statement_timeout='10s'");
    await c.query("SET LOCAL idle_in_transaction_session_timeout='10s'");
    await c.query("SELECT * FROM public.purge_due_applicants(false)");
  }); } finally { await setPlatform("APPLICANT_PURGE_ENABLED", "off"); }
  assert.equal((await db.query("SELECT 1 FROM app.b005_unit_qr_applicants WHERE id=$1", [applicant])).rowCount, 0);
  assert.equal((await db.query("SELECT 1 FROM contacts WHERE id=$1 AND (display_name='Applicant fixture' OR phone_e164 IS NOT NULL)", [contact])).rowCount, 0, "nothing personal is left");
  await run();
  await one(id, "suppressed/not_needed");
  assert.deepEqual(line.pushes, []);
});

// H. Twice, or two at once -----------------------------------------------------------------------------------------------------------

test("H1 again after it was told", async () => {
  const r = await repair();
  await phone(r, LATE1);
  await phone(r, LATE1);
  await nextRun({ ticket: r.ticket });
  await times(LATE1);
  assert.equal(toVendor(r).length, 1);
  assert.deepEqual(await visits(r), ["visit_agreed:sent", "visit_agreed:suppressed/already_told"]);
});
test("H1 the check fails at the save", async () => {
  const r = await repair();
  await phone(r, LATE1);
  await failing("app.line_now_told(uuid)", () => phone(r, LATE1));
  assert.deepEqual(await visits(r), ["visit_agreed:sent", "visit_agreed:pending"]);
  await run();
  await times(LATE1);
  assert.deepEqual(await visits(r), ["visit_agreed:sent", "visit_agreed:suppressed/already_told"]);
});

test("H2 again while the first is open", async () => {
  for (const state of ["unclear", "held back", "on its way"]) {
    const r = await repair();
    line.pushes = [];
    let answer: ReturnType<typeof onItsWay> | undefined, running: Promise<unknown> = Promise.resolve();
    if (state === "held back") await noPlace(() => phone(r, LATE1));
    else if (state === "unclear") { line.answer = () => 500; await phone(r, LATE1); }
    else { answer = onItsWay(200); await cutOff(() => staffPhone(r, LATE1)); running = run(); await answer.asked; }
    await cutOff(() => staffPhone(r, LATE1));
    assert.equal((await visits(r))[1], "visit_agreed:suppressed/already_open", state);
    answer?.release();
    await running;
    line.answer = () => 200;
    await nextRun({ ticket: r.ticket });
    assert.equal((await visits(r))[0], "visit_agreed:sent", state);
    assert.equal(new Set(toTenant().map(p => p.key)).size, 1, "one message");
    assert.equal(new Set(toVendor(r).map(p => p.key)).size, 1);
    assert.equal(await note.visit(r), undefined);
  }
});

for (const [name, between] of [
  ["", (r: Repair) => phone(r, LATE2)], [", a cancellation in between", cancelVisit], [", a reopening in between", reopenAndAnswer],
] as [string, (r: Repair) => Promise<unknown>][]) test(`H2b there and back before the next run${name}`, async () => {
  const r = await repair();
  line.answer = () => 500;
  await phone(r, LATE1);
  line.answer = () => 200;
  await between(r);
  await phone(r, LATE1);
  await nextRun({ ticket: r.ticket });
  await times(...name ? [LATE1, LATE1] : [LATE1, LATE2, LATE1]);
  assert.equal(new Set(toTenant().map(p => p.key)).size, toTenant().length, "each message has its own key, and none is repeated");
  assert.deepEqual(await visits(r), ["visit_agreed:suppressed/not_needed", ...Array(toTenant().length - 1).fill("visit_agreed:sent")]);
  assert.equal(await note.visit(r), undefined);
});

test("H3 again before the first request", async () => {
  const r = await repair();
  await cutOff(() => staffPhone(r, LATE1));
  await cutOff(() => staffPhone(r, LATE1));
  await run();
  await times(LATE1);
  assert.equal(toVendor(r).length, 1);
  assert.deepEqual(await visits(r), ["visit_agreed:sent", "visit_agreed:suppressed/already_open"]);
});

test("H4 again after a refusal", async () => {
  const r = await repair();
  line.answer = () => 400;
  await phone(r, LATE1);
  assert.equal(await note.visit(r), await VISIT_NOT_SENT());
  line.answer = () => 200;
  await phone(r, LATE1);
  assert.deepEqual(await visits(r), ["visit_agreed:withheld/line_refused", "visit_agreed:sent"]);
  assert.equal(await note.visit(r), undefined, "the first one's line goes too");
  // While the second one isn't accepted either, staff still read it, once.
  const other = await repair();
  line.answer = () => 400;
  await phone(other, LATE1);
  await phone(other, LATE1);
  assert.equal(await note.visit(other), await VISIT_NOT_SENT());
});

test("H5 off first, then on", async () => {
  const r = await repair();
  await withEnv({ LINE_LIVE_TRANSPORT: undefined }, () => phone(r, LATE1));
  await phone(r, LATE1);
  assert.deepEqual(await visits(r), ["visit_agreed:suppressed/turned_off", "visit_agreed:sent"]);
  await times(LATE1);
});

test("H6 a new time while the first is on its way", async () => {
  for (const [status, end] of [[500, "suppressed/not_needed"], [200, "sent"]] as const) {
    const r = await repair(), answer = onItsWay(status);
    line.pushes = [];
    await cutOff(() => staffPhone(r, LATE1));
    // The tenant's message first: the vendor's own one isn't the subject.
    await db.query(`UPDATE app.b120_handoff_deliveries d SET next_try_at=clock_timestamp()+interval '1 hour' FROM app.b120_handoff_recipients h
      JOIN app.b120_handoff_events e ON e.id=h.event_id WHERE h.id=d.recipient_id AND e.ticket_id=$1 AND h.persona='vendor'`, [r.ticket]);
    const running = run();
    await answer.asked;
    await cutOff(() => staffPhone(r, LATE2));
    answer.release();
    await running;
    await run();
    assert.deepEqual(await visits(r), [`visit_agreed:${end}`, "visit_agreed:sent"]);
    await times(LATE1, LATE2);
  }
});

test("H7 save and run together", async () => {
  const id = await payment(), answer = onItsWay(200);
  await confirm(id);
  await answer.asked;
  await Promise.all([run(), daily()]);
  assert.equal(line.pushes.length, 1);
  answer.release();
  await settled();
  await one(id, "sent");
});
test("H8 two confirmations", async () => {
  const id = await payment(), both = await Promise.allSettled([confirm(id), confirm(id)]);
  assert.ok(both.some(b => b.status === "fulfilled"));
  await settled();
  await run();
  await one(id, "sent");
  assert.equal(line.pushes.length, 1);
});
test("H9 two records at the same moment", async () => {
  const r = await repair(), answer = onItsWay(200);
  const both = await Promise.allSettled([staffPhone(r, LATE1), staffPhone(r, LATE1)]);
  assert.deepEqual(both.map(b => b.status), ["fulfilled", "fulfilled"]);
  await answer.asked;
  answer.release();
  await settled();
  await run();
  await times(LATE1);
  assert.equal(toVendor(r).length, 1);
  const ends = (await visits(r)).sort();
  assert.equal(ends[0], "visit_agreed:sent");
  assert.match(ends[1], /^visit_agreed:suppressed\/already_(open|told)$/);
});

/** A new version of the lease's handover record, sent to its tenants. */
async function handover() {
  await db.query("INSERT INTO app.handover_records(org_id,lease_id,phase) VALUES($1,$2,'move_in') ON CONFLICT(org_id,lease_id,phase) DO NOTHING", [ORG_ID, lease.id]);
  return (await db.query(`INSERT INTO app.handover_versions(org_id,lease_id,record_id,revision,note,created_by)
    SELECT $1,$2,r.id,coalesce((SELECT max(v.revision) FROM app.handover_versions v WHERE v.record_id=r.id),0)+1,'',$3
    FROM app.handover_records r WHERE r.org_id=$1 AND r.lease_id=$2 AND r.phase='move_in' RETURNING id::text`, [ORG_ID, lease.id, USERS.admin])).rows[0].id as string;
}
const reply = (version: string, user: string) => db.query(`INSERT INTO app.handover_replies(org_id,lease_id,version_id,actor_id,actor_kind,response,note,request_id)
  VALUES($1,$2,$3,$4,'tenant','confirm','',$5)`, [ORG_ID, lease.id, version, user, randomUUID()]);
const recordLine = (name: string) => `${NOT_SENT}請直接聯絡${name}查看點交紀錄。`;
test("H10 two people, two ends", async () => {
  const t = await coTenant();
  try {
    await linkIs("notification_opt_in=false", t.contact);
    const version = await handover();
    assert.deepEqual((await rows({ source: version })).sort(), ["handover_published:suppressed/turned_off", "handover_published:withheld/line_not_sent"]);
    assert.deepEqual(await note.handover(version), [recordLine(await nameOf())]);
  } finally { await t.leave(); }
});

test("the handover record is for the main tenant and the second signer only", async () => {
  const lives = await coTenant("occupant"), vouches = await coTenant("guarantor");
  try {
    const version = await handover();
    assert.deepEqual((await db.query("SELECT r.contact_id::text c FROM app.b120_handoff_recipients r JOIN app.b120_handoff_events e ON e.id=r.event_id WHERE e.source_id=$1", [version])).rows, [{ c: lease.contact }]);
    assert.deepEqual(await note.handover(version), [recordLine(await nameOf())]);
  } finally { await lives.leave(); await vouches.leave(); }
});
test("H11 there and back", async () => {
  const r = await repair();
  for (const start of [LATE1, LATE2, LATE1]) await phone(r, start);
  await times(LATE1, LATE2, LATE1);
  assert.deepEqual(await visits(r), Array(3).fill("visit_agreed:sent"));
});
test("H12 back after an unclear answer", async () => {
  const r = await repair();
  await phone(r, LATE1);
  line.answer = () => 500;
  await phone(r, LATE2);
  line.answer = () => 200;
  await phone(r, LATE1);
  await nextRun({ ticket: r.ticket });
  await times(LATE1, LATE2, LATE1);
  assert.deepEqual(await visits(r), ["visit_agreed:sent", "visit_agreed:suppressed/not_needed", "visit_agreed:sent"]);
});
test("H13 back after a refusal", async () => {
  for (const [name, other] of [
    ["refused", async (r: Repair) => { line.answer = () => 400; await phone(r, LATE2); }],
    ["held back", (r: Repair) => noPlace(() => phone(r, LATE2))],
    ["saved with a switch off", (r: Repair) => withEnv({ LINE_LIVE_TRANSPORT: undefined }, () => phone(r, LATE2))],
  ] as [string, (r: Repair) => Promise<unknown>][]) {
    const r = await repair();
    line.pushes = [];
    line.answer = () => 200;
    await phone(r, LATE1);
    await other(r);
    line.answer = () => 200;
    await phone(r, LATE1);
    await run();
    assert.deepEqual((await visits(r)).filter(end => end === "visit_agreed:sent").length, 2, name);
    assert.equal(sentence(toTenant().at(-1)!), await confirmed(LATE1), name);
    assert.equal(await note.visit(r), undefined, name);
  }
});
test("H14 again after a cancelled visit", async () => {
  for (const stop of [cancelVisit, reopenAndAnswer]) {
    const r = await repair();
    line.pushes = [];
    await phone(r, LATE1);
    await stop(r);
    await phone(r, LATE1);
    await times(LATE1, LATE1);
  }
});
test("H15 they knew it already", async () => {
  const asked = await repair(), id = await cutOff(() => propose(asked, LATE1));
  await respond(asked, id, "accepted");
  await phone(asked, LATE1);
  assert.deepEqual((await visits(asked)).at(-1), "visit_agreed:suppressed/already_told", "the tenant accepted it in the app");
  assert.equal(toVendor(asked).length, 1);
  // 11:00 in Taipei in two days, inside the hours the tenant offered: the vendor's own choice.
  const chosen = await repair(), start = `${day(2)}T03:00:00.000Z`;
  line.pushes = [];
  await propose(chosen, start);
  await phone(chosen, start);
  await times(start);
  assert.equal(toVendor(chosen).length, 0);
  assert.deepEqual((await rows({ ticket: chosen.ticket }, "vendor")).at(-1), "vendor_time_confirmed:suppressed/already_told");
});

// I. When the staff line ends ----------------------------------------------------------------------------------------------------------

/** Closed with a line, and the person reachable again. */
async function closedWithLine() {
  await linkIs("is_friend=false");
  let id = "";
  try { id = await paid(); } finally { await linkIsWell(); }
  await one(id, "withheld/line_not_sent");
  return id;
}
test("I1 a later yes", async () => {
  line.answer = () => 500;
  const id = await paid();
  assert.equal(await note.payment(id), await PAY_UNSURE());
  line.answer = () => 200;
  await nextRun({ source: id });
  assert.equal(await note.payment(id), undefined);
});
test("I2 added again", async () => {
  const id = await closedWithLine();
  await run();
  assert.equal(await note.payment(id), await PAY_NOT_SENT());
  // Connected again with another LINE account.
  await link(lease.contact, lease.user, "tenant", 0);
  try { await run(); assert.equal(await note.payment(id), await PAY_NOT_SENT()); } finally { await link(lease.contact, lease.user, "tenant"); }
  assert.deepEqual(line.pushes, []);
});
test("I3 an address changes nothing", async () => {
  const id = await closedWithLine(), filed = await emails();
  await withEmail(lease.contact, async () => { await run(); assert.equal(await note.payment(id), await PAY_NOT_SENT()); });
  assert.equal(await emails(), filed);
});

/** Refused by staff, so that its bill stays open, and closed with a line. Every other bill of the lease is settled first,
 * and each of these bills has a month of its own. */
let months = 0;
async function refusedReport() {
  const back = new Date(`${day(0).slice(0, 7)}-01T00:00:00Z`);
  back.setUTCMonth(back.getUTCMonth() - ++months);
  await db.query("UPDATE invoices SET status='paid' WHERE org_id=$1 AND lease_id=$2 AND status IN ('open','partially_paid')", [ORG_ID, lease.id]);
  const id = await payment({ periods: [back.toISOString().slice(0, 10)] });
  line.answer = () => 400;
  await rejectPayment(admin, id, "Synthetic reason", { quiet: true, bell: true });
  await settled();
  line.answer = () => 200;
  assert.deepEqual(await rows({ source: id }), ["payment_rejected:withheld/line_refused"]);
  assert.equal(await note.payment(id), await PAY_NOT_SENT());
  const mine = (await db.query("SELECT rejected_row_invoice_id::text id FROM payments WHERE id=$1", [id])).rows[0].id as string;
  assert.ok(mine);
  return { id, bill: mine };
}
test("I4 another bill", async () => {
  const { id } = await refusedReport();
  await bill();
  await payment({ report: true });
  assert.equal(await note.payment(id), await PAY_NOT_SENT(), "two bills are open, so nobody knows which one this report is for");
});
test("I5 the same bill", async () => {
  const { id } = await refusedReport(), again = await payment({ report: true });
  // The new report is there and the lease has this one open bill. A decision about it says the same.
  assert.equal(await note.payment(id), undefined);
  await confirm(again);
  await settled();
  assert.equal(await note.payment(id), undefined);
  // With two open bills only the decision tells: it was for this row's bill.
  const other = await refusedReport(), more = await payment({ report: true });
  await bill();
  assert.equal(await note.payment(other.id), await PAY_NOT_SENT());
  await db.query("UPDATE invoices SET status='paid' WHERE org_id=$1 AND lease_id=$2 AND status='open' AND id<>$3", [ORG_ID, lease.id, other.bill]);
  await confirm(more);
  await settled();
  assert.equal(await note.payment(other.id), undefined);
});
test("I5 the only open bill is another one", async () => {
  const { id, bill: mine } = await refusedReport(), another = await bill();
  await db.query("UPDATE invoices SET status='paid' WHERE id=$1", [mine]);
  assert.deepEqual((await db.query("SELECT id::text FROM invoices WHERE org_id=$1 AND lease_id=$2 AND status IN ('open','partially_paid')", [ORG_ID, lease.id])).rows, [{ id: another }]);
  await payment({ report: true });
  assert.equal(await note.payment(id), await PAY_NOT_SENT());
});

test("I6 it ends by itself", async () => {
  const id = await closedWithLine();
  await age({ source: id }, "13 days 23 hours");
  assert.equal(await note.payment(id), await PAY_NOT_SENT());
  await age({ source: id }, "2 hours");
  assert.equal(await note.payment(id), undefined, "after 14 days");
  line.answer = () => 400;
  const begun = await repair(), start = await phone(begun, LATE1);
  assert.equal(await note.visit(begun), await VISIT_NOT_SENT());
  await visitStarts(start, "-1 minute");
  assert.equal(await note.visit(begun), undefined, "the visit has begun");
  for (const end of [cancelVisit, (r: Repair) => cutOff(() => staffPhone(r, LATE2))]) {
    const r = await repair();
    await phone(r, LATE1);
    assert.equal(await note.visit(r), await VISIT_NOT_SENT());
    await end(r);
    assert.equal(await note.visit(r), undefined);
  }
});

test("I7 a switch changes nothing", async () => {
  const id = await closedWithLine();
  for (const [name, stopped] of [...STOPS, ...[COMPANY, PERSON].map(([key, no, yes]): (typeof STOPS)[number] => [key, async work => { await no(); try { return await work(); } finally { await yes(); } }])])
    await stopped(async () => { await run(); assert.equal(await note.payment(id), await PAY_NOT_SENT(), name); });
  await one(id, "withheld/line_not_sent");
});

// J. Different versions ------------------------------------------------------------------------------------------------------------------

/** What the older app's runs do: every kind, and the LINE-only run. */
async function olderApp() {
  const env = process.env, deps = { env, origin: "https://staging.condola.app", limit: 25, resolveRecipient: createLineRecipientResolver(env),
    transport: createLiveLineTransport({ env, fetchImpl: globalThis.fetch, resolveAccessToken: id => resolveLineAccessToken(id, { env }) }) };
  await olderHandoffPushes(ORG_ID, { ...deps, lineOnlyKinds: P01_HANDOFF_KINDS });
  await olderHandoffPushes(ORG_ID, deps);
}
test("J1 older app, everything against it", async () => {
  // Made while everything was on. Then somebody goes back to the older app and switches LINE off.
  const ids: string[] = [];
  for (let i = 0; i < 60; i++) ids.push(await paidThenCutOff());
  const phoned = await repair(), slots = await repair();
  await cutOff(async () => { await staffPhone(phoned, LATE1); await propose(slots, `${day(2)}T03:00:00.000Z`); });
  assert.deepEqual([await visits(phoned), await visits(slots)], [["visit_agreed:pending"], ["visit_agreed_in_slots:pending"]]);
  const all = (await db.query("SELECT d.claim_id,d.recipient_id FROM app.b120_handoff_deliveries d WHERE d.status='pending'")).rows as { claim_id: string; recipient_id: string }[];
  assert.equal(all.length, 63, "the vendor's message about the phone call too");
  const bad = (await row({ source: ids[0] })).claim_id;
  await db.query(`CREATE FUNCTION app.test_bad_row() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic'; END $$`);
  await db.query(`CREATE TRIGGER test_bad_row BEFORE UPDATE ON app.b120_handoff_deliveries FOR EACH ROW WHEN (NEW.claim_id='${bad}') EXECUTE FUNCTION app.test_bad_row()`);
  try {
    await withEnv({ LINE_PLATFORM_ENABLED: undefined, LINE_LIVE_TRANSPORT: undefined }, olderApp);
    await setPlatform("handoff_notifications_v3", { enabled: true, allowed_org_ids: [] });
    try { await withEnv({ LINE_PLATFORM_ENABLED: undefined }, olderApp); } finally { await setPlatform("handoff_notifications_v3", ON); }
    assert.deepEqual(line.pushes, []);
    await db.query("ALTER TABLE app.b120_handoff_deliveries DISABLE TRIGGER test_bad_row"); // The tests' clock.
    for (const id of ids) await age({ source: id }, "4 days");
    for (const r of [phoned, slots]) await age({ ticket: r.ticket }, "4 days");
    await db.query("ALTER TABLE app.b120_handoff_deliveries ENABLE TRIGGER test_bad_row");
    // Every reader counts all of them as ended, although nobody has written an end.
    assert.equal((await db.query("SELECT count(*)::int n FROM app.b120_handoff_deliveries WHERE status='pending'")).rows[0].n, 63);
    const kinds = Object.keys(SHARED_FIRST_RELEASE_LINE_EVENTS), policy = JSON.stringify(SHARED_FIRST_RELEASE_LINE_EVENTS);
    const read = async (sql: string, values: unknown[]) => svc(null, async c => { await bindFirstReleaseLinePolicy(c); return (await c.query(sql, values)).rows; });
    assert.deepEqual(await read("SELECT * FROM app.b120_pending($1,true,100)", [ORG_ID]), []);
    assert.deepEqual(await read("SELECT * FROM app.f14_b120_pending($1,true,100)", [ORG_ID]), []);
    assert.deepEqual(await read("SELECT * FROM app.b120_pending_line($1,true,$2,100,$3::jsonb)", [ORG_ID, kinds, policy]), []);
    for (const { claim_id, recipient_id } of [all[0], ...all.slice(-3)]) {
      assert.deepEqual(await read("SELECT app.b120_line_authorized($1,$2,$3,true) ok,app.b120_context($1,$2,true) context", [ORG_ID, recipient_id, claim_id]), [{ ok: false, context: null }]);
      assert.deepEqual(await read("SELECT p.status FROM app.b120_handoff_deliveries d, LATERAL app.b033_push_reserve($2,d.claim_id,d.org_id,d.notification_id,900) p WHERE d.claim_id=$1", [claim_id, it.channel])
        .catch(() => []), [], "no place either");
    }
    assert.deepEqual((await db.query("SELECT i.code,count(*)::int n FROM app.line_pending_items($1,now()) i WHERE i.claim=ANY($2::uuid[]) GROUP BY 1", [ORG_ID, all.map(a => a.claim_id)])).rows,
      [{ code: "terminal", n: 63 }]);
    // LINE is switched on again: the older app's daily job asks for none of them.
    await olderApp();
    await olderApp();
    assert.deepEqual(line.pushes, []);
  } finally { await db.query("DROP TRIGGER test_bad_row ON app.b120_handoff_deliveries"); await db.query("DROP FUNCTION app.test_bad_row()"); }
  // One run of the new app writes every end down.
  assert.equal((await run()).closed, 63);
  assert.deepEqual((await db.query("SELECT status,reason,count(*)::int n FROM app.b120_handoff_deliveries WHERE claim_id=ANY($1::uuid[]) GROUP BY 1,2", [all.map(a => a.claim_id)])).rows,
    [{ status: "withheld", reason: "line_not_sent", n: 63 }]);
  assert.deepEqual(line.pushes, []);
});

test("J2 new app on the older database", async () => {
  // The older database has none of these functions. The save stands, sending was tried, and no page fails.
  const id = await failing("app.line_now_of(text,uuid)", () => failing("app.line_now_staff_note(uuid,text,uuid[])", async () => {
    const saved = await paid();
    assert.equal(await note.payment(saved), undefined);
    return saved;
  }));
  assert.ok(line.logs.some(l => l[0] === "line_send_now_failed"), "it was tried");
  assert.equal((await db.query("SELECT status FROM payments WHERE id=$1", [id])).rows[0].status, "confirmed");
  assert.deepEqual(line.pushes, []);
});

test("J3 old rows close silently", async () => {
  const over = await paidThenCutOff(), fresh = await paidThenCutOff();
  await db.query(`UPDATE app.b120_handoff_deliveries d SET before_release=true,line_switch=NULL,checked=false FROM app.b120_handoff_recipients h
    JOIN app.b120_handoff_events e ON e.id=h.event_id WHERE h.id=d.recipient_id AND e.source_id=ANY($1::uuid[])`, [[over, fresh]]);
  await age({ source: over }, "4 days");
  for (const id of [over, fresh]) assert.equal(await note.payment(id), undefined);
  await run();
  for (const id of [over, fresh]) { await one(id, "suppressed/too_old"); assert.equal(await note.payment(id), undefined); }
  assert.deepEqual(line.pushes, []);
});

/** A second company with a tenant of its own on the same LINE account. */
async function secondCompany() {
  for (const key of FLAGS) await setPlatform(key, { enabled: true, allowed_org_ids: [ORG_ID, ORG2_ID] });
  await db.query("UPDATE organizations SET plan_tier='beta',feature_flags=feature_flags||$2::jsonb WHERE id=$1",
    [ORG2_ID, JSON.stringify({ ...Object.fromEntries(FLAGS.map(key => [key, true])), brand_v2: true, brand_v3: true })]);
  await db.query("SELECT app.b033_org_budget_set($1,$2,date_trunc('month',now() AT TIME ZONE 'Asia/Taipei')::date,180)", [it.channel, ORG2_ID]);
  const property = (await db.query("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,'第二間公司的物件','TW','TWD','Asia/Taipei') RETURNING id", [ORG2_ID])).rows[0].id;
  const unit = (await db.query("INSERT INTO units(org_id,property_id,label) VALUES($1,$2,'A') RETURNING id", [ORG2_ID, property])).rows[0].id;
  const theirLease = (await db.query(`INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,start_date,currency,rent_amount_minor)
    VALUES($1,$2,$3,$3,'active','2026-01-01','TWD',1000) RETURNING id`, [ORG2_ID, property, unit])).rows[0].id;
  const user = (await db.query("INSERT INTO auth.users(id,email,role,aud) VALUES($1::uuid,$1::text||'@example.invalid','authenticated','authenticated') RETURNING id", [randomUUID()])).rows[0].id;
  const contact = (await db.query("INSERT INTO contacts(org_id,is_tenant,display_name,user_id,locale) VALUES($1,true,'第二位租客',$2,'zh-TW') RETURNING id::text", [ORG2_ID, user])).rows[0].id;
  await db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [ORG2_ID, theirLease, contact]);
  await link(contact, user, "tenant", 60, ORG2_ID);
  await allowPeople({ allowed_org_ids: [ORG_ID, ORG2_ID] });
  const staff = { ...await person(USERS.coastAdmin, "staff", "admin", null), orgId: ORG2_ID, liveOrgId: ORG2_ID };
  return {
    to: people.get(contact)!,
    async paid() {
      const month = day(0).slice(0, 7) + "-01", invoice = (await db.query(`INSERT INTO invoices(org_id,property_id,lease_id,bill_to_contact_id,invoice_number,currency,due_date,period_start,status)
        VALUES($1,$2,$3,$4,$5,'TWD',$6,$6,'open') RETURNING id`, [ORG2_ID, property, theirLease, contact, randomUUID(), month])).rows[0].id;
      await db.query(`INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor) VALUES($1,$2,1,'rent','Synthetic',1000,1000)`, [ORG2_ID, invoice]);
      const id = (await db.query(`INSERT INTO payments(org_id,property_id,lease_id,payer_contact_id,currency,amount_minor,paid_on,method,status,source,submitted_by)
        VALUES($1,$2,$3,$4,'TWD',1000,$5,'bank_transfer','submitted','tenant_portal',$6) RETURNING id::text`, [ORG2_ID, property, theirLease, contact, day(0), user])).rows[0].id as string;
      await confirm(id, staff);
      return id;
    },
  };
}
test("J4 more than one run", async () => {
  const other = await secondCompany();
  try {
    // LINE hangs for two companies. Three requests a run, and whoever was asked waits longer than whoever wasn't.
    const ids: string[] = [];
    await cutOff(async () => { for (let i = 0; i < 3; i++) ids.push(await paid(), await other.paid()); });
    line.answer = lost;
    for (let i = 0; i < 4; i++) {
      const before = line.pushes.length;
      await run();
      assert.ok(line.pushes.length - before <= 3, "a hanging LINE costs a run three requests at most");
      for (const id of ids) await age({ source: id }, "16 minutes");
    }
    assert.equal(new Set(line.pushes.map(p => p.key)).size, 6, "each one was asked");
    assert.deepEqual(new Set(line.pushes.map(p => p.to)), new Set([people.get(lease.contact), other.to]), "for both companies");
    line.answer = () => 200;
    for (const id of ids) await nextRun({ source: id });
    for (const id of ids) await age({ source: id }, "3 hours");
    await run();
    for (const id of ids) await one(id, "sent");
  } finally {
    for (const key of FLAGS) await setPlatform(key, ON);
    await allowPeople();
  }
  // Twenty-five requests at most, the nearest close_at first.
  line.pushes = [];
  const many: string[] = [];
  for (let i = 0; i < 27; i++) many.push(await paidThenCutOff());
  assert.equal((await run()).asked, 25);
  for (const id of many.slice(0, 25)) await one(id, "sent");
  assert.equal((await run()).asked, 2);
  for (const id of many.slice(25)) await one(id, "sent");
  // Two hundred ends at most.
  await db.query(`WITH e AS (INSERT INTO app.b120_handoff_events(org_id,kind,source_table,source_id,lease_id) SELECT $1,'payment_confirmed','payments',gen_random_uuid(),$2 FROM generate_series(1,205) RETURNING id),
    r AS (INSERT INTO app.b120_handoff_recipients(org_id,event_id,persona,contact_id,principal_id,preference_key) SELECT $1,e.id,'tenant',$3,$4,'handoff_result' FROM e RETURNING id)
    INSERT INTO app.b120_handoff_deliveries(org_id,recipient_id,before_release) SELECT $1,r.id,true FROM r`, [ORG_ID, lease.id, lease.contact, lease.user]);
  await db.query("UPDATE app.b120_handoff_deliveries SET status='pending',reason=NULL,checked=false,close_at=clock_timestamp()-interval '1 minute' WHERE before_release AND reason='not_needed'");
  assert.equal((await run()).closed, 200);
  assert.equal((await run()).closed, 5);
});

test("J5 closed rows don't block the rent messages", async () => {
  const month = "date_trunc('month',now() AT TIME ZONE 'Asia/Taipei')::date", ids: string[] = [];
  line.answer = lost;
  for (let i = 0; i < 25; i++) ids.push(await paid());
  await db.query("UPDATE app.b033_push_reservations SET notification_deadline=now()-interval '3 days',retry_until=now()-interval '2 days' WHERE status='unknown' AND app.line_now_claim(claim_id)");
  for (const id of ids) await age({ source: id }, "2 days");
  // One rent message whose key is over.
  const invoice = await bill();
  const event = (await db.query(`INSERT INTO app.b010_source_events(org_id,kind,lease_id,invoice_id,occurrence_key,local_date) VALUES($1,'rent_due',$2,$3,'local-test',current_date) RETURNING id`, [ORG_ID, lease.id, invoice])).rows[0].id;
  await db.query("INSERT INTO app.b136_rent_event_owners(org_id,event_id) VALUES($1,$2)", [ORG_ID, event]);
  await db.query(`INSERT INTO app.b136_rent_admissions(org_id,event_id,invoice_id,contact_id,kind,line_bound,line_planned,email_planned)
    VALUES($1,$2,$3,$4,'rent_due',true,true,false)`, [ORG_ID, event, invoice, lease.contact]);
  const notice = (await db.query(`INSERT INTO notifications(org_id,recipient_contact_id,lease_id,event_type,template_key,locale) VALUES($1,$2,$3,'rent_due','local-test','zh-TW') RETURNING id`,
    [ORG_ID, lease.contact, lease.id])).rows[0].id;
  const claim = (await db.query(`INSERT INTO app.b037_rent_push_claims(org_id,event_id,kind,version,recipient_contact_id,reminder_offset,lease_id,notification_id,state)
    VALUES($1,$2,'rent_due',1,$3,0,$4,$5,'claimed') RETURNING claim_id`, [ORG_ID, event, lease.contact, lease.id, notice])).rows[0].claim_id;
  await db.query(`INSERT INTO app.b033_push_reservations(claim_id,line_channel_id,org_id,notification_id,period_month,status,has_unknown,attempt_count,notification_deadline,retry_until)
    VALUES($1,$2,$3,$4,${month},'unknown',true,1,now()-interval '1 hour',now()-interval '1 hour')`, [claim, it.channel, ORG_ID, notice]);
  await svc(null, async c => { await bindFirstReleaseLinePolicy(c); await c.query("SELECT app.b033_push_expire($1)", [ORG_ID]); });
  assert.equal((await place(claim)).status, "expired", "the job reaches it");
  assert.equal((await place((await row({ source: ids[0] })).claim_id)).status, "unknown", "and leaves the others to their own run");
  await run();
  for (const id of ids) await one(id, "withheld/line_unknown");
});

// K. The lines -------------------------------------------------------------------------------------------------------------------------------

/** Nobody but the company's own staff who do this work get a line, whoever asks. */
async function onlyStaff(read: (who: typeof admin) => Promise<unknown>, empty: unknown) {
  assert.deepEqual(await read(tenant), empty, "a tenant");
  assert.deepEqual(await read({ ...admin, kind: "owner", role: null }), empty, "an owner");
  assert.deepEqual(await read({ ...admin, orgId: ORG2_ID, liveOrgId: ORG2_ID }), empty, "another company");
}
test("K1 question not sent", async () => {
  const ASK_NOT_SENT = askLine(NOT_SENT, await nameOf()), ends: [string, (r: Repair, id: string) => Promise<unknown>][] = [
    ["the tenant has answered", (r, id) => respond(r, id, "change_requested")],
    ["a time was recorded by phone", r => cutOff(() => staffPhone(r, LATE1))],
    ["the vendor lost the job", r => revokeVendorJob(admin, r.ticket, r.job)],
    ["the offered time has passed", (_, id) => visitStarts(id, "-1 minute")],
  ];
  for (const [name, end] of ends) {
    const r = await repair();
    line.answer = () => 400;
    const id = await propose(r, LATE1);
    await settled();
    assert.equal(await note.question(r), ASK_NOT_SENT);
    assert.equal(await note.question(r, { ...admin, locale: "en" }), `The LINE message wasn't sent. Please contact ${await nameOf()} directly to confirm the visit time.`);
    assert.equal(await note.visit(r), undefined, "it isn't about an agreed time");
    await onlyStaff(who => note.question(r, who), undefined);
    await end(r, id);
    assert.equal(await note.question(r), undefined, name);
  }
  const r = await repair();
  line.answer = () => 500;
  await propose(r, LATE1);
  await settled();
  assert.equal(await note.question(r), askLine(UNSURE, await nameOf()));
});

/** A repair on the lease's property whose owner decides about estimates of 5,000 and more. */
async function owner() {
  const o = (await db.query(`SELECT po.owner_contact_id::text contact,c.user_id::text "user",c.display_name AS name FROM property_owners po JOIN contacts c ON c.org_id=po.org_id AND c.id=po.owner_contact_id
    WHERE po.org_id=$1 AND po.property_id=$2 AND po.effective_to IS NULL AND c.user_id IS NOT NULL LIMIT 1`, [ORG_ID, lease.property])).rows[0] as { contact: string; user: string; name: string };
  assert.ok(o);
  await db.query("UPDATE property_owners SET repair_approval_threshold_minor=500000 WHERE org_id=$1 AND property_id=$2", [ORG_ID, lease.property]);
  return { ...o, session: await person(o.user, "owner", null, null) };
}
const estimate = async (r: Repair, before: string | null = null, amountMinor = 600_000) => {
  const made = await submitEstimate(admin, { requestId: randomUUID(), ticketId: r.ticket, expectedHeadId: before, amountMinor, currency: "TWD", minorUnit: 2, workScope: "Synthetic repair", evidence: [] });
  assert.equal(made.status, "recorded");
  return String(made.version_id);
};
test("K4 approval not sent", async () => {
  const o = await owner(), LINE = `${NOT_SENT}請直接聯絡${o.name}核准估價。`, bare = await repair();
  await neverConnected(o.contact);
  await estimate(bare);
  assert.deepEqual(await rows({ ticket: bare.ticket }, "owner"), ["repair_approval_requested:suppressed/not_connected"]);
  assert.deepEqual(await note.approval(bare), [], "a company that doesn't use LINE never reads it");

  await link(o.contact, o.user, "owner");
  const r = await repair(), version = await estimate(r);
  assert.deepEqual(await rows({ ticket: r.ticket }, "owner"), ["repair_approval_requested:withheld/line_not_sent"], "with the save");
  assert.deepEqual(await note.approval(r), [LINE]);
  assert.deepEqual(await note.approval(r, { ...admin, locale: "en" }), [`The LINE message wasn't sent. Please contact ${o.name} directly about approving the estimate.`]);
  const maintenance = await person(USERS.maintenance, "staff", "maintenance", null);
  assert.deepEqual(await note.approval(r, maintenance), [], "neither the line nor the name");
  await onlyStaff(who => note.approval(r, who), []);
  // Replaced: only the newer one counts. Decided: none.
  const newer = await estimate(r, version, 700_000);
  assert.deepEqual(await note.approval(r), [LINE]);
  assert.equal((await decideEstimate(o.session, { requestId: randomUUID(), versionId: newer, decision: "approved" })).status, "recorded");
  assert.deepEqual(await note.approval(r), []);

  await linkIs("notification_opt_in=false", o.contact);
  const no = await repair();
  await estimate(no);
  assert.deepEqual(await rows({ ticket: no.ticket }, "owner"), ["repair_approval_requested:suppressed/turned_off"]);
  assert.deepEqual(await note.approval(no), [], "the owner said no");
  await linkIsWell(o.contact);
  assert.deepEqual(line.pushes, [], "LINE isn't asked about this kind");
});
test("K5 reopened not sent", async () => {
  const r = await repair(), LINE = `${NOT_SENT}請直接告知${r.vendorName}本案已重開。`;
  await finishAndReopen(r);
  assert.deepEqual(await rows({ ticket: r.ticket }, "vendor"), ["vendor_case_reopened:withheld/line_not_sent"]);
  assert.deepEqual(await note.reopened(r), [LINE]);
  assert.deepEqual(await note.reopened(r, { ...admin, locale: "en" }), [`The LINE message wasn't sent. Please tell ${r.vendorName} directly that this repair was reopened.`]);
  await onlyStaff(who => note.reopened(r, who), []);
  await answerAgain(r);
  assert.deepEqual(await note.reopened(r), [LINE], "the tenant's answer doesn't tell the vendor");
  await cutOff(() => propose(r, LATE1));
  assert.deepEqual(await note.reopened(r), [], "the vendor offers a time");
  for (const end of [(x: Repair) => revokeVendorJob(admin, x.ticket, x.job), (x: Repair) => db.query("UPDATE maintenance_tickets SET status='cancelled' WHERE id=$1", [x.ticket])]) {
    const x = await repair();
    await finishAndReopen(x);
    assert.equal((await note.reopened(x)).length, 1);
    await end(x);
    assert.deepEqual(await note.reopened(x), []);
  }
  const bare = await repair({ linked: false });
  await finishAndReopen(bare);
  assert.deepEqual(await rows({ ticket: bare.ticket }, "vendor"), ["vendor_case_reopened:suppressed/not_connected"]);
  assert.deepEqual(await note.reopened(bare), []);
  const no = await repair();
  await linkIs("notification_opt_in=false", no.vendor);
  await finishAndReopen(no);
  assert.deepEqual(await rows({ ticket: no.ticket }, "vendor"), ["vendor_case_reopened:suppressed/turned_off"]);
  assert.deepEqual(await note.reopened(no), []);
  assert.deepEqual(line.pushes, []);
});
test("K6 record not sent", async () => {
  const LINE = recordLine(await nameOf()), first = await handover();
  assert.deepEqual(await rows({ source: first }), ["handover_published:withheld/line_not_sent"]);
  assert.deepEqual(await note.handover(first), [LINE]);
  assert.deepEqual(await note.handover(first, { ...admin, locale: "en" }), [`The LINE message wasn't sent. Please contact ${await nameOf()} directly about the handover record.`]);
  await onlyStaff(who => note.handover(first, who), []);
  const second = await handover();
  assert.deepEqual([await note.handover(first), await note.handover(second)], [[], [LINE]], "a newer version is sent");
  await reply(second, lease.user);
  assert.deepEqual(await note.handover(second), [], "the tenant has replied");
  await linkIs("notification_opt_in=false");
  try { assert.deepEqual(await note.handover(await handover()), [], "the tenant said no"); } finally { await linkIsWell(); }
  await linkIs("status='unlinked',unlinked_at=now(),notification_opt_in=false");
  try { const bare = await handover(); assert.deepEqual([await rows({ source: bare }), await note.handover(bare)], [["handover_published:suppressed/not_connected"], []]); }
  finally { await link(lease.contact, lease.user, "tenant"); }
  assert.deepEqual(line.pushes, []);
});

// L. The other kinds ----------------------------------------------------------------------------------------------------------------------------

test("L1 a kind that asks ends with a line", async () => {
  const o = await owner();
  await link(o.contact, o.user, "owner");
  const asked = await repair(), reopened = await repair();
  await estimate(asked);
  await finishAndReopen(reopened);
  const version = await handover();
  const ends = [...await rows({ ticket: asked.ticket }, "owner"), ...await rows({ ticket: reopened.ticket }, "vendor"), ...await rows({ source: version })];
  assert.deepEqual(ends, ["repair_approval_requested", "vendor_case_reopened", "handover_published"].map(kind => `${kind}:withheld/line_not_sent`), "with the save");
  assert.deepEqual(line.pushes, []);
});
test("L1 no line while the next run is still to decide, a line at the next load after it", async () => {
  const o = await owner(), asked = await repair(), reopened = await repair();
  await link(o.contact, o.user, "owner");
  let version = "";
  // The check fails at the save, so the message waits for the next run.
  await failing("app.line_now_end(uuid)", async () => { await estimate(asked); await finishAndReopen(reopened); version = await handover(); });
  const kinds = ["repair_approval_requested", "vendor_case_reopened", "handover_published"];
  const now = async () => [...await rows({ ticket: asked.ticket }, "owner"), ...await rows({ ticket: reopened.ticket }, "vendor"), ...await rows({ source: version })];
  const lines = async () => [await note.approval(asked), await note.reopened(reopened), await note.handover(version)].map(found => found.length);
  assert.deepEqual([await now(), await lines()], [kinds.map(kind => `${kind}:pending`), [0, 0, 0]], "it waits: staff read nothing");
  await run();
  assert.deepEqual([await now(), await lines()], [kinds.map(kind => `${kind}:withheld/line_not_sent`), [1, 1, 1]], "it is closed: the line is there");
  await run();
  await daily();
  assert.deepEqual(line.pushes, []);
});
for (const [kind, table, persona] of [["vendor_acceptance_recorded", "b119_vendor_acceptance_events", "vendor"], ["payment_report_edited", "b117_report_changes", "staff"],
  ["payment_report_withdrawn", "b117_report_changes", "staff"], ["tenant_joined", "invitations", "staff"]] as const) test(`L2 a kind that informs ends silently: ${kind}`, async () => {
  const r = await repair(), source = randomUUID();
  await db.query("BEGIN");
  const event = (await db.query("INSERT INTO app.b120_handoff_events(org_id,kind,source_table,source_id,lease_id,ticket_id) VALUES($1,$2,$3,$4,$5,$6) RETURNING id",
    [ORG_ID, kind, table, source, lease.id, persona === "vendor" ? r.ticket : null])).rows[0].id;
  const recipient = (await db.query(persona === "vendor"
    ? "INSERT INTO app.b120_handoff_recipients(org_id,event_id,persona,contact_id,preference_key) VALUES($1,$2,'vendor',$3,'handoff_result') RETURNING id"
    : `INSERT INTO app.b120_handoff_recipients(org_id,event_id,persona,member_id,member_org_id,principal_id,preference_key)
       SELECT $1,$2,'staff',m.id,m.org_id,m.user_id,'handoff_result' FROM org_members m WHERE m.org_id=$1 AND m.user_id=$3 RETURNING id`, [ORG_ID, event, persona === "vendor" ? r.vendor : USERS.manager])).rows[0].id;
  await db.query("INSERT INTO app.b120_handoff_deliveries(org_id,recipient_id) VALUES($1,$2)", [ORG_ID, recipient]);
  await db.query("COMMIT");
  await run();
  assert.deepEqual(await rows({ source }), [`${kind}:pending`], "it keeps its own way until it is over");
  await age({ source }, "73 hours");
  await run();
  assert.deepEqual(await rows({ source }), [`${kind}:suppressed/too_old`]);
  assert.deepEqual(line.pushes, []);
});

// M. What is stored -------------------------------------------------------------------------------------------------------------------------------

test("M1 the stored text is gone after 24 hours", async () => {
  const kept = async () => (await db.query("SELECT count(*)::int n FROM app.line_now_texts")).rows[0].n;
  line.answer = () => 500;
  const id = await paid(), { claim_id } = await row({ source: id });
  assert.equal(await kept(), 1);
  assert.doesNotMatch((await db.query("SELECT sealed FROM app.line_now_texts")).rows[0].sealed, /U[0-9a-f]{32}/, "sealed");
  // Its end can't be written, and every switch of ours is off.
  await db.query(`CREATE FUNCTION app.test_bad_row() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic'; END $$`);
  await age({ source: id }, "25 hours");
  await db.query(`CREATE TRIGGER test_bad_row BEFORE UPDATE ON app.b120_handoff_deliveries FOR EACH ROW WHEN (NEW.claim_id='${claim_id}') EXECUTE FUNCTION app.test_bad_row()`);
  try {
    await withEnv(Object.fromEntries(OUR_SWITCHES.map(key => [key, undefined])), run);
    assert.equal(await kept(), 0);
    await one(id, "pending");
  } finally { await db.query("DROP TRIGGER test_bad_row ON app.b120_handoff_deliveries"); await db.query("DROP FUNCTION app.test_bad_row()"); }
  // Nothing else is due.
  await run();
  await one(id, "withheld/line_unknown");
  assert.equal((await run()).due, false);
  await db.query("INSERT INTO app.line_now_texts(claim_id,link_id,sealed,stored_at) VALUES($1,$2,'v1:'||repeat('A',40),clock_timestamp()-interval '25 hours')", [claim_id, randomUUID()]);
  assert.equal((await run()).due, true);
  assert.equal(await kept(), 0);
  // It never outlives the connection it was sent to.
  await paid();
  assert.equal(await kept(), 1);
  await linkIs("status='unlinked',unlinked_at=now(),notification_opt_in=false");
  try { assert.equal(await kept(), 0); } finally { await linkIsWell(); }
});

test("M2 nothing of it in a log", async () => {
  const r = await repair();
  for (const answer of [() => 500, () => 400, () => tooMany(), lost]) { line.answer = answer; await paid(); await phone(r, LATE1); }
  await failing("app.line_now_answer(uuid,uuid,text)", () => paid());
  await withEnv({ LINE_RECIPIENT_ENCRYPTION_KEY: undefined }, () => paid());
  const logs = JSON.stringify(line.logs.map(l => l.map(x => x instanceof Error ? `${x.message} ${x.stack}` : x)));
  assert.ok(line.logs.length > 3, "something was logged");
  for (const secret of [people.get(lease.contact)!, people.get(r.vendor)!, it.company, it.property, await nameOf(), r.vendorName, r.token, r.ticket, "NT$", await at(LATE1), "synthetic-token"])
    assert.ok(!logs.includes(secret), secret);
});
