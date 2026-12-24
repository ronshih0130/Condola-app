"use server";

import type { Locale } from "../i18n";
import { requireCurrentConsent } from "./consent-gate";
import { recordingQuestion, sameAsRecorded, type RecordingQuestion, type SameRecordedResult } from "./recording-question";
import { getSession } from "./session";

/** MGT-226-AC10: what 「記錄收到的錢」 asks after the save was refused. `form` is its language, because it is Chinese only. */
export async function recordingQuestionAction(input: unknown, form: Locale = "zh-TW"): Promise<RecordingQuestion | null> {
  await requireCurrentConsent();
  return recordingQuestion(await getSession(), input, form === "en" ? "en" : "zh-TW");
}

/** MGT-226-AC10: 「是同一筆」 in both forms. */
export async function sameAsRecordedAction(input: unknown): Promise<SameRecordedResult> {
  await requireCurrentConsent();
  return sameAsRecorded(await getSession(), input);
}
