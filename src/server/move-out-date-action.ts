"use server";

import { revalidatePath } from "next/cache";
import { notFound } from "next/navigation";
import { guardEffectiveSession } from "./b017-custom-role-governance";
import { brandV3EnabledForOrg } from "./brand-v3";
import { requireCurrentConsent } from "./consent-gate";
import { FlowError, logServerError } from "./errors";
import { saveMoveOutDate, type MoveOutChange, type MoveOutSaved } from "./move-out-date";
import { getSession } from "./session";

export async function actionSaveMoveOutDate(input: MoveOutChange): Promise<MoveOutSaved | { state: "failed"; error: string }> {
  await requireCurrentConsent();
  const current = await getSession();
  if (current.kind !== "staff" || !await brandV3EnabledForOrg(current.orgId).catch(() => false)) notFound();
  const session = await guardEffectiveSession(current, "leases.edit");
  try {
    const result = await saveMoveOutDate(session, input);
    if (result.state === "saved") {
      revalidatePath("/m/leases/" + input.leaseId);
      revalidatePath("/m/leases");
    }
    return result;
  } catch (error) {
    if (error instanceof FlowError) return { state: "failed", error: error.key };
    logServerError("mgt202_move_out", error);
    return { state: "failed", error: "" };
  }
}
