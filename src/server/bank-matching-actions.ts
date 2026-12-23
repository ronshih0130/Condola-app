"use server";

import { guardEffectiveSession } from "@/server/b017-custom-role-governance";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { requireCurrentConsent } from "./consent-gate";
import { getSession } from "./session";
import { decideBankMatch, importBankFile } from "./bank-matching";
import { FlowError } from "./errors";

export async function actionImportBankFile(form: FormData) {
  await requireCurrentConsent();
  const session = await guardEffectiveSession(await getSession(), "bank.reconcile");
  try {
    const file = form.get("file"), encoding = form.get("encoding"), account = form.get("account"), dateFormat = form.get("dateFormat");
    if (!(file instanceof File) || file.size > 1_000_000 || typeof account !== "string" || (encoding !== "utf-8" && encoding !== "big5") || (dateFormat !== "iso" && dateFormat !== "roc")) throw new Error("Invalid input");
    const result = await importBankFile(session,account,new Uint8Array(await file.arrayBuffer()),encoding,dateFormat);
    if (!result) throw new Error("Unavailable");
  } catch { redirect("/m/bank?error=errors.generic"); }
  revalidatePath("/m/bank");
}
export async function actionDecideBankMatch(form: FormData) {
  await requireCurrentConsent();
  const session = await guardEffectiveSession(await getSession(), "bank.reconcile");
  try {
    const decision = form.get("decision"), bankId = form.get("bankId"), reason = form.get("reason"), payment = form.get("paymentId"), suggestion = form.get("suggestionId");
    const requestId = form.get("requestId");
    if ((decision !== "match" && decision !== "reject") || typeof bankId !== "string" || typeof reason !== "string") throw new Error("Invalid input");
    const result = await decideBankMatch(session,{decision,bankId,reason,paymentId:typeof payment === "string" && payment ? payment : undefined,suggestionId:typeof suggestion === "string" && suggestion ? suggestion : undefined,requestId:typeof requestId === "string" && requestId ? requestId : undefined});
    if (!result) throw new Error("Unavailable");
  } catch (error) {
    const key = error instanceof FlowError && ["errors.firstBillCustodianMissing", "errors.firstBillDepositReversalRefused", "errors.paymentMaybeRecorded"].includes(error.key)
      ? error.key : "errors.generic";
    // MGT-226-AC7: the sentence and 「查看回報」 stand on that row.
    if (key === "errors.paymentMaybeRecorded") redirect(`/m/bank?recorded=${encodeURIComponent(String(form.get("suggestionId") || form.get("paymentId")))}&line=${encodeURIComponent(String(form.get("bankId")))}`);
    redirect(`/m/bank?error=${key}`);
  }
  revalidatePath("/m/bank");
}
