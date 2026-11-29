'use server';
import { notFound } from 'next/navigation';
import { revalidatePath } from 'next/cache';
import { requireCurrentConsent } from './consent-gate';
import { getSession } from './session';
import { guardEffectiveSession } from './b017-custom-role-governance';
import { requireRenewalAdmission, openRenewalCreate } from './b071-renewal';
import { createRenewalLeaseFromForm } from './lease-form';
import { FlowError } from './errors';
import type { ActionState } from './actions';
import { RENEWAL_REPLY_KEYS } from '../lib/b071-renewal';

/** MGT-130 AC6/9. Actual input access occurs only after scope, flags and authority. */
export async function actionCreateRenewalLease(prev: ActionState, formData: FormData): Promise<ActionState> {
  await requireCurrentConsent();
  void prev;
  try {
    const session = await getSession();
    await requireRenewalAdmission(session,true);
    await guardEffectiveSession(session,'leases.edit');
    const created = await createRenewalLeaseFromForm(session,()=>formData);
    revalidatePath('/m/leases');
    revalidatePath(`/m/leases/${created.leaseId}`);
    const notice = new URLSearchParams();
    if (created.utilityKept) notice.set('utility','kept');
    if (created.billKept) notice.set('bill','kept');
    return {error:'',leaseHref:`/m/leases/${created.leaseId}?created=1${notice.size ? '&'+notice.toString() : ''}`};
  } catch (error) {
    if (error instanceof FlowError && error.key === 'errors.notFound') notFound();
    return renewalActionError(error,true);
  }
}

/** MGT-130 AC6/9: renewal-page open action returns only the opaque handoff id. */
export async function actionOpenRenewalCreate(input: {leaseId: string; termsRevision: number; fingerprint: string}): Promise<{error: string; handoffId?: string}> {
  await requireCurrentConsent();
  try {
    const session = await getSession();
    await requireRenewalAdmission(session,true);
    await guardEffectiveSession(session,'leases.edit');
    return {error:'',...await openRenewalCreate(session,()=>({leaseId:input.leaseId,termsRevision:input.termsRevision,fingerprint:input.fingerprint}))};
  } catch (error) {
    if (error instanceof FlowError && error.key === 'errors.notFound') notFound();
    return renewalActionError(error,false);
  }
}

/**
 * S2: reply with keys the client renders in its own locale (B-071 lane copy for b071.*; the existing wizard
 * messages for createLease's field errors such as errors.roomLease with its actual dates). Never raw SQL text.
 */
function renewalActionError(error: unknown, wizard: boolean): {error: string; field?: string; vars?: Record<string,string>} {
  if (error instanceof FlowError && error.key === 'errors.forbidden') return {error:RENEWAL_REPLY_KEYS.denied};
  if (error instanceof FlowError && error.key === 'b071.conflict') return {error:RENEWAL_REPLY_KEYS.conflict};
  if (wizard && error instanceof FlowError && error.key.startsWith('errors.') && !['errors.generic','errors.leaseFailed'].includes(error.key)) {
    const vars: Record<string,string> = {};
    for (const [name,value] of Object.entries(error.vars ?? {})) if (name !== 'field' && name !== 'step') vars[name] = String(value);
    return {error:error.key,...(typeof error.vars?.field === 'string' ? {field:error.vars.field} : {}),...(Object.keys(vars).length ? {vars} : {})};
  }
  return {error:RENEWAL_REPLY_KEYS.error};
}
