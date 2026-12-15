"use server";

import { notFound } from "next/navigation";
import { guardEffectiveSession } from "@/server/b017-custom-role-governance";
import { requireCurrentConsent } from "./consent-gate";
import { getSession } from "./session";
import { recordStatementVersion, recordReportDelivery, type RecordStatementVersionInput } from "./owner-net-ledger";
import type { ReportDeliveryInput } from "./report-delivery-adapter";
import { statementDeliveryEnabledForOrg } from "./statement-delivery";

export async function recordStatementVersionAction(input: RecordStatementVersionInput) {
  await requireCurrentConsent();
  return recordStatementVersion(await guardEffectiveSession(await getSession(), "stmt.generate"),input);
}
export async function recordReportDeliveryAction(input: ReportDeliveryInput) {
  await requireCurrentConsent();
  return recordReportDelivery(await guardEffectiveSession(await getSession(), "stmt.generate"),input);
}

export async function correctAndRedeliverAction(input: RecordStatementVersionInput & { expectedVersionId: string | null }) {
  await requireCurrentConsent();
  const session = await getSession();
  if (!await statementDeliveryEnabledForOrg(session)) notFound();
  const writer = await guardEffectiveSession(session, "stmt.generate");
  return recordStatementVersion(writer, input, { expectedVersionId: input?.expectedVersionId });
}
