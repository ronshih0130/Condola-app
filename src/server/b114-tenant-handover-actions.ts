"use server";

import { revalidatePath } from "next/cache";
import { guardEffectiveSession } from "@/server/b017-custom-role-governance";
import { brandV3EnabledForOrg } from "./brand-v3";
import { requireCurrentConsent } from "./consent-gate";
import { FlowError } from "./errors";
import { prepareTenantHandoverUpload, readTenantHandoverIntent, replyTenantHandover } from "./handover";
import { getSession } from "./session";

/**
 * B-114 (TEN-58) brand_v3 tenant handover actions. Order in each: consent → session → brand_v3 (fail-closed: a lookup
 * failure is OFF). With the flag OFF nothing else runs: no argument is read, no guard, no gateway, no DB, no audit.
 * The legacy replyHandoverAction / publishHandoverAction and the /api/handover routes are unchanged.
 */
export async function replyTenantHandoverAction(leaseId: string, phase: string, shownVersionId: string, requestId: string, response: string, note: string) {
  await requireCurrentConsent();
  const current = await getSession();
  if (!(await brandV3EnabledForOrg(current.orgId))) return { ok: false } as const;
  const session = await guardEffectiveSession(current, "leases.edit");
  try {
    await replyTenantHandover(session, String(leaseId), String(phase), String(shownVersionId), String(response), String(note ?? ""), String(requestId));
    revalidatePath(`/t/handover/${leaseId}`); revalidatePath("/t"); revalidatePath("/t/lease");
    return { ok: true } as const;
  } catch { return { ok: false } as const; }
}

export async function prepareTenantHandoverUploadAction(leaseId: string, phase: string, shownVersionId: string, intentId: string, file: { fileName: string; mime: string; size: number }) {
  await requireCurrentConsent();
  const current = await getSession();
  if (!(await brandV3EnabledForOrg(current.orgId))) return { ok: false } as const;
  const session = await guardEffectiveSession(current, "leases.edit");
  try {
    const meta = { fileName: String(file?.fileName ?? ""), mime: String(file?.mime ?? ""), size: Number(file?.size) };
    const prepared = await prepareTenantHandoverUpload(session, String(leaseId), String(phase), String(shownVersionId), String(intentId), meta);
    return { ok: true, intentId: prepared.intentId } as const;
  } catch (error) {
    // TEN-58-AC9: only the shared 8-file cap is reported; every other refusal stays a plain failure.
    if (error instanceof FlowError && error.key === "errors.photoLimit") return { ok: false, reason: "photoLimit" } as const;
    return { ok: false } as const;
  }
}

export async function tenantHandoverIntentAction(leaseId: string, intentId: string) {
  await requireCurrentConsent();
  const current = await getSession();
  if (!(await brandV3EnabledForOrg(current.orgId))) return { ok: false } as const;
  const session = await guardEffectiveSession(current, "leases.edit");
  try {
    const result = await readTenantHandoverIntent(session, String(leaseId), String(intentId));
    return { ok: true, status: result.status, current: result.current } as const;
  } catch { return { ok: false } as const; }
}
