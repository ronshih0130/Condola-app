// MGT-184-AC8: what staff read while vendor_link is not in effect: right after dispatching and on the repair's own page. The real form
// actions, the address each one goes to and the real pages, in both designs and languages. Only the request's cookies are test ones.
// Run: CONDOLA_RLS_DISPOSABLE=YES DATABASE_URL=… (never staging). Synthetic data only.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test, { mock } from "node:test";
import nextHeaders from "next/headers";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import React from "react";
import { prerenderToNodeStream } from "react-dom/static";
import TicketPage from "../app/m/tickets/[id]/page";
import TicketsPage from "../app/m/tickets/page";
import { actionDispatchVendor } from "./actions";
import { actionOpsDispatch } from "./b057-actions";
import { buildStoredConsent } from "./consent";
import { query } from "./db";
import { ORG_ID, ORG2_ID, USERS } from "./ids";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const VENDOR = "Synthetic vendor", PHONE = "+886900000121";
const says = {
  "zh-TW": `${VENDOR}目前無法用連結查看本案，也不會收到通知，請直接聯絡。`,
  en: `${VENDOR} can't open this work order with a link right now and won't be notified. Please contact them directly.`,
} as const;
const title = { "zh-TW": `已派給${VENDOR}`, en: `Assigned to ${VENDOR}` } as const;
const until = { "zh-TW": /連結有效至/, en: /Link works until/ } as const;
const hint = { "zh-TW": /系統不會代你寄出連結/, en: /does not send the link for you/ } as const;
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined, place: { id: string; unit: string }, vendor = "";
const spies: { mock: { restore(): void } }[] = [], jar = new Map<string, string>();
const runtime = globalThis as typeof globalThis & { React?: typeof React }, previousReact = runtime.React;

async function vendorLink(company: boolean | null, listed: boolean) {
  await query("INSERT INTO platform_settings(key,value) VALUES('vendor_link',$1::jsonb) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value",
    [JSON.stringify({ enabled: true, allowed_org_ids: listed ? [ORG_ID] : [ORG2_ID] })]);
  await query("UPDATE organizations SET feature_flags=(feature_flags-'vendor_link')||jsonb_strip_nulls(jsonb_build_object('vendor_link',$2::boolean)) WHERE id=$1", [ORG_ID, company]);
}
test.before(async () => {
  clone = await cloneTestDatabase();
  runtime.React = React;
  const token = randomUUID(), consent = buildStoredConsent("signup");
  for (const [key, value] of [["condola_session", token], ["condola_org", ORG_ID], ["condola_portal_role", "staff"]]) jar.set(key, value);
  await query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')", [randomUUID(), USERS.admin, createHash("sha256").update(token).digest("hex")]);
  await query("INSERT INTO consents(user_id,accepted_at,terms_version,privacy_version,source) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING",
    [USERS.admin, consent.accepted_at, consent.terms_version, consent.privacy_version, consent.source]);
  spies.push(mock.method(nextHeaders, "cookies", async () => ({ get: (key: string) => jar.has(key) ? { value: jar.get(key)! } : undefined,
    set() {}, delete() {}, has: (key: string) => jar.has(key), getAll: () => [] }) as never),
  mock.method(nextHeaders, "headers", async () => new Headers({ "x-pathname": "/m/tickets", host: "127.0.0.1:43124" }) as never));
  place = (await query<{ id: string; unit: string }>(`SELECT p.id::text, u.id::text AS unit FROM properties p JOIN units u ON u.property_id=p.id
    WHERE p.org_id=$1 AND p.archived_at IS NULL AND u.archived_at IS NULL AND p.currency='TWD' ORDER BY p.name LIMIT 1`, [ORG_ID])).rows[0];
  vendor = (await query<{ id: string }>("INSERT INTO contacts(org_id,is_vendor,display_name,phone_e164,vendor_trade) VALUES($1,true,$2,$3,'plumbing') RETURNING id::text", [ORG_ID, VENDOR, PHONE])).rows[0].id;
  await query("INSERT INTO platform_settings(key,value) VALUES('daily_ops_panel',$1::jsonb) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value", [JSON.stringify({ enabled: true, allowed_org_ids: [ORG_ID] })]);
  await query(`UPDATE organizations SET plan_tier='beta',feature_flags=feature_flags||'{"vendor_dispatch":true,"daily_ops_panel":true,"repair_approvals":false}'::jsonb WHERE id=$1`, [ORG_ID]);
});
test.after(async () => {
  for (const spy of spies) spy.mock.restore();
  runtime.React = previousReact;
  await clone?.cleanup();
});

