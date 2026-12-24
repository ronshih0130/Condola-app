import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test, { mock } from "node:test";
import nextHeaders from "next/headers";
import React from "react";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { prerenderToNodeStream } from "react-dom/static";
import TenantHistoryPage from "../app/t/history/[leaseId]/page";
import { GET as openLease } from "../app/t/lease/open/route";
import TenantPayPage from "../app/t/pay/page";
import TenantRepairPage from "../app/t/repair/page";
import { cookieName, LEASE_COOKIE, ORG_COOKIE, PORTAL_ROLE_COOKIE, SESSION_COOKIE } from "../lib/cookie-names";
import { buildStoredConsent } from "./consent";
import { consentNextPath } from "./consent-gate";
import { rejectPayment } from "./domain";
import { ORG2_ID, ORG_ID } from "./ids";
import { oneEntry, throughLine } from "./test-line-entry";
import { admin, askLine, confirm, coTenant, day, db, LATE1, lease, leaseIs, line, lineNowWorld, nameOf, NOT_SENT, note, nothingOwed, ON, orgFlags, payLine, payment, people, propose, repair, reporting, renewed, rows, setPlatform, settled, staffPhone } from "./test-line-now";
import { approveVendorSharing } from "./vendor-repair";

// PLT-55 / G4: the button of a payment result opens a page on which its payer can read that result: also somebody who may live
// there without having signed, and also after moving out. The real pages and their real readers. Synthetic people.
lineNowWorld();
const jar = new Map<string, string>(), runtime = globalThis as typeof globalThis & { React?: typeof React }, before = runtime.React;
test.before(async () => {
  runtime.React = React;
  mock.method(nextHeaders, "cookies", async () => ({ get: (key: string) => jar.has(key) ? { value: jar.get(key)! } : undefined,
    set: () => {}, delete: () => {}, has: (key: string) => jar.has(key), getAll: () => [] }) as never);
  mock.method(nextHeaders, "headers", async () => new Headers({ "x-pathname": "/t/pay" }) as never);
});
test.after(() => { mock.restoreAll(); runtime.React = before; });
test.beforeEach(async () => {
  await orgFlags({ tenant_payment_history: true });
  await setPlatform("tenant_payment_history", ON);
});

