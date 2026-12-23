"use server";

import { revalidatePath } from "next/cache";
import { monthName } from "../i18n/lanes/brand-v3-late-payment";
import { unreportedCopy } from "../i18n/lanes/brand-v3-unreported";
import { guardEffectiveSession } from "./b017-custom-role-governance";
import { brandV3EnabledForOrg } from "./brand-v3";
import { requireCurrentConsent } from "./consent-gate";
import { FlowError, logServerError } from "./errors";
import { getSession } from "./session";
import { countUnreportedItem } from "./unreported-items";

/** MGT-200-AC8: 「計入 {月} 月的報表」. "stale": the month or the item changed since the page was opened. */
export async function actionCountUnreported(input: { kind: string; id: string; month: string }): Promise<"saved" | "stale" | "failed"> {
  await requireCurrentConsent();
  try {
    const session = await guardEffectiveSession(await getSession(), "stmt.generate");
    if (!await brandV3EnabledForOrg(session.orgId)) return "failed";
    const item = { kind: String(input?.kind ?? ""), id: String(input?.id ?? ""), month: String(input?.month ?? "") };
    await countUnreportedItem(session, item, unreportedCopy(session.locale).count.replace("{month}", monthName(session.locale, item.month, true)));
    revalidatePath("/m/statements");
    revalidatePath("/m/statements/preview");
    revalidatePath("/m/statements/unreported");
    return "saved";
  } catch (error) {
    if (error instanceof FlowError && error.key === "errors.statementPreviewChanged") return "stale";
    if (!(error instanceof FlowError)) logServerError("mgt200_count_unreported", error);
    return "failed";
  }
}
