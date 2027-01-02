"use client";
import React, { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useRouter } from "next/navigation";
import { makeT, type Locale } from "../../../../i18n";
import { mgt178Copy } from "../../../../i18n/lanes/brand-v3-mgt178";
import { errorText } from "../../../../i18n/errors";
import { Button } from "../../kit/button";
import { Field } from "../../kit/field";
import { ToastRegion, type ToastMessage } from "../../kit/toast";
import { RoomInviteHeadV4 } from "../../../v4/room-invite";
import { actionMgt178SaveRoom } from "../../../../server/mgt178-actions";
import { chargedByMeter, validateRoomValues, type Mgt178FieldError, type Mgt178Kind, type Mgt178Values } from "./room-page-rules";

export type Mgt178Fact = { key: string; label: string; value: string | null };
export type Mgt178Option = { value: string; label: string };

/** MGT-178-AC3 (房間資料, read only) and AC4 (修改: dialog on desktop, bottom sheet on the phone, GS-04). */
export function Mgt178RoomFacts({ locale, kind, id, facts, values, showRent, editable, roomTypes, electricity, unitElectricity, openOn, save = actionMgt178SaveRoom, v4 = false }: {
  locale: Locale; kind: Mgt178Kind; id: string; facts: Mgt178Fact[]; values: Mgt178Values; showRent: boolean; editable: boolean;
  roomTypes: Mgt178Option[]; electricity: Mgt178Option[]; /** The way a room without its own follows. */ unitElectricity?: string | null; openOn?: "roomType"; save?: typeof actionMgt178SaveRoom;
  /** Brand 4.0: the same form and rules in the 4.0 look. Its toast sits on the page itself, because a 4.0 region keeps fixed boxes inside it. */ v4?: boolean;
}) {
  const c = mgt178Copy(locale), t = makeT(locale);
  const router = useRouter();
  const dialog = useRef<HTMLDialogElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const form = useRef<HTMLFormElement>(null);
  const busy = useRef(false);
  const [generation, setGeneration] = useState(0);
  const [pending, setPending] = useState(false);
  const [errors, setErrors] = useState<Mgt178FieldError>({});
  const [failed, setFailed] = useState(false);
  const stored = { electricity: values.electricity, rate: values.rate, rateReason: values.rateReason }, [power, setPower] = useState(stored);
  const typed = (key: keyof typeof stored) => (event: { target: { value: string } }) => { const { value } = event.target; setPower(now => ({ ...now, [key]: value })); };
  const metered = chargedByMeter(power.electricity, unitElectricity);
  // The choices of the moment it opened: values that arrive while it is open must not take the chosen one off the list.
  const [ways, setWays] = useState(electricity);
  const [toast, setToast] = useState<ToastMessage | null>(null), [ready, setReady] = useState(false);
  useEffect(() => setReady(true), []);
  function open(focus?: string) {
    setErrors({}); setFailed(false); setPower(stored); setWays(electricity); setGeneration(n => n + 1);
    dialog.current?.showModal();
    if (focus) requestAnimationFrame(() => document.getElementById(`mgt178-${focus}`)?.focus());
  }
  // MGT-178-AC8: 待補資料's 「補房型」 opens this page with the dialog open on 房型.
  useEffect(() => { if (editable && openOn === "roomType" && kind === "room") open("roomType"); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  function close() { if (busy.current) return; dialog.current?.close(); setGeneration(n => n + 1); trigger.current?.focus(); }
  async function submit() {
    if (busy.current || !form.current) return;
    const data = new FormData(form.current);
    const read = (name: string) => String(data.get(name) ?? "");
    const next = validateRoomValues(kind, { label: read("label"), roomType: read("roomType"), area: read("area"), rent: read("rent"),
      electricity: read("electricity"), notes: read("notes"), rate: read("rate"), rateReason: read("rateReason") }, showRent);
    setErrors(next); setFailed(false);
    if (Object.keys(next).length) return;
    busy.current = true; setPending(true);
    try {
      const result = await save(data);
      if (result.state === "saved") {
        busy.current = false; setPending(false);
        dialog.current?.close(); setGeneration(n => n + 1);
        setToast({ id: Date.now(), text: c.saved });
        router.refresh();
        return;
      }
      if (result.state === "invalid") setErrors(result.errors); else setFailed(true);
    } catch { setFailed(true); }
    busy.current = false; setPending(false);
  }
  const message = (key: keyof Mgt178FieldError) => {
    const error = errors[key];
    return error === "required" ? c.labelRequired : error === "taken" ? c.labelTaken : key === "area" && error ? c.areaPositive
      : key === "rent" && error ? c.amountPositive : key === "rate" && error ? errorText(t, "errors.amount") : undefined;
  };
  const hasErrors = Object.keys(errors).some(key => key !== "rate" || metered);
  return <section className={v4 ? "b4-room-facts" : "v3-property-card v3-property-overview-card mgt178-facts"} data-testid="mgt178-facts" aria-labelledby="mgt178-facts-title">
    <h2 id="mgt178-facts-title" className={v4 ? "b4-h2" : undefined}>{c.title}{editable && <button ref={trigger} type="button" className={v4 ? "b4-lk" : "mgt178-edit"} data-testid="mgt178-edit" onClick={() => open()}>{t("s_ab26193")}</button>}</h2>
    <dl className={v4 ? "b4-facts" : "mgt178-fact-grid"}>
      {facts.map(fact => <div className={v4 ? undefined : "v3-property-overview-row"} key={fact.key} data-testid={`mgt178-fact-${fact.key}`}>
        <dt>{fact.label}</dt><dd className={fact.value || v4 ? undefined : "mgt178-none"}>{fact.value ?? "—"}</dd>
      </div>)}
    </dl>
    {!v4 ? <ToastRegion toast={toast} onDone={() => setToast(null)} /> : ready ? createPortal(<ToastRegion toast={toast} onDone={() => setToast(null)} />, document.body) : null}
    {editable && <dialog ref={dialog} className="v3-invite-dialog mgt178-dialog" aria-labelledby={v4 ? undefined : "mgt178-dialog-title"} aria-label={v4 ? c.title : undefined} data-testid="mgt178-dialog"
      onCancel={event => { event.preventDefault(); close(); }}>
      {v4 ? <RoomInviteHeadV4 title={c.title} locale={locale} disabled={pending} onClose={close} /> : <h2 id="mgt178-dialog-title">{c.title}</h2>}
      <form ref={form} key={generation} noValidate data-testid="mgt178-form" onSubmit={event => { event.preventDefault(); void submit(); }}>
        <input type="hidden" name="kind" value={kind} />
        <input type="hidden" name="id" value={id} />
        <fieldset disabled={pending} className="mgt178-fields">
          <Field id="mgt178-label" label={kind === "room" ? t("i_room_no") : c.unitNumber} mark={kind === "room" ? undefined : c.optional}
            error={message("label")} input={{ name: "label", defaultValue: values.label, autoComplete: "off", "data-testid": "mgt178-label" } as React.InputHTMLAttributes<HTMLInputElement>} />
          {kind === "room" && <Field id="mgt178-roomType" label={t("i_room_type")} mark={c.optional}
            select={{ name: "roomType", defaultValue: values.roomType, "data-testid": "mgt178-roomType",
              children: [...(values.roomType ? [] : [<option key="" value="">—</option>]), ...roomTypes.map(option => <option key={option.value} value={option.value}>{option.label}</option>)] } as React.SelectHTMLAttributes<HTMLSelectElement>} />}
          <div className="mgt178-affix" data-suffix={t("s_dc646cb")}>
            <Field id="mgt178-area" label={t("i_area_ping")} mark={c.optional} error={message("area")}
              input={{ name: "area", defaultValue: values.area, inputMode: "decimal", "data-testid": "mgt178-area" } as React.InputHTMLAttributes<HTMLInputElement>} />
          </div>
          {showRent && <div className="mgt178-affix" data-prefix="NT$">
            <Field id="mgt178-rent" label={t("i_rent_label")} mark={c.optional} error={message("rent")}
              input={{ name: "rent", defaultValue: values.rent, inputMode: "numeric", "data-testid": "mgt178-rent" } as React.InputHTMLAttributes<HTMLInputElement>} />
          </div>}
          <Field id="mgt178-electricity" label={t("i_elec_method")} mark={c.optional}
            help={kind === "room" ? c.electricityEven : undefined}
            select={{ name: "electricity", defaultValue: values.electricity, onChange: typed("electricity"), "data-testid": "mgt178-electricity",
              children: ways.map(option => <option key={option.value} value={option.value}>{option.label}</option>) } as React.SelectHTMLAttributes<HTMLSelectElement>} />
          {/* MGT-178-AC5: 每度電價 and its reason stay until 金流設定 › 電費規則 (MGT-90-AC5) exists. They show only for a meter, the reason
              * only below a price. A field hidden by the choice sends what is stored, so hiding one never clears it; a reason hidden by an
              * empty price sends what stands in it, so one that was cleared stays cleared. */}
          {metered ? <Field id="mgt178-rate" label={t("i_rate")} mark={c.optional} error={message("rate")}
            input={{ name: "rate", defaultValue: power.rate, onChange: typed("rate"), inputMode: "decimal", "data-testid": "mgt178-rate" } as React.InputHTMLAttributes<HTMLInputElement>} />
            : <input type="hidden" name="rate" value={values.rate} />}
          {metered && power.rate.trim() ? <Field id="mgt178-rateReason" label={t("i_rate_reason")} mark={c.optional}
            input={{ name: "rateReason", defaultValue: power.rateReason, onChange: typed("rateReason"), "data-testid": "mgt178-rateReason" } as React.InputHTMLAttributes<HTMLInputElement>} />
            : <input type="hidden" name="rateReason" value={metered ? power.rateReason : values.rateReason} />}
          <Field id="mgt178-notes" label={t("i_note")} mark={c.optional} multiline
            area={{ name: "notes", defaultValue: values.notes, rows: 3, "data-testid": "mgt178-notes" } as React.TextareaHTMLAttributes<HTMLTextAreaElement>} />
        </fieldset>
        {hasErrors && <p className="mgt178-fix" role="alert" data-testid="mgt178-fix">{c.fixFields}</p>}
        {failed && <div className="mgt178-failed" role="alert" data-testid="mgt178-failed"><p>{c.saveFailed}</p>
          <Button variant="outline" onClick={() => void submit()} data-testid="mgt178-retry">{c.retry}</Button></div>}
        <div className="v3-invite-dialog-actions mgt178-actions">
          <Button type="submit" busy={pending} busyLabel={c.saving} data-testid="mgt178-save">{t("i_save")}</Button>
          <Button variant="text" disabled={pending} onClick={close} data-testid="mgt178-cancel">{t("i_cancel")}</Button>
        </div>
      </form>
    </dialog>}
  </section>;
}
