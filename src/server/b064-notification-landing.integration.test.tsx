import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import test, { mock } from "node:test";
import nextHeaders from "next/headers";
import React from "react";
import { prerenderToNodeStream } from "react-dom/static";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { POST as openSession } from "../app/api/notification-center/open/route";
import { POST as openVendor } from "../app/vendor-account/notifications/open/route";
import { GET as openJob } from "../app/vendor-account/jobs/[jobId]/route";
import TenantRepairPage from "../app/t/repair/page";
import TenantPayPage from "../app/t/pay/page";
import OwnerHomePage from "../app/o/page";
import OwnerUnitPage from "../app/o/units/[unitId]/page";
import OwnerOverviewPage from "../app/o/overview/page";
import VendorJobsPage from "../app/vendor-account/jobs/page";
import VendorNotificationsPage from "../app/vendor-account/notifications/page";
import StaffTicketPage from "../app/m/tickets/[id]/page";
import PaymentsPage from "../app/m/payments/page";
import { vendorWorkbenchBrandOrg } from "./vendor-workbench";
import { buildStoredConsent } from "./consent";
import { withClient } from "./db";
import { ORG_ID, USERS } from "./ids";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import { resetAndSeed } from "./seed";
import { displaySampleName } from "./sandbox-data";
import type { Session } from "./types";
import { claimVendorAccount, correctVendorJobAccount, inviteVendorAccount } from "./vendor-accounts";
import { approveVendorSharing, dispatchVendor, __setVendorLinkKillSwitchForTests } from "./vendor-repair";

// B-064 r5 §7.2: the REAL open routes (POST → 303 Location) and the REAL landing pages (GET), on a cloned disposable
// database. For every own-page kind: unchanged → own page (no line); the item gone → its PLT-43-AC8 parent with
// 「通知：…」; the scope permission removed → N-DEEP. Plus the commit-time denial and the vendor page's narrow
// admission through RootLayout + generateViewport + page. Run: CONDOLA_RLS_DISPOSABLE=YES DATABASE_URL=… (never staging).
disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const origin = "http://127.0.0.1:43124";
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const sql = (q: string, values: unknown[] = []) => withClient(client => client.query(q, values));
const LINE = 'data-testid="notification-context"', DEEP = 'data-testid="notification-denied"';
async function html(node: unknown): Promise<string> {
  const router = { back() {}, forward() {}, refresh() {}, push() {}, replace() {}, prefetch() {} } as never;
  const { prelude } = await prerenderToNodeStream(<AppRouterContext.Provider value={router}>{node as React.ReactNode}</AppRouterContext.Provider>);
  let out = ""; for await (const chunk of prelude) out += chunk.toString(); return out;
}
/** A page call: its markup, or the redirect / 404 it threw. */
async function visit(page: (props: never) => unknown, location: string, extra: Record<string, unknown> = {}): Promise<string> {
  const url = new URL(location, origin);
  const query = Object.fromEntries(url.searchParams);
  try { return await html(await page({ searchParams: Promise.resolve(query), ...extra } as never)); } catch (error) {
    const digest = String((error as { digest?: string }).digest);
    if (digest === "NEXT_HTTP_ERROR_FALLBACK;404") return "404";
    const redirect = /^NEXT_REDIRECT;[a-z]+;([^;]+);\d+;$/.exec(digest);
    if (redirect) return `redirect ${redirect[1]}`;
    throw error;
  }
}

