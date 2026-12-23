"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { PayeeInputRefused, savePayee, setLeasePayee } from "./payee";
import type { PayeeSaveRefusal } from "./payee-rules";
import { authorizePayeeActionEntry } from "./payee-consent";

function text(form: FormData, key: string) {
  const value = form.get(key);
  return typeof value === "string" ? value.trim() : "";
}

function rethrowRedirect(error: unknown) {
  if (typeof error === "object" && error !== null && "digest" in error && String(error.digest).startsWith("NEXT_REDIRECT")) throw error;
}

/** What the form says. Nothing that was typed goes back with it: the form still has it. */
function refusal(error: unknown): PayeeSaveRefusal {
  rethrowRedirect(error);
  return { error: error instanceof PayeeInputRefused ? "invalid" : "failed" };
}

export async function actionSavePayee(form: FormData): Promise<PayeeSaveRefusal> {
  const session = await authorizePayeeActionEntry();
  try {
    await savePayee(session, {
      id: text(form, "id") || undefined, holderName: text(form, "holderName"),
      bankName: text(form, "bankName"), bankCode: text(form, "bankCode"),
      branchCode: text(form, "branchCode"), accountNumber: text(form, "accountNumber"),
      ownerContactId: text(form, "ownerContactId") || null, isDefault: form.get("isDefault") === "on",
      details: { swift: text(form, "swift"), routing: text(form, "routing") },
    });
  } catch (error) { return refusal(error); }
  revalidatePath("/m/settings");
  revalidatePath("/t/pay");
  redirect("/m/settings?saved=1");
}

export async function actionSetLeasePayee(form: FormData): Promise<PayeeSaveRefusal> {
  const session = await authorizePayeeActionEntry();
  try {
    await setLeasePayee(session, text(form, "leaseId") || null, text(form, "accountId") || null);
  } catch (error) { return refusal(error); }
  revalidatePath("/m/settings");
  revalidatePath("/t/pay");
  redirect("/m/settings?saved=1");
}
