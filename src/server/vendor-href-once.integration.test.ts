// The repair page asks once, in a transaction that is open anyway, whether there is a page about the vendor's LINE (VEN-33-AC7).
import assert from "node:assert/strict";
import test from "node:test";
import { Client } from "pg";
import { cancelVendorLine, vendorPage } from "./line/vendor-staff";
import { admin, db, lineNowWorld, orgFlags, person, repair, type Repair } from "./test-line-now";
import { USERS } from "./ids";
import type { Session } from "./types";
import { loadVendorDispatch } from "./vendor-repair";

lineNowWorld();
/** One reading of the vendor's part of the repair page: how many connections it opens, and what it sends on each. The three brand
 * switches are left out: a page reads them once for everything on it, a test without a page reads them each time. */
async function read(r: Repair, who: Session = admin) {
  const query = Client.prototype.query, on = new Map<Client, string[]>();
  Client.prototype.query = function (this: Client, ...args: unknown[]) {
    if (this !== db) on.set(this, [...on.get(this) ?? [], String((args[0] as { text?: string }).text ?? args[0])]);
    return (query as (...all: unknown[]) => unknown).apply(this, args);
  } as never;
  let job;
  try { job = (await loadVendorDispatch(who, r.ticket, "https://staging.condola.app"))?.job; } finally { Client.prototype.query = query; }
  const sent = [...on.values()].filter(texts => !texts.some(text => text.includes("AS v3,")));
  const asked = sent.filter(texts => texts.some(text => text.includes("app.ven33_vendor_page(")));
  return { href: job?.vendorHref, connections: sent.length, statements: sent.flat().length, asked: asked.flat().filter(text => text.includes("app.ven33_vendor_page(")).length,
    withTheRest: asked.every(texts => texts.some(text => text.includes("sharing_approved_at IS NOT NULL AS approved"))) };
}
const href = (r: Repair) => `/m/vendors/${r.vendor}?ticket=${r.ticket}`;
const COST = { connections: 7, statements: 48, asked: 1, withTheRest: true };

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
