// MGT-236-AC14: an entry under 租客應補 that was recorded by mistake is voided. Real sending, real refunds, real reports, on a disposable clone.
// Amounts are whole NT$; the fee is 10 % of rent.
import assert from "node:assert/strict";
import { randomInt, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Client } from "pg";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { SettlementEditor } from "../components/v3/settlement-r3mo/editor";
import { loadR3mo } from "./b011-r3mo";
import { query, svc, tx } from "./db";
import { DEPOSIT_BILLS_FLAG } from "./deposit-settlement";
import { dbCodeOf } from "./domain";
import { bill, counted, type Home, issue, leave, left, type Months, one, raw, receiveDeposit, refund, saved, settledHome, settlement, shows, staff, startSettledOwner, topUp } from "./fixtures/settled-owner";
import { ORG_ID, USERS } from "./ids";
import { depositTopupView, voidDepositTopup } from "./mf3-deposit-topup";
import { openTopups } from "./open-topups";
import { sentSettlement } from "./sent-settlement";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { OrgRole, Session } from "./types";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const originalUrl = process.env.DATABASE_URL!, WHY = "Typed one zero too many";
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined, db: Client, m: Months;

test.before(async () => {
  clone = await cloneTestDatabase(); process.env.DATABASE_URL = clone.url; db = new Client({ connectionString: clone.url }); await db.connect();
  m = await startSettledOwner();
});
test.after(async () => { try { await db?.end(); await clone?.cleanup(); } finally { process.env.DATABASE_URL = originalUrl; } });

const signedIn = async (user: string, more: Partial<Session>): Promise<Session> => {
  const sessionId = randomUUID();
  await query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 day')", [sessionId, user, randomUUID()]);
  return { ...staff, userId: user, sessionId, ...more };
};
const colleague = (user: string, role: OrgRole) => signedIn(user, { role });
/** The entries of this lease, in the order recorded. */
const entries = async (x: Home) => (await query<{ id: string; amount: number }>("SELECT id::text,(amount_minor/100)::int AS amount FROM app.deposit_settlement_topups WHERE lease_id=$1 ORDER BY created_at", [x.lease])).rows;
const voiding = async (x: Home, topupId: string, session = staff, requestId: string = randomUUID(), reason = WHY) =>
  voidDepositTopup(session, { leaseId: x.lease, settlementId: (await raw(x)).settlementId, topupId, requestId, reason });
const voids = async (x: Home) => (await one<{ n: number }>("SELECT count(*)::int AS n FROM app.deposit_settlement_topup_voids WHERE lease_id=$1", [x.lease])).n;
const page = async (x: Home, session = staff) => { const read = await depositTopupView(session, x.lease); assert.equal(read.state, "ready", JSON.stringify(read)); return read.state === "ready" ? read.view : assert.fail(); };
/** Case 10: 20,000 of the owner's own cost on a deposit of 17,000. */
async function short(deposit = 17000, more: Parameters<typeof settledHome>[0] = {}) {
  const x = await settledHome({ deposit: 40000, received: deposit, ...more }); await leave(x, m.today);
  const s = await settlement(x); await s.type("repair", 20000, "owner"); saved(await s.send()); return { x, s };
}
const openAmount = async (x: Home) => { const read = await openTopups(staff); assert.equal(read.state, "ready"); return read.state === "ready" ? Number(read.rows.find(row => row.leaseId === x.lease)?.amountMinor ?? 0) / 100 : assert.fail(); };

test("case 10: 30,000 by mistake, 27,000 refunded, then voided: the owner keeps what the deposit paid, the tenant owes the rest", async () => {
  const { x } = await short(); await topUp(x, 30000, m.today); await refund(x, 27000, m.today);
  assert.deepEqual([await counted(x), await left(x), await openAmount(x)], [{ cost: 20000 }, 0, 0]); assert.deepEqual(await issue(x.owner, m.now), [0, 20000, 0, 0, 20000]);
  const [mistake] = await entries(x); assert.equal((await page(x)).entries[0].counted, true, "the question says that it has counted");
  assert.deepEqual(await voiding(x, mistake.id), { ok: true, replayed: false });
  assert.deepEqual([await counted(x), await left(x), await openAmount(x)], [{ cost: 17000 }, -30000, 30000]); assert.deepEqual(await shows(x.owner, m.next), [0, -3000, 0, 0, -3000]);
  // The right amount, the same day.
  await topUp(x, 3000, m.today); assert.deepEqual([await counted(x), await left(x)], [{ cost: 20000 }, -27000]); assert.deepEqual(await shows(x.owner, m.next), [0, 0, 0, 0, 0]);
  await topUp(x, 27000, m.today); assert.deepEqual([await counted(x), await left(x), await openAmount(x)], [{ cost: 20000 }, 0, 0]);
});

