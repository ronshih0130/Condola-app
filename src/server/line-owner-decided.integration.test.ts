import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { decideOwnerPayment, ownerPendingPayments } from "./b062-owner-payments";
import { selectOwnerAccount, setOwnerPaymentFlags, syntheticOwner } from "./b062-owner-payments.test.fixture";
import { confirmPayment, rejectPayment } from "./domain";
import { ORG_ID } from "./ids";
import { ownerRecordSamePayment } from "./same-payment";
import { admin, coTenant, day, db, it, lease, leaseIs, line, lineNowWorld, link, orgFlags, payment, people, rows, run, settled, shown } from "./test-line-now";

// OWN-38-AC6, AC9 (line-push-v1-strings.md, section 1): when the owner decided on the payment themselves, the LINE message says 「屋主」.
// When staff recorded it for the owner, it names the company, as before.
lineNowWorld();
let owner: Awaited<ReturnType<typeof syntheticOwner>>;
async function toTheOwner() {
  if (owner) return;
  await setOwnerPaymentFlags(db, true);
  owner = await syntheticOwner(db, ORG_ID, "Synthetic collecting owner");
  await db.query("UPDATE property_owners SET ownership_bp=ownership_bp-1 WHERE org_id=$1 AND property_id=$2 AND ownership_bp>1", [ORG_ID, lease.property]);
  await db.query("INSERT INTO property_owners(org_id,property_id,owner_contact_id,ownership_bp,is_primary,effective_from) VALUES($1,$2,$3,1,false,current_date-365)", [ORG_ID, lease.property, owner.contact]);
  await selectOwnerAccount(db, ORG_ID, lease.property, lease.id, owner.contact);
}
async function byOwner(id: string, decision: "confirm" | "reject") {
  if (decision === "reject") return decideOwnerPayment(owner.session, "reject", { paymentId: id, reason: "Synthetic reason" });
  const listed = await ownerPendingPayments(owner.session, id);
  assert.ok(listed.state === "ready" && listed.rows[0]?.preview, JSON.stringify(listed));
  return decideOwnerPayment(owner.session, "confirm", { paymentId: id, version: listed.rows[0].preview.version,
    // These tests pay equal amounts on one lease, so the page asks, and the owner says that this is another payment.
    ...(listed.rows[0].recorded ? { recordedShown: listed.rows[0].recorded.shown } : {}) });
}
/** Staff record it for the owner, as the page asks them to say. */
const forTheOwner = async (id: string) => confirmPayment(admin, id, { recordedShown: await shown(id), proxyOwnerConfirmed: true });
async function nothingOwed() {
  const amount = Number((await db.query("SELECT coalesce(sum(balance_minor),0) n FROM invoices WHERE org_id=$1 AND lease_id=$2 AND status IN ('open','partially_paid')", [ORG_ID, lease.id])).rows[0].n);
  if (amount > 0) await forTheOwner(await payment({ report: true, amount }));
  await settled();
}
const month = Number(day(0).slice(5, 7)), months = () => [-1, 0].map(n => { const d = new Date(`${day(0).slice(0, 7)}-01T00:00:00Z`); d.setUTCMonth(d.getUTCMonth() + n); return d.toISOString().slice(0, 10); });
const english = new Intl.DateTimeFormat("en", { month: "long", timeZone: "UTC" }).format(new Date(`${day(0).slice(0, 7)}-01T00:00:00Z`));

