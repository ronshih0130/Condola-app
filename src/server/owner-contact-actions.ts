"use server";

import { randomUUID } from "node:crypto";
import { redirect } from "next/navigation";
import { guardEffectiveSession } from "@/server/b017-custom-role-governance";
import { requireCurrentConsent } from "./consent-gate";
import { FlowError, logServerError } from "./errors";
import { normalizePhone } from "./lease-rules";
import { updateOwner } from "./portfolio";
import { getSession } from "./session";

const text = (value: FormDataEntryValue | null) => String(value ?? "");

/** MGT-160-AC10 / MGT-177-AC9. Return to the page for the withdrawn invitation. */
export async function actionCorrectOwner(formData: FormData) {
  await requireCurrentConsent();
  const ownerId = text(formData.get("ownerId")), back = `/m/owners/${encodeURIComponent(ownerId)}`;
  const phone = text(formData.get("phone"));
  // Outside the try: a sign-in redirect must not turn into a form error.
  const current = await getSession();
  let next: string;
  try {
    const session = await guardEffectiveSession(current, "props.edit");
    const { withdrawn, tenant } = await updateOwner(session, ownerId, {
      name: text(formData.get("name")),
      email: text(formData.get("email")),
      phone: phone.trim() ? normalizePhone(phone, text(formData.get("phoneCountry")) || "+886") ?? phone : "",
      propertyIds: formData.getAll("propertyId").map(String),
      shownPropertyIds: formData.getAll("shownPropertyId").map(String),
    });
    next = tenant ? `/m/tenants/${encodeURIComponent(ownerId)}` : withdrawn ? back : "/m/owners";
  } catch (error) {
    const key = error instanceof FlowError ? error.key : "errors.generic";
    if (key === "errors.generic") logServerError("owner update", error);
    // `try` changes on every refusal, so the form reloads with the stored phone and Email, never the refused ones.
    next = `${back}?${new URLSearchParams({ error: key, try: randomUUID().slice(0, 8) })}`;
  }
  redirect(next);
}
