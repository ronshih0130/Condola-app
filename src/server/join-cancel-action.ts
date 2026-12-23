"use server";

import { revalidatePath } from "next/cache";
import { notFound } from "next/navigation";
import { guardEffectiveSession } from "./b017-custom-role-governance";
import { brandV3EnabledForOrg } from "./brand-v3";
import { requireCurrentConsent } from "./consent-gate";
import { FlowError } from "./errors";
import { cancelJoin, type DetachInput } from "./join-cancel";
import { getSession } from "./session";

/** PLT-77 「取消這次加入」. cancelJoin admits administrators only and checks again in the database. */
export async function actionCancelJoin(input: DetachInput) {
  await requireCurrentConsent();
  const current = await getSession();
  if (current.kind !== "staff" || !await brandV3EnabledForOrg(current.orgId).catch(() => false)) notFound();
  const session = await guardEffectiveSession(current, "leases.edit");
  try {
    await cancelJoin(session, input);
    for (const path of ["/m/tenants", "/m/owners", "/m/units", "/m/leases", "/m/tickets"]) revalidatePath(path, "layout");
    return "saved" as const;
  } catch (error) {
    return error instanceof FlowError && error.key === "errors.joinChanged" ? "stale" as const : "failed" as const;
  }
}
