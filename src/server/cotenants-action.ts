"use server";

import { revalidatePath } from "next/cache";
import { notFound } from "next/navigation";
import { guardEffectiveSession } from "./b017-custom-role-governance";
import { brandV3EnabledForOrg } from "./brand-v3";
import { requireCurrentConsent } from "./consent-gate";
import { addCoTenant, coTenantOptions, removeCoTenant, type AddCoTenant, type AddedCoTenant, type RemovedCoTenant } from "./cotenants";
import { FlowError, logServerError } from "./errors";
import { getSession } from "./session";
import type { Session } from "./types";

type Failed = { state: "failed"; error: string };

async function staff(): Promise<Session> {
  const current = await getSession();
  if (current.kind !== "staff" || !await brandV3EnabledForOrg(current.orgId).catch(() => false)) notFound();
  return guardEffectiveSession(current, "leases.edit");
}
function failed(error: unknown): Failed {
  if (error instanceof FlowError) return { state: "failed", error: error.key };
  logServerError("mgt204_cotenant", error);
  return { state: "failed", error: "" };
}

export async function actionCoTenantOptions(leaseId: string) {
  await requireCurrentConsent();
  const session = await staff();
  try { return { state: "ready" as const, ...await coTenantOptions(session, leaseId) }; } catch (error) { return failed(error); }
}

export async function actionAddCoTenant(input: AddCoTenant): Promise<AddedCoTenant | Failed> {
  await requireCurrentConsent();
  const session = await staff();
  try {
    const result = await addCoTenant(session, input);
    if (result.state === "saved") revalidatePath("/m/leases/" + input.leaseId);
    return result;
  } catch (error) { return failed(error); }
}

export async function actionRemoveCoTenant(input: { leaseId: string; contactId: string; idempotencyKey: string }): Promise<RemovedCoTenant | Failed> {
  await requireCurrentConsent();
  const session = await staff();
  try {
    const result = await removeCoTenant(session, input);
    if (result.state === "saved") revalidatePath("/m/leases/" + input.leaseId);
    return result;
  } catch (error) { return failed(error); }
}
