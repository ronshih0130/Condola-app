"use server";

import { redirect } from "next/navigation";
import { guardEffectiveSession } from "./b017-custom-role-governance";
import { requireCurrentConsent } from "./consent-gate";
import { FlowError, logServerError } from "./errors";
import { getSession } from "./session";
import { changeTaipowerPayer, recordTaipowerBill } from "./taipower-bill";

const field = (form: FormData, name: string) => String(form.get(name) ?? "").trim();
function errorKey(error: unknown) {
  if (error instanceof FlowError) return error.key;
  logServerError("mgt198_taipower", error);
  return "errors.generic";
}

/** MGT-198-AC2. */
export async function actionChangeTaipowerPayer(form: FormData) {
  await requireCurrentConsent();
  const propertyId = field(form, "propertyId");
  let failed = "";
  try {
    const session = await guardEffectiveSession(await getSession(), "props.edit");
    await changeTaipowerPayer(session, propertyId, field(form, "taipowerPayer"));
  } catch (error) { failed = errorKey(error); }
  redirect(`/m/properties/${encodeURIComponent(propertyId)}${failed ? `?error=${encodeURIComponent(failed)}` : ""}`);
}

/** MGT-198-AC4b. */
export async function actionRecordTaipowerBill(form: FormData) {
  await requireCurrentConsent();
  const back = new URLSearchParams({ run: field(form, "runId"), unit: field(form, "unitId") });
  try {
    const session = await guardEffectiveSession(await getSession(), "leases.edit");
    const amount = field(form, "amount").replace(/,/g, "");
    await recordTaipowerBill(session, { unitId: field(form, "unitId"), amountMajor: amount ? Number(amount) : Number.NaN, from: field(form, "from"), to: field(form, "to") });
  } catch (error) {
    back.set("error", errorKey(error));
    // MGT-198-AC4c: what was typed stays, and the page names the days that have a bill already.
    for (const [key, name] of [["billFrom", "from"], ["billTo", "to"], ["billAmount", "amount"]]) back.set(key, field(form, name).slice(0, 16));
  }
  redirect(`/m/rent/utilities?${back.toString()}`);
}