for (const [locale, several, decision, wanted] of [
  ["zh-TW", false, "confirm", `屋主已確認你 ${month} 月的繳款 NT$10。`], ["zh-TW", true, "confirm", "屋主已確認你的繳款 NT$20。"],
  ["zh-TW", false, "reject", `屋主未能確認你 ${month} 月的繳款回報，請查看原因。`], ["zh-TW", true, "reject", "屋主未能確認你的繳款回報，請查看原因。"],
  ["en", false, "confirm", `The owner has confirmed your ${english} payment of NT$10.`], ["en", true, "reject", "The owner couldn't confirm your payment report. Please check the reason."],
] as const) test(`the owner decides: ${locale}, ${several ? "two months" : "one month"}, ${decision}`, async () => {
  await toTheOwner();
  await db.query("UPDATE contacts SET locale=$2 WHERE id=$1", [lease.contact, locale]);
  try {
    const id = await payment(several ? { periods: months() } : {});
    assert.deepEqual(await byOwner(id, decision), { ok: true });
    await settled();
    assert.deepEqual(await rows({ source: id }, "tenant"), [`payment_${decision === "confirm" ? "confirmed" : "rejected"}:sent`], JSON.stringify(line.logs));
    assert.deepEqual(line.pushes.map(push => push.text.split("\n").slice(0, 2)), [[wanted, locale === "en" ? "Open Condola" : "開啟租多啦"]]);
  } finally { await db.query("UPDATE contacts SET locale='zh-TW' WHERE id=$1", [lease.contact]); await link(lease.contact, lease.user, "tenant"); await nothingOwed(); }
});

for (const decision of ["confirm", "reject"] as const) test(`staff record it for the owner: ${decision}`, async () => {
  await toTheOwner();
  try {
    const id = await payment();
    if (decision === "confirm") await forTheOwner(id); else await rejectPayment(admin, id, "Synthetic reason", { quiet: true, bell: true });
    await settled();
    assert.deepEqual(line.pushes.map(push => push.text.split("\n")[0]), [decision === "confirm" ? `${it.company}已確認你 ${month} 月的繳款 NT$10。` : `${it.company}未能確認你 ${month} 月的繳款回報，請查看原因。`]);
  } finally { await nothingOwed(); }
});

test("only the payer gets it, once, and nobody else on the lease; also after they have moved out", async () => {
  await toTheOwner();
  const other = await coTenant();
  try {
    for (const ended of [false, true]) for (const decision of ["confirm", "reject"] as const) {
      const id = await payment();
      line.pushes = [];
      const decide = async () => { assert.deepEqual(await byOwner(id, decision), { ok: true }); await settled(); await run(); await run(); };
      if (ended) await leaseIs("status='ended',end_date=current_date-3", decide); else await decide();
      assert.deepEqual(line.pushes.map(push => push.to), [people.get(lease.contact)], `${decision}, ${ended ? "moved out" : "lives there"}`);
      assert.match(line.pushes[0].text, /^屋主/);
      assert.equal((await rows({ source: id }, "tenant")).length, 1);
      await nothingOwed();
    }
  } finally { await other.leave(); await nothingOwed(); }
});

test("the owner refuses a report that stands on no bill any more: the sentence without a month", async () => {
  await toTheOwner();
  await nothingOwed();
  const id = await payment({ report: true, amount: 700 });
  line.pushes = [];
  assert.deepEqual(await byOwner(id, "reject"), { ok: true });
  await settled();
  assert.deepEqual(line.pushes.map(push => push.text.split("\n")[0]), ["屋主未能確認你的繳款回報，請查看原因。"]);
});

test("the owner says it is the same payment as the one recorded: the report closes without a message", async () => {
  await toTheOwner();
  const first = await payment();
  assert.deepEqual(await byOwner(first, "confirm"), { ok: true });
  await settled();
  line.pushes = [];
  const again = await payment({ report: true }), listed = await ownerPendingPayments(owner.session, again);
  assert.ok(listed.state === "ready" && listed.rows[0]?.recorded, JSON.stringify(listed));
  assert.deepEqual(await ownerRecordSamePayment(owner.session, { paymentId: again, recordedShown: listed.rows[0].recorded.shown }), { ok: true });
  await settled();
  await run();
  assert.deepEqual([line.pushes, await rows({ source: again }, "tenant")], [[], []]);
});