type Person = { contact: string; user: string };
/** Signed in to the app with this account, right after a sign-in with LINE: no lease is chosen, unless `chosen` names one. */
async function signIn(who: Person, chosen?: string) {
  const token = randomUUID();
  await db.query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')", [randomUUID(), who.user, createHash("sha256").update(token).digest("hex")]);
  await agrees(who.user);
  jar.clear();
  for (const [key, value] of [[SESSION_COOKIE, token], [ORG_COOKIE, ORG_ID], [PORTAL_ROLE_COOKIE, "tenant"]]) jar.set(cookieName(key), value);
  if (chosen) jar.set(cookieName(LEASE_COOKIE), chosen);
}
/** This account has accepted the terms. */
async function agrees(user: string) {
  const consent = buildStoredConsent("portal");
  await db.query("INSERT INTO consents(user_id,accepted_at,terms_version,privacy_version,source) VALUES($1,$2,$3,$4,$5)", [user, consent.accepted_at, consent.terms_version, consent.privacy_version, consent.source]);
}
/** This person presses the button in LINE, signed in nowhere: through LINE's entry to the page the button names. */
async function pressed(who: Person, m: { link: string; next: string; name: string }) {
  jar.clear();
  await agrees(who.user);
  assert.equal(await throughLine(m.link, people.get(who.contact)!, jar), m.next, m.name);
  return opened(m.next);
}
/** The page behind this address as text, wherever it leads, and every address on the way. */
async function opened(path: string): Promise<{ at: string; text: string; way: string[] }> {
  const way: string[] = [];
  for (let i = 0; i < 4; i++) {
    const url = new URL(path, "https://staging.condola.app"), query = Promise.resolve(Object.fromEntries(url.searchParams)), history = /^\/t\/history\/([^/]+)$/.exec(url.pathname);
    way.push(url.pathname);
    // The pages that say 「…」 without a matter of their own: the choice of a lease, and "you may no longer open this".
    if (url.pathname === "/t" || url.pathname === "/t/notifications") return { at: url.pathname + url.search, text: "", way };
    if (url.pathname === "/t/lease/open") {
      const answer = await openLease(new Request(url));
      for (const set of answer.headers.getSetCookie()) {
        const [, key, value] = /^([^=]+)=([^;]*)/.exec(set)!;
        if (value && !/Max-Age=0/i.test(set)) jar.set(key, value); else jar.delete(key);
      }
      path = answer.headers.get("location")!;
      continue;
    }
    assert.ok(url.pathname === "/t/pay" || url.pathname === "/t/repair" || history, `no page is known for ${url.pathname}`);
    try {
      const node = url.pathname === "/t/repair" ? await TenantRepairPage({ searchParams: query }) : history ? await TenantHistoryPage({ params: Promise.resolve({ leaseId: history[1] }), searchParams: query }) : await TenantPayPage({ searchParams: query });
      const router = { back() {}, forward() {}, refresh() {}, push() {}, replace() {}, prefetch() {} } as never;
      const { prelude } = await prerenderToNodeStream(<AppRouterContext.Provider value={router}>{node as React.ReactNode}</AppRouterContext.Provider>);
      let html = ""; for await (const chunk of prelude) html += chunk.toString();
      return { at: url.pathname, way, text: html.replace(/<(script|style)[\s\S]*?<\/\1>/g, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ") };
    } catch (error) {
      const target = /^NEXT_REDIRECT;[a-z]+;([^;]+);\d+;$/.exec(String((error as { digest?: string }).digest));
      if (!target) throw error;
      path = target[1];
    }
  }
  throw new Error("too many redirects");
}
/** One confirmed and one refused result: each message arrives, and its button opens the result. */
async function readsBoth(who: Person, where: RegExp) {
  for (const result of ["confirmed", "refused"] as const) {
    line.pushes = [];
    const id = await payment({ contact: who.contact, user: who.user, amount: 700 }), reason = `Synthetic reason ${randomUUID().slice(0, 8)}`;
    if (result === "confirmed") assert.equal((await confirm(id)).status, "confirmed"); else await rejectPayment(admin, id, reason, { quiet: true, bell: true });
    await settled();
    assert.deepEqual([await rows({ source: id }), line.pushes.map(p => p.to)], [[`payment_${result === "confirmed" ? "confirmed" : "rejected"}:sent`], [people.get(who.contact)]]);
    const m = button(who, result);
    assert.equal(new URL(m.next, "https://staging.condola.app").searchParams.get("payment"), id);
    const page = await pressed(who, m);
    assert.match(page.at, where);
    if (result === "confirmed") assert.ok(page.text.includes("已確認") && /NT\$ ?7(?![\d,])/.test(page.text), `${result}, ${page.at}: ${page.text}`);
    else assert.ok(page.text.includes(reason), `${result}, ${page.at}: ${page.text}`);
  }
}

for (const role of ["co_tenant", "occupant"] as const) {
  const name = role === "occupant" ? "may live there without having signed" : "signed";
  test(`the lease is running, the payer ${name}`, async () => {
    const t = await coTenant(role);
    try { await readsBoth(t, /^\/t\/pay$/); } finally { await t.leave(); }
  });
  test(`the lease has ended, the payer ${name}`, async () => {
    const t = await coTenant(role);
    try { await leaseIs("status='ended',end_date=current_date-3", () => readsBoth(t, new RegExp(`^/t/history/${lease.id}$`))); } finally { await t.leave(); }
  });
  test(`the next lease runs without the payer, who ${name}`, async () => {
    const t = await coTenant(role);
    try {
      await leaseIs("end_date=current_date-10", async () => {
        const next = (await db.query(`INSERT INTO leases(org_id,property_id,unit_id,target_room_id,previous_lease_id,status,start_date,currency,rent_amount_minor)
          SELECT org_id,property_id,unit_id,target_room_id,id,'active',current_date-9,currency,rent_amount_minor FROM leases WHERE id=$1 RETURNING id::text`, [lease.id])).rows[0].id as string;
        await db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [ORG_ID, next, lease.contact]);
        assert.equal((await db.query("SELECT app.b088_lives_there($1,$2,$3) yes", [ORG_ID, lease.id, t.contact])).rows[0].yes, false);
        try { await readsBoth(t, /^\/t\/pay$/); } finally { await db.query("UPDATE leases SET status='cancelled' WHERE id=$1", [next]); }
      });
    } finally { await t.leave(); }
  });
}

/** The address behind the button of the last message to this person. */
function button(who: Person, name: string) {
  const link = line.pushes.filter(p => p.to === people.get(who.contact)).at(-1)!.text.split("\n").find(l => l.startsWith("https://"))!;
  return { name, link, next: new URL(link).searchParams.get("next")! };
}
/** The bills of last month and of this one. */
const lastMonths = () => [-1, 0].map(n => { const d = new Date(`${day(0).slice(0, 7)}-01T00:00:00Z`); d.setUTCMonth(d.getUTCMonth() + n); return d.toISOString().slice(0, 10); });
/** One message of each kind that asks or tells the tenant, on the lease that is `lease` now: the button, and what only its page says. */
async function everyButton(who: Person) {
  const all: { name: string; link: string; next: string; says: string[] }[] = [];
  const add = async (name: string, says: string[]) => { await settled(); all.push({ ...button(who, name), says }); };
  await reporting(who, async () => {
    const paid = await payment({ amount: 700 }), refused = await payment({ amount: 800 }), reason = `Synthetic reason ${randomUUID().slice(0, 8)}`;
    assert.equal((await confirm(paid)).status, "confirmed"); await add("confirmed", ["已確認"]);
    await rejectPayment(admin, refused, reason, { quiet: true, bell: true }); await add("not accepted", [reason]);
    // Two months at once, and a report about nothing that is owed: the button names no month.
    await nothingOwed();
    const both = await payment({ periods: lastMonths() });
    assert.equal((await confirm(both)).status, "confirmed"); await add("confirmed, two months", ["已確認"]);
    await nothingOwed();
    const nothing = await payment({ report: true, amount: 900 }), other = `Synthetic reason ${randomUUID().slice(0, 8)}`;
    await rejectPayment(admin, nothing, other, { quiet: true, bell: true }); await add("not accepted, nothing owed", [other]);
    for (const [id, m] of [[both, all[2]], [nothing, all[3]]] as const) assert.equal(m.next, `/t/pay?lease=${lease.id}&payment=${id}`);
    for (const [name, tell] of [["the question", r => propose(r, LATE1)], ["the vendor picked a time", r => propose(r, SOON)], ["a phone call", r => staffPhone(r, LATE1)]] as [string, (r: Awaited<ReturnType<typeof repair>>) => Promise<unknown>][]) {
      const r = await repair(), title = `Synthetic repair ${randomUUID().slice(0, 8)}`;
      await db.query("UPDATE maintenance_tickets SET title=$2 WHERE id=$1", [r.ticket, title]);
      await tell(r); await add(name, [title]);
    }
  });
  return all;
}
/** 11:00 in Taipei in two days: inside the hours the tenant offered. */
const SOON = `${day(2)}T03:00:00.000Z`;
/** Another home of the same person in this company, with a running lease. `work` runs with it as `lease`. */
async function another(who: Person) {
  const unit = (await db.query("INSERT INTO units(org_id,property_id,label) VALUES($1,$2,$3) RETURNING id::text", [ORG_ID, lease.property, `Synthetic ${randomUUID().slice(0, 6)}`])).rows[0].id as string;
  const id = (await db.query(`INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,start_date,currency,rent_amount_minor)
    SELECT org_id,property_id,$2,$2,'active',start_date,currency,rent_amount_minor FROM leases WHERE id=$1 RETURNING id::text`, [lease.id, unit])).rows[0].id as string;
  await db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [ORG_ID, id, who.contact]);
  return { id, there: async <T,>(work: () => Promise<T>) => { const before = { ...lease }; Object.assign(lease, { id, unit, room: null }); try { return await work(); } finally { Object.assign(lease, before); } },
    gone: () => db.query("UPDATE leases SET status='cancelled' WHERE id=$1", [id]) };
}
const reads = (page: { text: string }, says: string[], what: string) => { for (const word of says) assert.ok(page.text.includes(word), `${what}: ${word} is missing in ${page.text}`); };

