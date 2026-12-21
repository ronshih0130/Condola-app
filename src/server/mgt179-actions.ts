"use server";

import { revalidatePath } from "next/cache";
import { notFound } from "next/navigation";
import { brandV3EnabledForOrg } from "./brand-v3";
import { requireCurrentConsent } from "./consent-gate";
import { FlowError, logServerError } from "./errors";
import { createRoomV3 } from "./mgt179-room-new";
import type { Mgt179LabelError } from "./mgt179-room-new-rules";
import { getSession } from "./session";

export type Mgt179ActionResult =
  | { state: "created"; label: string }
  | { state: "invalid"; errors: { label: Mgt179LabelError } }
  | { state: "failed" };

/**
 * MGT-179 「新增房間」. Consent, then the session, then brand_v3: OFF (or a failed lookup) is a 404 before the input is
 * read (AGENTS §7). createRoomV3 applies guardEffectiveSession + props.edit and the admin/manager check, re-checks the
 * 戶 against the property and the org, and enforces the 30-room cap. Field errors come back for the dialog; every other
 * failure is GS-02 with the inputs kept.
 */
export async function actionCreateRoomV3(raw: unknown): Promise<Mgt179ActionResult> {
  await requireCurrentConsent();
  const session = await getSession();
  const on = session.kind === "staff" && await brandV3EnabledForOrg(session.orgId).catch(() => false);
  if (!on) notFound();
  try {
    const result = await createRoomV3(session, raw);
    if (result.state === "invalid") return result;
    revalidatePath(`/m/properties/${result.propertyId}`);
    return { state: "created", label: result.label };
  } catch (error) {
    if (!(error instanceof FlowError)) logServerError("mgt179_create_room", error);
    return { state: "failed" };
  }
}
