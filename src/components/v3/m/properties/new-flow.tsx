"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "../../kit/button";
import { Card } from "../../kit/card";
import { Field, OptionCards } from "../../kit/field";
import { Notice } from "../../kit/notice";
import { kitCopy } from "../../../../i18n/lanes/brand-v3-kit";
import { mgt179Copy } from "../../../../i18n/lanes/brand-v3-mgt179";
import { propertyNewCopy as c } from "../../../../i18n/lanes/brand-v3-property-new";
import { errorText } from "../../../../i18n/errors";
import { useT } from "../../../locale";
import {
  B042B_MAX_ROOMS, B042B_WHOLE_LABEL, b042bResizeRooms, b042bStepOneErrors, type B042bRentalMode, type B042bStepOneErrors,
} from "../../../../server/b042b-property-new-rules";
import type { B042bActionResult } from "../../../../server/b042b-actions";
import type { B042bPropertyChoice } from "../../../../server/b042b-property-new";

/** `phoneTail` is the last three digits, null without a phone, and absent when the reader may not see it; `properties` holds at most two names of `propertyCount`. */
export type B042bOwnerOption = { id: string; name: string; phoneTail?: string | null; properties: readonly string[]; propertyCount: number };
type OwnerMode = "existing" | "new";
type Submit = (input: unknown) => Promise<B042bActionResult>;

const fill = (text: string, values: Record<string, string>) => text.replace(/\{([^}]+)\}/g, (all, key: string) => values[key] ?? all);

/** B-042b 新增物件 (R2-UNIT-NEW): step 1 物件 (u-new…u-new-err) → step 2 屋主 (u-owner, u-owner-new), then create
 * (u-saving, u-save-fail = GS-02). A 戶 added to a property that already has an owner inherits it: no step 2. */
function ownerDetail(owner: B042bOwnerOption) {
  const phone = owner.phoneTail === undefined ? "" : `${owner.phoneTail ? fill(c.ownerPhoneTail, { digits: owner.phoneTail }) : c.ownerNoPhone}，`;
  const names = owner.properties.join("、");
  return `${phone}${!names ? c.ownerNoProperty : owner.propertyCount > owner.properties.length ? fill(c.ownerPropertiesMore, { names, n: String(owner.propertyCount) }) : fill(c.ownerProperties, { names })}`;
}
type FlowProps = { owners: readonly B042bOwnerOption[]; properties: readonly B042bPropertyChoice[]; submit: Submit; newToken?: () => string;
  /** Brand 4.0 (hub wave5 `nw-*`): the same form, steps and requests; only the order and the look differ. */ v4?: boolean };

export function PropertyNewFlow(props: FlowProps) {
  const router = useRouter();
  return <PropertyNewForm {...props} go={href => router.push(href)} />;
}