/** What the 退租結算 tab says under the deductions, from its own reader: the sum's rows and the link to the page with the entries. */
const tab = async (x: Home, session = staff) => {
  const initial = await loadR3mo(session, async () => x.lease); if (initial.state !== "ready") return initial.state;
  const runtime = globalThis as typeof globalThis & { React?: typeof React }, previous = runtime.React; runtime.React = React;
  try {
    const html = renderToStaticMarkup(React.createElement(SettlementEditor, { leaseId: x.lease, address: "A", tenant: "Tenant", owner: null, initial }));
    const figure = (label: string) => html.match(new RegExp(`<span>${label}</span><b>([^<]*)</b>`))?.[1] ?? null;
    return { owes: figure("租客應補"), back: figure("應退給租客"), links: [...html.matchAll(new RegExp(`<a [^>]*href="/m/leases/${x.lease}/settlement"[^>]*>([^<]*)</a>`, "g"))].map(found => found[1]) };
  } finally { runtime.React = previous; }
};
test("the tab leads to the entries once nothing is owed any more; after the void 3,000 is owed and can be recorded again", async () => {
  const { x } = await short(); assert.deepEqual(await tab(x), { owes: "NT$3,000", back: null, links: ["記錄已收"] });
  const { x: y } = await short(), over = { owes: null, back: "NT$27,000", links: ["查看收到的補款"] };
  for (const home of [x, y]) { await topUp(home, 30000, m.today); assert.deepEqual(await tab(home), over); }
  assert.equal(await tab(x, await colleague(USERS.maintenance, "maintenance")), "forbidden", "without pay.record there is no tab");
  await voiding(x, (await entries(x))[0].id);
  const again = { owes: "NT$3,000", back: null, links: ["記錄已收"] }; assert.deepEqual(await tab(x), again);
  // The figure is the same with the switch for bills closed, and for an app that doesn't ask for voided entries.
  await query("UPDATE platform_settings SET value=jsonb_set(value,'{enabled}','false') WHERE key=$1", [DEPOSIT_BILLS_FLAG]);
  try {
    assert.deepEqual([await tab(x), await tab(y)], [again, over]); await voiding(y, (await entries(y))[0].id); assert.deepEqual(await tab(y), again, "voided with the switch closed");
  } finally { await query("UPDATE platform_settings SET value=jsonb_set(value,'{enabled}','true') WHERE key=$1", [DEPOSIT_BILLS_FLAG]); }
  assert.deepEqual([await left(x), await left(y)], [-3000, -3000]);
});

test("rent: a voided entry takes its rent and its fee back in the next report, and nothing when no report had it yet", async () => {
  const home = async () => { const x = await settledHome({ deposit: 15000 }), rent = await bill(x, m.last, ["rent", 20000]); await leave(x, m.today); const s = await settlement(x); await s.take(rent); saved(await s.send()); await topUp(x, 5000, m.today); return x; };
  const x = await home(); await voiding(x, (await entries(x))[0].id); assert.deepEqual(await issue(x.owner, m.now), [15000, 0, 1500, 0, 13500], "never reported");
  const y = await home(); assert.deepEqual(await issue(y.owner, m.now), [20000, 0, 2000, 0, 18000]); await voiding(y, (await entries(y))[0].id);
  assert.deepEqual((await raw(y)).ownerReport!.open.map(row => [Number(row.rentMinor) / 100, Number(row.netMinor) / 100]), [[5000, 4500]]);
  // Without rent in the house there is nothing to take it from; the right entry puts it back.
  assert.deepEqual(await shows(y.owner, m.next), [0, 0, 0, 0, 0]); await topUp(y, 5000, m.today); assert.deepEqual(await shows(y.owner, m.next), [0, 0, 0, 0, 0]);
});

