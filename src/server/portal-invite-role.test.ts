// Round 24 TEN-60-AC8/AC11: preserve signing refusal through protected-store role cleanup.
import assert from 'node:assert/strict';
import test from 'node:test';
import type { Client } from 'pg';
import { mapDbError } from './errors';
import { purgePortalInviteSecrets } from './portal-invite';

for (const restore of ['authenticated', 'reset'] as const) {
  const restoreSql = restore === 'authenticated' ? 'SET LOCAL ROLE authenticated' : 'RESET ROLE';
  test(`signing refusal survives aborted transaction role cleanup (${restore})`, async t => {
    const refusal = Object.assign(new Error('Signing invitation cannot rotate while signing is open'), { code: '23514' });
    const aborted = Object.assign(new Error('current transaction is aborted'), { code: '25P02' });
    const calls: string[] = [];
    const client = { query: async (sql: string) => {
      calls.push(sql);
      if (calls.length === 3) throw refusal;
      if (calls.length === 4) throw aborted;
      return { rows: [] };
    } } as unknown as Client;
    t.mock.method(console, 'error', () => {});
    await assert.rejects(purgePortalInviteSecrets(client, restore), (error: unknown) => {
      assert.equal(error, refusal, 'role cleanup must retain the original SQL refusal');
      const mapped = mapDbError(error);
      assert.equal(mapped.message, 'errors.generic');
      assert.deepEqual(mapped.cause, { code: '23514' });
      return true;
    });
    assert.deepEqual(calls, ['RESET ROLE', 'SET LOCAL ROLE service_role', 'SELECT app.purge_portal_invite_secrets()', restoreSql]);
  });

  test(`successful protected operation restores role and propagates cleanup failure (${restore})`, async () => {
    const cleanupError = new Error('Synthetic role restoration failure');
    for (const failCleanup of [false, true]) {
      const calls: string[] = [];
      const client = { query: async (sql: string) => {
        calls.push(sql);
        if (failCleanup && calls.length === 4) throw cleanupError;
        return { rows: [] };
      } } as unknown as Client;
      if (failCleanup) await assert.rejects(purgePortalInviteSecrets(client, restore), error => error === cleanupError);
      else await purgePortalInviteSecrets(client, restore);
      assert.deepEqual(calls, ['RESET ROLE', 'SET LOCAL ROLE service_role', 'SELECT app.purge_portal_invite_secrets()', restoreSql]);
    }
  });
}
