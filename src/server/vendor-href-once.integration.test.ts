// What the repair page asks about a vendor's LINE needs no connection of its own: whether there is a page about it (VEN-33-AC7), and
// whether the vendor was told of the agreed time (PLT-55-AC16a). One statement each, in a transaction that is open anyway.
import assert from "node:assert/strict";
import test from "node:test";
import { Client } from "pg";
import { cancelVendorLine, vendorPage } from "./line/vendor-staff";
import { admin, cutOff, db, LATE1, line, lineNowWorld, note, orgFlags, person, propose, repair, respond, settled, staffPhone, type Repair } from "./test-line-now";
import { agreedTimeLineNote } from "./line/staff-note";
import { USERS } from "./ids";
import type { Session } from "./types";
import { loadVendorDispatch } from "./vendor-repair";

lineNowWorld();
/** What `work` sends, on each connection that it opens. The three brand switches are left out: a page reads them once for everything
 * on it, a test without a page reads them each time. */
async function sentBy<T>(work: () => Promise<T>) {
  const query = Client.prototype.query, on = new Map<Client, string[]>();
  Client.prototype.query = function (this: Client, ...args: unknown[]) {
    if (this !== db) on.set(this, [...on.get(this) ?? [], String((args[0] as { text?: string }).text ?? args[0])]);
    return (query as (...all: unknown[]) => unknown).apply(this, args);
  } as never;
  try { const result = await work(); return { result, sent: [...on.values()].filter(texts => !texts.some(text => text.includes("AS v3,"))) }; } finally { Client.prototype.query = query; }
}
/** The vendor's part of the repair page. */
async function read(r: Repair, who: Session = admin) {
  const { result, sent } = await sentBy(() => loadVendorDispatch(who, r.ticket, "https://staging.condola.app")), job = result?.job;
  const asked = sent.filter(texts => texts.some(text => text.includes("app.ven33_vendor_page(")));
  return { href: job?.vendorHref, connections: sent.length, statements: sent.flat().length, asked: asked.flat().filter(text => text.includes("app.ven33_vendor_page(")).length,
    withTheRest: asked.every(texts => texts.some(text => text.includes("sharing_approved_at IS NOT NULL AS approved"))) };
}
const href = (r: Repair) => `/m/vendors/${r.vendor}?ticket=${r.ticket}`;
const COST = { connections: 7, statements: 46, asked: 1, withTheRest: true };

test("one question, and no connection of its own, whether the company sends vendors LINE messages or not", async () => {
  const connected = await repair(), alone = await repair({ linked: false });
  assert.deepEqual(await read(connected), { href: href(connected), ...COST });
  assert.deepEqual(await read(alone), { href: href(alone), ...COST });
  await orgFlags({ vendor_account: false, line_dispatch_push: false });
  try {
    assert.deepEqual(await read(alone), { href: undefined, ...COST }, "nothing to do with this vendor's LINE");
    assert.deepEqual(await read(connected), { href: href(connected), ...COST }, "a connection from before can still be cancelled");
  } finally { await orgFlags({ vendor_account: true, line_dispatch_push: true }); }
});

test("the link is there exactly when the page is, for each role, also without vendor_link and after a cancelled connection", async () => {
  const r = await repair(), staff = [admin, ...await Promise.all((["manager", "accountant", "maintenance"] as const).map(role => person(USERS[role], "staff", role, null)))];
  const same = async (label: string) => {
    const seen: boolean[] = [];
    for (const who of staff) {
      const page = await vendorPage(who, r.vendor).catch(() => null), link = (await read(r, who)).href;
      assert.equal(link, page ? href(r) : undefined, `${label}: ${who.role}`);
      seen.push(!!page);
    }
    return seen;
  };
  assert.deepEqual(await same("connected"), [true, true, false, true]);
  await orgFlags({ vendor_link: false });
  try { assert.deepEqual(await same("vendor_link off"), [true, true, false, true]); } finally { await orgFlags({ vendor_link: true }); }
  await orgFlags({ brand_v3: false });
  try { assert.deepEqual(await same("brand_v3 off"), [false, false, false, false]); } finally { await orgFlags({ brand_v3: true }); }
  await orgFlags({ maint_unit_assign: true });
  await db.query("INSERT INTO platform_settings(key,value) VALUES('maint_unit_assign',$1::jsonb) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value", [JSON.stringify({ enabled: true, allowed_org_ids: [admin.orgId] })]);
  try { assert.deepEqual(await same("maintenance staff see their own repairs"), [true, true, false, false]); } finally { await orgFlags({ maint_unit_assign: false }); }
  await cancelVendorLine(admin, { contactId: r.vendor, linkId: (await vendorPage(admin, r.vendor))!.line!.cancel! });
  await orgFlags({ vendor_account: false });
  try { assert.deepEqual(await same("cancelled"), [true, true, false, true]); } finally { await orgFlags({ vendor_account: true }); }
});

test("the agreed time: one connection for the tenant's and the vendor's sentence, and the same sentence as from each on its own", async () => {
  const agreed = async (linkOn: boolean) => {
    const r = await repair(), id = await cutOff(() => propose(r, LATE1));
    await orgFlags({ vendor_link: linkOn });
    await respond(r, id, "accepted");
    await settled();
    return r;
  };
  try {
    for (const linkOn of [true, false]) {
      const r = await agreed(linkOn);
      for (const who of [admin, await person(USERS.maintenance, "staff", "maintenance", null), await person(USERS.accountant, "staff", "accountant", null)]) {
        const { result, sent } = await sentBy(() => agreedTimeLineNote(who, r.ticket)), told = who.role !== "accountant";
        assert.equal(result, await note.visit(r, who) ?? await note.confirmed(r, who), `${who.role}, vendor_link ${linkOn}`);
        assert.equal(!!result, told && !linkOn, `${who.role}, vendor_link ${linkOn}`);
        assert.deepEqual(sent.map(texts => texts.filter(text => text.includes("app.line_now_staff_note(")).length), told ? [2] : []);
      }
    }
  } finally { await orgFlags({ vendor_link: true }); }
});

test("the agreed time: when neither was told, the page has the tenant's sentence, and the vendor isn't asked for", async t => {
  t.mock.method(console, "warn", () => {});
  line.answer = () => 400;
  const r = await repair();
  await staffPhone(r, LATE1);
  await settled();
  const { result, sent } = await sentBy(() => agreedTimeLineNote(admin, r.ticket));
  assert.ok(result && await note.confirmed(r));
  assert.equal(result, await note.visit(r));
  assert.deepEqual(sent.map(texts => texts.filter(text => text.includes("app.line_now_staff_note(")).length), [1]);
});
