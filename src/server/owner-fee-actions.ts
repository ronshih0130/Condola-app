"use server";

import { revalidatePath } from "next/cache";
import { requireCurrentConsent } from "./consent-gate";
import { FlowError, logServerError } from "./errors";
import { saveOwnerFee, type OwnerFeeSaved } from "./owner-fee";
import { getSession } from "./session";

export type OwnerFeeResult = OwnerFeeSaved | { ok: false; reason: "failed" };

export async function actionSaveOwnerFee(input: { ownerId: string; kind: string; percent: string; amount: string; month: string }): Promise<OwnerFeeResult> {
  await requireCurrentConsent();
  try {
    const result = await saveOwnerFee(await getSession(), {
      ownerId: String(input?.ownerId ?? ""), kind: input?.kind,
      percent: input?.kind === "percent" || input?.kind === "both" ? input.percent : "",
      amount: input?.kind === "fixed" || input?.kind === "both" ? input.amount : "",
      month: String(input?.month ?? ""),
    });
    if (result.ok) {
      revalidatePath(`/m/owners/${input.ownerId}/billing`);
      revalidatePath("/m/statements");
      revalidatePath("/m/statements/preview");
    }
    return result;
  } catch (error) {
    if (!(error instanceof FlowError)) logServerError("owner_fee_save", error);
    return { ok: false, reason: "failed" };
  }
}
