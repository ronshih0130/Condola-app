import type { T } from "@/i18n";
import { displaySampleName } from "@/sample-name";
import { OwnerContactField } from "./owner-contact";
import { normalizeContactPhone } from "@/lib/owner-contact";
import { PhoneField } from "./phone-field";
import { listPhone } from "./v3/m/lists/rules";

/** 4.0: beside +886 the number stands as staff write it. Only where that is read back as exactly the saved number. */
const localPhone = (saved: string) => { const shown = listPhone(saved); return shown && normalizeContactPhone(shown) === saved ? shown : saved; };

export function OwnerForm({
  t,
  action,
  ownerId,
  name,
  email,
  phone,
  properties,
  selected,
  notificationLabel,
  ownerInviteOpen = false,
  look,
}: {
  t: T;
  action: (formData: FormData) => void;
  ownerId?: string;
  name?: string;
  email?: string;
  phone?: string;
  properties: { id: string; name: string }[];
  selected: string[];
  notificationLabel?: string;
  ownerInviteOpen?: boolean;
  /** Brand 4.0 (hub wave2 `owner-edit`, `owner-new`): its classes. Same fields, names, checks and action. */
  look?: "v4";
}) {
  if (look) return (
    <form action={action} className="b4-form" data-testid="owner-form-v4">
      {ownerId ? <input type="hidden" name="ownerId" value={ownerId} /> : null}
      <label className="b4-f">{t("i_owner")}<input className="b4-inp" name="name" data-testid="owner-name" defaultValue={name ?? ""} placeholder={t("i_ph_owner")} required /></label>
      <OwnerContactField field="email" saved={email ?? ""} open={ownerInviteOpen}>
        <label className="b4-f">{t("i_owner_email")}<input className="b4-inp" name="email" type="email" data-testid="owner-email" defaultValue={email ?? ""} placeholder={t("i_ph_email")} required={!ownerId || !!email} /></label>
      </OwnerContactField>
      <OwnerContactField field="phone" saved={phone ?? ""} open={ownerInviteOpen}>
        <div className="b4-f" role="group" aria-labelledby="owner-phone-name"><span id="owner-phone-name">{t("i_phone_label")}</span>
          <PhoneField name="phone" testId="owner-phone" callingCode="+886" defaultValue={localPhone(phone ?? "")} /></div>
      </OwnerContactField>
      {notificationLabel ? <p className="b4-m">{notificationLabel}</p> : null}
      <fieldset className="b4-owner-homes"><legend>{t("i_assign_properties")}</legend>
        {properties.length === 0 ? <p className="b4-m">{t("i_empty")}</p> : null}
        {/* As below: only what was ticked when the page opened can be unlinked, and a tick starts again when the link changed. */}
        {ownerId ? properties.filter(property => selected.includes(property.id)).map(property => <input type="hidden" name="shownPropertyId" value={property.id} key={property.id} />) : null}
        {properties.map(property => <label className="b4-ra" key={`${property.id}:${selected.includes(property.id)}`}>
          <input type="checkbox" name="propertyId" value={property.id} data-testid={`owner-property-${property.id}`} defaultChecked={selected.includes(property.id)} />{displaySampleName(property.name)}</label>)}
      </fieldset>
      <button className="b4-btn pri wide" type="submit" data-testid="save-owner">{t("i_save")}</button>
    </form>
  );
  return (
    <form action={action}>
      {ownerId ? <input type="hidden" name="ownerId" value={ownerId} /> : null}
      <div className="card pad" style={{ maxWidth: 720 }}>
        <div className="fg">
          <label className="f">{t("i_owner")}</label>
          <input className="inp" name="name" data-testid="owner-name" defaultValue={name ?? ""} placeholder={t("i_ph_owner")} required />
        </div>
        <div className="grid2">
          <OwnerContactField field="email" saved={email ?? ""} open={ownerInviteOpen}>
            <label className="f">{t("i_owner_email")}</label>
            <input className="inp" name="email" type="email" data-testid="owner-email" defaultValue={email ?? ""} placeholder={t("i_ph_email")} required={!ownerId || !!email} />
          </OwnerContactField>
          <OwnerContactField field="phone" saved={phone ?? ""} open={ownerInviteOpen}>
            <label className="f">{t("i_phone_label")}</label>
            <PhoneField name="phone" testId="owner-phone" callingCode="+886" defaultValue={phone ?? ""} />
          </OwnerContactField>
        </div>
        {notificationLabel && <p className="small">{notificationLabel}</p>}
        <div className="fg">
          <div className="f">{t("i_assign_properties")}</div>
          {properties.length === 0 ? <p className="hint">{t("i_empty")}</p> : null}
          {/* What was ticked when the page opened: only these can be unlinked by unticking them. */}
          {ownerId ? properties.filter((property) => selected.includes(property.id)).map((property) => (
            <input type="hidden" name="shownPropertyId" value={property.id} key={property.id} />
          )) : null}
          {properties.map((property) => (
            // The tick starts again when the link changed since: the hidden list above and the box always agree.
            <label className="small" key={`${property.id}:${selected.includes(property.id)}`} style={{ display: "block", marginTop: 6 }}>
              <input
                type="checkbox"
                name="propertyId"
                value={property.id}
                data-testid={`owner-property-${property.id}`}
                defaultChecked={selected.includes(property.id)}
              />{" "}
              {displaySampleName(property.name)}
            </label>
          ))}
        </div>
        <button className="btn pri" type="submit" data-testid="save-owner">
          {t("i_save")}
        </button>
      </div>
    </form>
  );
}
