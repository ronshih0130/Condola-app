"use server";

import { requireCurrentConsent } from "./consent-gate";
import { checkPrepaid, samePrepaid, savePrepaid, type PrepaidResult } from "./prepaid-rent";
import { getSession } from "./session";

/** MGT-245 「下一步」: every refusal and question, and nothing is kept. */
export async function checkPrepaidAction(input: unknown): Promise<PrepaidResult> {
  await requireCurrentConsent();
  const session = await getSession();
  return checkPrepaid(session, input, session.locale);
}
/** MGT-245 「產生帳單並記錄」. */
export async function savePrepaidAction(input: unknown): Promise<PrepaidResult> {
  await requireCurrentConsent();
  const session = await getSession();
  return savePrepaid(session, input, session.locale);
}
/** MGT-245, MGT-226-AC10 「是同一筆」. */
export async function samePrepaidAction(input: unknown): Promise<PrepaidResult> {
  await requireCurrentConsent();
  const session = await getSession();
  return samePrepaid(session, input, session.locale);
}
