"use server";

import { revalidatePath } from "next/cache";
import { notFound } from "next/navigation";
import { guardEffectiveSession } from "./b017-custom-role-governance";
import { brandV3EnabledForOrg } from "./brand-v3";
import { requireCurrentConsent } from "./consent-gate";
import { FlowError } from "./errors";
import { cancelLease, type CancelInput } from "./mgt190";
import { getSession } from "./session";

export async function actionCancelLease(input: CancelInput) {
  await requireCurrentConsent();
  const current = await getSession();
  if (current.kind !== "staff" || !await brandV3EnabledForOrg(current.orgId).catch(() => false)) notFound();
  const session = await guardEffectiveSession(current, "leases.edit");
  try {
    const { leaseId } = await cancelLease(session, input);
    revalidatePath("/m/leases/" + leaseId);
    revalidatePath("/m/leases");
    return "saved" as const;
  } catch (error) {
    return error instanceof FlowError && error.key === "errors.staleLease" ? "stale" as const : "failed" as const;
  }
}