/** Dispatches a new repair with the design's own form and returns the address the browser is sent to. */
async function dispatched(brand: boolean) {
  const ticket = (await query<{ id: string }>(`INSERT INTO maintenance_tickets (org_id, property_id, unit_id, category, title, status, reported_by_user, ticket_number)
    SELECT $1,$2,$3,'plumbing','Synthetic repair','open',$4, coalesce(max(ticket_number),0)+1 FROM maintenance_tickets WHERE org_id=$1 RETURNING id::text`,
  [ORG_ID, place.id, place.unit, USERS.admin])).rows[0].id;
  const form = new FormData();
  for (const [name, value] of Object.entries({ ticketId: ticket, handler: "vendor", vendorId: vendor, contactWindow: "Synthetic window" })) form.set(name, value);
  let address = "";
  try { await (brand ? actionOpsDispatch : actionDispatchVendor)(form); } catch (error) {
    const [kind, , to] = String((error as { digest?: string }).digest).split(";");
    if (kind !== "NEXT_REDIRECT") throw error;
    address = to;
  }
  assert.equal(address, brand ? `/m/tickets?panel=dispatched&ticket=${ticket}` : `/m/tickets/${ticket}`);
  const token = (await query<{ token: string }>("SELECT s.token FROM repair_vendor_secrets s JOIN repair_vendor_jobs j ON j.id=s.job_id WHERE j.ticket_id=$1", [ticket])).rows[0].token;
  return { ticket, address, token };
}
async function open(address: string, locale: string) {
  jar.set("condola_locale", locale);
  const url = new URL(address, "http://127.0.0.1:43124"), id = url.pathname.split("/")[3], searchParams = Promise.resolve(Object.fromEntries(url.searchParams));
  const node = id ? await TicketPage({ params: Promise.resolve({ id }), searchParams }) : await TicketsPage({ searchParams });
  const router = { back() {}, forward() {}, refresh() {}, push() {}, replace() {}, prefetch() {} } as never;
  const { prelude } = await prerenderToNodeStream(<AppRouterContext.Provider value={router}>{node}</AppRouterContext.Provider>);
  let out = ""; for await (const chunk of prelude) out += chunk.toString();
  return out.replaceAll("<!-- -->", "").replaceAll("&#x27;", "'");
}
const part = (html: string, testid: string) => { const at = html.indexOf(`data-testid="${testid}"`); assert.ok(at >= 0, testid); return html.slice(at); };

