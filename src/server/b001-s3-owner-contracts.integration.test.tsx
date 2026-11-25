// OWN-37-AC3: the real owner contracts route + DB readers, in a cloned disposable DB.
// Integrator runs this file. Only Next request session/consent and notFound are adapted; no reader is stubbed.
import React from "react";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import ts from "typescript";
import { renderToStaticMarkup } from "react-dom/server";
import { query, withClient } from "./db";
import { ORG_ID, USERS } from "./ids";
import { cloneTestDatabase } from "./test-database-clone";
import { insertTestAuthSession } from "./test-auth-session";
import { disposableDbUrl } from "./test-disposable-db";
import * as paper from "./paper-contract-v3";
import * as ui from "./paper-contract-ui";
import { ownerUnit } from "./b092-owner-unit";
import { displaySampleName } from "./sandbox-data";
import * as views from "../components/v3/paper-contract/views";
import * as ownerViews from "../components/v3/owner/unit";
import { ownerPaperHref } from "../components/v3/paper-contract/owner-entry";
import * as signerUi from "./esign/signer-ui";
import * as signerViews from "../components/esign-signer-v3-route";
import type { Session } from "./types";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;
let actor: Session;
const previousPaper = process.env.PAPER_CONTRACT_V3_ENABLED;
test.before(async () => {
  clone = await cloneTestDatabase();
  process.env.PAPER_CONTRACT_V3_ENABLED = "true";
  await query(`UPDATE organizations SET feature_flags=feature_flags || '{"brand_v2":true,"brand_v3":true,"paper_contract_v3":true}'::jsonb WHERE id=$1`, [ORG_ID]);
});
test.after(async () => {
  if (previousPaper === undefined) delete process.env.PAPER_CONTRACT_V3_ENABLED;
  else process.env.PAPER_CONTRACT_V3_ENABLED = previousPaper;
  await clone?.cleanup();
});
const requireHere = createRequire(import.meta.url);
function compile(path: string): Record<string, unknown> {
  const mocks: Record<string, unknown> = {
    "next/navigation": { notFound: () => { throw Error("TEST_NOT_FOUND"); } },
    "@/server/consent-gate": { requireCurrentConsent: async () => undefined },
    "@/server/session": { getSession: async () => actor },
    "@/server/flag-gate": { FLAG_GATE: Symbol.for("owner-route-test-gate") },
    "@/server/paper-contract-v3": paper, "@/server/paper-contract-ui": ui,
    "@/server/b092-owner-unit": { ownerUnit }, "@/server/sandbox-data": { displaySampleName },
    "@/components/v3/paper-contract/views": views, "@/components/v3/owner/unit": ownerViews,
    "@/components/v3/paper-contract/owner-entry": { ownerPaperHref },
    "@/server/esign/signer-ui": signerUi,
    "@/components/esign-signer-v3-route": signerViews,
  };
  const code = ts.transpileModule(readFileSync(path, "utf8"), { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true,
  } }).outputText;
  const exports: Record<string, unknown> = {};
  new Function("require", "exports", code)((name: string) => {
    if (name === "@/server/page-flag-gate") return compile("src/server/page-flag-gate.ts");
    if (name in mocks) return mocks[name];
    if (["react", "react/jsx-runtime"].includes(name)) return requireHere(name);
    throw Error(`Unmocked import ${name}`);
  }, exports);
  return exports;
}
const route = compile("src/app/o/units/[unitId]/contracts/page.tsx").default as (p: {
  params: Promise<{ unitId: string }>; searchParams: Promise<{ room?: string }>;
}) => Promise<React.ReactNode>;
async function session(userId: string, kind: "owner" | "staff" = "owner"): Promise<Session> {
  return { userId, sessionId: await withClient(c => insertTestAuthSession(c, userId)), orgId: ORG_ID, liveOrgId: ORG_ID,
    kind, role: kind === "staff" ? "admin" : null, environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null, name: "Synthetic", email: "" };
}
async function owner(property: string, from = "2000-01-01", to: string | null = null) {
  const user = randomUUID();
  await query("INSERT INTO auth.users(id,email,role,aud) VALUES($1,$2,'authenticated','authenticated')", [user, `${user}@example.test`]);
  const contact = (await query<{ id: string }>("INSERT INTO contacts(org_id,user_id,is_owner,display_name) VALUES($1,$2,true,'Synthetic owner') RETURNING id::text", [ORG_ID, user])).rows[0].id;
  await query("INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from,effective_to) VALUES($1,$2,$3,$4::date,$5::date)", [ORG_ID, property, contact, from, to]);
  return session(user);
}
async function fixture() {
  const property = (await query<{ id: string }>("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,$2,'TW','TWD','Asia/Taipei') RETURNING id::text", [ORG_ID, `S3 owner ${randomUUID()}`])).rows[0].id;
  const unit = async (label: string, mode: string) => (await query<{ id: string }>("INSERT INTO units(org_id,property_id,label,rental_mode) VALUES($1,$2,$3,$4) RETURNING id::text", [ORG_ID, property, label, mode])).rows[0].id;
  const whole = await unit("1F", "whole_unit"), split = await unit("2F", "by_room");
  const room = (await query<{ id: string }>("INSERT INTO rooms(org_id,unit_id,label) VALUES($1,$2,'A') RETURNING id::text", [ORG_ID, split])).rows[0].id;
  const admin = await session(USERS.admin, "staff");
  const today = (await ui.paperDateContext(admin))!.today;
  async function lease(unit: string, room: string | null, filename: string) {
    const leaseId = (await query<{ id: string }>(`INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,target_room_id,status,esign_status,start_date,end_date,currency,rent_amount_minor)
      VALUES($1,$2,$3,$4,$5,'active','imported','2001-01-01','2099-12-31','TWD',1850000) RETURNING id::text`, [ORG_ID, property, unit, room ? null : unit, room])).rows[0].id;
    const tenant = (await query<{ id: string }>("INSERT INTO contacts(org_id,is_tenant,display_name) VALUES($1,true,'Synthetic tenant') RETURNING id::text", [ORG_ID])).rows[0].id;
    await query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [ORG_ID, leaseId, tenant]);
    const staged = await paper.stagePaperFile3(admin, { requestId: randomUUID(), leaseId, fileName: filename, bytes: Buffer.from("%PDF-1.4 synthetic") });
    assert.ok(staged.ok, JSON.stringify(staged));
    const saved = await paper.recordPaperContract3(admin, { requestId: randomUUID(), leaseId, signedOn: today, stagedIds: [staged.stagedId] });
    assert.ok(saved.ok, JSON.stringify(saved));
    return leaseId;
  }
  const wholeLease = await lease(whole, null, "whole-live.pdf"), roomLease = await lease(split, room, "room-live.pdf");
  return { property, whole, split, room, wholeLease, roomLease, today };
}
async function render(s: Session, unitId: string, room?: string) {
  actor = s;
  return renderToStaticMarkup(await route({ params: Promise.resolve({ unitId }), searchParams: Promise.resolve({ room }) }));
}

