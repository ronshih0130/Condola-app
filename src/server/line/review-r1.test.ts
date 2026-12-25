// PLT-34-AC4 — Ron's review-r1 edge cases, .oneliff-ref/ONE-LIFF-DESIGN-r1.md.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import ts from "typescript";
import type { Client } from "pg";
import { providerUserHash } from "./webhook";
import { chooseBoundContext, type BoundContext } from "./entry";
import { LineError } from "./login-token";
import { pushText } from "../test-line-text";
import { ticketStatusPolicy } from "./test-first-release-events"; // Spec-Change: PLT-55 — the B-038 sender is tested with `ticket_status` still admitted.
const requireHere = createRequire(import.meta.url);
function load<T>(path: string, mocks: Record<string, unknown> = {}, globals: Record<string, unknown> = {}): T {
 const exports = {};
 const code = ts.transpileModule(readFileSync(path, "utf8"), { fileName: path, compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;
 new Function("require", "exports", ...Object.keys(globals), code)((name: string) => mocks[name] ?? requireHere(name), exports, ...Object.values(globals));
 return exports as T;
}
const org = "00000000-0000-4000-8000-000000000001", other = "00000000-0000-4000-8000-000000000002";
const admission = { scopes: [{ org_id: org, persona: "tenant" as const }], channel: { id: "channel", liff_id: "1234567890-Shared", login_channel_id: "public", login_channel_secret_ref: "ref", line_provider_id: "provider" } };
const proof = { browser: "b".repeat(43), csrf: "c".repeat(43) };
const fromRows = (rows: unknown[]) => ({ rows, rowCount: rows.length });

for (const unified of [false, true]) for (const missing of ["portal off", "channel unselected with a reservation"]) {
 test(`PLT-34-AC4 M1 rent ${unified ? "ON" : "OFF"}: ${missing}`, async () => {
  let dispatched: import("./quota").LinePush | undefined, configReads = 0;
  const query = async (sql: string) => {
   if (sql.startsWith("SET LOCAL")) return fromRows([]);
   if (sql.includes("b037_prepare")) return fromRows([{ state: "eligible", channel_id: "channel", notification_id: "notice", link_id: "link", recipient_contact_id: "contact", liff_id: "legacy tenant", kind: "rent_due", locale: "en", due_date: "2026-12-05", currency: "TWD" }]);
   if (sql.includes("line_rent_bill")) return fromRows([{ period_start: null }]);
   if (sql.includes("b033_unified_enabled")) return fromRows([{ enabled: unified }]);
   if (sql.includes("b033_liff_entry_config")) { configReads++; return fromRows([]); }
   if (sql.includes("b037_mark")) return fromRows([{ state: unified ? "fallback" : "sent" }]);
   if (sql.includes("SELECT error")) return fromRows([{ reason: "line_guard" }]);
   throw new Error(`unexpected query: ${sql}`);
  };
  const mod = load<typeof import("./rent-pushes")>("src/server/line/rent-pushes.ts", {
   "../db": { svc: async (_: unknown, fn: (c: unknown) => unknown) => fn({ query }) },
   "./handoff-policy": { legacyLineAllowed: async () => true },
   "./quota": { dispatchLinePush: async (req: import("./quota").LinePush) => { dispatched = req; return { status: unified ? "skipped" : "accepted" }; } },
  });
  const result = await mod.dispatchRentPush(org, "claim", () => new Date(), { push: async () => { throw new Error("real transport forbidden"); } }, async () => ({ to: "fixture", identityPepper: "fixture" }), { LINE_PLATFORM_ENABLED: "true" });
  assert.equal(result.outcome, unified ? "fallback" : "sent");
  assert.ok(dispatched);
  assert.equal(configReads, unified ? 1 : 0);
  const text = pushText(dispatched.messages[0]);
  if (unified) assert.doesNotMatch(text, /liff\.line\.me/);
  else assert.ok(text.includes(`https://liff.line.me/legacy%20tenant?org=${org}`));
 });
}
for (const unified of [false, true]) test(`PLT-34-AC4 M1 repair ${unified ? "ON" : "OFF"}: portal off preserves dispatch/fallback`, async () => {
 let dispatches = 0, configReads = 0;
 const query = async (sql: string) => {
   if (sql.startsWith("SET LOCAL") || sql.includes("set_config")) return fromRows([]);
  if (sql.includes("b038_repair_enqueue")) return fromRows([{ n: 1 }]);
  if (sql.includes("f14_suppress_repair_queue") || sql.includes("f14_suppress_expiring_pushes")) return fromRows([]);
  if (sql.includes("b038_repair_claim")) return fromRows([{ notification_id: "notice", claim_id: "claim", token: "token", persona: "tenant", source_kind: "ticket_status", recipient_contact_id: "contact", channel_id: "channel" }]);
  if (sql.includes("b038_repair_context")) return fromRows([{ authority: "ok", channel_id: "channel", liff_id: "legacy tenant", kind: "ticket_status", locale: "en", ticket_number: 1, status_to: "completed", version_no: null }]);
  if (sql.includes("b033_unified_enabled")) return fromRows([{ enabled: unified }]);
  if (sql.includes("b033_liff_entry_config")) { configReads++; return fromRows([]); }
  if (sql.includes("b038_repair_complete")) return fromRows([]);
  throw new Error(`unexpected query: ${sql}`);
 };
 const mod = load<typeof import("./repair-push")>("src/server/line/repair-push.ts", {
  "./first-release-events": ticketStatusPolicy,
  "../db": { svc: async (_: unknown, fn: (c: unknown) => unknown) => fn({ query }) }, "./handoff-policy": { legacyLineAllowed: async () => true },
  "./quota": { LINE_TRANSPORT_TIMEOUT_MS: 10_000, dispatchLinePush: async (req: import("./quota").LinePush) => {
   dispatches++; const text = pushText(req.messages[0]);
   if (unified) assert.doesNotMatch(text, /liff\.line\.me/); else assert.ok(text.includes(`https://liff.line.me/legacy%20tenant?org=${org}`));
   return { status: unified ? "skipped" : "accepted", emailClaim: "email" };
  } },
 });
 const result = await mod.runLineRepairPushes(org, { limit: 1, env: { LINE_PLATFORM_ENABLED: "true" }, resolveTarget: async () => null, transport: { push: async () => { throw new Error("real transport forbidden"); } } });
 assert.equal(result.results[0].status, unified ? "skipped" : "accepted"); assert.equal(dispatches, 1); assert.equal(configReads, unified ? 1 : 0);
});

for (const entry of [false, true]) for (const settle of [false, true]) test(`PLT-34-AC4 B-033 OFF portal reaches transport; entry=${entry} settlement=${settle}`, { timeout: 2000 }, async () => {
 const events: string[] = [], sqls: string[] = [];
 const to = `U${"c".repeat(32)}`;
 const query = async (sql: string, params: unknown[] = []) => {
  sqls.push(sql);
  if (sql.includes("AS eligible")) {
   // Reproduce the legacy fixture: portal OFF => entry-config has no row; old per-portal ID exists.
   const legacy = /CASE WHEN app\.b033_unified_enabled\(n\.org_id\)/.test(sql);
   return fromRows([{ event_kind: "rent_due", eligible: legacy, enabled: true, fallback_ready: true, recipient_contact_id: "contact", link_id: "link", line_provider_id: "provider", provider_user_hash: providerUserHash("provider", to, "pepper") }]);
  }
  if (sql.includes("b033_unified_enabled")) return fromRows([{ enabled: false }]);
  if (sql.includes("b033_liff_entry_config")) throw new Error("OFF must not query portal config");
  if (sql.includes("b033_push_reservations") || sql.includes("b033_push_fallbacks")) return fromRows([]);
  if (sql.includes("b120_notification_allowed")) return fromRows([{ allowed: true }]);
  if (sql.includes("b033_push_reserve(")) return fromRows([{ status: "reserved", period_month: "2026-11-01", pushed_count: 0, reserved_count: 1 }]);
  if (sql.includes("b033_push_start")) return fromRows([{ state: "dispatching" }]);
  if (sql.includes("b033_push_settle")) { events.push("settle"); return fromRows([{ done: settle }]); }
  if (sql.includes("INSERT INTO public.deliveries")) { events.push(String(params[7])); return fromRows([]); }
  if (sql.includes("b033_push_fallback(")) return fromRows([{ state: "skipped", reason: "line_guard", email_claim: "email" }]);
  if (sql.startsWith("SET LOCAL") || sql.includes("pg_advisory_xact_lock")) return fromRows([]);
  throw new Error(`unexpected query: ${sql}`);
 };
 let active = false;
 const mod = load<typeof import("./quota")>("src/server/line/quota.ts", { "./handoff-policy": { handoffTransaction: () => async (_: unknown, fn: (c: unknown) => unknown) => {
  active = true; try { return await fn({ query }); } finally { active = false; events.push("commit"); }
 } } });
 const result = await mod.dispatchLinePush({ orgId: org, channelId: "channel", notificationId: "notice", claimId: "claim", persona: "tenant", to, identityPepper: "pepper", messages: [], ...(entry ? { entry: { mode: "legacy", liffId: "old" } as const } : {}) }, { push: async () => {
  assert.equal(active, false, "transport must run after decision transaction releases locks"); events.push("transport"); return { status: "accepted" };
 } }, { LINE_PLATFORM_ENABLED: "true", LINE_PUSH_QUOTA_GUARD: "true" });
 assert.ok(events.includes("transport"), "legacy portal-OFF transport must start (DB test's started promise)");
 assert.equal(result.status, settle ? "accepted" : "unknown"); assert.equal(events.includes("sent"), settle);
 // Spec-Change: review r2 — push transactions keep main's unbounded semantics (no lock/statement timeout
 // after a LINE accept that could later cause a duplicate Email); the b033 hang was the transport-start guard.
 // With entry=true only the new entry-config read (decision phase) sets its own local bounds.
 if (!entry) assert.ok(!sqls.some(sql => /lock_timeout|statement_timeout/.test(sql)), "push transactions keep main's unbounded semantics");
});

test("PLT-34-AC4 L1 manage skips archived contacts", async () => {
 const mod = load<typeof import("./entry")>("src/server/line/entry.ts", { "./login-link": {
  lineTransaction: async (fn: (c: unknown) => unknown) => fn({ query: async (sql: string) => sql.includes("FROM contacts") ? fromRows([{ id: sql.includes("ct.archived_at IS NULL") ? "active" : "archived" }]) : fromRows([{ name: "Company" }]) }),
  channelOn: async () => ({ id: "channel", mode: "unified", liff_id: admission.channel.liff_id }), sessionOn: async () => ({ user_id: "user" }),
 } });
 const result = await mod.resolveLiffEntry({ selectors: { kind: "portal", portal: "tenant", org, mode: "manage" }, admission, proof, sessionToken: "session" });
 assert.equal(result.kind, "portal"); if (result.kind === "portal") assert.equal(result.config.contactId, "active");
});
for (const persona of ["tenant", "owner", "vendor"] as const) test(`PLT-34-AC4 L2 ${persona} legacy org ignores unknown selectors while another org is unified`, async () => {
 let proofReads = 0;
 const mod = load<typeof import("./alias")>("src/server/line/alias.ts", {
  "./login-link": { ...requireHere("./login-link"), lineTransaction: async (fn: (c: unknown) => unknown) => fn({ query: async () => fromRows([{ org_id: other, persona, kind: "login", enabled: false }]) }), channelOn: async () => ({ mode: "legacy" }), flowOn: async () => ({ org_id: other, persona }) },
  "./login-routes": { ...requireHere("./login-routes"), browserProof: () => { proofReads++; throw new LineError(403, "csrf"); } },
 });
 const handler = mod.createLegacyLiffAlias(persona, { admission: async () => true, unified: async () => admission, legacy: async () => new Response("legacy") });
 for (const suffix of [`?org=${other}&unknown=yes&portal=staff`, `?flow=${"a".repeat(43)}&unknown=yes`]) {
  const res = await handler(new Request(`https://local.test/t/liff${suffix}`)); assert.equal(await res.text(), "legacy");
 }
 assert.equal(proofReads, 0, "legacy adapter owns B-035 channel/proof ordering");
});
for (const reuse of [false, true]) test(`PLT-34-AC4 L3 last-used failure preserves ${reuse ? "reused" : "new"} sign-in transaction`, async () => {
 const events: string[] = [], logs: unknown[][] = []; let aborted = false;
 const c = { query: async (sql: string) => {
  events.push(sql);
  if (sql.startsWith("ROLLBACK TO")) { aborted = false; return fromRows([]); }
  assert.equal(aborted, false, "failed preference SQL must be rolled back before continuing");
  if (sql.includes("b033_liff_remember")) { aborted = true; throw new Error("private fixture detail"); }
  // Spec-Change: DESIGN-r3 §4/§10 B-041 S-a2.5: a same-user session is reused only after the LINE-lineage reuse check.
  if (sql.includes("AS reusable")) return fromRows([{ reusable: true, expires_at: new Date() }]);
  if (sql.includes("FROM auth_sessions s")) return fromRows(reuse ? [{ id: "session", user_id: "user" }] : []);
  return fromRows([]);
 } } as unknown as Client;
 const mod = load<typeof import("./login-link")>("src/server/line/login-link.ts", { "../auth": { ...requireHere("../auth"), createSessionOn: async () => "new-session" } }, { console: { error: (...args: unknown[]) => logs.push(args) } });
 const flow = { id: "flow", kind: "login", entry_unified: true, org_id: org, persona: "tenant" } as import("./login-link").LineFlow;
 assert.equal(await mod.lineSessionOn(c, flow, "user", "identity", {} as import("../auth").RequestMeta, reuse ? "old-session" : undefined), reuse ? "old-session" : "new-session");
 await c.query("SELECT 1"); assert.equal(logs.length, 1); assert.doesNotMatch(JSON.stringify(logs), /private fixture detail/);
 assert.ok(events.some(sql => sql.startsWith("SAVEPOINT"))); assert.ok(events.some(sql => sql.startsWith("RELEASE SAVEPOINT")));
});

test("PLT-34-AC4 L4 OFF hook guards explicit reload and close, including stale initial view", async () => {
 let fetches = 0;
 const mod = load<typeof import("../../components/v3/shell/line-switch")>("src/components/v3/shell/line-switch.tsx", {
  react: { useState: (value: unknown) => [value, () => {}], useCallback: (fn: unknown) => fn, useEffect: (fn: () => void) => fn() },
  "../../../i18n/lanes/line-switch": {}, "../../../i18n/lanes/brand-v3": {},
 }, { fetch: async () => { fetches++; return { ok: false, status: 404 }; } });
 const hook = mod.useLineSwitch(false, () => {}, { rows: [], csrf: "fixture", autoOpen: false });
 await hook.load(); hook.close(); assert.equal(fetches, 0);
});
test("PLT-34-AC4 L4 shell passes explicit server admission to the hook", () => {
 assert.match(readFileSync("src/components/v3/shell/shared-shell.tsx", "utf8"), /useLineSwitch\(lineSwitchEnabled\s*&&\s*party !== "m"/);
});
test("PLT-34-AC4 L6 first bound portal follows company-name order, not UUID", () => {
 const rows: BoundContext[] = [{ org_id: org, persona: "tenant", identity_id: "identity", user_id: "user", company: "Zulu" }, { org_id: other, persona: "tenant", identity_id: "identity", user_id: "user", company: "Alpha" }];
 assert.equal(chooseBoundContext(rows)?.context.org_id, other);
});
test("PLT-34-AC4 M1 SQL push projections preserve legacy columns for the push-only resolver", () => {
 const sql = readFileSync("supabase/migrations/20261128120000_line_one_liff.sql", "utf8");
 for (const name of ["b037_prepare", "b038_repair_context"]) {
  const body = sql.match(new RegExp(`CREATE OR REPLACE FUNCTION app\\.${name}\\([\\s\\S]*?END \\$\\$;`))![0];
  assert.doesNotMatch(body, /b033_liff_entry_config/);
  assert.match(body, /ch\.liff_id_tenant/);
 }
});

test("PLT-34-AC4 L6 staff counts toward first-open two identities; valid preference stays closed", () => {
 const row: BoundContext = { org_id: org, persona: "tenant", identity_id: "identity", user_id: "user" };
 assert.equal(chooseBoundContext([row], undefined, 1)?.showSwitch, true);
 assert.equal(chooseBoundContext([row], row, 1)?.showSwitch, false);
 assert.equal(chooseBoundContext([row], undefined, 0)?.showSwitch, false);
});

for (const unified of [false, true]) test(`PLT-34-AC4 M1 repair ${unified ? "ON" : "OFF"}: unselected channel keeps immediate withhold`, async () => {
 let withheld = 0, dispatches = 0;
 const mod = load<typeof import("./repair-push")>("src/server/line/repair-push.ts", {
  "./first-release-events": ticketStatusPolicy,
  "../db": { svc: async (_: unknown, fn: (c: unknown) => unknown) => fn({ query: async (sql: string) => {
   if (sql.startsWith("SET LOCAL") || sql.includes("set_config")) return fromRows([]);
   if (sql.includes("b038_repair_enqueue")) return fromRows([{ n: 1 }]);
  if (sql.includes("f14_suppress_repair_queue") || sql.includes("f14_suppress_expiring_pushes")) return fromRows([]);
   if (sql.includes("b038_repair_claim")) return fromRows([{ notification_id: "notice", claim_id: "reserved-claim", token: "token", persona: "tenant", source_kind: "ticket_status", channel_id: "original-channel" }]);
   if (sql.includes("b038_repair_context")) return fromRows([{ authority: "ok", channel_id: null, liff_id: null, kind: "ticket_status" }]);
   if (sql.includes("b033_unified_enabled")) return fromRows([{ enabled: unified }]);
   if (sql.includes("b033_liff_entry_config")) { assert.equal(unified, true); return fromRows([]); }
   if (sql.includes("b038_repair_withhold")) { withheld++; return fromRows([{ state: "fallback", reason: "line_unavailable" }]); }
   throw new Error(`unexpected query: ${sql}`);
  } }) }, "./handoff-policy": { legacyLineAllowed: async () => true },
  "./quota": { LINE_TRANSPORT_TIMEOUT_MS: 10000, dispatchLinePush: async () => { dispatches++; } },
 });
 const result = await mod.runLineRepairPushes(org, { limit: 1, env: { LINE_PLATFORM_ENABLED: "true" }, resolveTarget: async () => null, transport: { push: async () => { throw new Error("real transport forbidden"); } } });
 assert.deepEqual(result.results, [{ notificationId: "notice", status: "fallback", reason: "line_unavailable" }]);
 assert.equal(withheld, 1); assert.equal(dispatches, 0);
});
for (const prior of [undefined, "unknown", "settled"]) test(`PLT-34-AC4 B-033 missing config: authorize/fallback and settled replay (${prior})`, async () => {
 const events: string[] = [];
 const mod = load<typeof import("./quota")>("src/server/line/quota.ts", {
  "./handoff-policy": { handoffTransaction: () => async (_: unknown, fn: (c: unknown) => unknown) => fn({ query: async (sql: string, params: unknown[]) => {
   if (sql.includes("AS eligible")) return fromRows([{ event_kind: "rent_due", eligible: false, enabled: true, fallback_ready: true }]);
   if (sql.includes("b033_push_reservations")) return fromRows(prior ? [{ status: prior, org_id: org, notification_id: "notice", line_channel_id: "original-channel" }] : []);
   if (sql.includes("b033_push_fallbacks")) return fromRows([]);
   if (sql.includes("b120_notification_allowed")) return fromRows([{ allowed: true }]);
   if (sql.includes("b033_push_fallback(")) { events.push("fallback"); assert.equal(params[4], "line_guard"); return fromRows([{ state: "skipped", email_claim: "email", reason: "line_guard" }]); }
   if (sql.startsWith("SET LOCAL") || sql.includes("pg_advisory_xact_lock")) return fromRows([]);
   throw new Error(`unexpected query: ${sql}`);
  } }) },
 });
 const result = await mod.dispatchLinePush({ orgId: org, channelId: "original-channel", notificationId: "notice", claimId: "claim", persona: "tenant", entry: { mode: "unified", liffId: null }, to: "", identityPepper: "", messages: [] }, { push: async () => { throw new Error("no link, no transport"); } }, { LINE_PLATFORM_ENABLED: "true", LINE_PUSH_QUOTA_GUARD: "true" }, { authorize: { check: async () => { events.push("authorize"); return "allow"; }, deniedReason: "revoked" } });
 assert.equal(result.status, prior === "settled" ? "accepted" : "skipped");
 assert.deepEqual(events, prior === "settled" ? [] : ["authorize", "fallback"]);
});

test("PLT-34-AC4 L2 B-035 legacy channel denial precedes browser proof even with another unified org", async () => {
 const events: string[] = [];
 const login = { ...requireHere("./login-link"), lineTransaction: async (fn: (c: unknown) => unknown) => fn({ query: async () => fromRows([{ org_id: other, persona: "vendor", kind: "login", enabled: false }]) }), channelOn: async () => { events.push("channel"); throw new LineError(404, "not_found"); } };
 const routes = { ...requireHere("./login-routes"), browserProof: () => { events.push("proof"); throw new LineError(403, "csrf"); } };
 const bootstrap = load<typeof import("./bootstrap")>("src/server/line/bootstrap.ts", { "./login-link": login, "./login-routes": routes, "./config": { readLineConfig: () => ({ platformEnabled: true }) } });
 const alias = load<typeof import("./alias")>("src/server/line/alias.ts", { "./login-link": login, "./login-routes": routes });
 const res = await alias.createLegacyLiffAlias("vendor", { admission: async () => true, unified: async () => admission, legacy: bootstrap.createLiffBootstrap("vendor") })(new Request(`https://local.test/v/liff?flow=${"a".repeat(43)}&extra=ignored`));
 assert.equal(res.status, 404); assert.equal(res.headers.get("set-cookie"), null); assert.deepEqual(events, ["channel"]);
});

for (const enabled of [false, true]) test(`PLT-34-AC4 L4 hydration requires server enable=${enabled}`, async () => {
 let fetches = 0;
 const mod = load<typeof import("../../components/v3/shell/line-switch")>("src/components/v3/shell/line-switch.tsx", {
  react: { useState: (value: unknown) => [value, () => {}], useCallback: (fn: unknown) => fn, useEffect: (fn: () => void) => fn() },
  "../../../i18n/lanes/line-switch": {}, "../../../i18n/lanes/brand-v3": {},
 }, { fetch: async () => { fetches++; return { ok: false, status: 404 }; } });
 mod.useLineSwitch(enabled, () => {}, null); await Promise.resolve(); assert.equal(fetches, enabled ? 1 : 0);
});
test("PLT-34-AC4 L4 server passes only current org/persona admission and can enable proof refresh", async () => {
 for (const enabled of [false, true]) {
  let reads = 0;
  const mod = load<typeof import("./shell-switch")>("src/server/line/shell-switch.ts", {
   "./entry": { unifiedEntryAdmission: async (scope: unknown) => { assert.deepEqual(scope, { orgId: org, persona: "tenant" }); return enabled ? admission : null; } },
   "next/headers": { cookies: async () => { reads++; return { toString: () => "" }; } },
   "./login-routes": { browserProof: () => { throw new Error("missing proof"); } },
   "./switch": { readLineSwitchView: () => assert.fail("missing proof cannot read business data") },
  });
  assert.deepEqual(await mod.readLineSwitchForShell(org, "tenant"), enabled ? { lineSwitchEnabled: true, initialLineSwitch: null } : null);
  assert.equal(reads, enabled ? 1 : 0);
 }
});

test("PLT-34-AC4 L6 verified server entry loads company order and active live staff for the sheet count", async t => {
 const prior = process.env.LINE_RECIPIENT_ENCRYPTION_KEY;
 t.after(() => { if (prior === undefined) delete process.env.LINE_RECIPIENT_ENCRYPTION_KEY; else process.env.LINE_RECIPIENT_ENCRYPTION_KEY = prior; });
 process.env.LINE_RECIPIENT_ENCRYPTION_KEY = randomBytes(32).toString("base64");
 let staffReads = 0, captures = 0;
 const mod = load<typeof import("./entry")>("src/server/line/entry.ts", {
  "./login-token": { ...requireHere("./login-token"), verifyLoginToken: async () => "U" + randomBytes(16).toString("hex") },
  "./login-link": { sessionOn: async () => null, lineTransaction: async (fn: (c: unknown) => unknown) => fn({ query: async (sql: string, params: unknown[]) => {
   if (sql.includes("b033_liff_bound")) { assert.match(sql, /o\.name AS company/); return fromRows([{ org_id: org, persona: "tenant", identity_id: "identity", user_id: "user", company: "Company" }]); }
   if (sql.includes("b033_liff_preference")) return fromRows([]);
   if (sql.includes("SAVEPOINT b137_recipient_capture")) return fromRows([]);
   if (sql.includes("b137_recipient_save")) {
    captures++;
    assert.deepEqual(params.slice(0,4), [org, admission.channel.id, null, "tenant"], "B137 verified LIFF capture is scoped");
    return fromRows([{ n: 1 }]);
   }
   if (sql.includes("FROM org_members")) {
    staffReads++; assert.match(sql, /m\.status='active' AND o\.environment='live'/); assert.deepEqual(params, ["user"]);
    return fromRows([{ org_id: other, persona: "manager", company: "Staff company", sample_allowed: true }]);
   }
   throw new Error(`unexpected query: ${sql}`);
  } }) },
 });
 const selected = await mod.resolveBoundLineEntry(admission, "verified fixture", undefined, async () => ({ secret: "fixture", identityPepper: "fixture", destination: "fixture" }));
 assert.equal(selected?.showSwitch, true); assert.equal(selected?.context.persona, "tenant"); assert.equal(staffReads, 1);
 assert.equal(captures, 1, "B137 verified entry captures once");
});

test("PLT-34-AC4 push builders never throw on missing/invalid unified configuration", async () => {
 const { rentPushLiffUrl } = await import("./rent-pushes"), { repairLiffLink } = await import("./repair-push");
 for (const id of ["", "invalid ID"]) {
  assert.equal(rentPushLiffUrl(id, org, "unified"), "");
  assert.equal(repairLiffLink(id, org, "tenant", "unified"), "");
 }
});

test("PLT-34-AC4 push config reads are bounded and mismatched unified channels supply no link", async () => {
 const { linePushEntryOn } = await import("./liff-url");
 for (const channelId of ["channel", "other-channel"]) {
  const sqls: string[] = [];
  const c = { query: async (sql: string) => {
   sqls.push(sql);
   if (sql.includes("b033_unified_enabled")) return fromRows([{ enabled: true }]);
   if (sql.includes("b033_liff_entry_config")) return fromRows([{ channelId, liffId: admission.channel.liff_id }]);
   return fromRows([]);
  } } as unknown as Client;
  assert.deepEqual(await linePushEntryOn(c, org, "tenant", "channel", "legacy"), { mode: "unified", liffId: channelId === "channel" ? admission.channel.liff_id : null });
  assert.match(sqls[0], /SET LOCAL lock_timeout/); assert.match(sqls[1], /SET LOCAL statement_timeout/);
 }
});
test("PLT-34-AC4 L3 unified OFF never writes a last-used preference or adds a savepoint", async () => {
 const sqls: string[] = [];
 const c = { query: async (sql: string) => { sqls.push(sql); return fromRows([{ id: "session", user_id: "user", reusable: true }]); } } as unknown as Client;
 const mod = load<typeof import("./login-link")>("src/server/line/login-link.ts");
 assert.equal(await mod.lineSessionOn(c, { kind: "login", entry_unified: false } as import("./login-link").LineFlow, "user", "identity", {} as import("../auth").RequestMeta, "old-session"), "old-session");
 // Spec-Change: DESIGN-r3 §4/§10 B-041 S-a2.5: the reuse adds one read-only LINE-lineage reuse check (2 statements, was 1).
 // Spec-Change: person-lock.ts. The person's row is taken first (3 statements, was 2).
 assert.equal(sqls.length, 3); assert.match(sqls[0], /FROM auth\.users WHERE id = \$1::uuid FOR NO KEY UPDATE$/); assert.match(sqls[2], /AS reusable/); assert.doesNotMatch(sqls.join("\n"), /b033_liff_remember|SAVEPOINT/);
});

test("PLT-34-AC4 M1 prepare retains a legacy ID if rollout turns OFF before link selection", () => {
 const sql = readFileSync("supabase/migrations/20261128120000_line_one_liff.sql", "utf8");
 for (const name of ["b037_prepare", "b038_repair_context"]) {
  const body = sql.match(new RegExp(`CREATE OR REPLACE FUNCTION app\\.${name}\\([\\s\\S]*?END \\$\\$;`))![0];
  assert.doesNotMatch(body, /b033_liff_entry_config/, "prepare must retain the legacy per-portal ID, not a possibly stale unified projection");
 }
});

test("PLT-59 persona discovery uses verified bound identity and the existing admission/session boundaries", async () => {
 const tenant = { org_id: org, persona: "tenant", identity_id: "tenant-id", user_id: "user", company: "Company" };
 const owner = { ...tenant, org_id: other, persona: "owner", identity_id: "owner-id" };
 let session: { user_id: string } | null = null, rows = [owner, tenant], verified = 0, created = 0, staffReads = 0;
 const mod = load<typeof import("./entry")>("src/server/line/entry.ts", {
  "./context-order": { ...requireHere("./context-order"), lineStaffContexts: async () => { staffReads++; return []; } },
  "./secrets": { resolveLocalLineSecret: async () => ({ secret: "fixture", identityPepper: "fixture" }) },
  "./login-token": { ...requireHere("./login-token"), verifyLoginToken: async (token: string) => {
   verified++; if (!token) throw new LineError(401, "invalid_line_token"); return "fixture";
  } },
  "./login-link": { sessionOn: async () => session, lineTransaction: async (fn: (c: unknown) => unknown) => fn({ query: async (sql: string) => {
   if (sql.includes("b033_liff_bound")) return fromRows(rows);
   if (sql.includes("b033_liff_preference")) return fromRows([owner]);
   if (sql.includes("SELECT name FROM organizations")) return fromRows([{ name: "Company" }]);
   throw new Error("Unexpected entry query");
  } }), channelOn: async () => ({ id: "channel", mode: "unified", liff_id: admission.channel.liff_id }),
  createLineFlow: async (input: { orgId: string; persona: string }, _proof: unknown, entry: { identityId: string }) => {
   created++; assert.equal(input.orgId, org); assert.equal(input.persona, "tenant"); assert.equal(entry.identityId, tenant.identity_id);
   return { flow: "fixture" };
  } },
 });
 const input = { selectors: { kind: "persona" as const, portal: "tenant" as const }, admission, proof, idToken: "fixture" };
 const result = await mod.resolveLiffEntry(input);
 assert.equal(result.kind, "portal");
 if (result.kind === "portal") assert.equal(result.config.persona, "tenant");
 assert.equal(created, 1);
 rows = [owner]; assert.deepEqual(await mod.resolveLiffEntry(input), { kind: "unavailable" });
 rows = [tenant]; session = { user_id: "other-user" }; await assert.rejects(mod.resolveLiffEntry(input), /account_mismatch/);
 session = null; await assert.rejects(mod.resolveLiffEntry({ ...input, idToken: undefined }), /invalid_line_token/);
 await assert.rejects(mod.resolveLiffEntry({ ...input, admission: { ...admission, scopes: [{ org_id: other, persona: "tenant" }] } }), /not_found/);
 await assert.rejects(mod.resolveLiffEntry({ ...input, selectors: { kind: "portal", portal: "tenant", org: other } }), /not_found/);
 await assert.rejects(mod.resolveLiffEntry({ ...input, recovered: true }), (error: unknown) => error instanceof LineError && error.status === 403 && error.message === "csrf");
 assert.equal(staffReads, 0);
 assert.equal(verified, 5); assert.equal(created, 1);
});

test("PLT-55 LINE preference read failure cannot reach transport or fallback",async()=>{
 const calls:string[]=[];
 const mod=load<typeof import("./quota")>("src/server/line/quota.ts",{
  "./handoff-policy":{handoffTransaction:()=>async (_:unknown,fn:(c:unknown)=>unknown)=>fn({query:async(sql:string)=>{
   if(sql.includes("AS eligible"))return fromRows([{event_kind:"rent_due",eligible:true,enabled:true,fallback_ready:true}]);
   if(sql.includes("pg_advisory_xact_lock")||sql.includes("b033_push_reservations")||sql.includes("b033_push_fallbacks"))return fromRows([]);
   if(sql.includes("b120_notification_allowed")){calls.push("preference");throw new Error("synthetic read failure");}
   calls.push(sql);
   throw new Error("unexpected query");
  }})},
 });
 const outcome=await mod.dispatchLinePush({orgId:org,channelId:"synthetic-channel",notificationId:"synthetic-notification",claimId:"synthetic-claim",persona:"tenant",to:"",identityPepper:"",messages:[]},
  {push:async()=>{calls.push("transport");return {status:"accepted"};}},{LINE_PLATFORM_ENABLED:"true",LINE_PUSH_QUOTA_GUARD:"true"});
 assert.equal(outcome.status,"unknown");
 assert.deepEqual(calls,["preference"]);
});

for (const { restricted, resolved } of [
 { restricted: false, resolved: false },
 { restricted: true, resolved: false },
 { restricted: true, resolved: true },
]) test(`B038 claim and completion (restricted=${restricted}, resolved=${resolved})`, async () => {
 let dispatches = 0;
 const completions: unknown[][] = [], claimQueries: string[] = [];
 const transaction = () => {
  let bound = false;
  return async (sql: string, params: unknown[] = []) => {
   if (sql.startsWith("SET LOCAL")) return fromRows([]);
   if (sql.includes("b038_repair_enqueue")) return fromRows([{ n: 1 }]);
   if (sql.includes("f14_suppress_repair_queue") || sql.includes("f14_suppress_expiring_pushes")) return fromRows([]);
   if (sql.includes("set_config('app.f14_line_events'")) {
    bound = JSON.parse(String(params[0])).ticket_status === "tenant";
    return fromRows([]);
   }
   if (sql.includes("b038_repair_claim")) {
    assert.ok(bound, "each claim needs its own transaction-local policy");
    claimQueries.push(sql);
    return fromRows([{ notification_id: "notice", claim_id: "claim", token: "token", persona: "tenant", source_kind: "ticket_status", recipient_contact_id: "contact", channel_id: "channel" }]);
   }
   if (sql.includes("b038_repair_context")) return fromRows([{ authority: "ok", channel_id: "channel", liff_id: "fixture", kind: "ticket_status", locale: "en", ticket_number: 1, status_to: "in_progress", version_no: null }]);
   if (sql.includes("b033_unified_enabled")) return fromRows([{ enabled: false }]);
   if (sql.includes("b038_repair_complete")) { completions.push(params.slice(3)); return fromRows([]); }
   throw new Error("unexpected repair query");
  };
 };
 const mod = load<typeof import("./repair-push")>("src/server/line/repair-push.ts", {
  "./first-release-events": ticketStatusPolicy,
  "../db": { svc: async (_: unknown, fn: (c: unknown) => unknown) => fn({ query: transaction() }) },
  "./handoff-policy": { legacyLineAllowed: async () => true },
  "./quota": { LINE_TRANSPORT_TIMEOUT_MS: 10_000, dispatchLinePush: async () => {
   dispatches++;
   return resolved ? { status: "unknown" } : { status: "skipped", reason: "line_guard", emailClaim: "email" };
  } },
 });
 const result = await mod.runLineRepairPushes(org, {
  limit: 1, env: { LINE_PLATFORM_ENABLED: "true" }, skipWithoutRecipient: restricted,
  resolveTarget: async () => resolved ? { to: "fixture", identityPepper: "fixture" } : null, transport: { push: async () => { throw new Error("unexpected transport"); } },
 });
 assert.equal(claimQueries.length, 1);
 assert.match(claimQueries[0], restricted ? /b038_repair_claim_line\(/ : /b038_repair_claim\(/);
 const skipped = restricted && !resolved;
 assert.equal(dispatches, skipped ? 0 : 1);
 assert.deepEqual(completions, [resolved ? ["requeue", null] : skipped ? ["skipped_no_recipient", "skipped_no_recipient"] : ["fallback", "line_guard"]]);
 assert.equal(result.results[0].status, resolved ? "unknown" : skipped ? "skipped_no_recipient" : "skipped");
});

test("F14 pins all six post-F15 predecessors and filters both repair claims before LIMIT", () => {
 const migration = (file: string) => readFileSync(`supabase/migrations/${file}.sql`, "utf8");
 const f14 = migration("20261231213000_f14_line_event_allowlist");
 const ns2 = migration("20261231188000_notify_switch_gates");
 const repair = migration("20261231182000_b038_truthful_repair_outcome");
 const payment = migration("20261231200000_payment_rejected_line");
 // S3 (20261107150000) rewrites the manual claim's single NOWAIT lock in place.
 const manual = migration("20261031100212_b010_b028_local_events").replaceAll(
  "LOCK TABLE public.platform_settings IN SHARE MODE NOWAIT;",
  "PERFORM app.lock_tables_bounded(ARRAY['public.platform_settings']::regclass[], 'SHARE');");
 const body = (sql: string, name: string) => sql.split(`FUNCTION app.${name}(`)[1].split("AS $$")[1].split("$$;")[0];
 const predecessors = [
  ["b033_push_expire", ns2], ["b120_legacy_email_allowed", payment], ["b038_repair_claim_line", repair],
  ["b038_repair_claim", migration("20261107100000_b038_line_repair_pushes")],
  ["b120_expire", migration("20261124160000_b120_handoff_notifications")], ["b028_claim_manual", manual],
 ];
 assert.deepEqual([...f14.matchAll(/^CREATE OR REPLACE FUNCTION app\.(\w+)\(/gm)].map(m => m[1]).sort(),
  predecessors.map(([name]) => name).sort());
 for (const [name, predecessor] of predecessors) {
  const hash = createHash("md5").update(body(predecessor, name)).digest("hex");
  const pin = f14.split("\n").find(line => line.includes(`md5(prosrc) FROM pg_catalog.pg_proc WHERE oid='app.${name}(`));
  assert.ok(pin?.includes(`IS DISTINCT FROM '${hash}'`), name);
 }
 // GAP1's rollout-scoped English denial and all ownership checks must survive the F14 exception.
 const legacy = "b120_legacy_email_allowed";
 const reversal = " AND NOT (a.channel='email' AND e.kind='payment_reversed' AND r.persona='tenant')";
 assert.equal(body(f14, legacy), body(payment, legacy).replace(" AND NOT app.b120_category_allowed", "\n" + reversal + "\n AND NOT app.b120_category_allowed"));
 for (const name of ["b038_repair_claim", "b038_repair_claim_line"]) {
  const selection = body(f14, name).split("FOR r IN SELECT")[1].split("LIMIT")[0];
  assert.ok(selection.includes("app.f14_reservation_allowed(p_org,p.claim_id,p.notification_id,nullif(current_setting('app.f14_line_events',true),'')::jsonb)"), name);
 }
 assert.doesNotMatch(body(f14, "b038_repair_claim_line"), /b033_push_expire|b038_fallback/);
});

for (const denial of ["source", "context", "write failure", "dispatcher"]) {
 test(`F14 B038 restricted repair denial at ${denial} cannot complete or fall back`, async () => {
  const calls: string[] = [];
  const query = async (sql: string) => {
   if (sql.includes("b038_repair_enqueue")) return fromRows([{ n: 1 }]);
   if (sql.startsWith("SET LOCAL") || sql.includes("f14_suppress_repair_queue") || sql.includes("f14_suppress_expiring_pushes") || sql.includes("set_config")) return fromRows([]);
   if (sql.includes("b038_repair_claim_line")) return fromRows([{ notification_id: "notice", claim_id: "claim", token: "token",
    persona: "tenant", source_kind: denial === "source" ? "approval_requested" : "ticket_status",
    recipient_contact_id: "contact", channel_id: "channel", expired: denial !== "dispatcher" }]);
   if (sql.includes("b038_repair_context")) return fromRows([{ authority: "ok", channel_id: "channel", liff_id: "fixture",
    kind: denial === "dispatcher" ? "ticket_status" : "approval_requested", ticket_number: 1, status_to: "in_progress", version_no: null }]);
   if (sql.includes("f14_suppress_line_claim")) {
    calls.push("suppress");
    if (denial === "write failure") throw new Error("synthetic suppression failure");
    return fromRows([]);
   }
   if (sql.includes("b033_unified_enabled")) { calls.push("liff"); return fromRows([{ enabled: false }]); }
   calls.push(sql);
   throw new Error("unexpected query");
  };
  const mod = load<typeof import("./repair-push")>("src/server/line/repair-push.ts", {
  "./first-release-events": ticketStatusPolicy,
   "../db": { svc: async (_: unknown, fn: (c: unknown) => unknown) => fn({ query }) },
   "./handoff-policy": { legacyLineAllowed: async () => true },
   "./quota": { LINE_TRANSPORT_TIMEOUT_MS: 10_000, dispatchLinePush: async () => {
    calls.push("dispatch"); return { status: "suppressed", reason: "suppressed_by_preference" };
   } },
  });
  const result = await mod.runLineRepairPushes(org, {
   limit: 1, env: { LINE_PLATFORM_ENABLED: "true" }, skipWithoutRecipient: true,
   resolveTarget: async () => { calls.push("resolve"); return { to: "fixture", identityPepper: "fixture" }; },
   transport: { push: async () => { throw new Error("unexpected transport"); } },
  });
  assert.deepEqual(calls, denial === "source" ? ["suppress"] : denial === "dispatcher" ? ["resolve", "liff", "dispatch"] : ["resolve", "suppress"]);
  assert.deepEqual(result.results, [denial === "write failure" ? { notificationId: "notice", status: "error" } :
   { notificationId: "notice", status: "suppressed", reason: denial === "dispatcher" ? "suppressed_by_preference" : "first_release_event_denied" }]);
 });
}