const off = [["switched off", false, true], ["never set", null, true], ["not on the global list", true, false]] as const;
for (const brand of [true, false]) test(`MGT-184-AC8: staff are told that the vendor isn't, ${brand ? "current" : "earlier"} design`, async () => {
  await query("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object('brand_v2',true,'brand_v3',$2::boolean) WHERE id=$1", [ORG_ID, brand]);
  for (const locale of ["zh-TW", "en"] as const) {
    for (const [label, company, listed] of off) {
      await vendorLink(company, listed);
      const job = await dispatched(brand), at = `${label}, ${locale}`;
      if (brand) {
        const panel = part(await open(job.address, locale), "ops-dispatched");
        assert.ok(panel.includes(title[locale]) && panel.includes(says[locale]), at);
        assert.doesNotMatch(panel, /ops-copy-link|\/v\/|<input/, at);
        assert.doesNotMatch(panel, hint[locale], at);
      }
      const html = await open(`/m/tickets/${job.ticket}`, locale), card = part(html, "vendor-dispatch");
      assert.ok(!html.includes(job.token), at);
      assert.ok(card.indexOf(says[locale]) > 0 && card.indexOf(says[locale]) < card.indexOf('data-testid="vendor-job-summary"'), `${at}: above the vendor's name and phone`);
      assert.ok(card.includes(VENDOR) && card.includes('data-testid="vendor-revoke"'), at);
      assert.doesNotMatch(card, until[locale], at);
      assert.doesNotMatch(card, /vendor-sharing-form|\/v\/|vendor-dispatch-form/, at);
    }
    // In effect: the sharing form, the link on the repair's page, and nothing of the sentence.
    await vendorLink(true, true);
    const job = await dispatched(brand);
    if (brand) {
      const panel = part(await open(job.address, locale), "ops-dispatched");
      // The vendor sees nothing until staff confirm what is shared, so the panel gives the step to that and no link yet.
      assert.ok(panel.includes(title[locale]) && panel.includes("ops-vendor-unshared") && panel.includes(`/m/tickets/${job.ticket}#vendor-shared-description`));
      assert.doesNotMatch(panel, /ops-copy-link|\/v\//);
      assert.ok(!panel.includes(says[locale]));
    }
    const card = part(await open(`/m/tickets/${job.ticket}`, locale), "vendor-dispatch");
    assert.match(card, until[locale]);
    assert.ok(card.includes("vendor-sharing-form") && card.includes(`/v/${job.token}`) && !card.includes(says[locale]));
  }
});

test("the step in the panel after sending leads to the sharing form, for 管理員 and 經理, in 3.0 and 4.0", async () => {
  await vendorLink(true, true);
  const consent = buildStoredConsent("signup"), before = jar.get("condola_session")!, manager = randomUUID();
  await query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')", [randomUUID(), USERS.manager, createHash("sha256").update(manager).digest("hex")]);
  await query("INSERT INTO consents(user_id,accepted_at,terms_version,privacy_version,source) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING",
    [USERS.manager, consent.accepted_at, consent.terms_version, consent.privacy_version, consent.source]);
  try {
    for (const v4 of [false, true]) for (const [who, session] of [["admin", before], ["manager", manager]]) {
      const at = `${v4 ? "4.0" : "3.0"}, ${who}`;
      jar.set("condola_session", session);
      await query("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object('brand_v2',true,'brand_v3',true,'brand_v4',$2::boolean) WHERE id=$1", [ORG_ID, v4]);
      const job = await dispatched(true), panel = await open(job.address, "zh-TW");
      assert.equal(panel.includes("staff-repairs-v4"), v4, at);
      const step = /<a [^>]*data-testid="ops-review-sharing"[^>]*>/.exec(panel)?.[0], href = /href="([^"]+)"/.exec(step ?? "")?.[1];
      assert.ok(href, `${at}: the step`); assert.ok(!panel.includes(job.token), `${at}: no link yet`);
      if (v4) { // 4.0's list: the row's button leads to the same form, not to 「派工」 again.
        const button = new RegExp(`<a (?=[^>]*class="b4-btn")[^>]*href="(/m/tickets/${job.ticket}[^"]*)"[^>]*>([^<]+)<`).exec(await open("/m/tickets", "zh-TW"));
        assert.deepEqual(button?.slice(1), [href, "確認分享內容"], `${at}: the list's button`);
      }
      const page = await open(href, "zh-TW"), anchor = new URL(href, "http://127.0.0.1").hash.slice(1);
      const form = part(page, "vendor-sharing-form");
      assert.ok(form.includes("確認並分享") && form.includes(`value="${job.ticket}"`), at);
      if (anchor) assert.ok(form.includes(`id="${anchor}"`), `${at}: the place on the page`);
    }
  } finally {
    jar.set("condola_session", before);
    await query("UPDATE organizations SET feature_flags=feature_flags-'brand_v4' WHERE id=$1", [ORG_ID]);
  }
});
