"use server";

import { revalidatePath } from "next/cache";
import { notFound } from "next/navigation";
import { brandV3EnabledForOrg } from "./brand-v3";
import { requireCurrentConsent } from "./consent-gate";
import { FlowError, logServerError } from "./errors";
import { createPropertyV3, b042bInputFrom } from "./b042b-property-new";
import { getSession } from "./session";

export type B042bActionResult = { ok: true; href: string } | { ok: false; error: string; field?: string };

/**
 * B-042b 新增物件 「建立物件」. Consent, then the session, then brand_v3: OFF (or a failed lookup) is a 404 before the
 * input is read (AGENTS §7). createPropertyV3 applies guardEffectiveSession + props.edit and the admin/manager check.
 * Lands on R41-PROP-NEW with 「已建立 {物件}」 (package §3); every failure keeps the form filled (GS-02).
 */
export async function actionCreatePropertyV3(raw: unknown): Promise<B042bActionResult> {
  await requireCurrentConsent();
  const session = await getSession();
  if (!(await brandV3EnabledForOrg(session.orgId))) notFound();
  try {
    const created = await createPropertyV3(session, b042bInputFrom(raw));
    revalidatePath("/m/properties");
    return { ok: true, href: `/m/properties/${created.propertyId}?created=v3` };
  } catch (error) {
    if (error instanceof FlowError && error.key !== "errors.generic") {
      const field = typeof error.vars?.field === "string" ? error.vars.field : undefined;
      return { ok: false, error: error.key, ...(field ? { field } : {}) };
    }
    logServerError("b042b_create_property", error);
    return { ok: false, error: "errors.generic" };
  }
}