test("two months open: the void counts from the day the entry was received, in the same month; when that month has its report, in the next open one", async () => {
  const early = `${m.last}-28`, { x } = await short(); await topUp(x, 3000, early); assert.deepEqual([await shows(x.owner, m.last), await shows(x.owner, m.now)], [[0, 3000, 0, 0, 3000], [0, 17000, 0, 0, 17000]]);
  await voiding(x, (await entries(x))[0].id); assert.deepEqual([await issue(x.owner, m.last), await issue(x.owner, m.now)], [[0, 0, 0, 0, 0], [0, 17000, 0, 0, 17000]]);
  const { x: y } = await short(); await topUp(y, 3000, early); assert.deepEqual(await issue(y.owner, m.last), [0, 3000, 0, 0, 3000]);
  await voiding(y, (await entries(y))[0].id); assert.deepEqual([await issue(y.owner, m.now), await issue(y.owner, m.next)], [[0, 14000, 0, 0, 14000], [0, 0, 0, 0, 0]]);
});

test("voided after a correction had raised the rent: each month takes back its own, so the earlier report can be made, and then this month's (AC12)", async () => {
  await query("INSERT INTO platform_settings(key,value) VALUES('statement_money_check',jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text))) ON CONFLICT (key) DO UPDATE SET value=excluded.value", [ORG_ID]);
  await query("UPDATE organizations SET feature_flags=feature_flags||'{\"statement_money_check\":true}'::jsonb WHERE id=$1", [ORG_ID]);
  try {
    const x = await settledHome({ deposit: 0 }), nothing = [0, 0, 0, 0, 0], both = async () => [await shows(x.owner, m.last), await shows(x.owner, m.now)]; await leave(x, m.today);
    const s = await settlement(x); await s.type("rent", 1000, "rent"); await s.type("company", 4000, "company"); saved(await s.send());
    await topUp(x, 5000, `${m.last}-28`); await s.correct(() => s.change("rent", 5000));
    assert.deepEqual(await both(), [[1000, 0, 100, 0, 900], [4000, 0, 400, 0, 3600]]); await assert.rejects(issue(x.owner, m.now), /earlierReportMissing/);
    await voiding(x, (await entries(x))[0].id); assert.deepEqual([await counted(x), await both()], [{}, [nothing, nothing]]);
    assert.deepEqual(await issue(x.owner, m.last), nothing);
    // The right entry, received this month: the corrected 5,000 count once.
    await topUp(x, 5000, m.today); assert.deepEqual([await issue(x.owner, m.now), await issue(x.owner, m.next)], [[5000, 0, 500, 0, 4500], nothing]);
  } finally { await query("UPDATE organizations SET feature_flags=feature_flags||'{\"statement_money_check\":false}'::jsonb WHERE id=$1", [ORG_ID]); }
});

test("the bill that the settlement settled, payments and the ledger stay as they are; 應補 and the open list go up by the amount", async () => {
  const x = await settledHome({ deposit: 15000 }), rent = await bill(x, m.last, ["rent", 20000]); await leave(x, m.today);
  const s = await settlement(x); await s.take(rent); saved(await s.send()); await topUp(x, 2000, m.today); await topUp(x, 1000, m.today);
  const money = async () => (await one<{ all: unknown }>(`SELECT jsonb_build_array((SELECT to_jsonb(i) FROM invoices i WHERE i.id=$1),(SELECT jsonb_agg(to_jsonb(l) ORDER BY l.line_no) FROM invoice_lines l WHERE l.invoice_id=$1),
    (SELECT count(*) FROM payments WHERE lease_id=$2),(SELECT count(*) FROM ledger_transactions WHERE lease_id=$2),(SELECT count(*) FROM notifications WHERE org_id=$3)) AS all`, [rent, x.lease, ORG_ID])).all;
  const before = await money(); assert.deepEqual([await left(x), await openAmount(x)], [-2000, 2000]);
  await voiding(x, (await entries(x))[1].id);
  assert.deepEqual(await money(), before, "and nobody is told"); assert.deepEqual([await left(x), await openAmount(x)], [-3000, 3000]);
});