/** How people come in from LINE: a page of its own for each kind of person as today, or one page for all of them. */
const ENTRIES = [["a page for each kind of person", <T,>(_: string[], work: () => Promise<T>) => work()], ["one page for everybody", oneEntry]] as const;
for (const [entry, during] of ENTRIES) {
  test(`one home, ${entry}: every button goes through LINE's entry and opens its page at once, for the main tenant and somebody who may live there`, async () => {
    const t = await coTenant("occupant"), main = { contact: lease.contact, user: lease.user };
    try {
      await during([lease.contact, t.contact], async () => {
        for (const who of [main, t]) for (const m of await everyButton(who)) {
          assert.equal(new URL(m.link).searchParams.get("portal"), entry === "one page for everybody" ? "tenant" : null);
          const page = await pressed(who, m);
          reads(page, m.says, m.name);
          assert.equal(page.way.length, 1, `${m.name}: ${page.way}`);
        }
      });
    } finally { await t.leave(); }
  });
  for (const terms of ["not accepted yet", "accepted in an older version"] as const) test(`terms ${terms}, ${entry}: the way leads over the terms to the page the button names`, async () => {
    const t = await coTenant("occupant");
    try {
      await during([lease.contact, t.contact], async () => {
        const all = await everyButton(t);
        assert.equal(all.filter(m => m.next.startsWith("/t/pay?") && !m.next.includes("month=")).length, 2, "two of them name no month");
        for (const m of all) {
          await db.query("DELETE FROM consents WHERE user_id=$1", [t.user]);
          if (terms !== "not accepted yet") await db.query("INSERT INTO consents(user_id,accepted_at,terms_version,privacy_version,source) VALUES($1,now()-interval '1 year','2020-01-01','2020-01-01','portal')", [t.user]);
          jar.clear();
          const way = await throughLine(m.link, people.get(t.contact)!, jar);
          assert.ok(way, `${m.name}: the entry goes on`);
          const over = new URL(way, "https://staging.condola.app");
          assert.deepEqual([over.pathname, consentNextPath(over.searchParams.get("next")!, "/t")], ["/consent/portal", m.next], m.name);
          await agrees(t.user);
          reads(await opened(m.next), m.says, m.name);
        }
      });
    } finally { await t.leave(); }
  });
  test(`the vendor, ${entry}: the buttons of a new job and of a confirmed time open that job`, () => during([lease.contact], async () => {
    const given = await repair({ shared: false, accepted: false }), agreed = await repair();
    await approveVendorSharing(admin, given.ticket, given.job, { description: "Synthetic", attachmentIds: [] });
    await staffPhone(agreed, LATE1);
    await settled();
    for (const r of [given, agreed]) {
      const link = line.pushes.filter(p => p.to === people.get(r.vendor)).map(p => p.text.split("\n").at(-1)!);
      assert.equal(link.length, 1);
      assert.equal(await throughLine(link[0], people.get(r.vendor)!, new Map()), `/v/${r.token}`);
    }
  }));
  test(`${entry}: a message whose page the entry doesn't know ends at once, and staff read the line`, () => during([lease.contact], async () => {
    const r = await repair(), id = await payment();
    await db.query("ALTER FUNCTION app.b120_context(uuid,uuid,boolean) RENAME TO b120_context_away");
    try {
      await db.query(`CREATE FUNCTION app.b120_context(p_org uuid,p_recipient uuid,p_env_v2 boolean) RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,pg_temp
        AS $$ SELECT c||jsonb_build_object('destination',(c->>'destination')||'&other=1') FROM app.b120_context_away(p_org,p_recipient,p_env_v2) c $$`);
      await db.query("GRANT EXECUTE ON FUNCTION app.b120_context(uuid,uuid,boolean) TO service_role");
      assert.equal((await confirm(id)).status, "confirmed");
      await propose(r, LATE1);
      await settled();
    } finally {
      await db.query("DROP FUNCTION IF EXISTS app.b120_context(uuid,uuid,boolean)");
      await db.query("ALTER FUNCTION app.b120_context_away(uuid,uuid,boolean) RENAME TO b120_context");
    }
    assert.deepEqual([await rows({ source: id }), await rows({ ticket: r.ticket }, "tenant")], [["payment_confirmed:withheld/line_not_sent"], ["visit_proposed:withheld/line_not_sent"]]);
    assert.deepEqual([await note.payment(id), await note.question(r)], [payLine(NOT_SENT, await nameOf()), askLine(NOT_SENT, await nameOf())]);
    assert.deepEqual(line.pushes, []);
  }));
}
test("the lease has ended, the payer is the main tenant", () => leaseIs("status='ended',end_date=current_date-3", () => readsBoth({ contact: lease.contact, user: lease.user }, new RegExp(`^/t/history/${lease.id}$`))));

