// TEN-65: with rent reminders on, 「輪到我」 on the 通知 page is the only switch for them. The tenant's real pages, menu, save
// action and preference endpoint on a cloned disposable database; synthetic data. That only this switch decides who gets a
// mail or a LINE message is in rent-reminder-mail.integration.test.ts and b037-line-rent-pushes.integration.test.ts.
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import test, { mock } from "node:test";
import nextHeaders from "next/headers";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import React from "react";
import { prerenderToNodeStream } from "react-dom/static";
import type NotificationsPageType from "../app/t/notifications/page";
import type ReminderPageType from "../app/t/reminders/[id]/page";
import { tenantShellView } from "./b090-tenant-shell";
import { buildStoredConsent } from "./consent";
import { withClient } from "./db";
import { ORG2_ID, ORG_ID, USERS } from "./ids";
import { notificationPreferenceRequest } from "./notification-preferences";
import { actionTenantDuePreference } from "./reminder-actions";
import { resetAndSeed } from "./seed";
import { getSession } from "./session";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const sql = (q: string, values: unknown[] = []) => withClient(client => client.query(q, values));
const jar = new Map<string, string>(), saved = { ...process.env };
const runtime = globalThis as typeof globalThis & { React?: typeof React }, previousReact = runtime.React;
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined, lease: string;
let ReminderPage: typeof ReminderPageType, NotificationsPage: typeof NotificationsPageType;

test.before(async () => {
  clone = await cloneTestDatabase();
  runtime.React = React;
  ReminderPage = (await import("../app/t/reminders/[id]/page")).default;
  NotificationsPage = (await import("../app/t/notifications/page")).default;
  mock.method(nextHeaders, "cookies", async () => ({ get: (key: string) => jar.has(key) ? { value: jar.get(key)! } : undefined,
    set: () => {}, delete: () => {}, has: (key: string) => jar.has(key), getAll: () => [] }) as never);
  mock.method(nextHeaders, "headers", async () => new Headers({ "x-pathname": "/t" }) as never);
  Object.assign(process.env, { DEMO_MODE: "true", ID_DOC_ENCRYPTION_KEY: randomBytes(32).toString("hex") });
  await resetAndSeed();
  delete process.env.DEMO_MODE; delete process.env.BRAND_V2;
  const token = randomUUID(), consent = buildStoredConsent("signup"), user = USERS.tenant2;
  await sql("INSERT INTO auth_sessions(user_id,token_hash,expires_at) VALUES($1,$2,now()+interval '1 hour')", [user, createHash("sha256").update(token).digest("hex")]);
  await sql("INSERT INTO consents(user_id,accepted_at,terms_version,privacy_version,source) VALUES($1,$2,$3,$4,$5)",
    [user, consent.accepted_at, consent.terms_version, consent.privacy_version, consent.source]);
  lease = (await sql(`SELECT l.id::text FROM leases l JOIN lease_parties lp ON lp.lease_id=l.id AND lp.role='primary' JOIN contacts c ON c.id=lp.contact_id
    WHERE l.org_id=$1 AND c.user_id=$2 AND l.status='active'`, [ORG_ID, user])).rows[0].id;
  jar.set("condola_session", token); jar.set("condola_lease", lease);
});
test.after(async () => {
  mock.restoreAll(); runtime.React = previousReact;
  for (const key of ["DEMO_MODE", "ID_DOC_ENCRYPTION_KEY", "BRAND_V2"]) { if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key]; }
  await clone?.cleanup();
});

async function company(on: { mail: boolean; bell: boolean; older: boolean }) {
  for (const [key, value] of [["handoff_notifications_v3", true], ["rent_reminder_mail", on.mail], ["notification_center_v2", on.bell], ["rent_reminders_v2", on.older]] as const) {
    await sql("INSERT INTO platform_settings(key,value) VALUES($1,$2::jsonb) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value", [key, JSON.stringify({ enabled: value, allowed_org_ids: value ? [ORG_ID] : [] })]);
    if (key !== "rent_reminder_mail") await sql("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object($2::text,$3::boolean) WHERE id=$1", [ORG_ID, key, value]);
  }
  await sql("UPDATE organizations SET feature_flags=feature_flags||'{\"brand_v2\":true,\"brand_v3\":true}' WHERE id=$1", [ORG_ID]);
  await sql("DELETE FROM app.b010_tenant_due_preferences");
}
/** What a page or action answers: its HTML, or where it leads. */
async function answer(run: () => Promise<unknown>): Promise<string> {
  try {
    const node = await run() as React.ReactNode, router = { back() {}, forward() {}, refresh() {}, push() {}, replace() {}, prefetch() {} } as never;
    const { prelude } = await prerenderToNodeStream(<AppRouterContext.Provider value={router}>{node}</AppRouterContext.Provider>);
    let out = ""; for await (const chunk of prelude) out += chunk.toString();
    return out;
  } catch (error) {
    const digest = (error as { digest?: string }).digest ?? "";
    if (digest.startsWith("NEXT_REDIRECT")) return `to ${digest.split(";")[2]}`;
    if (digest.endsWith(";404")) return "404";
    throw error;
  }
}
const oldAddress = () => answer(() => ReminderPage({ params: Promise.resolve({ id: lease }), searchParams: Promise.resolve({}) }));
const notifications = () => answer(() => NotificationsPage({ searchParams: Promise.resolve({}) }));
const save = (enabled: boolean) => answer(async () => {
  const data = new FormData(); data.set("leaseId", lease); data.set("enabled", String(enabled));
  await actionTenantDuePreference(data);
});
const menu = async () => (await tenantShellView(await getSession(), false)).more.map(entry => entry.id);
const olderChoices = async () => (await sql("SELECT due_enabled FROM app.b010_tenant_due_preferences")).rows;
/** The card with the switch asks this endpoint once it is in the browser. */
const preference = async (change?: boolean) => {
  const headers = { cookie: `condola_session=${jar.get("condola_session")}`, origin: "https://example.test", "content-type": "application/json" };
  const answer = await notificationPreferenceRequest(new Request("https://example.test/api/notifications/preferences", change === undefined ? { headers }
    : { method: "PATCH", headers, body: JSON.stringify({ handoffAction: change }) }), change === undefined ? "GET" : "PATCH");
  return answer.status === 200 ? (await answer.json() as { handoffAction: boolean }).handoffAction : answer.status;
};