test("a second decision about the same payment is refused and sends nothing", async () => {
  await toTheOwner();
  for (const decision of ["confirm", "reject"] as const) {
    const id = await payment();
    assert.deepEqual(await byOwner(id, decision), { ok: true });
    await settled();
    const sent = line.pushes.length;
    assert.equal((await decideOwnerPayment(owner.session, "reject", { paymentId: id, reason: "Synthetic second" })).ok, false, decision);
    await assert.rejects(rejectPayment(admin, id, "Synthetic second", { quiet: true, bell: true }));
    await settled();
    assert.equal(line.pushes.length, sent);
    assert.equal((await rows({ source: id }, "tenant")).length, 1);
  }
  await nothingOwed();
});

test("the company's switch for payment results is off: the owner's decision sends nothing, now and later", async () => {
  await toTheOwner();
  await orgFlags({ line_rent_push: false });
  try {
    for (const decision of ["confirm", "reject"] as const) assert.deepEqual(await byOwner(await payment(), decision), { ok: true });
    await settled();
  } finally { await orgFlags({ line_rent_push: true }); }
  await run();
  assert.deepEqual(line.pushes, []);
  await nothingOwed();
});

/** The database as it was before the migration: the undo script, and afterwards the migration once more. */
async function asBefore<T>(work: () => Promise<T>): Promise<T> {
  const file = "20261231235830_owner_decided_line.sql";
  await db.query(readFileSync(`scripts/rollback/${file}`, "utf8"));
  try { return await work(); } finally { await db.query(readFileSync(`supabase/migrations/${file}`, "utf8")); }
}
/** Everything the decision wrote for the bell and for Email, without the numbers and times that differ each time. */
async function bellAndEmail(id: string) {
  const bell = (await db.query(`SELECT n.kind,e.kind AS line,r.persona,r.contact_id::text,r.principal_user_id::text FROM app.b017_occurrences n
    JOIN app.b028_center_events e ON e.org_id=n.org_id AND e.neutral_source_id=n.id JOIN app.b028_center_recipients r ON r.org_id=e.org_id AND r.event_id=e.id
    WHERE n.payment_id=$1 ORDER BY 1,2,3,4`, [id])).rows;
  const second = (await db.query(`SELECT e.kind FROM app.b028_center_events e JOIN app.b120_handoff_events h ON h.org_id=e.org_id AND h.id=e.b120_event_id
    WHERE h.source_id=$1 AND h.kind<>'owner_payment_reported'`, [id])).rows;
  const source = (await db.query("SELECT kind,source FROM app.b010_source_events WHERE payment_id=$1", [id])).rows;
  const events = (await db.query("SELECT kind FROM app.b028_notification_events WHERE source_id=$1", [id])).rows;
  return { bell, second, source, events };
}
const everyEmail = async () => (await db.query("SELECT count(*)::int AS n FROM app.b028_delivery_attempts WHERE channel='email'")).rows[0].n as number;

for (const decision of ["confirm", "reject"] as const) test(`before and after the migration: ${decision}, the bell and Email are the same, and an older decision sends nothing`, async () => {
  await toTheOwner();
  await db.query("UPDATE contacts SET email='payer@example.invalid' WHERE id=$1", [lease.contact]);
  try {
    const emails = await everyEmail();
    const older = await payment();
    await asBefore(async () => { assert.deepEqual(await byOwner(older, decision), { ok: true }); await settled(); });
    assert.deepEqual(await rows({ source: older }, "tenant"), []);
    const newer = await payment();
    assert.deepEqual(await byOwner(newer, decision), { ok: true });
    await settled();
    await run();
    assert.deepEqual(await rows({ source: older }, "tenant"), [], "nothing for the older decision");
    assert.equal(line.pushes.length, 1);
    const wrote = await bellAndEmail(newer);
    assert.deepEqual(wrote, await bellAndEmail(older));
    assert.deepEqual([wrote.bell.length, wrote.second, wrote.events], [1, [], []], "one line in the bell, no Email");
    assert.equal(wrote.bell[0].contact_id, lease.contact);
    assert.equal(await everyEmail(), emails);
  } finally { await db.query("UPDATE contacts SET email=NULL WHERE id=$1", [lease.contact]); await nothingOwed(); }
});
