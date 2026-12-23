import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test, { mock } from "node:test";
import nextHeaders from "next/headers";
import React from "react";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { prerenderToNodeStream } from "react-dom/static";
import TenantHistoryPage from "../app/t/history/[leaseId]/page";
import TenantPayPage from "../app/t/pay/page";
import { cookieName, ORG_COOKIE, PORTAL_ROLE_COOKIE, SESSION_COOKIE } from "../lib/cookie-names";
import { buildStoredConsent } from "./consent";
import { rejectPayment } from "./domain";
import { ORG_ID } from "./ids";
import { admin, confirm, coTenant, db, lease, leaseIs, line, lineNowWorld, ON, orgFlags, payment, people, rows, setPlatform, settled } from "./test-line-now";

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
/** Signed in to the app with this account. */
async function signIn(who: Person) {
  const token = randomUUID(), consent = buildStoredConsent("portal");
  await db.query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')", [randomUUID(), who.user, createHash("sha256").update(token).digest("hex")]);
  await db.query("INSERT INTO consents(user_id,accepted_at,terms_version,privacy_version,source) VALUES($1,$2,$3,$4,$5)", [who.user, consent.accepted_at, consent.terms_version, consent.privacy_version, consent.source]);
  jar.clear();
  for (const [key, value] of [[SESSION_COOKIE, token], [ORG_COOKIE, ORG_ID], [PORTAL_ROLE_COOKIE, "tenant"]]) jar.set(cookieName(key), value);
}
/** The page behind this address as text, wherever it leads. */
async function opened(path: string): Promise<{ at: string; text: string }> {
  for (let i = 0; i < 4; i++) {
    const url = new URL(path, "https://staging.condola.app"), query = Promise.resolve(Object.fromEntries(url.searchParams)), history = /^\/t\/history\/([^/]+)$/.exec(url.pathname);
    assert.ok(url.pathname === "/t/pay" || history, `no page is known for ${url.pathname}`);
    try {
      const node = history ? await TenantHistoryPage({ params: Promise.resolve({ leaseId: history[1] }), searchParams: query }) : await TenantPayPage({ searchParams: query });
      const router = { back() {}, forward() {}, refresh() {}, push() {}, replace() {}, prefetch() {} } as never;
      const { prelude } = await prerenderToNodeStream(<AppRouterContext.Provider value={router}>{node as React.ReactNode}</AppRouterContext.Provider>);
      let html = ""; for await (const chunk of prelude) html += chunk.toString();
      return { at: url.pathname, text: html.replace(/<(script|style)[\s\S]*?<\/\1>/g, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ") };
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
  await signIn(who);
  for (const result of ["confirmed", "refused"] as const) {
    line.pushes = [];
    const id = await payment({ contact: who.contact, user: who.user, amount: 700 }), reason = `Synthetic reason ${randomUUID().slice(0, 8)}`;
    if (result === "confirmed") assert.equal((await confirm(id)).status, "confirmed"); else await rejectPayment(admin, id, reason, { quiet: true, bell: true });
    await settled();
    assert.deepEqual([await rows({ source: id }), line.pushes.map(p => p.to)], [[`payment_${result === "confirmed" ? "confirmed" : "rejected"}:sent`], [people.get(who.contact)]]);
    const next = new URL(line.pushes[0].text.split("\n").find(l => l.startsWith("https://"))!).searchParams.get("next")!;
    assert.equal(new URL(next, "https://staging.condola.app").searchParams.get("payment"), id);
    const page = await opened(next);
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