/** The flow without the Next router (render tests pass `go`). */
export function PropertyNewForm({ owners, properties, submit, newToken = () => crypto.randomUUID(), go, v4 = false }: FlowProps & { go: (href: string) => void }) {
  const t = useT();
  const [step, setStep] = useState<1 | 2>(1);
  const [name, setName] = useState("");
  const [pickedId, setPickedId] = useState<string | null>(null);
  const [listOpen, setListOpen] = useState(false);
  const [unitLabel, setUnitLabel] = useState("");
  const [rentalMode, setRentalMode] = useState<B042bRentalMode | "">("");
  const [rooms, setRooms] = useState<string[]>(() => b042bResizeRooms([], 1, c.roomPrefix));
  const [errors, setErrors] = useState<B042bStepOneErrors>({});
  const [errorKey, setErrorKey] = useState(0);
  const [ownerMode, setOwnerMode] = useState<OwnerMode | null>(null);
  const [ownerId, setOwnerId] = useState<string | null>(null);
  const [ownerQuery, setOwnerQuery] = useState("");
  const [ownerName, setOwnerName] = useState("");
  const [ownerPhone, setOwnerPhone] = useState("");
  const [ownerEmail, setOwnerEmail] = useState("");
  const [ownerError, setOwnerError] = useState<{ field: string; key: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const token = useRef<string | null>(null);
  const last = useRef<unknown>(null);
  const [sent, setSent] = useState("");
  const formRef = useRef<HTMLDivElement>(null);

  // Typing an existing name, or picking it from the list, adds the 戶 to that property (package §2).
  const exact = properties.find(p => p.name.trim() === name.trim() && name.trim() !== "");
  const picked = properties.find(p => p.id === pickedId) ?? exact ?? null;
  const inherited = picked?.ownerName ?? null;
  const matches = useMemo(() => {
    const q = name.trim();
    return q ? properties.filter(p => p.name.includes(q) && p.id !== picked?.id).slice(0, 8) : [];
  }, [name, properties, picked?.id]);
  const shownOwners = useMemo(() => owners.filter(o => !ownerQuery.trim() || o.name.includes(ownerQuery.trim())), [owners, ownerQuery]);

  // §4: focus the first error in document order (kit fields carry aria-invalid; the option groups a marked line).
  useEffect(() => { if (errorKey) formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"], [data-b042b-error]')?.focus(); }, [errorKey]);

  const propertyName = picked?.name ?? name.trim();
  const roomCount = rentalMode === "by_room" ? rooms.length : 0;
  // MGT-79-AC7: a blank 單位號碼 reads 「整戶」, as the field's help says. What is stored does not change (OQ-B042-07).
  const shownUnit = unitLabel.trim() || (rentalMode ? B042B_WHOLE_LABEL : "");
  const locked = saving;
  // u-new-err: the top summary names the missing required fields (物件名稱, 出租方式) in form order.
  const missing: string[] = [...(errors.name ? [c.name] : []), ...(errors.rentalMode ? [c.rentalMode] : [])];

  function stepOne() {
    const found = b042bStepOneErrors({ name, existingPropertyId: picked?.id ?? null, unitLabel, rentalMode, roomCount: rooms.length, rooms });
    setErrors(found);
    if (Object.keys(found).length) { setErrorKey(key => key + 1); return false; }
    return true;
  }
  function resize(count: number) {
    if (!Number.isFinite(count)) return;
    setRooms(current => b042bResizeRooms(current, Math.max(1, Math.min(B042B_MAX_ROOMS, Math.trunc(count))), c.roomPrefix));
  }

  // 4.0 has one button: it sends the same again only while nothing has been changed since the failure.
  const filled = JSON.stringify([step, name, pickedId, unitLabel, rentalMode, rooms, ownerMode, ownerId, ownerName, ownerPhone, ownerEmail]);
  const again = v4 && failed && sent === filled;

  async function send(input: unknown) {
    setSent(filled); setSaving(true); setFailed(false); setOwnerError(null);
    last.current = input;
    try {
      const result = await submit(input);
      if (result.ok) { go(result.href); return; }
      if (result.field === "ownerPhone" || result.field === "ownerEmail" || result.field === "ownerName" || result.field === "owner") {
        setOwnerError({ field: result.field, key: result.error }); setErrorKey(key => key + 1);
      } else setFailed(true);
    } catch {
      setFailed(true);
    }
    setSaving(false);
  }
  function create(mode: "existing" | "new" | "skip") {
    if (saving || !stepOne()) { if (!saving) setStep(1); return; }
    const owner = inherited || mode === "skip" ? { mode: "skip" }
      : mode === "existing" ? { mode, id: ownerId ?? "" } : { mode, name: ownerName, phone: ownerPhone, email: ownerEmail };
    if (!inherited && mode !== "skip" && !ownerMode) { setOwnerError({ field: "ownerMode", key: "errors.required" }); setErrorKey(k => k + 1); return; }
    if (!inherited && mode === "existing" && !ownerId) { setOwnerError({ field: "owner", key: "errors.required" }); setErrorKey(k => k + 1); return; }
    if (!inherited && mode === "new" && !ownerName.trim()) { setOwnerError({ field: "ownerName", key: "errors.required" }); setErrorKey(k => k + 1); return; }
    token.current ??= newToken();
    void send({ name: propertyName, existingPropertyId: picked?.id ?? null, unitLabel, rentalMode,
      rooms: rentalMode === "by_room" ? rooms : [], owner, submitToken: token.current });
  }
  function next() {
    if (!stepOne()) return;
    if (inherited) create("skip"); else setStep(2);
  }

  const ownerErr = (field: string) => ownerError?.field === field ? errorText(t, ownerError.key) : undefined;
  const primary = again
    ? <Button variant="solid" block onClick={() => void send(last.current)} data-testid="b042b-retry">{c.retry}</Button>
    : step === 1 && !inherited
    ? <Button variant="solid" block onClick={next} disabled={locked} data-testid="b042b-next">{c.next}</Button>
    : <Button variant="solid" block busy={saving} busyLabel={c.saving} data-testid="b042b-create"
      onClick={() => create(inherited ? "skip" : ownerMode ?? "new")}>{c.createButton}</Button>;

  const skip = <p><Button variant="text" disabled={locked} onClick={() => create("skip")} data-testid="b042b-skip">{c.skip}</Button></p>;
  const cta = <div className="v3-property-new-cta">{primary}</div>;
  const Box = v4 ? "div" : Card;

  return <div className="v3-property-new" data-testid="b042b-flow" data-step={step}>
    {v4 && step === 1 && <p className="b4-m">{c.stepLead}</p>}
    <ol className="v3-property-new-steps" aria-label={c.summary}>
      <li aria-current={step === 1 ? "step" : undefined}>{step === 2 && !saving
        ? <button type="button" onClick={() => setStep(1)}>1 {c.stepperUnit}</button> : <>1 {c.stepperUnit}</>}</li>
      <li aria-current={step === 2 ? "step" : undefined}>2 {c.stepperOwner}</li>
    </ol>
    <div className="v3-property-new-two">
      <Box className="v3-property-new-form">
        <div ref={formRef} className="v3-property-new-fields">
          {failed && <Notice tone="danger" live="assertive" data-testid="b042b-save-fail"
            actions={v4 ? undefined : <Button variant="text" onClick={() => void send(last.current)} data-testid="b042b-retry">{c.retry}</Button>}>{c.failed}</Notice>}
          {step === 1 ? <>
            {missing.length > 0 && <Notice tone="danger" data-testid="b042b-error-summary">
              {fill(c.missingSummary, { n: String(missing.length), 欄位: missing.join("、") })}</Notice>}
            <div className="v3-property-new-combo">
              <Field id="b042b-name" label={c.name} mark={v4 ? undefined : kitCopy.required} help={v4 ? undefined : c.nameHelp} locked={locked}
                error={errors.name ? errorText(t, "errors.required") : undefined}
                input={{ value: name, placeholder: c.namePlaceholder, autoComplete: "off", role: "combobox",
                  "aria-expanded": listOpen && matches.length > 0, "aria-controls": "b042b-name-list", "aria-autocomplete": "list",
                  onChange: event => { setName(event.target.value); setPickedId(null); setListOpen(true); setErrors(e => ({ ...e, name: undefined })); },
                  onFocus: () => setListOpen(true), onBlur: () => setTimeout(() => setListOpen(false), 150) }} />
              {listOpen && matches.length > 0 && !locked && <ul id="b042b-name-list" role="listbox" className="v3-property-new-list" aria-label={c.name}>
                {matches.map(p => <li key={p.id} role="option" aria-selected={false}>
                  <button type="button" onMouseDown={event => event.preventDefault()}
                    onClick={() => { setPickedId(p.id); setName(p.name); setListOpen(false); }}>{p.name}</button></li>)}
              </ul>}
            </div>
            <Field id="b042b-unit" label={c.unitLabel} mark={v4 ? kitCopy.optional : undefined} help={c.unitLabelHelp} locked={locked}
              input={{ value: unitLabel, placeholder: c.unitLabelPlaceholder, onChange: event => setUnitLabel(event.target.value) }} />
            <fieldset className="v3-property-new-mode" disabled={locked}>
              <OptionCards id="b042b-mode" label={v4 ? c.rentalMode : <>{c.rentalMode}<span className="v3-property-new-mark">{kitCopy.required}</span></>}
                value={rentalMode || null} onChange={value => { setRentalMode(value as B042bRentalMode); setErrors(e => ({ ...e, rentalMode: undefined })); }}
                options={[{ value: "whole_unit", label: c.whole, description: c.wholeDescription }, { value: "by_room", label: c.byRoom, description: c.byRoomDescription }]} />
              {errors.rentalMode && <p className="v3-property-new-error" role="alert" data-testid="b042b-mode-error" data-b042b-error="" tabIndex={-1}>{c.rentalModeError}</p>}
            </fieldset>
            {rentalMode === "by_room" && <div className="v3-property-new-rooms">
              <span className="v3-property-new-label" id="b042b-rooms-label">{c.roomCount}</span>
              <div className="v3-property-new-count">
                <button type="button" aria-label={c.fewerRooms} disabled={locked || rooms.length <= 1} onClick={() => resize(rooms.length - 1)}>−</button>
                <input type="number" inputMode="numeric" min={1} max={B042B_MAX_ROOMS} value={rooms.length} disabled={locked}
                  aria-labelledby="b042b-rooms-label" data-testid="b042b-room-count" onChange={event => resize(Number(event.target.value))} />
                <button type="button" aria-label={c.moreRooms} disabled={locked || rooms.length >= B042B_MAX_ROOMS} onClick={() => resize(rooms.length + 1)}>＋</button>
                <span className="v3-property-new-hint">{c.roomRange}</span>
              </div>
              <div className="v3-property-new-chips" data-testid="b042b-room-chips">
                {rooms.map((room, index) => <input key={index} value={room} disabled={locked} aria-label={`${c.roomPrefix} ${index + 1}`}
                  aria-invalid={errors.rooms && (!room.trim() || rooms.filter(r => r.trim() === room.trim()).length > 1) ? true : undefined}
                  onChange={event => { setRooms(current => current.map((r, i) => i === index ? event.target.value : r)); setErrors(e => ({ ...e, rooms: undefined })); }} />)}
              </div>
              {errors.rooms ? <p className="v3-property-new-error" role="alert">{v4 && errors.rooms === "duplicate" ? mgt179Copy.labelTaken : errorText(t, errors.rooms === "required" ? "errors.required" : "errors.generic")}</p>
                : <p className="v3-property-new-help">{c.roomHelp}</p>}
            </div>}
          </> : <>
            <p className="v3-property-new-help">{c.ownerLead}</p>
            <fieldset className="v3-property-new-mode" disabled={locked}>
              <OptionCards id="b042b-owner" label={c.stepperOwner} value={ownerMode} onChange={value => { setOwnerMode(value as OwnerMode); setOwnerError(null); }}
                options={[{ value: "existing", label: c.existingOwner, description: c.existingOwnerDescription }, { value: "new", label: c.newOwner, description: c.newOwnerDescription }]} />
              {ownerErr("ownerMode") && <p className="v3-property-new-error" role="alert" data-b042b-error="" tabIndex={-1}>{ownerErr("ownerMode")}</p>}
            </fieldset>
            {ownerMode === "existing" && <div className="v3-property-new-owners">
              <Field id="b042b-owner-search" label={c.ownerSearch} locked={locked} error={ownerErr("owner")}
                input={{ type: "search", value: ownerQuery, onChange: event => setOwnerQuery(event.target.value) }} />
              <div role="radiogroup" aria-label={c.existingOwner} className="v3-property-new-picks">
                {shownOwners.map(o => <button key={o.id} type="button" role="radio" aria-checked={ownerId === o.id} disabled={locked}
                  onClick={() => { setOwnerId(o.id); setOwnerError(null); }}>{o.name}<small>{ownerDetail(o)}</small></button>)}
              </div>
            </div>}
            {ownerMode === "new" && <div className="v3-property-new-owner-new">
              <Field id="b042b-owner-name" label={c.ownerName} mark={v4 ? undefined : kitCopy.required} locked={locked} error={ownerErr("ownerName")}
                input={{ value: ownerName, onChange: event => { setOwnerName(event.target.value); setOwnerError(null); } }} />
              <details className="v3-property-new-more" open={!!ownerPhone || !!ownerEmail || !!ownerErr("ownerPhone") || !!ownerErr("ownerEmail") || undefined}>
                <summary>{c.moreContact}</summary>
                <Field id="b042b-owner-phone" label={c.phone} mark={kitCopy.optional} help={c.phoneHelp} locked={locked} error={ownerErr("ownerPhone")}
                  input={{ type: "tel", value: ownerPhone, placeholder: c.phonePlaceholder, onChange: event => setOwnerPhone(event.target.value) }} />
                <Field id="b042b-owner-email" label={c.email} mark={kitCopy.optional} locked={locked} error={ownerErr("ownerEmail")}
                  input={{ type: "email", value: ownerEmail, placeholder: c.emailPlaceholder, onChange: event => setOwnerEmail(event.target.value) }} />
              </details>
            </div>}
            {v4 ? null : skip}
          </>}
          {saving && <p className="v3-property-new-help" role="status" data-testid="b042b-saving">{fill(c.savingLine, { 名稱: [propertyName, unitLabel.trim()].filter(Boolean).join(" ") })}</p>}
        </div>
        {v4 ? null : cta}
      </Box>
      <Summary v4={v4} quiet={step === 1 && !inherited && rentalMode !== "whole_unit"}>
        <dl className={v4 ? "b4-facts" : undefined}>
          <div><dt>{c.name}</dt><dd>{propertyName || c.empty}</dd></div>
          <div><dt>{c.unitLabel}</dt><dd>{shownUnit || c.empty}</dd></div>
          <div><dt>{c.rentalMode}</dt><dd>{rentalMode === "whole_unit" ? c.whole : rentalMode === "by_room" ? c.byRoom : c.notChosen}</dd></div>
          {rentalMode === "by_room" && <div><dt>{c.rooms}</dt><dd>{fill(c.roomsCount, { n: String(roomCount) })}</dd></div>}
          {inherited && <div data-testid="b042b-inherited-owner"><dt>{c.owner}</dt><dd>{inherited}</dd></div>}
        </dl>
        <p className="v3-property-new-help">{rentalMode === "whole_unit" && !unitLabel.trim() ? `${c.wholeFallback} ` : ""}{c.summaryFoot}</p>
      </Summary>
      {v4 ? <div className="b4-new-go">{cta}{step === 2 ? skip : null}</div> : null}
    </div>
  </div>;
}

/** 「將建立」. In 4.0 it stands above the button; `quiet`: on a phone the first step would only repeat what was just typed. */
function Summary({ v4, quiet, children }: { v4: boolean; quiet: boolean; children: React.ReactNode }) {
  return v4 ? <section className="b4-new-sum" data-quiet={quiet || undefined} aria-labelledby="b042b-summary" data-testid="b042b-summary"><h2 className="b4-h2" id="b042b-summary">{c.summary}</h2>{children}</section>
    : <Card className="v3-property-new-summary" title={c.summary} titleId="b042b-summary" data-testid="b042b-summary">{children}</Card>;
}
