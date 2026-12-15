"use server";

import { revalidatePath } from "next/cache";
import { guardEffectiveSession } from "@/server/b017-custom-role-governance";
import { requireCurrentConsent } from "./consent-gate";
import { getSession } from "./session";
import { saveReceiptTitle, recordReportReply, type SaveReceiptTitleInput, type RecordReportReplyInput } from "./owner-finance-replies";

export async function saveReceiptTitleAction(input: SaveReceiptTitleInput) {
  await requireCurrentConsent();
  return saveReceiptTitle(await guardEffectiveSession(await getSession(), null),input);
}
export async function recordReportReplyAction(input: RecordReportReplyInput) {
  await requireCurrentConsent();
  const result = await recordReportReply(await guardEffectiveSession(await getSession(), null),input);
  if (result.state === "recorded") {
    revalidatePath("/o/statements");
    revalidatePath("/o/statements/[id]", "page");
    revalidatePath("/m/statements/[id]", "page");
  }
  return result;
}