test("TEN-65-AC2 and AC3: with reminders on, the older page leads to 通知, and its switch goes off and on again, whatever rent_reminders_v2 says", async () => {
  for (const older of [false, true]) {
    await company({ mail: true, bell: true, older });
    assert.ok(!(await menu()).includes("reminders"), "TEN65_NO_ENTRY");
    assert.equal(await oldAddress(), "to /t/notifications", "TEN65_OLD_ADDRESS");
    assert.equal(await save(false), "to /t/notifications", "TEN65_OLD_ACTION");
    assert.deepEqual(await olderChoices(), [], "TEN65_OLD_ACTION_WRITES_NOTHING");
    assert.match(await notifications(), /data-testid="self-notify"/, "TEN65_REACHABLE");
    assert.equal(await preference(), true);
    assert.equal(await preference(false), false);
    assert.match(await notifications(), /data-testid="self-notify"/, "TEN65_REACHABLE while off");
    assert.equal(await preference(), false);
    assert.equal(await preference(true), true, "TEN65_ON_AGAIN");
  }
});

test("TEN-65-AC3: without the bell a company's reminders don't count as on", async () => {
  const on = async () => (await sql("SELECT app.rent_reminder_mail_on($1) AS on", [ORG_ID])).rows[0].on;
  await company({ mail: true, bell: true, older: false });
  assert.equal(await on(), true);
  await company({ mail: true, bell: false, older: false });
  assert.equal(await on(), false);
  assert.equal(await notifications(), "404");
  // Each half of the bell alone isn't enough.
  await sql("UPDATE organizations SET feature_flags=feature_flags||'{\"notification_center_v2\":true}' WHERE id=$1", [ORG_ID]);
  assert.equal(await on(), false, "TEN65_BELL_LIST");
  await company({ mail: true, bell: true, older: false });
  await sql("UPDATE organizations SET feature_flags=feature_flags-'notification_center_v2' WHERE id=$1", [ORG_ID]);
  assert.equal(await on(), false, "TEN65_BELL_COMPANY");
});

test("TEN-65-AC2: a company without these reminders keeps the older page and its choice", async () => {
  for (const on of [{ mail: false, bell: true, older: true }, { mail: true, bell: false, older: true }]) {
    await company(on);
    assert.ok((await menu()).includes("reminders"));
    assert.match(await oldAddress(), /data-testid="tenant-due-toggle"/);
    assert.equal(await save(false), `to /t/reminders/${lease}?saved=1`);
    assert.deepEqual(await olderChoices(), [{ due_enabled: false }]);
  }
  await company({ mail: false, bell: true, older: false });
  assert.ok(!(await menu()).includes("reminders"));
  assert.equal(await oldAddress(), "404");
});

test("TEN-65-AC4: the count before switching on gives two numbers: who turned the older switch off, and who of them rents now", async () => {
  await company({ mail: false, bell: true, older: false });
  const text = readFileSync("scripts/rent-reminder-older-switch-count.sql", "utf8");
  assert.match(text, /\nBEGIN READ ONLY;\nSELECT [^;]+;\nCOMMIT;\n$/);
  const count = async () => (await sql(text.replace(/^[^]*\nBEGIN READ ONLY;/, "").replace(/COMMIT;\n$/, "").replace(":'partner'", "$1"), [ORG_ID])).rows;
  assert.deepEqual(await count(), [{ turned_off: "0", of_them_renting_now: "0" }]);
  const choose = (user: string, org = ORG_ID, on = false) => sql("INSERT INTO app.b010_tenant_due_preferences(org_id,user_id,due_enabled) VALUES($1,$2,$3) ON CONFLICT(org_id,user_id) DO UPDATE SET due_enabled=excluded.due_enabled", [org, user, on]);
  await choose(USERS.tenant2);
  assert.deepEqual(await count(), [{ turned_off: "1", of_them_renting_now: "1" }]);
  // Somebody without a lease in this company, a choice that is on, and a choice in another company.
  await choose(USERS.admin); await choose(USERS.tenant, ORG_ID, true); await choose(USERS.tenant, ORG2_ID);
  assert.deepEqual(await count(), [{ turned_off: "2", of_them_renting_now: "1" }]);
  await sql("UPDATE leases SET moved_out_on=current_date-3 WHERE id=$1", [lease]);
  assert.deepEqual(await count(), [{ turned_off: "2", of_them_renting_now: "0" }]);
  await sql("UPDATE leases SET moved_out_on=NULL WHERE id=$1", [lease]);
});
