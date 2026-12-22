import { guardEffectiveSession } from "@/server/b017-custom-role-governance";
import { createLease, type LeaseInput } from "./domain";
import { normalizePhone, wizardLeaseTerm } from "./lease-rules";
import { addCalendarMonths, monthBounds, taipeiToday } from "./money";
import type { Session } from "./types";

function num(value: FormDataEntryValue | null) {
  const parsed = Number(String(value ?? "").trim());
  return Number.isFinite(parsed) ? parsed : NaN;
}

function text(value: FormDataEntryValue | null) {
  return String(value ?? "");
}

function optionalNum(value: FormDataEntryValue | null) {
  const raw = String(value ?? "").trim();
  if (!raw) return null;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : NaN;
}

function tenantContactFromForm(formData: FormData) {
  const mode = text(formData.get("tenantMode")).trim();
  if (!mode || mode === "new") return "";
  return mode;
}

export function leaseInputFromForm(formData: FormData): LeaseInput {
  const start = text(formData.get("startDate")).trim() || taipeiToday();
  const months = num(formData.get("months"));
  const end = addCalendarMonths(start, Number.isFinite(months) && months > 0 ? months : 12);
  const bounds = monthBounds(/^\d{4}-\d{2}/.test(start) ? start.slice(0, 7) : taipeiToday().slice(0, 7));
  const split = text(formData.get("splitMethod"));
  const firstPeriodChoice = formData.get("firstPeriodProrate");
  if (firstPeriodChoice !== null && firstPeriodChoice !== "true" && firstPeriodChoice !== "false") throw new TypeError("Invalid first-period choice");
  return {
    roomId: text(formData.get("roomId")),
    tenantName: text(formData.get("tenantName")),
    tenantPhone: (() => {
      const raw = text(formData.get("tenantPhone"));
      if (!raw.trim()) return "";
      const calling = text(formData.get("tenantPhoneCountry")) || text(formData.get("phoneCountry")) || "+886";
      return normalizePhone(raw, calling) ?? raw;
    })(),
    tenantEmail: text(formData.get("tenantEmail")),
    tenantContactId: tenantContactFromForm(formData),
    lineUserId: text(formData.get("lineUserId")),
    startDate: start,
    endDate: end,
    rentMajor: optionalNum(formData.get("rent")),
    depositMonths: optionalNum(formData.get("depositMonths")),
    depositReason: text(formData.get("depositReason")),
    dueDay: optionalNum(formData.get("dueDay")),
    splitMethod: (split === "days_occupied" || split === "sub_meter" ? split : "even") as LeaseInput["splitMethod"],
    periodStart: bounds.start,
    periodEnd: bounds.end,
    billTotalMajor: optionalNum(formData.get("billTotal")),
    usageKwh: optionalNum(formData.get("usage")),
    rateMajor: optionalNum(formData.get("rate")),
    rateSource: "fixed_rate",
    overrideReason: text(formData.get("overrideReason")),
    subUsages: [],
    idempotencyKey: text(formData.get("idempotencyKey")),
    ...(firstPeriodChoice === null ? {} : { firstPeriodProrate: firstPeriodChoice === "true" }),
  };
}

/** The lease wizard's server action calls this, then the database. */
export async function createLeaseFromForm(session: Session, formData: FormData) {
  session = await guardEffectiveSession(session, "leases.edit");
  // Partial forms without a room or terms still use the legacy parser. Renewal
  // supplies its own verified terms and never enters this adapter.
  if (formData.has("roomId") || formData.has("startDate") || formData.has("months")) {
    const { startBad, monthsBad } = wizardLeaseTerm(text(formData.get("startDate")), text(formData.get("months")));
    if (startBad || monthsBad) {
      const { FlowError } = await import("./errors");
      throw new FlowError("errors.required", { field: startBad ? "s_28aabc4" : "s_02229b6", step: 3 });
    }
  }
  const input = leaseInputFromForm(formData);
  const { roomInviteEnabledForOrg } = await import("./room-invite");
  if (await roomInviteEnabledForOrg(session.orgId)) {
    // Absence is legacy create. Malformed input is passed to the existing domain
    // validator (which runs after keyed replay), rather than rejected prematurely.
    if (["pdf","pair","companySignerId","signBy","foreign","coTenantContactIds"].some(key=>formData.has(key))) {
      const { parseSigningForm, InvalidSigningField } = await import("./esign/send-form-input");
      try {
        input.signing = {
          ...await parseSigningForm(formData),
          coTenantContactIds: formData.getAll("coTenantContactIds").filter((v):v is string=>typeof v==="string"),
        };
      } catch (error) {
        if (!(error instanceof InvalidSigningField)) throw error;
        input.signing = { pair: "company_tenant", pdf: new Uint8Array(), foreign: [] };
      }
    }
  }
  // Only this server form adapter admits the wizard-only prospective tenant key.
  return input.signing ? createLease(session, input, undefined, true) : createLease(session, input);
}

/** MGT-130 AC5/6: opaque id only; linked values are resolved by createLease. */
export async function createRenewalLeaseFromForm(session: Session, lazyFormData: () => FormData) {
  const { requireRenewalAdmission } = await import('./b071-renewal');
  const { renewalHandoffId } = await import('./b071-renewal-context');
  session = await requireRenewalAdmission(session,true);
  const formData = lazyFormData();
  const handoffId = renewalHandoffId(formData.get('renewalHandoffId'));
  // Do not even parse client terms: only non-linked wizard options cross this boundary.
  const options = new FormData();
  for (const field of ['splitMethod','billTotal','usage','rate','overrideReason','firstPeriodProrate']) {
    const value = formData.get(field);
    if (value !== null) options.set(field,value);
  }
  return createLease(session,leaseInputFromForm(options),handoffId);
}