test("who may: 管理員 and 會計; the server refuses 經理 and 維修, with nothing stored; so does the gateway itself", async () => {
  const { x } = await short(); await topUp(x, 30000, m.today); const [entry] = await entries(x), settled = (await raw(x)).settlementId;
  for (const [user, role] of [[USERS.manager, "manager"], [USERS.maintenance, "maintenance"]] as const) {
    const who = await colleague(user, role); assert.deepEqual(await voiding(x, entry.id, who), { ok: false, reason: "forbidden" });
    await assert.rejects(svc(user, async client => {
      await client.query("SELECT set_config('app.active_org_id',$1,true),set_config('app.env','live',true)", [ORG_ID]);
      return client.query("SELECT app.b011_void_topup($1,$1,'live',$2,$3,$4,$5,$6,$7)", [ORG_ID, who.sessionId, randomUUID(), x.lease, settled, entry.id, WHY]);
    }), (error: unknown) => dbCodeOf(error) === "42501" || /forbidden/.test(String(error)), role);
  }
  assert.equal((await page(x, await colleague(USERS.manager, "manager"))).canVoid, false); assert.equal(await voids(x), 0);
  const accountant = await colleague(USERS.accountant, "accountant"); assert.equal((await page(x, accountant)).canVoid, true); assert.deepEqual(await voiding(x, entry.id, accountant), { ok: true, replayed: false });
  // Nobody reaches the table, and only the server's own role the function.
  for (const role of ["anon", "authenticated", "service_role"]) {
    const { t, f } = await one<{ t: boolean; f: boolean }>(`SELECT has_table_privilege($1,'app.deposit_settlement_topup_voids','SELECT,INSERT,UPDATE,DELETE') AS t,
      has_function_privilege($1,'app.b011_void_topup(uuid,uuid,text,uuid,uuid,uuid,uuid,uuid,text)','EXECUTE') AS f`, [role]);
    assert.deepEqual([t, f], [false, role === "service_role"], role);
  }
  await assert.rejects(db.query("UPDATE app.deposit_settlement_topup_voids SET reason='x'"));
});

test("a reason is required; the same request twice and two people at once void once; another lease's entry is refused", async () => {
  const { x } = await short(); await topUp(x, 30000, m.today); const [entry] = await entries(x);
  assert.deepEqual(await voiding(x, entry.id, staff, randomUUID(), "   "), { ok: false, reason: "invalid" });
  const { x: other } = await short(); assert.deepEqual(await voiding(other, entry.id), { ok: false, reason: "failed" }); assert.equal(await voids(x), 0);
  const accountant = await colleague(USERS.accountant, "accountant");
  const both = await Promise.all([voiding(x, entry.id), voiding(x, entry.id, accountant)]);
  assert.deepEqual(both.map(r => r.ok).sort(), [false, true]); assert.ok(both.some(r => !r.ok && r.reason === "conflict"), JSON.stringify(both)); assert.equal(await voids(x), 1);
  const { x: y } = await short(); await topUp(y, 3000, m.today); const [right] = await entries(y);
  const request = randomUUID();
  assert.deepEqual([await voiding(y, right.id, staff, request), await voiding(y, right.id, staff, request), await voiding(y, right.id, staff, request, "Another reason")],
    [{ ok: true, replayed: false }, { ok: true, replayed: true }, { ok: false, reason: "conflict" }]);
  assert.equal(await left(y), -3000); assert.equal((await query("SELECT 1 FROM audit_log WHERE event_type='deposit_settlement_topup_voided' AND row_id=$1", [right.id])).rowCount, 1);
});

/** What the app before this one asks and how it reads the answer: three fields an entry, and a sum that must be 已補. */
const older = (x: Home, user = staff) => svc(user.userId, async client => {
  await client.query("SELECT set_config('app.active_org_id',$1,true),set_config('app.env','live',true)", [ORG_ID]);
  const v = (await client.query<{ r: { owedMinor: string; paidMinor: string; entries: Record<string, string>[] } | null }>("SELECT app.b011_topup_view($1,$1,'live',$2,'staff',$3) AS r", [ORG_ID, user.sessionId, x.lease])).rows[0].r;
  if (v === null) return null;
  assert.ok(v.entries.length > 0 || Number(v.owedMinor) > 0, "an empty answer would break its page");
  for (const row of v.entries) assert.deepEqual(Object.keys(row).sort(), ["amountMinor", "id", "receivedOn"]);
  assert.equal(String(v.entries.reduce((sum, row) => sum + Number(row.amountMinor), 0)), v.paidMinor);
  return v.entries.map(row => Number(row.amountMinor) / 100);
});
test("the app before this one still reads the page, also when the voided entry is the only one and nothing is owed", async () => {
  const { x, s } = await short(); await topUp(x, 1000, m.today); await topUp(x, 30000, m.today); await voiding(x, (await entries(x))[1].id);
  assert.deepEqual(await older(x), [1000]); assert.equal(((await raw(x)) as unknown as { topups: unknown[] }).topups.length, 1);
  await voiding(x, (await entries(x))[0].id); assert.deepEqual(await older(x), []);
  await s.correct(() => s.change("repair", 17000)); assert.equal(await left(x), 0); assert.equal(await older(x), null);
  const now = await page(x); assert.deepEqual([now.owedMinor, now.paidMinor, now.entries.length], ["0", "0", 2]);
});

