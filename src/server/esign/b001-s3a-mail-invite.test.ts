// TEN-60-AC8/AC11, OWN-37-AC4. Offline contract tests: no SQL execution.
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { bindPortalInviteForSigning, PORTAL_INVITE_DAYS } from '../portal-invite';
import type { Client } from 'pg';

const migration = 'supabase/migrations/20261124170000_b001_s3a_mail_copy.sql';
test('AC8 server expiry derives exclusively from the referenced signing and session org', async () => {
  const calls: { sql: string; args: unknown[] }[] = [];
  const client = { query: async (sql: string, args: unknown[]) => { calls.push({ sql, args }); return { rowCount: 1 }; } } as unknown as Client;
  await bindPortalInviteForSigning(client, 'org', 'invite', 'version');
  assert.equal(PORTAL_INVITE_DAYS, 7);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args, ['invite', 'org', 'version']);
  for (const fragment of ['expires_at=v.sign_by', 'i.org_id=$2', 'ec.org_id=i.org_id', "p->>'invitationId'=i.id::text", "p->>'contactId'=i.contact_id::text", "p->>'role'=i.kind::text", 'i.lease_id=ec.lease_id', 'v.sign_by > clock_timestamp()']) assert.ok(calls[0].sql.includes(fragment), fragment);
  const denied = { query: async () => ({ rowCount: 0 }) } as unknown as Client;
  await assert.rejects(bindPortalInviteForSigning(denied, 'other-org', 'invite', 'version'));
});
test('AC8 SQL guards bind, expiry, terminal invalidation, direct accept, and no public execution', () => {
  const sql = readFileSync(migration, 'utf8');
  for (const fragment of ['NEW.expires_at := v.sign_by', "NEW.status='accepted'", "SET status='revoked'", "SET lock_timeout='2s'", 'FOR SHARE OF ev;', "NEW.signing_version_id IS DISTINCT FROM OLD.signing_version_id", "NEW.state->>'v3'", 'REVOKE ALL ON FUNCTION', 'FROM PUBLIC, anon, authenticated']) assert.ok(sql.includes(fragment), fragment);
});
test('AC11 no generic invite in phase-1 gap, queued claim or final dispatch; ordinary invites unaffected', () => {
  const send = readFileSync('src/server/esign/send3.ts', 'utf8');
  assert.equal((send.match(/signing: true/g) ?? []).length, 2);
  assert.match(readFileSync('src/server/portal-invite.ts', 'utf8'), /if \(!input\.signing(?: && [^\n]*)?\) await produceNotificationEvent/);
  const sql = readFileSync(migration, 'utf8');
  assert.match(sql, /p_channel='email'[\s\S]*b001s3a_generic_invite_suppressed/);
  assert.ok(readFileSync('src/server/notification-delivery.ts', 'utf8').includes('genericSigningInviteSuppressed'));
});

test('shared claim replacement preflight matches the prior body; migration and service grant registered', () => {
  const previous = readFileSync('supabase/migrations/20261124160000_b120_handoff_notifications.sql', 'utf8');
  const body = /CREATE OR REPLACE FUNCTION app.b028_delivery_claim\([\s\S]*?AS \$\$([\s\S]*?)\$\$;/.exec(previous)![1];
  const hash = createHash('md5').update(body).digest('hex');
  assert.equal(hash, '1ad4526c3f7a09c5e68df6a52dd957ba');
  const sql = readFileSync(migration, 'utf8');
  assert.ok(sql.indexOf(`IS DISTINCT FROM '${hash}'`) < sql.indexOf('ALTER TABLE'));
  assert.ok(sql.includes(`IS DISTINCT FROM '${hash}'`));
  // TEN-60-AC11: preserve every B-120 safeguard while suppressing generic signing email.
  const replacement = /CREATE OR REPLACE FUNCTION app.b028_delivery_claim\([\s\S]*?AS \$\$([\s\S]*?)\$\$;/.exec(sql)![1];
  const suppression = "      AND NOT (p_channel='email' AND app.b001s3a_generic_invite_suppressed(p_org,a.source_kind,a.source_id))\n";
  assert.equal(replacement.split(suppression).length, 2);
  assert.equal(replacement.replace(suppression, ''), body);
  const privileges = readFileSync('scripts/check-function-privileges.sh', 'utf8');
  assert.match(privileges, /svc_ok text\[\] := ARRAY\[[^\n]*'b001s3a_generic_invite_suppressed'/);
  assert.match(privileges, /LIKE 'b001s3a[^\n]*<> 15/);
  assert.ok(readFileSync('scripts/write-pr-migrations.mjs', 'utf8').includes('"' + migration + '":'));
});
