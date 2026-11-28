import { withFlagGate } from '@/server/flag-gate';
import { brandV3EnabledForOrg } from '@/server/brand-v3';
import { guardEffectiveSession } from '@/server/b017-custom-role-governance';
import { answerRenewal, fileMoveOut, changeAnswer, withdrawNotice, readTenantIntent, tenantIntentEnabledForOrg, type IntentInput, type IntentResult } from '@/server/b089-tenant-intent';
import { readCappedJson } from '@/server/read-capped-json';
import { FlowError } from '@/server/errors';
import { asIntentView } from '@/components/v3/tenant/intent-model';
import { isUuid } from '@/server/repair-rules';

export const dynamic = 'force-dynamic';
const headers = { 'Cache-Control': 'private, no-store', Vary: 'Cookie' };
function response(result: IntentResult) {
  const codes: Record<string, number> = { disabled: 404, not_found: 404, forbidden: 403, invalid: 422, invalid_date: 422, conflict: 409, stale: 409, answered: 409, locked: 409, unavailable: 503, unknown: 503 };
  return Response.json(result, { status: codes[result.status] ?? 200, headers });
}
function failure(error: unknown) {
  if (error instanceof FlowError && error.key === 'errors.notFound') return response({ status: 'not_found' });
  if ((error instanceof FlowError && error.key === 'errors.forbidden') || (error as {code?:string})?.code === '42501') return response({ status: 'forbidden' });
  // An exception during a transaction/response may indicate a lost commit reply.
  return response({ status: 'unknown' });
}
export const GET = withFlagGate({ flagKey: 'tenant_intent', flag: async s => await brandV3EnabledForOrg(s.orgId) && await tenantIntentEnabledForOrg(s.orgId), tag: 'b089_read' }, async (request, input) => {
  try {
    if (input.kind !== 'tenant') return response({ status: 'forbidden' });
    const session = await guardEffectiveSession(input, 'leases.edit');
    const leaseId = new URL(request.url).searchParams.get('leaseId') ?? '';
    if (!isUuid(leaseId)) return response({ status: 'invalid' });
    const result = await readTenantIntent(session, () => leaseId);
    return response(asIntentView(result) ?? { status: result.status === 'ready' ? 'unavailable' : result.status });
  } catch (error) { return failure(error); }
});
export const POST = withFlagGate({ flagKey: 'tenant_intent', flag: async s => await brandV3EnabledForOrg(s.orgId) && await tenantIntentEnabledForOrg(s.orgId), tag: 'b089_write', sameOrigin: true }, async (request, input) => {
  try {
    if (input.kind !== 'tenant') return response({ status: 'forbidden' });
    const session = await guardEffectiveSession(input, 'leases.edit');
    const body = await readCappedJson(request);
    if (!body.ok) return response({ status: 'invalid' });
    const command = body.value as { action: string; form: IntentInput } | null;
    const form = command?.form;
    if (!form || !isUuid(form.leaseId) || !isUuid(form.requestId) || !Number.isInteger(form.expectedRevision) ||
        form.expectedRevision < 0 || form.expectedRevision > 2147483647 || typeof form.fingerprint !== 'string' ||
        !/^[a-f0-9]{32}$/.test(form.fingerprint) ||
        (form.choice !== undefined && !['renew', 'decline', 'undecided'].includes(form.choice)) ||
        (form.plannedOn !== undefined && typeof form.plannedOn !== 'string')) return response({ status: 'invalid' });
    switch (command.action) {
      case 'answer': return ['renew','undecided'].includes(form.choice ?? '') && form.plannedOn === undefined ? response(await answerRenewal(session, () => form)) : response({status:'invalid'});
      case 'file': return form.choice === 'decline' && typeof form.plannedOn === 'string' ? response(await fileMoveOut(session, () => form)) : response({status:'invalid'});
      case 'change': return response(await changeAnswer(session, () => form));
      case 'withdraw': return form.choice === undefined && form.plannedOn === undefined ? response(await withdrawNotice(session, () => form)) : response({status:'invalid'});
      default: return response({ status: 'invalid' });
    }
  } catch (error) { return failure(error); }
});