test("the tenant and the owner get the amount and the mark; the reason and the name aren't in what is sent to them", async () => {
  const contact = async (user: string) => (await one<{ id: string }>("SELECT id::text FROM contacts WHERE org_id=$1 AND user_id=$2 AND archived_at IS NULL", [ORG_ID, user])).id;
  const { x } = await short(17000, { owner: await contact(USERS.owner) }); await query("UPDATE lease_parties SET contact_id=$2 WHERE lease_id=$1", [x.lease, await contact(USERS.tenant)]);
  await topUp(x, 30000, m.today); await voiding(x, (await entries(x))[0].id);
  const name = (await one<{ name: string }>("SELECT display_name AS name FROM profiles WHERE id=$1", [staff.userId])).name;
  const mine = (await page(x)).entries[0].voided; assert.deepEqual(mine, { reason: WHY, by: name, on: m.today });
  for (const [user, kind] of [[USERS.tenant, "tenant"], [USERS.owner, "owner"]] as const) {
    const session = await signedIn(user, { kind, role: null, leaseId: kind === "tenant" ? x.lease : null });
    const read = await sentSettlement(session, x.lease); assert.equal(read.state, "ready", JSON.stringify(read)); if (read.state !== "ready") return;
    assert.deepEqual(read.view.topups, [{ amountMinor: "3000000", on: m.today, voided: true }]); assert.deepEqual((await page(x, session)).entries.map(row => row.voided), [true]);
    // The gateways' own answers, before the page picks anything.
    const answers = await svc(user, async client => {
      await client.query("SELECT set_config('app.active_org_id',$1,true),set_config('app.env','live',true),set_config('app.deposit_voided_entries','1',true)", [ORG_ID]);
      return JSON.stringify((await client.query("SELECT app.b011_view($1,$1,'live',$2,$3,$4) AS a, app.b011_topup_view($1,$1,'live',$2,$3,$4) AS b", [ORG_ID, session.sessionId, kind, x.lease])).rows);
    });
    assert.ok(answers.includes('"voided":true')); for (const hidden of [WHY, "reason", staff.userId, ...(name ? [`"by"`] : [])]) assert.ok(!answers.includes(hidden), `${kind}: ${hidden}`);
  }
});