/** Every button opens the lease its message is about, with none, the other one or this one chosen. */
async function opensItsOwn(who: Person, one: { id: string; all: Awaited<ReturnType<typeof everyButton>> }, two: typeof one) {
  for (const [mine, not] of [[one, two], [two, one]]) for (const m of mine.all) for (const chosen of [undefined, not.id, mine.id]) {
    if (chosen) await signIn(who, chosen);
    const page = await (chosen ? opened(m.next) : pressed(who, m)), what = `${m.name}, ${chosen === undefined ? "none" : chosen === not.id ? "the other one" : "this one"} chosen`;
    reads(page, m.says, what);
    assert.deepEqual([jar.get(cookieName(LEASE_COOKIE)), page.way.length], [mine.id, chosen === mine.id ? 1 : 3], `${what}: ${page.way}`);
  }
}
test("two homes with a matter each: every button opens its own, right after a sign-in and with the other home chosen", async () => {
  const t = await coTenant(), second = await another(t);
  try {
    const first = await everyButton(t), other = await second.there(() => everyButton(t));
    await opensItsOwn(t, { id: lease.id, all: first }, { id: second.id, all: other });
  } finally { await second.gone(); await t.leave(); }
});
test("the lease was renewed and both leases run, with a matter on each: every button opens its own", async () => {
  const t = await coTenant();
  try {
    await renewed([lease.contact, t.contact], async next => {
      const old = lease.id, first = await everyButton(t);
      let other: typeof first;
      Object.assign(lease, { id: next });
      try { other = await everyButton(t); } finally { Object.assign(lease, { id: old }); }
      await opensItsOwn(t, { id: old, all: first }, { id: next, all: other });
    });
  } finally { await t.leave(); }
});