test("B-064 landings: real POST → Location → GET; own page, PLT-43-AC8 parent with the line, N-DEEP on permission loss", async t => {
  const clone = await cloneTestDatabase();
  const jar = new Map<string, string>(); let path = "/";
  const cookieSpy = mock.method(nextHeaders, "cookies", async () => ({ get: (key: string) => jar.has(key) ? { value: jar.get(key)! } : undefined,
    set: () => {}, delete: () => {}, has: (key: string) => jar.has(key), getAll: () => [] }) as never);
  const headerSpy = mock.method(nextHeaders, "headers", async () => new Headers({ "x-pathname": path }) as never);
  const runtime = globalThis as typeof globalThis & { React?: typeof React }; const previousReact = runtime.React; runtime.React = React;
  const brandEnv = process.env.BRAND_V2;
  try {
    delete process.env.BRAND_V2;
    const demo = process.env.DEMO_MODE, key = process.env.ID_DOC_ENCRYPTION_KEY;
    try { process.env.DEMO_MODE = "true"; process.env.ID_DOC_ENCRYPTION_KEY = randomBytes(32).toString("hex"); await resetAndSeed(); }
    finally {
      if (demo === undefined) delete process.env.DEMO_MODE; else process.env.DEMO_MODE = demo;
      if (key === undefined) delete process.env.ID_DOC_ENCRYPTION_KEY; else process.env.ID_DOC_ENCRYPTION_KEY = key;
    }
    const lease = (await sql(`SELECT l.id::text lease_id,ct.id::text tenant_id,ct.user_id::text tenant_user,oc.id::text owner_id,oc.user_id::text owner_user,
        l.property_id::text,l.unit_id::text,l.target_room_id::text room_id,i.id::text invoice_id
       FROM leases l JOIN lease_parties lp ON lp.lease_id=l.id AND lp.role='primary' JOIN contacts ct ON ct.id=lp.contact_id
       JOIN property_owners po ON po.property_id=l.property_id JOIN contacts oc ON oc.id=po.owner_contact_id
       JOIN invoices i ON i.lease_id=l.id AND i.period_start IS NOT NULL JOIN units u ON u.id=l.unit_id
       WHERE l.org_id=$1 AND l.status='active' AND ct.user_id IS NOT NULL AND oc.user_id IS NOT NULL AND ct.user_id<>oc.user_id ORDER BY l.id,i.id LIMIT 1`, [ORG_ID])).rows[0];
    assert.ok(lease, "seed must have an active lease with a signed-in tenant and owner");
    const member = (await sql(`SELECT id::text FROM org_members WHERE org_id=$1 AND user_id=$2 AND status='active'`, [ORG_ID, USERS.manager])).rows[0].id as string;
    const consent = buildStoredConsent("portal"), staffConsent = buildStoredConsent("signup");
    const cookieFor: Record<string, string> = {};
    const admin: Session = { userId: USERS.admin, sessionId: randomUUID(), orgId: ORG_ID, liveOrgId: ORG_ID, role: "admin", kind: "staff",
      name: "Staff", email: "staff@example.test", environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null };
    for (const [who, user] of [["tenant", lease.tenant_user], ["owner", lease.owner_user], ["staff", USERS.manager], ["admin", USERS.admin]] as const) {
      cookieFor[who] = randomUUID();
      await sql(`INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')`,
        [who === "admin" ? admin.sessionId : randomUUID(), user, sha(cookieFor[who])]);
      const c = who === "staff" || who === "admin" ? staffConsent : consent;
      await sql(`INSERT INTO consents(user_id,accepted_at,terms_version,privacy_version,source) VALUES($1,$2,$3,$4,$5)`, [user, c.accepted_at, c.terms_version, c.privacy_version, c.source]);
    }
    const as = (who: "tenant" | "owner" | "staff") => {
      jar.clear(); jar.set("condola_session", cookieFor[who]); jar.set("condola_org", ORG_ID);
      if (who !== "staff") jar.set("condola_portal_role", who);
    };
    await sql(`UPDATE platform_settings SET value=jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text)) WHERE key IN ('notification_center_v2','vendor_account')`, [ORG_ID]);
    await sql(`UPDATE organizations SET feature_flags=feature_flags || '{"notification_center_v2":true,"brand_v2":true,"brand_v3":true,"vendor_account":true,"vendor_workbench":true,"vendor_dispatch":true,"vendor_link":true}'::jsonb,plan_tier='beta' WHERE id=$1`, [ORG_ID]);

    // A repair on the tenant's lease (its unit), announced to staff, tenant and owner.
    let number = 991000;
    async function repair(vendorContact?: string) {
      const ticket = (await sql(`INSERT INTO maintenance_tickets(org_id,ticket_number,property_id,unit_id,room_id,lease_id,title,status,reported_by_user,reported_by_contact_id,assigned_vendor_contact_id)
        VALUES($1,$2,$3,$4,$5,$6,'B064 landing','open',$7,$8,$9) RETURNING id::text`,
        [ORG_ID, number++, lease.property_id, lease.unit_id, lease.room_id, lease.lease_id, lease.tenant_user, lease.tenant_id, vendorContact ?? null])).rows[0].id as string;
      return ticket;
    }
    async function announce(ticket: string, job: { id: string; created_at: string }, personas: ("staff" | "tenant" | "owner" | "vendor_job")[]) {
      return withClient(async c => {
        await c.query("BEGIN");
        const event = (await c.query(`INSERT INTO app.b028_center_events(org_id,kind,ticket_id,job_id,occurred_at) VALUES($1,'vendor_job_assigned',$2,$3,$4) RETURNING id::text`, [ORG_ID, ticket, job.id, job.created_at])).rows[0].id as string;
        const ids: Record<string, string> = {};
        for (const persona of personas) {
          const row = persona === "staff" ? [USERS.manager, member, null, null, null] : persona === "tenant" ? [lease.tenant_user, null, lease.tenant_id, null, null]
            : persona === "owner" ? [lease.owner_user, null, lease.owner_id, null, null] : [null, null, null, ticket, job.id];
          ids[persona] = (await c.query(`INSERT INTO app.b028_center_recipients(org_id,event_id,persona,principal_user_id,member_id,contact_id,ticket_id,job_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id::text`,
            [ORG_ID, event, persona, ...row])).rows[0].id;
        }
        await c.query("COMMIT");
        return ids;
      });
    }
    async function rawJob(ticket: string, vendorContact: string) {
      return (await sql(`INSERT INTO repair_vendor_jobs(org_id,ticket_id,vendor_name,vendor_phone,contact_window,token_hash,expires_at,vendor_contact_id,sharing_approved_at)
        VALUES($1,$2,'B064','+886900111444','day',$3,clock_timestamp()+interval '1 hour',$4,now()) RETURNING id::text,created_at::text`, [ORG_ID, ticket, sha(randomUUID()), vendorContact])).rows[0] as { id: string; created_at: string };
    }
    const vendorContact = (await sql(`INSERT INTO contacts(org_id,is_vendor,display_name,phone_e164) VALUES($1,true,'B064 landing vendor','+886900111444') RETURNING id::text`, [ORG_ID])).rows[0].id as string;
    async function open(who: "tenant" | "owner" | "staff", recipientId: string, extra: Record<string, string> = {}) {
      as(who); for (const [k, v] of Object.entries(extra)) jar.set(k, v);
      const response = await openSession(new Request(`${origin}/api/notification-center/open`, { method: "POST",
        headers: { origin, "content-type": "application/x-www-form-urlencoded" }, body: `recipientId=${recipientId}` }), undefined as never);
      assert.equal(response.status, 303, `${who} open`);
      for (const cookie of response.headers.getSetCookie()) { const [pair] = cookie.split(";"); const [k, v] = pair.split("="); jar.set(k, decodeURIComponent(v)); }
      return response.headers.get("location")!;
    }

    await t.test("tenant repair (TEN-50-AC2): own page; moved to another lease → 報修 list + line; lease party removed → N-DEEP", async () => {
      const ticket = await repair(vendorContact);
      const ids = await announce(ticket, await rawJob(ticket, vendorContact), ["staff", "tenant", "owner"]);
      const location = await open("tenant", ids.tenant);
      assert.match(location, new RegExp(`^/t/repair\\?via=n&nk=vendor_job_assigned&nt=[^&]+&nz=[^&]+&id=${ticket}&lease=${lease.lease_id}$`));
      const own = await visit(TenantRepairPage, location);
      assert.match(own, /data-view="progress"/); assert.ok(!own.includes(LINE) && !own.includes(DEEP));
      // The other parties' rows for the same event are still unread (PLT-43-AC1).
      assert.equal((await sql(`SELECT count(*)::int n FROM app.b028_center_reads WHERE recipient_id=ANY($1::uuid[])`, [[ids.staff, ids.owner]])).rows[0].n, 0);
      const other = (await sql(`SELECT id::text FROM leases WHERE org_id=$1 AND id<>$2 ORDER BY id LIMIT 1`, [ORG_ID, lease.lease_id])).rows[0].id;
      await sql(`UPDATE maintenance_tickets SET lease_id=$2 WHERE id=$1`, [ticket, other]);
      const gone = await visit(TenantRepairPage, location);
      assert.match(gone, /data-view="list"/); assert.ok(gone.includes(LINE), "the item left the page: the list WITH the line, never silently");
      await sql(`UPDATE maintenance_tickets SET lease_id=$2 WHERE id=$1`, [ticket, lease.lease_id]);
      await sql(`UPDATE lease_parties SET lease_id=$2 WHERE lease_id=$1 AND contact_id=$3`, [lease.lease_id, other, lease.tenant_id]);
      try {
        const denied = await visit(TenantRepairPage, location);
        assert.ok(denied.includes(DEEP) && denied.includes("你目前無法查看此頁。如有需要，請聯絡"), "real permission loss: N-DEEP with the approved copy");
        assert.ok(!denied.includes("B064 landing"), "no record content");
      } finally { await sql(`UPDATE lease_parties SET lease_id=$1 WHERE lease_id=$2 AND contact_id=$3`, [lease.lease_id, other, lease.tenant_id]); }
    });

    await t.test("tenant rent (r4-2): always 繳款 at the invoice's month WITH the line, whether invoice A is open, paid or void (B stays unpaid)", async () => {
      const ids = await withClient(async c => {
        await c.query("BEGIN");
        const b = (await c.query(`INSERT INTO app.b010_source_events(org_id,lease_id,invoice_id,kind,occurrence_key,local_date) VALUES($1,$2,$3,'rent_due',$4,current_date) RETURNING id::text,created_at::text`,
          [ORG_ID, lease.lease_id, lease.invoice_id, `b064-${randomUUID()}`])).rows[0];
        const e = (await c.query(`INSERT INTO app.b028_center_events(org_id,kind,b010_event_id,occurred_at) VALUES($1,'rent_due',$2,$3) RETURNING id::text`, [ORG_ID, b.id, b.created_at])).rows[0].id;
        const tenant = (await c.query(`INSERT INTO app.b028_center_recipients(org_id,event_id,persona,principal_user_id,contact_id) VALUES($1,$2,'tenant',$3,$4) RETURNING id::text`, [ORG_ID, e, lease.tenant_user, lease.tenant_id])).rows[0].id;
        const staff = (await c.query(`INSERT INTO app.b028_center_recipients(org_id,event_id,persona,principal_user_id,member_id) VALUES($1,$2,'staff',$3,$4) RETURNING id::text`, [ORG_ID, e, USERS.manager, member])).rows[0].id;
        await c.query("COMMIT"); return { tenant, staff };
      });
      const location = await open("tenant", ids.tenant);
      assert.match(location, new RegExp(`^/t/pay\\?via=n&nk=rent_due&[^ ]*&lease=${lease.lease_id}&invoice=${lease.invoice_id}&month=\\d{4}-\\d{2}`));
      const before = (await sql(`SELECT status::text s FROM invoices WHERE id=$1`, [lease.invoice_id])).rows[0].s;
      for (const status of [before, "paid", "void"]) {
        if (status !== before) await sql(`UPDATE invoices SET status=$2::invoice_status WHERE id=$1`, [lease.invoice_id, status]).catch(() => undefined);
        const page = await visit(TenantPayPage, location);
        assert.ok(page.includes(LINE), `invoice ${status}: the line always shows`);
      }
      await sql(`UPDATE invoices SET status=$2::invoice_status WHERE id=$1`, [lease.invoice_id, before]).catch(() => undefined);

      { // staff rent (PLT-43-AC8): 收款 month at the bill row, highlighted, with the line
        const staffLocation = await open("staff", ids.staff);
        assert.match(staffLocation, /^\/m\/payments\?month=\d{4}-\d{2}&tab=all/);
        assert.ok(jar.get("condola_notice") === "1", "the staff notice cookie (CEO 11/21: notification-origin B1-NOPERM)");
        const page = await visit(PaymentsPage, staffLocation);
        assert.ok(page.includes(LINE));
        if (staffLocation.includes("&bill=")) assert.match(page, new RegExp(`<tr id="bill-${lease.lease_id}" class="noti-highlight" aria-current="true"`));
      }
    });

    await t.test("Codex code r1: the tenant scope comes before the picker (picker B + via=n lease A shows A with readers OFF; two leases and no cookie shows A; no lease left → N-DEEP)", async () => {
      const place = async (leaseId: string) => (await sql(`SELECT concat_ws(' ',p.name,u.label,r.label) AS place FROM leases l JOIN properties p ON p.id=l.property_id
        JOIN units u ON u.id=l.unit_id LEFT JOIN rooms r ON r.id=l.target_room_id WHERE l.id=$1`, [leaseId])).rows[0].place as string;
      const placeA = await place(lease.lease_id);
      const leaseB = (await sql(`SELECT l.id::text id FROM leases l WHERE l.org_id=$1 AND l.id<>$2 AND l.status='active' ORDER BY l.id`, [ORG_ID, lease.lease_id])).rows
        .map(r => r.id as string);
      let other = ""; for (const id of leaseB) if (await place(id) !== placeA) { other = id; break; }
      assert.ok(other, "seed must have a second active lease with another place");
      const placeB = await place(other);
      await sql(`INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'co_tenant')`, [ORG_ID, other, lease.tenant_id]);
      try {
        assert.equal((await sql(`SELECT count(*)::int n FROM lease_parties WHERE contact_id=$1`, [lease.tenant_id])).rows[0].n, 2);
        const ids = await withClient(async c => {
          await c.query("BEGIN");
          const b = (await c.query(`INSERT INTO app.b010_source_events(org_id,lease_id,invoice_id,kind,occurrence_key,local_date) VALUES($1,$2,$3,'rent_due',$4,current_date) RETURNING id::text,created_at::text`,
            [ORG_ID, lease.lease_id, lease.invoice_id, `b064-r1-${randomUUID()}`])).rows[0];
          const e = (await c.query(`INSERT INTO app.b028_center_events(org_id,kind,b010_event_id,occurred_at) VALUES($1,'rent_due',$2,$3) RETURNING id::text`, [ORG_ID, b.id, b.created_at])).rows[0].id;
          const r = (await c.query(`INSERT INTO app.b028_center_recipients(org_id,event_id,persona,principal_user_id,contact_id) VALUES($1,$2,'tenant',$3,$4) RETURNING id::text`, [ORG_ID, e, lease.tenant_user, lease.tenant_id])).rows[0].id;
          await c.query("COMMIT"); return r as string;
        });
        const location = await open("tenant", ids, { condola_lease: other }); // the picker says B
        assert.match(location, new RegExp(`&lease=${lease.lease_id}&`));
        assert.ok(location.includes("switched=1"), "B was selected: the landing says it switched");
        jar.set("condola_lease", other); // a stale picker cookie at the GET (readers OFF: the legacy body)
        const paged = await visit(TenantPayPage, location);
        assert.ok(paged.includes(displaySampleName(placeA)) && !paged.includes(displaySampleName(placeB)), "the notification's lease A, never the picker's B");
        assert.ok(paged.includes(LINE));
        jar.delete("condola_lease"); // two leases, no picker cookie: no redirect to the chooser
        const noCookie = await visit(TenantPayPage, location);
        assert.ok(noCookie.includes(displaySampleName(placeA)) && !noCookie.startsWith("redirect"), noCookie.slice(0, 80));
        const repairNoCookie = await visit(TenantRepairPage, `/t/repair?${new URL(location, origin).searchParams.toString()}`);
        assert.ok(!repairNoCookie.startsWith("redirect") && repairNoCookie !== "404", repairNoCookie.slice(0, 80));
        // No lease left at all: N-DEEP on both pages, never 「i_empty」 or the chooser.
        const saved = (await sql(`DELETE FROM lease_parties WHERE contact_id=$1 RETURNING org_id::text,lease_id::text,contact_id::text,role::text`, [lease.tenant_id])).rows;
        try {
          for (const [label, page] of [["pay", TenantPayPage], ["repair", TenantRepairPage]] as const) {
            const out = await visit(page, label === "pay" ? location : `/t/repair?${new URL(location, origin).searchParams.toString()}`);
            assert.ok(out.includes(DEEP) && out.includes("你目前無法查看此頁。如有需要，請聯絡"), `${label}: ${out.slice(0, 80)}`);
          }
        } finally {
          for (const row of saved) await sql(`INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,$4::lease_party_role)`, [row.org_id, row.lease_id, row.contact_id, row.role]);
        }
      } finally {
        await sql(`DELETE FROM lease_parties WHERE lease_id=$1 AND contact_id=$2`, [other, lease.tenant_id]);
        jar.delete("condola_lease");
      }
    });

    await t.test("owner unit repair: own on O-UNIT; repair closed → that unit's page + line; window ended → N-DEEP", async () => {
      const ticket = await repair(vendorContact);
      const ids = await announce(ticket, await rawJob(ticket, vendorContact), ["owner"]);
      const location = await open("owner", ids.owner);
      assert.match(location, new RegExp(`^/o\\?via=n&nk=vendor_job_assigned&[^ ]*&property=${lease.property_id}&ticket=${ticket}&unit=${lease.unit_id}${lease.room_id ? `&room=${lease.room_id}` : ""}$`));
      const home = await visit(OwnerHomePage, location);
      const unitUrl = home.replace(/^redirect /, "");
      assert.match(unitUrl, new RegExp(`^/o/units/${lease.unit_id}\\?via=n&`), home);
      path = `/o/units/${lease.unit_id}`;
      const own = await visit(OwnerUnitPage, unitUrl, { params: Promise.resolve({ unitId: lease.unit_id }) });
      assert.ok(own.includes("B064 landing") && !own.includes(LINE), "own: the repair is listed, no line");
      await sql(`UPDATE maintenance_tickets SET status='closed' WHERE id=$1`, [ticket]);
      const parent = await visit(OwnerUnitPage, unitUrl, { params: Promise.resolve({ unitId: lease.unit_id }) });
      assert.ok(parent.includes(LINE) && !parent.includes(DEEP), "the repair left the unit page: the unit page with the line");
      await sql(`UPDATE property_owners SET effective_from=current_date-10,effective_to=current_date-1 WHERE property_id=$1 AND owner_contact_id=$2`, [lease.property_id, lease.owner_id]);
      try {
        path = "/o";
        assert.ok((await visit(OwnerHomePage, location)).includes(DEEP), "O-EST / 首頁 landing: the property is no longer held → N-DEEP");
      } finally { await sql(`UPDATE property_owners SET effective_from=current_date-10,effective_to=NULL WHERE property_id=$1 AND owner_contact_id=$2`, [lease.property_id, lease.owner_id]); }
    });

    // Spec-Change: B-062 OWN-29-AC6 / OWN-33-AC1 (coordinator 2026-11-30, Codex r1 on 299c082e): with owner_home_v1 ON the
    // property parent of an owner notification is 總覽 scrolled to that property's 我的物件; OFF it stays 首頁 (unchanged).
    await t.test("owner property parent: OFF → 首頁 + line at 我的物件; owner_home_v1 ON → 總覽 + line at 我的物件 (OWN-29-AC6)", async () => {
      const ticket = await repair(vendorContact);
      const ids = await announce(ticket, await rawJob(ticket, vendorContact), ["owner"]);
      const opened = new URL(await open("owner", ids.owner), origin);
      for (const key of ["unit", "room", "ticket"]) opened.searchParams.delete(key);
      const parentUrl = `/o?${opened.searchParams.toString()}`;
      const anchor = `id="owner-property-${lease.property_id}"`;
      path = "/o";
      const off = await visit(OwnerHomePage, parentUrl);
      assert.ok(off.includes(LINE) && off.includes(anchor) && off.includes('data-testid="owner-units"'), "OFF: 首頁, the line, 我的物件 at the property");
      await sql(`UPDATE platform_settings SET value=jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text)) WHERE key='owner_home_v1'`, [ORG_ID]);
      await sql(`UPDATE organizations SET feature_flags=feature_flags || '{"owner_home_v1":true}'::jsonb WHERE id=$1`, [ORG_ID]);
      try {
        const moved = await visit(OwnerHomePage, parentUrl);
        const target = moved.replace(/^redirect /, "");
        assert.match(target, new RegExp(`^/o/overview\\?via=n&nk=vendor_job_assigned&[^#]*property=${lease.property_id}#owner-property-${lease.property_id}$`), moved);
        path = "/o/overview";
        const overview = await visit(OwnerOverviewPage, target.split("#")[0], { params: Promise.resolve({}) });
        assert.ok(overview.includes(LINE) && overview.includes(anchor), "總覽: the line and the anchor at the property");
        assert.ok(overview.indexOf('data-testid="owner-overview"') < overview.indexOf('data-testid="owner-units"'), "我的物件 below the 總覽 cards");
        path = "/o";
        const home = await visit(OwnerHomePage, "/o");
        assert.ok(!home.includes('data-testid="owner-units"') && !home.startsWith("redirect"), "ON: 我的物件 has left 首頁");
      } finally {
        await sql(`UPDATE organizations SET feature_flags=feature_flags-'owner_home_v1' WHERE id=$1`, [ORG_ID]);
        await sql(`UPDATE platform_settings SET value='{"enabled":false,"allowed_org_ids":[]}'::jsonb WHERE key='owner_home_v1'`);
      }
      path = "/o";
      const again = await visit(OwnerHomePage, parentUrl);
      assert.ok(again.includes(LINE) && again.includes(anchor) && again.includes('data-testid="owner-units"'), "OFF again: 首頁 as before");
    });

    await t.test("staff ticket: own ticket page; role loses the route → 3.0 B1-NOPERM (always under brand_v3, hub #232)", async () => {
      const ticket = await repair(vendorContact);
      const ids = await announce(ticket, await rawJob(ticket, vendorContact), ["staff"]);
      const location = await open("staff", ids.staff);
      assert.match(location, new RegExp(`^/m/tickets/${ticket}\\?via=n&nk=vendor_job_assigned&`));
      path = `/m/tickets/${ticket}`;
      const page = await visit(StaffTicketPage, location, { params: Promise.resolve({ id: ticket }) });
      assert.ok(page.includes("B064 landing"));
      const NoPerm = (await import("../app/m/noperm/page")).default;
      const noperm = await visit(NoPerm, "/m/noperm?need=tickets.update");
      assert.ok(noperm.includes(DEEP) && noperm.includes("你目前的角色無法查看此頁。如有需要，請公司管理員為你開啟權限。"));
      jar.delete("condola_notice");
      // Hub #232 (Design Session, 2026-11-29): under brand_v3 every /m refusal is B1-NOPERM, with or without the cookie.
      const plain = await visit(NoPerm, "/m/noperm?need=tickets.update");
      assert.ok(plain.includes(DEEP) && plain.includes("你目前的角色無法查看此頁。如有需要，請公司管理員為你開啟權限。"), "without the notice cookie: still B1-NOPERM under brand_v3");
      await sql(`UPDATE organizations SET feature_flags=feature_flags-'brand_v3' WHERE id=$1`, [ORG_ID]);
      try {
        const legacy = await visit(NoPerm, "/m/noperm?need=tickets.update");
        assert.ok(!legacy.includes(DEEP) && legacy.includes('data-testid="forbidden"'), "brand_v3 off: the legacy page, unchanged");
      } finally { await sql(`UPDATE organizations SET feature_flags=feature_flags||'{"brand_v3":true}' WHERE id=$1`, [ORG_ID]); }
    });

    // Vendor account: a real dispatch, sharing approval, invite and claim (B-026), as B-063's integration test.
    const vendorUser = randomUUID(), vendorCredential = randomUUID();
    await sql("INSERT INTO auth.users(id,email,email_confirmed_at) VALUES($1,$2,now())", [vendorUser, `b064-landing-${vendorUser}@example.test`]);
    await sql("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')", [randomUUID(), vendorUser, sha(vendorCredential)]);
    await sql("INSERT INTO consents(user_id,accepted_at,terms_version,privacy_version,source) VALUES($1,$2,$3,$4,$5)", [vendorUser, consent.accepted_at, consent.terms_version, consent.privacy_version, consent.source]);
    __setVendorLinkKillSwitchForTests(true);
    async function issue(contactId?: string) {
      const ticketId = randomUUID();
      await sql(`INSERT INTO maintenance_tickets(id,org_id,property_id,ticket_number,category,title,description,status)
        VALUES($1,$2,$3,(SELECT coalesce(max(ticket_number),0)+1 FROM maintenance_tickets WHERE org_id=$2),'plumbing','B064 vendor','B064','open')`, [ticketId, ORG_ID, lease.property_id]);
      const job = await dispatchVendor(admin, ticketId, { vendorId: contactId, vendorName: contactId ? "" : `B064-${randomUUID()}`, vendorPhone: "0912111333", vendorTrade: "plumbing", contactWindow: "Monday" }, origin);
      await approveVendorSharing(admin, ticketId, job.jobId, { description: "Shared repair", attachmentIds: [] });
      const contact = (await sql("SELECT vendor_contact_id FROM repair_vendor_jobs WHERE id=$1", [job.jobId])).rows[0].vendor_contact_id as string;
      return { ...job, ticketId, contact, token: new URL(job.url).pathname.slice(3) };
    }
    const visitJob = await issue();
    const closedJob = await issue(visitJob.contact);
    const expiring = await issue(visitJob.contact);
    __setVendorLinkKillSwitchForTests(false);
    const invite = await inviteVendorAccount(admin, visitJob.contact, vendorUser);
    assert.equal((await claimVendorAccount(vendorCredential, invite.invitation!)).status, "claimed");
    const vendorRow = async (jobId: string) => {
      const job = (await sql(`SELECT id::text,ticket_id::text,created_at::text FROM repair_vendor_jobs WHERE id=$1`, [jobId])).rows[0];
      const event = (await sql(`SELECT id::text FROM app.b028_center_events WHERE job_id=$1`, [jobId])).rows[0]?.id;
      if (event) return (await sql(`SELECT id::text FROM app.b028_center_recipients WHERE event_id=$1 AND persona='vendor_job'`, [event])).rows[0].id as string;
      return (await announce(job.ticket_id, job, ["vendor_job"])).vendor_job;
    };
    const vendorJar = () => { jar.clear(); jar.set("condola_session", vendorCredential); jar.set("condola_org", ORG_ID); };
    const vendorOpen = async (recipientId: string) => {
      vendorJar(); path = "/vendor-account/notifications/open";
      const response = await openVendor(new Request(`${origin}/vendor-account/notifications/open`, { method: "POST",
        headers: { origin, "content-type": "application/x-www-form-urlencoded", cookie: `condola_session=${vendorCredential}; condola_org=${ORG_ID}` }, body: `recipientId=${recipientId}` }));
      assert.equal(response.status, 303); return response.headers.get("location")!;
    };
    const openVendor404 = (recipientId: string) => openVendor(new Request(`${origin}/vendor-account/notifications/open`, { method: "POST",
      headers: { origin, "content-type": "application/x-www-form-urlencoded", cookie: `condola_session=${vendorCredential}; condola_org=${jar.get("condola_org")}` }, body: `recipientId=${recipientId}` }));
    const opener = async (location: string, jobId: string) => {
      const response = await openJob(new Request(`${origin}${location}`, { headers: { cookie: `condola_session=${vendorCredential}; condola_org=${ORG_ID}` } }), { params: Promise.resolve({ jobId }) });
      return response.status === 404 ? "404" : `${response.status} ${response.headers.get("location")}`;
    };

    await t.test("vendor (VEN-16-AC1): own → the job page; closed and in no list → 工單 + line; link tombstoned → N-DEEP", async () => {
      const location = await vendorOpen(await vendorRow(visitJob.jobId));
      assert.match(location, new RegExp(`^/vendor-account/jobs/${visitJob.jobId}\\?via=n&nk=vendor_job_assigned&`));
      assert.equal(await opener(location, visitJob.jobId), `303 /v/${visitJob.token}`);
      const closedLocation = await vendorOpen(await vendorRow(closedJob.jobId));
      await sql(`UPDATE maintenance_tickets SET status='closed' WHERE id=$1`, [closedJob.ticketId]);
      const parent = await opener(closedLocation, closedJob.jobId);
      assert.match(parent, new RegExp(`^303 /vendor-account/jobs\\?via=n&nk=vendor_job_assigned&.*job=${closedJob.jobId}`));
      vendorJar(); path = "/vendor-account/jobs";
      const jobsHtml = await visit(VendorJobsPage, parent.slice(4));
      assert.ok(jobsHtml.includes(LINE) && !jobsHtml.includes(DEEP));
      assert.equal((await correctVendorJobAccount(admin, closedJob.jobId, null)).status, "corrected");
      assert.equal(await opener(closedLocation, closedJob.jobId), "303 /vendor-account/notifications?denied=1", "the link is gone: N-DEEP");
      assert.equal(await opener(closedLocation.replace("via=n", "via=x"), closedJob.jobId), "404", "without via=n: the bare 404 as today");
    });

    await t.test("r2-S2 commit-time denial: a job expiring between the gateway and COMMIT → N-DEEP redirect, no read persisted", async () => {
      const row = await vendorRow(expiring.jobId);
      await sql(`UPDATE repair_vendor_jobs SET expires_at=clock_timestamp()+interval '1 second' WHERE id=$1`, [expiring.jobId]);
      await sql(`CREATE FUNCTION pg_temp_b064_route_pause() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN PERFORM pg_sleep(1.3); RETURN NEW; END$$`);
      await sql(`CREATE TRIGGER b064_route_pause BEFORE INSERT ON app.b064_vendor_account_marks FOR EACH ROW EXECUTE FUNCTION pg_temp_b064_route_pause()`);
      try {
        assert.equal(await vendorOpen(row), "/vendor-account/notifications?denied=1");
      } finally { await sql(`DROP TRIGGER b064_route_pause ON app.b064_vendor_account_marks`); await sql(`DROP FUNCTION pg_temp_b064_route_pause()`); }
      assert.equal((await sql(`SELECT 1 FROM app.b028_center_reads WHERE recipient_id=$1`, [row])).rowCount, 0);
    });

    await t.test("r3-B1 composed path: the root layout's brand resolver + the page + the open route read no vendor history before the flags; OFF and a throwing lookup → 404", async () => {
      // Test-only instrumentation on the disposable clone: every vendor history read (app.b026_vendor_account_history,
      // the read vendorWorkbenchAccess makes first) records a hit.
      await sql(`ALTER FUNCTION app.b026_vendor_account_history(text) RENAME TO b026_vendor_account_history_b064orig`);
      await sql(`CREATE TABLE public.b064_test_history_hits(at timestamptz NOT NULL DEFAULT clock_timestamp())`);
      await sql(`CREATE FUNCTION app.b026_vendor_account_history(p text) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,app AS $$
        BEGIN INSERT INTO public.b064_test_history_hits DEFAULT VALUES; RETURN app.b026_vendor_account_history_b064orig(p); END $$`);
      await sql(`GRANT EXECUTE ON FUNCTION app.b026_vendor_account_history(text) TO service_role`);
      const hits = async () => (await sql(`SELECT count(*)::int n FROM public.b064_test_history_hits`)).rows[0].n as number;
      try {
        vendorJar(); path = "/vendor-account/notifications";
        for (const [label, off, on] of [
          ["brand_v3", `UPDATE organizations SET feature_flags=feature_flags-'brand_v3' WHERE id=$1`, `UPDATE organizations SET feature_flags=feature_flags||'{"brand_v3":true}' WHERE id=$1`],
          ["vendor_workbench", `UPDATE organizations SET feature_flags=feature_flags-'vendor_workbench' WHERE id=$1`, `UPDATE organizations SET feature_flags=feature_flags||'{"vendor_workbench":true}' WHERE id=$1`],
          ["vendor_account", `UPDATE organizations SET feature_flags=feature_flags-'vendor_account' WHERE id=$1`, `UPDATE organizations SET feature_flags=feature_flags||'{"vendor_account":true}' WHERE id=$1`],
          ["notification_center_v2", `UPDATE organizations SET feature_flags=feature_flags-'notification_center_v2' WHERE id=$1`, `UPDATE organizations SET feature_flags=feature_flags||'{"notification_center_v2":true}' WHERE id=$1`],
          ["a failed lookup (no such organization)", `SELECT 1`, `SELECT 1`],
        ] as const) {
          if (label.startsWith("a failed")) jar.set("condola_org", randomUUID()); else await sql(off, [ORG_ID]);
          try {
            // src/app/layout.tsx (RootLayout and generateViewport; it imports CSS, so it is not loaded here) resolves the
            // brand with exactly `session?.orgId ?? await vendorWorkbenchBrandOrg()`; on this path readSession is null.
            assert.equal(await vendorWorkbenchBrandOrg(), null, label);
            assert.equal(await visit(VendorNotificationsPage, "/vendor-account/notifications"), "404", label);
            const response = await openVendor404(randomUUID());
            assert.equal(response.status, 404, label); assert.equal(await response.text(), "", label);
          } finally { if (label.startsWith("a failed")) jar.set("condola_org", ORG_ID); else await sql(on, [ORG_ID]); }
        }
        assert.equal(await hits(), 0, "OFF and failed lookups: no vendor history read anywhere on the path");
        assert.equal(await vendorWorkbenchBrandOrg(), ORG_ID, "ON: the layout brands the notification page with the vendor's organization");
        const on = await visit(VendorNotificationsPage, "/vendor-account/notifications");
        assert.ok(on.includes('data-testid="notifications-v3"'), "ON: the N-VEN list");
        assert.equal(await hits(), 0, "the notification page itself reads no vendor history");
        // Control: the legacy workbench path still reads history first (the instrumentation works; that path is unchanged).
        path = "/vendor-account/jobs";
        assert.notEqual(await visit(VendorJobsPage, "/vendor-account/jobs"), "404");
        assert.ok(await hits() > 0, "control: the workbench route reads vendor history");
      } finally {
        await sql(`DROP FUNCTION app.b026_vendor_account_history(text)`);
        await sql(`ALTER FUNCTION app.b026_vendor_account_history_b064orig(text) RENAME TO b026_vendor_account_history`);
        await sql(`DROP TABLE public.b064_test_history_hits`);
      }
    });
  } finally {
    if (brandEnv === undefined) delete process.env.BRAND_V2; else process.env.BRAND_V2 = brandEnv;
    runtime.React = previousReact; cookieSpy.mock.restore(); headerSpy.mock.restore();
    await clone.cleanup();
  }
});
