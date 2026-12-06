import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import type { Client } from "pg";
import type { LineFlow } from "./login-link";
import { inviteFlowSeconds, inviteJoinBranchOn, lineJoinEnabledOn } from "./invite-join";
const flow = { kind: "invite", persona: "tenant", verified_hash: "verified", contact_id: "contact", line_channel_id: "channel" } as LineFlow;
const account = { id: "user", has_password: false, last_sign_in_at: null };
function client(eligible = true, sameLine = false) {
 const calls: string[] = [];
 return { calls, db: { query: async (sql: string) => {
  calls.push(sql);
  if (sql.includes("AS required")) return { rows: [{ required: false }] };
  if (sql.includes("AS eligible")) return { rows: [{ eligible }] };
  if (sql.includes("SELECT id FROM app.b033") || sql.includes("SELECT l.id")) return { rows: sameLine ? [{ id: "identity" }] : [] };
  return { rows: [] };
 } } as unknown as Client };
}
test("PLT-59 AC0: no classification or account queries before flow LINE verification", async () => {
 const { db, calls } = client();
 assert.equal(await inviteJoinBranchOn(db, { ...flow, verified_hash: null }, null, undefined, "invite@example.test"), "existing");
 assert.deepEqual(calls, []);
});
test("PLT-59 AC0: NEW absent account requires pinned email and unclaimed contact", async () => {
 const { db } = client();
 assert.equal(await inviteJoinBranchOn(db, flow, null, undefined, "invite@example.test"), "new");
 assert.equal(await inviteJoinBranchOn(db, flow, "someone", undefined, "invite@example.test"), "existing");
 assert.equal(await inviteJoinBranchOn(db, flow, null, undefined, null), "existing");
});
test("PLT-59 AC0 CoS guard: only this never-activated principal with every exclusion clear is NEW", async () => {
 assert.equal(await inviteJoinBranchOn(client().db, flow, "user", account, "invite@example.test"), "new");
 assert.equal(await inviteJoinBranchOn(client(false).db, flow, "user", account, "invite@example.test"), "existing");
 for (const candidate of [{ ...account, has_password: true }, { ...account, last_sign_in_at: new Date() }])
  assert.equal(await inviteJoinBranchOn(client().db, flow, "user", candidate, "invite@example.test"), "existing");
 assert.equal(await inviteJoinBranchOn(client().db, flow, null, account, "invite@example.test"), "existing");
});
test("PLT-59 AC8 first case: only the same live LINE login skips password", async () => {
 assert.equal(await inviteJoinBranchOn(client(true, true).db, flow, "user", { ...account, has_password: true }, "invite@example.test"), "same_line");
 assert.equal(await inviteJoinBranchOn(client().db, flow, "user", { ...account, has_password: true }, "invite@example.test"), "existing");
});
test("PLT-59 flow TTL: only flagged tenant invites last 15 minutes", () => {
 for (const kind of ["invite", "login", "bind", "unlink", "esign_identity"] as const)
  for (const persona of ["tenant", "owner", "vendor"] as const) {
   assert.equal(inviteFlowSeconds(kind, persona, false), 300);
   assert.equal(inviteFlowSeconds(kind, persona, true), kind === "invite" && persona === "tenant" ? 900 : 300);
  }
});
test("PLT-59 flag is strict default OFF, including malformed metadata and org override", async () => {
 const org = "11111111-1111-1111-1111-111111111111";
 const valid = { enabled: true, allowed_org_ids: [org], expires_at: "2026-12-31T23:59:59Z" };
 const now = Date.now; Date.now = () => Date.parse("2026-12-06T00:00:00Z");
 try {
  for (const value of [undefined, {}, { ...valid, enabled: "true" }, { ...valid, allowed_org_ids: [] }, { ...valid, expires_at: "bad" }, { ...valid, expires_at: "2026-01-01T00:00:00Z" }, valid]) {
   const db = { query: async (sql: string) => ({ rows: sql.includes("platform_settings") ? [{ value }] : [{ enabled: true }] }) } as unknown as Client;
   assert.equal(await lineJoinEnabledOn(db, org), value === valid);
  }
 } finally { Date.now = now; }
});

test("PLT-59 AC0/AC7: exact migration seed has no expiry and cannot activate by flipping enabled", async () => {
 const migration = readFileSync("supabase/migrations/20261213090000_plt59_line_join.sql", "utf8");
 const match = migration.match(/VALUES\s*\('plt59_line_join','([^']+)'::jsonb\)/);
 assert.ok(match);
 const seed = JSON.parse(match[1]);
 assert.deepEqual(seed, { enabled: false, allowed_org_ids: [] });
 assert.equal(Object.hasOwn(seed, "expires_at"), false);
 assert.match(migration, /ON CONFLICT\(key\) DO NOTHING;/);
 const org = "11111111-1111-1111-1111-111111111111";
 const now = Date.now; Date.now = () => Date.parse("2026-12-06T00:00:00Z");
 try {
  // The populated allowlist case isolates the missing-expiry guard.
  for (const value of [seed, { ...seed, enabled: true }, { ...seed, enabled: true, allowed_org_ids: [org] }]) {
   const calls: string[] = [];
   const db = { query: async (sql: string) => {
    calls.push(sql);
    return { rows: sql.includes("platform_settings") ? [{ value }] : [{ enabled: true }] };
   } } as unknown as Client;
   assert.equal(await lineJoinEnabledOn(db, org), false);
   assert.deepEqual(calls, ["SELECT value FROM platform_settings WHERE key='plt59_line_join' FOR SHARE"]);
  }
 } finally { Date.now = now; }
});

test("PLT-59 AC8: same LINE does not bypass enabled/required MFA or an unknown MFA result", async () => {
 for (const required of [true, undefined]) {
  const base = client(true, true).db;
  const db = { query: async (sql: string, values: unknown[]) => sql.includes("AS required") ? { rows: required === undefined ? [] : [{ required }] } : base.query(sql, values) } as unknown as Client;
  assert.equal(await inviteJoinBranchOn(db, flow, "user", account, "invite@example.test"), "existing");
 }
});
test("PLT-59 flag lookup failures propagate instead of authorizing the new branch", async () => {
 const db = { query: async () => { throw new Error("unavailable"); } } as unknown as Client;
 await assert.rejects(() => lineJoinEnabledOn(db, "org"), /unavailable/);
});