test("OWN-37-AC3 owner contracts route admits current owner/live record; isolates future, ended, other, archives and unit/room", async () => {
  const f = await fixture(), g = await fixture();
  const current = await owner(f.property), other = await owner(g.property);
  const future = await owner(f.property, "2099-01-01"), ended = await owner(f.property, "2000-01-01", f.today);
  const whole = await render(current, f.whole);
  assert.match(whole, /owner-paper-contract/); assert.match(whole, /whole-live.pdf/); assert.doesNotMatch(whole, /room-live.pdf|作廢/);
  assert.equal(await ui.ownerPaperLease(current, f.whole, null), f.wholeLease);
  const room = await render(current, f.split, f.room);
  assert.match(room, /room-live.pdf/); assert.doesNotMatch(room, /whole-live.pdf/);
  assert.equal(await ui.ownerPaperLease(current, f.split, f.room), f.roomLease);
  for (const denied of [future, ended, other]) {
    assert.equal((await ownerUnit(denied, f.whole, null)).state, "forbidden");
    assert.doesNotMatch(await render(denied, f.whole), /owner-paper-contract|live.pdf|\/api\/paper-contract/);
  }
  for (const [unitId, roomId] of [[f.whole, f.room], [f.split, undefined], [f.split, g.room]] as const) {
    assert.equal((await ownerUnit(current, unitId, roomId ?? null)).state, "forbidden");
    assert.doesNotMatch(await render(current, unitId, roomId), /owner-paper-contract|live.pdf/);
  }
  for (const [table, record, unitId, roomId] of [
    ["rooms", f.room, f.split, f.room], ["units", f.whole, f.whole, undefined],
    ["properties", f.property, f.whole, undefined],
  ] as const) {
    await query(`UPDATE ${table} SET archived_at=now() WHERE id=$1`, [record]);
    try {
      const html = await render(current, unitId, roomId).catch(error => { if (error.message === "TEST_NOT_FOUND") return "404"; throw error; });
      assert.doesNotMatch(html, /owner-paper-contract|live.pdf|\/api\/paper-contract/, table);
    } finally { await query(`UPDATE ${table} SET archived_at=NULL WHERE id=$1`, [record]); }
  }
});
