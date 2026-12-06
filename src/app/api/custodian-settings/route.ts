import { withFlagGate } from '@/server/flag-gate';
import { readCappedJson } from '@/server/read-capped-json';
import { custodianSettingsEnabled, readCustodian, setCustodian, type CustodianAnswer, type CustodianCommand, type CustodianKind } from '@/server/b135b-custodian';

const headers = { 'Cache-Control': 'private, no-store', Vary: 'Cookie' };
function response(r: CustodianAnswer) {
  const code: Record<string, number> = { disabled: 404, not_found: 404, forbidden: 403, invalid: 422, conflict: 409, unavailable: 503 };
  return Response.json(r, { status: code[r.status] ?? 200, headers });
}

/** B-135(b) MGT-83-AC1/AC5: read for admin, manager and accountant. */
export const GET = withFlagGate({ flagKey: 'b135b_custodian_settings', flag: s => custodianSettingsEnabled(s), tag: 'custodian_read' }, async (request, session) => {
  const q = new URL(request.url).searchParams;
  return response(await readCustodian(session, (q.get('kind') ?? '') as CustodianKind, q.get('target') ?? ''));
});

/** MGT-83-AC5: admin-only write; non-admin gets 403. */
export const POST = withFlagGate({ flagKey: 'b135b_custodian_settings', flag: s => custodianSettingsEnabled(s), tag: 'custodian_write', sameOrigin: true }, async (request, session) =>
  response(await setCustodian(session, async () => {
    const body = await readCappedJson(request, 4096);
    if (!body.ok) return null as unknown as CustodianCommand;
    return body.value as CustodianCommand;
  })));
