// MGT-160 / PLT-56 S2B-G6 / S2B-LOCK; runtime interleavings live in DB suites.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import type { Client } from "pg";
import { INVITE_CONTACT_LOCK_NS, INVITE_TOKEN_LOCK_NS, lockPortalContact } from "./portal-invite";
const read=(name:string)=>readFileSync(new URL(name,import.meta.url),"utf8");
const auth=read("./auth.ts"), issuer=read("./portal-invite.ts"), line=read("./line/login-link.ts");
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
  assert.match(issuer,/pg_advisory_xact_lock\(\$1::integer, hashtext\(\$2\)\)/);
  assert.match(read("./domain.ts"),/await lockPortalContact\(client, ownerContactId\)/);
});
test("MGT-160 PLT-56 S2B-LOCK shared prefix and retained LINE flow ordering",()=>{
  ordered(issuer.slice(issuer.indexOf("export async function issuePortalInvite")),["lockPortalContact(client", "FROM invitations", "FOR UPDATE", "FROM contacts", "FOR NO KEY UPDATE", "FROM lease_parties", "FOR SHARE"]);
  ordered(auth.slice(auth.indexOf("async function acceptPortalInvite")),["lockPortalContact(client", "FROM invitations", "FOR UPDATE", "FROM contacts", "FOR NO KEY UPDATE", "FROM lease_parties", "FOR SHARE", "provisionAcceptedLogin"]);
  ordered(line.slice(line.indexOf("export async function acceptLineLink")),["lockPortalContact(c", "await inviteOn", "proof, true", "FROM contacts", "FOR UPDATE OF c", "FROM lease_parties", "FOR SHARE", "app.b033_link"]);
  assert.match(auth,/id <> \$2 LIMIT 1 FOR SHARE NOWAIT/);
});
test("MGT-160 PLT-56 S2B-G6 all-org checks precede writes, preserve weak precedence",()=>{
  const web=auth.slice(auth.indexOf("async function acceptPortalInvite"),auth.indexOf("async function acceptInviteOnce"));
  ordered(web,["c.archived_at IS NULL", "lp.lease_id = i.lease_id", "const row =", "let target =", "const account =", "lockPortalContact", "contact.user_id !== row.user_id", "FROM lease_parties", "provisionAcceptedLogin"]);
  assert.doesNotMatch(web.replace(/\/\/[^\n]*/g,""),/brand_v3|brandV3Enabled|INVITE_RESEND_RESULTS/);
  assert.match(web,/WHEN 'owner' THEN is_owner WHEN 'tenant' THEN is_tenant/);
  assert.match(web,/AND org_id = \$3 AND contact_id = \$4 AND kind = \$5::invitation_kind/);
  ordered(auth.slice(auth.indexOf("async function acceptInviteOnce")),["describeInvite(token", "passwordAcceptable(password)", "return acceptPortalInvite"]);
});
