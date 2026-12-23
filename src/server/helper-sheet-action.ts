"use server";

import { notFound } from "next/navigation";
import { requireCurrentConsent } from "./consent-gate";
import { FlowError, logServerError } from "./errors";
import { helperSheetOpen, sendHelperSheet } from "./helper-sheet";
import { getSession } from "./session";

export type HelperSheetResult = { ticketId: string } | { error: string };

/** 「送出報修」 on the sheet (PLT-78-AC4). Answers with the repair or the error: the sheet stays open, for its photos and its last page. */
export async function actionHelperSheet(form: FormData): Promise<HelperSheetResult> {
  // Outside the try: their redirects are not errors.
  await requireCurrentConsent();
  const session = await getSession();
  if (!await helperSheetOpen(session)) notFound();
  try { return { ticketId: await sendHelperSheet(session, form) }; } catch (error) {
    if (error instanceof FlowError) return { error: error.key };
    logServerError("helper-sheet", error);
    return { error: "errors.generic" };
  }
}
