"use client";

import React, { Fragment, useActionState, useEffect, useRef, useState } from "react";
import { errorText } from "@/i18n/errors";
import { propertyCopy } from "@/i18n/lanes/brand-v3-property";
import { roomRateCopy } from "@/i18n/lanes/brand-v3-room-rate";
import { electricityGoesToAll } from "@/lib/property-electricity-change";
import { useLocale, useT } from "./locale";
import { LinkedText } from "./v3/m/utilities/room-rate";
import { claimFormSubmit, isNextRedirect, releaseFormSubmit } from "./submit-once";

const FIELDS = ["name", "city", "district", "street", "ownerContactId", "meterSerial", "split", "bill", "usage", "rate"] as const;
type Field = (typeof FIELDS)[number];
type Values = Record<Field, string>;
const LABELS: Record<Field, string> = {
  name: "i_property_name", city: "i_city", district: "i_district", street: "i_address", ownerContactId: "i_owner",
  meterSerial: "s_1dd5e87", split: "i_split", bill: "i_bill_total", usage: "i_usage", rate: "i_rate",
};
type Refused = { error: string; field?: string; typed: Values; attempt: number } | null;

/** MGT-223: a refused save names the field and everything typed stays, also when the answer never arrives. */
export function PropertyEditForm({ propertyId, stored, owners, save, rates, look }: {
  propertyId: string; stored: Values; owners: { id: string; name: string }[];
  save: (form: FormData) => Promise<{ error: string; field?: string }>;
  /** 3.0. mixed: the rooms have different prices, so the field is empty, and left empty it changes none of them. */ rates?: { mixed: boolean };
  look?: "v4";
}) {
  const t = useT();
  const locale = useLocale();
  const v4 = look === "v4";
  const form = useRef<HTMLFormElement>(null);
  const advanced = useRef<HTMLDetailsElement>(null);
  const sent = useRef(false);
  const [typedNow, setTypedNow] = useState({ split: stored.split, rate: stored.rate });
  const [refused, action, pending] = useActionState(async (previous: Refused, data: FormData): Promise<Refused> => {
    const result = await save(data).catch((error: unknown): { error: string; field?: string } => {
      if (isNextRedirect(error)) throw error;
      return { error: "errors.generic" };
    });
    const typed = Object.fromEntries(FIELDS.map((name) => [name, String(data.get(name) ?? "")])) as Values;
    return { ...result, typed, attempt: (previous?.attempt ?? 0) + 1 };
  }, null);
  const shown = refused ? refused.typed : stored;
  const toAll = electricityGoesToAll(stored, typedNow, !!rates);
  const wrong = FIELDS.find((name) => name === refused?.field);
  useEffect(() => {
    if (!refused) return;
    releaseFormSubmit(sent);
    if (!wrong) return;
    const input = form.current?.querySelector<HTMLElement>(`[name="${wrong}"]`);
    if (input && advanced.current?.contains(input)) advanced.current.open = true;
    input?.focus();
  }, [refused, wrong]);

  // 屋主 has its own sentence when another owner is refused; a missing part is named by its label.
  const reason = !refused || !wrong ? "" : refused.error === "errors.required" || wrong === "usage"
    ? t("i_field_missing", { field: t(LABELS[wrong]) }) : errorText(t, refused.error);
  // The last bill changed since the page was opened: one sentence for the amount and the kWh.
  const both = refused?.error === "errors.taipowerBillChanged";
  const marked = (name: Field) => wrong === name || (both && name === "usage");
  const message = <p className={v4 ? "b4-err" : "errmsg"} id="property-edit-error" role="alert" data-testid="property-edit-error">{reason}</p>;
  const inp = v4 ? "b4-inp" : "inp";
  const described: Partial<Record<Field, string>> = rates?.mixed ? { rate: "property-rate-mixed" } : {};
  const props = (name: Field) => ({ id: `property-${name}`, name, defaultValue: shown[name],
    ...(marked(name) ? { "aria-invalid": true as const, "aria-describedby": "property-edit-error" } : described[name] ? { "aria-describedby": described[name] } : {}) });
  const help = (id: string, children: React.ReactNode) => <p id={id} className={v4 ? "b4-help" : "small"} data-testid={id}>{children}</p>;
  const field = (name: Field, control: React.ReactNode, below?: React.ReactNode) => (
    <div className={v4 ? "b4-f" : marked(name) ? "fg err" : "fg"}>
      <label className={v4 ? undefined : "f"} htmlFor={`property-${name}`}>{t(LABELS[name])}</label>
      {control}
      {wrong === name && !both ? message : null}
      {below}
    </div>
  );

  const basics = <>
    {field("name", <input className={inp} data-testid="property-name" {...props("name")} />)}
    <div className={v4 ? "b4-cols" : "grid2"}>
      {field("city", <input className={inp} data-testid="property-city" {...props("city")} />)}
      {field("district", <input className={inp} data-testid="property-district" {...props("district")} />)}
    </div>
    {field("street", <input className={inp} data-testid="property-street" {...props("street")} />)}
    {field("ownerContactId", (
      <select className={inp} data-testid="property-owner" {...props("ownerContactId")}>
        <option value="">{t("i_choose")}</option>
        {owners.map((owner) => <option key={owner.id} value={owner.id}>{owner.name}</option>)}
      </select>
    ))}
  </>;
  const rate = field("rate", <input className={inp} data-testid="property-rate" inputMode="decimal" {...props("rate")}
    onChange={event => { const rate = event.currentTarget.value; setTypedNow(now => ({ ...now, rate })); }} />,
    rates?.mixed ? help("property-rate-mixed", <LinkedText text={roomRateCopy(locale).mixed} href={`/m/properties/${propertyId}`} />) : null);
  const electricity = <>
    {field("meterSerial", <input className={inp} data-testid="meter-serial" placeholder={t("i_ph_meter")} {...props("meterSerial")} />)}
    {field("split", (
      <select className={inp} data-testid="property-split" {...props("split")}
        onChange={event => { const split = event.currentTarget.value; setTypedNow(now => ({ ...now, split })); }}>
        <option value="">{t("i_choose")}</option>
        <option value="even">{t("s_ecf0e25")}</option>
        <option value="sub">{t("s_9f8b19c")}</option>
        <option value="reading">{t("i_elec_reading")}</option>
        <option value="days">{t("s_c8e758d")}</option>
        <option value="owner">{t("s_aecc842")}</option>
      </select>
    ))}
    {/* MGT-238-AC2: said before anybody saves, and only when saving would write to every home and room. Empty, it takes no room between the fields. */}
    <div role="status" data-testid="property-electricity-all" style={toAll ? undefined : { position: "absolute" }}>
      {toAll ? <p className={v4 ? "b4-note warn" : "hint"}>{propertyCopy(locale).electricityAll}</p> : null}
    </div>
    <div className={v4 ? "b4-cols" : "grid3"}>
      {field("bill", <input className={inp} data-testid="property-bill" inputMode="decimal" placeholder={t("i_ph_bill")} {...props("bill")} />)}
      {field("usage", <input className={inp} data-testid="property-usage" inputMode="decimal" placeholder={t("i_ph_kwh")} {...props("usage")} />)}
      {v4 ? null : rate}
    </div>
    {both ? message : null}
    {v4 ? rate : null}
  </>;
  const button = <button className={v4 ? "b4-btn pri wide" : "btn pri"} type="submit" data-testid="save-property" disabled={pending}>{t("i_save")}</button>;
  const attempt = refused?.attempt ?? 0;

  return (
    <form className={v4 ? "b4-form" : undefined} action={action} ref={form}
      onSubmit={v4 ? event => { if (pending || !claimFormSubmit(sent)) event.preventDefault(); } : undefined}>
      <input type="hidden" name="propertyId" value={propertyId} />
      {/* The last bill as it was when the page was opened: unchanged, it isn't registered again for this month. */}
      <input type="hidden" name="openedBill" value={stored.bill} />
      <input type="hidden" name="openedUsage" value={stored.usage} />
      {/* MGT-238-AC1: unchanged, they aren't written to every home and room of the property. */}
      <input type="hidden" name="openedSplit" value={stored.split} />
      <input type="hidden" name="openedRate" value={stored.rate} />
      {/* MGT-241-AC8: opened and left without a price, no home's or room's price changes. */}
      {rates ? <input type="hidden" name="openedRates" value="rooms" /> : null}
      {refused && !wrong ? <div className={v4 ? "b4-err" : "alert bad"} role="alert" data-testid="error-banner" style={v4 ? undefined : { marginBottom: 12 }}>{errorText(t, refused.error)}</div> : null}
      {v4 ? <>
        <Fragment key={attempt}>{basics}</Fragment>
        {/* MGT-223: keep the fold mounted when the fields take their new defaults. */}
        <details className="b4-fold" ref={advanced}>
          <summary className="b4-h2">{propertyCopy(locale).advanced}<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M9 6l6 6-6 6" /></svg></summary>
          <div className="b4-form"><Fragment key={attempt}>{electricity}</Fragment></div>
        </details>
        {button}
      </> : <Fragment key={attempt}>
        <div className="card pad" style={{ maxWidth: 760 }}>{basics}{electricity}{button}</div>
      </Fragment>}
    </form>
  );
}
