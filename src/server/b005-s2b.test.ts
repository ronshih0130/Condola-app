// MGT-160 / PLT-56 S2B-G6 / S2B-LOCK; runtime interleavings live in DB suites.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import type { Client } from "pg";
import { INVITE_CONTACT_LOCK_NS, INVITE_TOKEN_LOCK_NS, lockPortalContact } from "./portal-invite";
const read=(name:string)=>readFileSync(new URL(name,import.meta.url),"utf8");
const auth=read("./auth.ts"), issuer=read("./portal-invite.ts"), line=read("./line/login-link.ts");
const tenantGate=read("./portal-tenant-gate.ts");
function ordered(source:string,parts:string[]) {
  let previous=-1;
  for(const part of parts) { const at=source.indexOf(part,previous+1); assert.ok(at>previous,`missing/out-of-order: ${part}`); previous=at; }
}
test("MGT-160 PLT-56 S2B-LOCK distinct namespaces and canonical UUID payload",async()=>{
  assert.notEqual(INVITE_CONTACT_LOCK_NS,INVITE_TOKEN_LOCK_NS);
  const calls:{sql:string;args:unknown[]}[]=[];
  const c={query:async(sql:string,args:unknown[])=>{calls.push({sql,args});return {rows:[]};}} as unknown as Client;
  await lockPortalContact(c,"AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE");
  assert.deepEqual(calls,[{sql:"SELECT pg_advisory_xact_lock($1::integer, hashtext('portal-invite:' || $2::uuid::text))",args:[INVITE_CONTACT_LOCK_NS,"AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE"]}]);
  const { inviteClaimKey, hashInviteToken } = await import("./portal-invite");
  assert.equal(inviteClaimKey("link"), "accept:" + hashInviteToken("link"));
  assert.match(read("./domain.ts"),/await lockPortalContact\(client, ownerContactId\)/);
});
test("MGT-160 PLT-56 S2B-LOCK shared prefix and retained LINE flow ordering",()=>{
  // Spec-Change: approved #324 moves the locked party check into one shared helper; keep exact call order and lock proof.
  ordered(issuer.slice(issuer.indexOf("export async function issuePortalInvite")),["lockPortalContact(client", "FROM invitations", "FOR UPDATE", "FROM contacts", "FOR NO KEY UPDATE", "portalTenantPartyAllowedOn(client, session.orgId, input.leaseId, contact.id, true,"]);
  ordered(auth.slice(auth.indexOf("async function acceptPortalInvite")),["lockPortalContact(client", "FROM invitations", "FOR UPDATE", "FROM contacts", "FOR NO KEY UPDATE", "portalTenantPartyAllowedOn(client, row.org_id, invite.rows[0].lease_id, row.contact_id, true)", "provisionAcceptedLogin"]);
  ordered(line.slice(line.indexOf("export async function acceptLineLink")),["lockPortalContact(c", "await inviteOn", "proof, true", "FROM contacts", "FOR UPDATE OF c", "portalTenantPartyAllowedOn(c, f.org_id, invitation!.lease_id, f.contact_id, true)", "app.b033_link"]);
  ordered(tenantGate.slice(tenantGate.indexOf("export async function portalTenantPartyAllowedOn")),["FROM lease_parties lp", "lp.org_id=$1 AND lp.lease_id=$2", "lp.contact_id=$3", "FOR SHARE OF lp", "return lockFlag()"]);
  ordered(tenantGate.slice(tenantGate.indexOf("export async function lockPortalCotenantFlagOn")),["feature_flags->'cotenant_portal_invite'='true'::jsonb", "FROM organizations WHERE id=$1 FOR SHARE"]);
  ordered(issuer.slice(issuer.indexOf("export async function issuePortalInvite")),["portalTenantPartyAllowedOn(client", `withServiceRole(client, () => lockPortalCotenantFlagOn(client, session.orgId), "authenticated")`, "const login ="]);
  assert.match(tenantGate,/lp\.role='primary' OR \(lp\.role='co_tenant' AND o\.feature_flags->'cotenant_portal_invite'='true'::jsonb\)/);
  assert.match(auth,/id <> \$2 LIMIT 1 FOR SHARE NOWAIT/);
});
// Spec-Change: PLT-81 — the open invitation is read by pendingPortalInvite, which the code asks too.
test("MGT-160 PLT-56 S2B-G6 all-org checks precede writes, preserve weak precedence",()=>{
  const web=auth.slice(auth.indexOf("async function pendingPortalInvite"),auth.indexOf("async function acceptInviteOnce"));
  ordered(web,["c.archived_at IS NULL", "lp.lease_id = i.lease_id", "const row = await pendingPortalInvite(", "let target =", "const account =", "lockPortalContact", "contact.user_id !== row.user_id", "portalTenantPartyAllowedOn(client, row.org_id, invite.rows[0].lease_id, row.contact_id, true)", "provisionAcceptedLogin"]);
  assert.doesNotMatch(web.replace(/\/\/[^\n]*/g,""),/brand_v3|brandV3Enabled|INVITE_RESEND_RESULTS/);
  assert.match(web,/WHEN 'owner' THEN is_owner WHEN 'tenant' THEN is_tenant/);
  assert.match(web,/AND org_id = \$3 AND contact_id = \$4 AND kind = \$5::invitation_kind/);
  ordered(auth.slice(auth.indexOf("async function acceptInviteOnce")),["describeInviteForPage(token", "passwordAcceptable(password)", "return acceptPortalInvite"]);
});
