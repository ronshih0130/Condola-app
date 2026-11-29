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
import { RENEWAL_ERRORS } from '../lib/b071-renewal';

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
    return {error:error instanceof FlowError && error.key === 'errors.forbidden' ? RENEWAL_ERRORS.denied : error instanceof FlowError && error.key === 'b071.conflict' ? RENEWAL_ERRORS.conflict : RENEWAL_ERRORS.error};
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
    return {error:error instanceof FlowError && error.key === 'errors.forbidden' ? RENEWAL_ERRORS.denied : error instanceof FlowError && error.key === 'b071.conflict' ? RENEWAL_ERRORS.conflict : RENEWAL_ERRORS.error};
  }
}
