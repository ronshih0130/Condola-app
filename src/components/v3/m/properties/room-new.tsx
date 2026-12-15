"use client";
import React, { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { makeT, type Locale } from "../../../../i18n";
import { mgt179Copy } from "../../../../i18n/lanes/brand-v3-mgt179";
import { propertyCopy } from "../../../../i18n/lanes/brand-v3-property";
import { displaySampleName } from "../../../../sample-name";
import { Button } from "../../kit/button";
import { Field } from "../../kit/field";
import { actionCreateRoomV3, type Mgt179ActionResult } from "../../../../server/mgt179-actions";
import { MGT179_ROOM_TYPES, mgt179LabelError, mgt179OpenUnits, mgt179PrefillLabel, mgt179TakenNames, mgt179UnitName, type Mgt179AddRoom, type Mgt179LabelError,
  type Mgt179Unit } from "../../../../server/mgt179-room-new-rules";

const newToken = () => globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`;

/** MGT-179 「新增房間」 on R41's 房間 card header (AC1) and its dialog (AC2; desktop dialog, phone bottom sheet, GS-04).
 * Rendered only when the server sent `data` (admin/manager, a 分房 戶); hidden when every 分房 戶 has 30 rooms. */
export function Mgt179AddRoomEntry({ data, locale, onCreated, create = actionCreateRoomV3 }: {
  data: Mgt179AddRoom; locale: Locale; onCreated?: (label: string) => void;
  create?: (input: unknown) => Promise<Mgt179ActionResult>;
}) {
  const c = mgt179Copy, t = makeT(locale), p = propertyCopy(locale);
  const router = useRouter();
  const dialog = useRef<HTMLDialogElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const busy = useRef(false);
  const units = mgt179OpenUnits(data.units);
  const [unitId, setUnitId] = useState(units[0]?.id ?? "");
  const [label, setLabel] = useState(units[0] ? mgt179PrefillLabel(units[0]) : "");
  const [roomType, setRoomType] = useState("");
  const [token, setToken] = useState("");
  const [error, setError] = useState<Mgt179LabelError | null>(null);
  const [failed, setFailed] = useState(false);
  const [pending, setPending] = useState(false);
  if (!units.length) return null;
  const unit: Mgt179Unit = units.find(u => u.id === unitId) ?? units[0];
  function pick(next: Mgt179Unit) {
    // AC2: 房號 is recomputed for the chosen 戶.
    setUnitId(next.id); setLabel(mgt179PrefillLabel(next)); setError(null);
  }
  function open() {
    pick(units[0]); setRoomType(""); setFailed(false); setToken(newToken());
    dialog.current?.showModal();
  }
  function close() {
    if (busy.current) return;
    dialog.current?.close(); trigger.current?.focus();
  }
  async function submit() {
    if (busy.current) return;
    const local = mgt179LabelError(label, mgt179TakenNames(unit));
    setError(local); setFailed(false);
    if (local) return;
    busy.current = true; setPending(true);
    try {
      // The same token on 「再試一次」, so a retry after a lost response replays instead of adding a second room.
      const result = await create({ propertyId: data.propertyId, unitId: unit.id, label, roomType, submitToken: token });
      if (result.state === "created") {
        busy.current = false; setPending(false);
        dialog.current?.close(); trigger.current?.focus();
        onCreated?.(result.label);
        router.refresh();
        return;
      }
      if (result.state === "invalid") setError(result.errors.label); else setFailed(true);
    } catch { setFailed(true); }
    busy.current = false; setPending(false);
  }
  const labelError = error === "required" ? c.labelRequired : error === "taken" ? c.labelTaken : undefined;
  return <>
    {/* eslint-disable-next-line @next/next/no-css-tags */}
    <link rel="stylesheet" href="/brand/v3/components.css" />
    {/* eslint-disable-next-line @next/next/no-css-tags */}
    <link rel="stylesheet" href="/brand/v3/room-new.css" />
    <button ref={trigger} type="button" className="mgt179-add" data-testid="mgt179-add-room" onClick={open}>{t("s_5035250")}</button>
    <dialog ref={dialog} className="v3-invite-dialog mgt179-dialog" aria-labelledby="mgt179-dialog-title" data-testid="mgt179-dialog"
      onCancel={event => { event.preventDefault(); close(); }}>
      <h2 id="mgt179-dialog-title">{c.title.replace("{物件}", () => displaySampleName(data.propertyName))}</h2>
      <form noValidate data-testid="mgt179-form" onSubmit={event => { event.preventDefault(); void submit(); }}>
        <fieldset disabled={pending} className="mgt179-fields">
          {units.length > 1 && <Field id="mgt179-unit" label={t("i_unit_label")}
            select={{ name: "unitId", value: unit.id, "data-testid": "mgt179-unit",
              onChange: event => pick(units.find(u => u.id === event.currentTarget.value) ?? units[0]),
              children: units.map(option => <option key={option.id} value={option.id}>{displaySampleName(mgt179UnitName(option.label, data.propertyName))}</option>) } as React.SelectHTMLAttributes<HTMLSelectElement>} />}
          <Field id="mgt179-label" label={t("i_room_no")} error={labelError}
            input={{ name: "label", value: label, maxLength: 80, autoComplete: "off", "data-testid": "mgt179-label",
              onChange: event => setLabel(event.currentTarget.value) } as React.InputHTMLAttributes<HTMLInputElement>} />
          <Field id="mgt179-roomType" label={t("i_room_type")} mark={c.optional}
            select={{ name: "roomType", value: roomType, "data-testid": "mgt179-roomType", onChange: event => setRoomType(event.currentTarget.value),
              children: [<option key="" value="">{c.empty}</option>, ...MGT179_ROOM_TYPES.map(type => <option key={type} value={type}>{p[type]}</option>)] } as React.SelectHTMLAttributes<HTMLSelectElement>} />
        </fieldset>
        {error && <p className="mgt179-fix" role="alert" data-testid="mgt179-fix">{c.fixFields}</p>}
        {failed && <div className="mgt179-failed" role="alert" data-testid="mgt179-failed"><p>{c.failed}</p>
          <Button variant="outline" onClick={() => void submit()} data-testid="mgt179-retry">{c.retry}</Button></div>}
        <div className="v3-invite-dialog-actions mgt179-actions">
          <Button type="submit" busy={pending} busyLabel={c.saving} data-testid="mgt179-submit">{t("s_5035250")}</Button>
          <Button variant="text" disabled={pending} onClick={close} data-testid="mgt179-cancel">{t("i_cancel")}</Button>
        </div>
      </form>
    </dialog>
  </>;
}
