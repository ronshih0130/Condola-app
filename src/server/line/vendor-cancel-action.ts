"use server";

import { revalidatePath } from "next/cache";
import { notFound } from "next/navigation";
import { guardEffectiveSession } from "../b017-custom-role-governance";
import { brandV3EnabledForOrg } from "../brand-v3";
import { requireCurrentConsent } from "../consent-gate";
import { FlowError } from "../errors";
import { getSession } from "../session";
import { cancelVendorLine } from "./vendor-staff";

/** VEN-33-AC7 「取消 LINE 連結」. cancelVendorLine admits administrators only, and the database checks again. */
export async function actionCancelVendorLine(input: { contactId: string; linkId: string }) {
  await requireCurrentConsent();
  const current = await getSession();
  if (current.kind !== "staff" || !await brandV3EnabledForOrg(current.orgId).catch(() => false)) notFound();
  const session = await guardEffectiveSession(current, "settings.edit");
  try {
    await cancelVendorLine(session, { contactId: String(input.contactId), linkId: String(input.linkId) });
    for (const path of ["/m/vendors", "/m/tickets"]) revalidatePath(path, "layout");
    return "saved" as const;
  } catch (error) {
    return error instanceof FlowError && error.key === "errors.joinChanged" ? "stale" as const : "failed" as const;
  }
}