test("a link to somebody else's lease or repair, to the reader's repair in another company, and to nothing at all read the same", async () => {
  const t = await coTenant(), second = await another(t), stranger = { contact: lease.contact, user: lease.user };
  try {
    const theirs = await another(stranger), [paid] = await theirs.there(() => everyButton(stranger)), r = await theirs.there(() => reporting(stranger, () => repair()));
    // The same account rents from another company too, and reported a repair there.
    const away = (await db.query("INSERT INTO contacts(org_id,is_tenant,display_name,user_id,locale) VALUES($1,true,'Synthetic',$2,'zh-TW') RETURNING id::text", [ORG2_ID, t.user])).rows[0].id as string;
    const home = (await db.query("SELECT id,property_id,unit_id FROM leases WHERE org_id=$1 AND status='active' ORDER BY id LIMIT 1", [ORG2_ID])).rows[0];
    assert.ok(home, "the other company has a running lease");
    await db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'occupant')", [ORG2_ID, home.id, away]);
    const elsewhere = randomUUID();
    await db.query(`INSERT INTO maintenance_tickets(id,org_id,ticket_number,property_id,unit_id,lease_id,reported_by_contact_id,reported_by_user,category,priority,status,title,cost_bearer,owner_approval)
      SELECT $1,$2,coalesce((SELECT max(ticket_number) FROM maintenance_tickets WHERE org_id=$2),0)+1,$3,$4,$5,$6,$7,'plumbing',priority,'open','Synthetic elsewhere',cost_bearer,owner_approval FROM maintenance_tickets WHERE org_id=$8 ORDER BY id LIMIT 1`,
    [elsewhere, ORG2_ID, home.property_id, home.unit_id, home.id, away, t.user, ORG_ID]);
    for (const chosen of [undefined, lease.id]) {
      const open = async (path: string) => { await signIn(t, chosen); const page = await opened(path); return { page: page.at, way: page.way, text: page.text, chosen: jar.get(cookieName(LEASE_COOKIE)) }; };
      const nobody = randomUUID();
      const pay = (id: string) => paid.next.replace(theirs.id, id);
      assert.deepEqual(await open(pay(theirs.id)), await open(pay(nobody)), "a lease");
      const nothing = await open(`/t/repair?id=${nobody}`);
      assert.deepEqual(await open(`/t/repair?id=${r.ticket}`), nothing, "a repair");
      assert.deepEqual(await open(`/t/repair?id=${elsewhere}`), nothing, "the reader's own repair in another company");
      assert.equal(nothing.chosen, chosen, "nothing is chosen for them");
      if (chosen === undefined) assert.equal(nothing.page, "/t");
    }
    await theirs.gone();
  } finally { await second.gone(); await t.leave(); }
});

test("the lease ended in the meantime: the result opens on its own page, the repair leads nowhere; and a refused change of lease ends there", async () => {
  const t = await coTenant(), second = await another(t), third = await another(t);
  try {
    const all = await second.there(() => everyButton(t));
    await db.query("UPDATE leases SET status='ended',end_date=current_date WHERE id=$1", [second.id]);
    for (const m of all) for (const chosen of [undefined, second.id, lease.id]) {
      await signIn(t, chosen);
      const page = await opened(m.next);
      if (m.next.startsWith("/t/pay")) { reads(page, m.says, m.name); assert.equal(page.at, `/t/history/${second.id}`); }
      else assert.ok(page.way.length <= 2 && !m.says.some(word => page.text.includes(word)), `${m.name}: ${page.way}`);
    }
    await signIn(t);
    const refused = await opened(`/t/lease/open?${new URLSearchParams({ lease: randomUUID(), to: "/t/pay" })}`);
    assert.deepEqual([refused.at, refused.way], ["/t/notifications?denied=1", ["/t/lease/open", "/t/notifications"]]);
  } finally { await second.gone(); await third.gone(); await t.leave(); }
});
