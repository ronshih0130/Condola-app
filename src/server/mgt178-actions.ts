"use server";

import { notFound } from "next/navigation";
import { requireCurrentConsent } from "./consent-gate";
import { getSession } from "./session";
import { brandV3EnabledForOrg } from "./brand-v3";
import { roomInviteEnabledForOrg } from "./room-invite";
import { FlowError, logServerError } from "./errors";
import { saveMgt178Space, type Mgt178SaveResult } from "./mgt178-room";

export type Mgt178ActionResult = Mgt178SaveResult | { state: "failed" };

// MGT-178-AC4. Consent, session and both flags precede every form field; OFF (or a failed lookup) is 404.
// The role check uses the live role inside saveMgt178Space (guardEffectiveSession), never this snapshot.
export async function actionMgt178SaveRoom(form: FormData): Promise<Mgt178ActionResult> {
  await requireCurrentConsent();
  const session = await getSession();
  const on = session.kind === "staff" && await brandV3EnabledForOrg(session.orgId).catch(() => false)
    && await roomInviteEnabledForOrg(session.orgId).catch(() => false);
  if (!on) notFound();
  const field = (name: string) => String(form.get(name) ?? "");
  try {
    return await saveMgt178Space(session, field("kind") === "whole_unit" ? "whole_unit" : "room", field("id"), {
      label: field("label"), roomType: field("roomType"), area: field("area"), rent: field("rent"),
      electricity: field("electricity"), notes: field("notes"), rate: field("rate"), rateReason: field("rateReason"),
    });
  } catch (error) {
    if (!(error instanceof FlowError)) logServerError("mgt178_save_room", error);
    return { state: "failed" };
  }
}
