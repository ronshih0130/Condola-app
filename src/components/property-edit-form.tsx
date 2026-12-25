"use client";

import React, { Fragment, useActionState, useEffect, useRef } from "react";
import { errorText } from "@/i18n/errors";
import { useT } from "./locale";
import { isNextRedirect } from "./submit-once";

const FIELDS = ["name", "city", "district", "street", "ownerContactId", "meterSerial", "split", "bill", "usage", "rate"] as const;
type Field = (typeof FIELDS)[number];
type Values = Record<Field, string>;
const LABELS: Record<Field, string> = {
  name: "i_property_name", city: "i_city", district: "i_district", street: "i_address", ownerContactId: "i_owner",
  meterSerial: "s_1dd5e87", split: "i_split", bill: "i_bill_total", usage: "i_usage", rate: "i_rate",
};
type Refused = { error: string; field?: string; typed: Values; attempt: number } | null;

/** MGT-223: a refused save names the field and everything typed stays, also when the answer never arrives. */
export function PropertyEditForm({ propertyId, stored, owners, save }: {
  propertyId: string; stored: Values; owners: { id: string; name: string }[];
  save: (form: FormData) => Promise<{ error: string; field?: string }>;
}) {
  const t = useT();
  const form = useRef<HTMLFormElement>(null);
  const [refused, action, pending] = useActionState(async (previous: Refused, data: FormData): Promise<Refused> => {
    const result = await save(data).catch((error: unknown): { error: string; field?: string } => {
      if (isNextRedirect(error)) throw error;
      return { error: "errors.generic" };
    });
    const typed = Object.fromEntries(FIELDS.map((name) => [name, String(data.get(name) ?? "")])) as Values;
    return { ...result, typed, attempt: (previous?.attempt ?? 0) + 1 };
  }, null);
  const shown = refused ? refused.typed : stored;
  const wrong = FIELDS.find((name) => name === refused?.field);
  useEffect(() => {
    if (refused && wrong) form.current?.querySelector<HTMLElement>(`[name="${wrong}"]`)?.focus();
  }, [refused, wrong]);

  // 屋主 has its own sentence when another owner is refused; a missing part is named by its label.
  const reason = !refused || !wrong ? "" : refused.error === "errors.required" || wrong === "usage"
    ? t("i_field_missing", { field: t(LABELS[wrong]) }) : errorText(t, refused.error);
  // The last bill changed since the page was opened: one sentence for the amount and the kWh.
  const both = refused?.error === "errors.taipowerBillChanged";
  const marked = (name: Field) => wrong === name || (both && name === "usage");
  const message = <p className="errmsg" id="property-edit-error" role="alert" data-testid="property-edit-error">{reason}</p>;
  const props = (name: Field) => ({ id: `property-${name}`, name, defaultValue: shown[name],
    ...(marked(name) ? { "aria-invalid": true as const, "aria-describedby": "property-edit-error" } : {}) });
  const field = (name: Field, control: React.ReactNode) => (
    <div className={marked(name) ? "fg err" : "fg"}>
      <label className="f" htmlFor={`property-${name}`}>{t(LABELS[name])}</label>
      {control}
      {wrong === name && !both ? message : null}
    </div>
  );

  return (
    <form action={action} ref={form}>
      <input type="hidden" name="propertyId" value={propertyId} />
      {/* The last bill as it was when the page was opened: unchanged, it isn't registered again for this month. */}
      <input type="hidden" name="openedBill" value={stored.bill} />
      <input type="hidden" name="openedUsage" value={stored.usage} />
      {/* MGT-238-AC1: unchanged, they aren't written to every home and room of the property. */}
      <input type="hidden" name="openedSplit" value={stored.split} />
      <input type="hidden" name="openedRate" value={stored.rate} />
      {refused && !wrong ? <div className="alert bad" role="alert" data-testid="error-banner" style={{ marginBottom: 12 }}>{errorText(t, refused.error)}</div> : null}
      {/* Fields start from their default again after each send, so what was typed becomes the default. */}
      <Fragment key={refused?.attempt ?? 0}>
        <div className="card pad" style={{ maxWidth: 760 }}>
          {field("name", <input className="inp" data-testid="property-name" {...props("name")} />)}
          <div className="grid2">
            {field("city", <input className="inp" data-testid="property-city" {...props("city")} />)}
            {field("district", <input className="inp" data-testid="property-district" {...props("district")} />)}
          </div>
          {field("street", <input className="inp" data-testid="property-street" {...props("street")} />)}
          {field("ownerContactId", (
            <select className="inp" data-testid="property-owner" {...props("ownerContactId")}>
              <option value="">{t("i_choose")}</option>
              {owners.map((owner) => <option key={owner.id} value={owner.id}>{owner.name}</option>)}
            </select>
          ))}
          {field("meterSerial", <input className="inp" data-testid="meter-serial" placeholder={t("i_ph_meter")} {...props("meterSerial")} />)}
          {field("split", (
            <select className="inp" data-testid="property-split" {...props("split")}>
              <option value="">{t("i_choose")}</option>
              <option value="even">{t("s_ecf0e25")}</option>
              <option value="sub">{t("s_9f8b19c")}</option>
              <option value="reading">{t("i_elec_reading")}</option>
              <option value="days">{t("s_c8e758d")}</option>
              <option value="owner">{t("s_aecc842")}</option>
            </select>
          ))}
          <div className="grid3">
            {field("bill", <input className="inp" data-testid="property-bill" inputMode="decimal" placeholder={t("i_ph_bill")} {...props("bill")} />)}
            {field("usage", <input className="inp" data-testid="property-usage" inputMode="decimal" placeholder={t("i_ph_kwh")} {...props("usage")} />)}
            {field("rate", <input className="inp" data-testid="property-rate" inputMode="decimal" {...props("rate")} />)}
          </div>
          {both ? message : null}
          <button className="btn pri" type="submit" data-testid="save-property" disabled={pending}>{t("i_save")}</button>
        </div>
      </Fragment>
    </form>
  );
}