/** Rules in one place, without a database: what is left of each sum of money. A voided entry goes with the refunds paid out of it. */
type Step = { what: "entry" | "refund"; amount: number } | { what: "void"; entry: number };
function moneyLeft(deposit: number, steps: Step[]) {
  const rest = [deposit]; let missing = 0;
  for (const step of steps) {
    if (step.what === "void") rest[step.entry + 1] = 0;
    else if (step.what === "entry") { const makes = Math.min(missing, step.amount); missing -= makes; rest.push(step.amount - makes); }
    else { missing += step.amount; for (let i = rest.length - 1; i >= 0; i--) { const part = Math.min(missing, rest[i]); missing -= part; rest[i] -= part; } }
  }
  return rest.reduce((sum, part) => sum + part, 0);
}
test("random orders of receipts, refunds, entries, corrections and voids on the real functions", async () => {
  const pick = <T,>(list: readonly T[]) => list[randomInt(list.length)];
  for (let round = 0; round < 8; round++) {
    let deposit = 1000 * randomInt(1, 12), out = 0; const steps: Step[] = [], added: { amount: number; gone: boolean }[] = [], log = [`deposit ${deposit}`];
    const amounts = { rent: 1000 * randomInt(1, 9), owner: 1000 * randomInt(1, 5), company: 1000 * randomInt(1, 5) };
    const x = await settledHome({ deposit: 40000, received: deposit }); await leave(x, m.today); const s = await settlement(x);
    for (const part of ["company", "owner", "rent"] as const) await s.type(part, amounts[part], part); saved(await s.send());
    for (let step = 0; step < 11; step++) {
      const due = await left(x), standing = added.flatMap((entry, n) => entry.gone ? [] : [n]), what = pick(["receipt", "refund", "refund", "entry", "entry", "correction", "void", "void"]);
      if (what === "receipt" && deposit < 38000) { const more = 1000 * randomInt(1, 3); await receiveDeposit(x, more); deposit += more; await s.correct(async () => {}); log.push(`receipt ${more}`); }
      else if (what === "refund" && due > 0) { const amount = pick([due, Math.min(due, 1000)]); await refund(x, amount, m.today); out += amount; steps.push({ what, amount }); log.push(`refund ${amount}`); }
      else if (what === "entry" && due < 0) { const amount = 1000 * randomInt(1, 20); await topUp(x, amount, m.today); added.push({ amount, gone: false }); steps.push({ what, amount }); log.push(`entry ${amount}`); }
      else if (what === "correction") { const part = pick(["rent", "owner", "company"] as const), amount = 1000 * randomInt(1, 9); await s.correct(() => s.change(part, amount)); amounts[part] = amount; log.push(`${part} ${amount}`); }
      else if (what === "void" && standing.length) { const n = pick(standing); assert.ok((await voiding(x, (await entries(x))[n].id)).ok); added[n].gone = true; steps.push({ what, entry: n }); log.push(`void ${n}`); }
      else continue;
      const all = amounts.rent + amounts.owner + amounts.company, stands = added.reduce((sum, entry) => sum + (entry.gone ? 0 : entry.amount), 0), money = moneyLeft(deposit, steps), told = log.join(", ");
      const covered = Math.min(all, money), rent = Math.min(covered, amounts.rent), cost = Math.min(covered - rent, amounts.owner);
      assert.deepEqual(await counted(x), { ...cost && { cost }, ...rent && { rent } }, told); assert.equal(await left(x), deposit - all - out + stands, told);
      // The limits, whatever the replay above says.
      assert.ok(covered >= 0 && covered <= all && money <= deposit + stands, told); if (!added.some(entry => entry.gone)) assert.equal(covered, Math.min(all, Math.max(0, deposit - out + stands)), told);
    }
  }
});

test("two at once: a report issued or a refund recorded while an entry is voided: no circle, and every amount stands in exactly one report", async () => {
  const again = async <T,>(work: () => Promise<T>): Promise<T> => { for (;;) { try { return await work(); } catch (error) { const code = dbCodeOf(error); assert.ok(code === "40001" || code === "55P03", String(code ?? error)); } } };
  /** The page's own answer for a wrong moment is 「沒有存成功」; staff press again with the same request. */
  const press = async (x: Home, id: string) => { const request = randomUUID(); for (let n = 0; n < 20; n++) { const r = await voiding(x, id, staff, request); if (r.ok) return; assert.equal(r.reason, "failed"); } assert.fail("never stored"); };
  for (let round = 0; round < 4; round++) {
    const { x } = await short(); await topUp(x, 3000, m.today); const [entry] = await entries(x);
    await Promise.all([press(x, entry.id), again(() => issue(x.owner, m.now))]);
    const figures = [await issue(x.owner, m.now), await issue(x.owner, m.next)]; assert.equal(figures.reduce((sum, row) => sum + row[4], 0), 17000, JSON.stringify(figures));
  }
  for (let round = 0; round < 4; round++) {
    const { x } = await short(); await topUp(x, 5000, m.today); const [entry] = await entries(x);
    const [, paid] = await Promise.all([press(x, entry.id), refund(x, 2000, m.today).then(() => 2000, () => 0)]);
    // Whichever came first: the refund went out of the entry that is gone, or it was refused because nothing was due any more.
    assert.deepEqual([await counted(x), await left(x)], [{ cost: 17000 }, -3000 - paid]);
  }
});

test("the undo refuses once an entry is voided", async () => {
  await assert.rejects(db.query(readFileSync("scripts/rollback/20261231235870_void_deposit_topup.sql", "utf8")), /voided entries; undoing would count them again/); await db.query("ROLLBACK");
  assert.equal((await tx(staff.userId, client => client.query("SELECT 1"), { orgId: ORG_ID, environment: "live" })).rowCount, 1);
});
