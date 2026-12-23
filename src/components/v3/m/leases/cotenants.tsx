"use client";

import React, { useEffect, useId, useRef, useState } from "react";
import { makeT } from "../../../../i18n";
import { errorText } from "../../../../i18n/errors";
import { coTenantBlockText, mgt204Copy } from "../../../../i18n/lanes/brand-v3-mgt204";
import { renewalV3Copy } from "../../../../i18n/lanes/brand-v3-renewal";
import { normalizePhone } from "../../../../server/lease-rules";
import type { AddCoTenant, CoTenantOption } from "../../../../server/cotenants";
import type { actionAddCoTenant, actionCoTenantOptions, actionRemoveCoTenant } from "../../../../server/cotenants-action";
import { filterTenants } from "../../../../tenant-pick";
import { PhoneField } from "../../../phone-field";
import { revealFormAlert } from "../../../submit-once";

const L = "zh-TW" as const, t = makeT(L), copy = mgt204Copy(L), generic = renewalV3Copy(L);
const page = (leaseId: string) => `/m/leases/${encodeURIComponent(leaseId)}`;

/** One dialog: opened by its button, closed by 取消 or Escape, never while it saves. */
function useDialog(onClose: () => void) {
  const dialog = useRef<HTMLDialogElement>(null), trigger = useRef<HTMLButtonElement>(null), alert = useRef<HTMLParagraphElement>(null);
  const submitting = useRef(false);
  const [busy, setBusy] = useState(false), [refusal, setRefusal] = useState("");
  useEffect(() => { if (refusal && alert.current) revealFormAlert(alert.current); }, [refusal]);
  const close = () => {
    if (submitting.current) return;
    dialog.current?.close();
    setRefusal("");
    onClose();
    trigger.current?.focus();
  };
  /** Pressed twice: the second press does nothing while the first is on its way. */
  const send = async (work: () => Promise<string | null>) => {
    if (submitting.current) return;
    submitting.current = true;
    setBusy(true);
    setRefusal("");
    const text = await work().catch(() => generic.saveFailed);
    if (text === null) return;
    submitting.current = false;
    setBusy(false);
    setRefusal(text);
  };
  return { dialog, trigger, alert, busy, refusal, setRefusal, close, send };
}

/** MGT-204-AC3, AC4: 「新增另一位租客」 on the 租客 card, with the same two ways as the lease form. The server checks everything again. */
export function AddCoTenantDialog({ leaseId, paper, admin, idempotencyKey, options: load, action }: {
  leaseId: string; paper: boolean; admin: boolean; idempotencyKey: string; options: typeof actionCoTenantOptions; action: typeof actionAddCoTenant;
}) {
  const id = useId(), request = useRef(idempotencyKey);
  const [mode, setMode] = useState<"new" | "existing">("new");
  const [tenants, setTenants] = useState<CoTenantOption[] | null>(null);
  const [query, setQuery] = useState(""), [picked, setPicked] = useState<CoTenantOption | null>(null);
  const [name, setName] = useState(""), [phone, setPhone] = useState(""), [code, setCode] = useState("+886"), [email, setEmail] = useState("");
  const ui = useDialog(() => { setMode("new"); setQuery(""); setPicked(null); setName(""); setPhone(""); setEmail(""); });
  const matches = filterTenants(tenants ?? [], query);

  async function open() {
    ui.dialog.current?.showModal();
    const result = await load(leaseId).catch(() => null);
    if (result?.state !== "ready") { ui.setRefusal(result?.error ? errorText(t, result.error) : generic.saveFailed); return; }
    setTenants(result.tenants);
    setCode(result.callingCode);
  }
  function submit(event: React.FormEvent) {
    event.preventDefault();
    const missing = mode === "existing" ? !picked && "i_existing_tenant" : !name.trim() ? "s_0c5acea" : !phone.trim() && "s_522cf12";
    if (missing) { ui.setRefusal(t("i_step_incomplete", { field: t(missing) })); return; }
    const number = mode === "new" ? normalizePhone(phone, code) : "";
    if (number === null) { ui.setRefusal(t("i_phone")); return; }
    const input: AddCoTenant = { leaseId, idempotencyKey: request.current,
      ...(mode === "existing" && picked ? { contactId: picked.id, confirmedJoined: picked.joined } : { name, phone: number, email }) };
    void ui.send(async () => {
      const result = await action(input);
      if (result.state === "saved") { window.location.replace(`${page(leaseId)}?added=${encodeURIComponent(result.contactId)}#lease-tenants`); return null; }
      if (result.state === "exists") return copy.exists(result.name);
      // They joined after the list was read: say it before a second press adds them.
      if (result.state === "joins") { setPicked(person => person && { ...person, joined: true }); return ""; }
      if (result.state === "failed") return result.error ? errorText(t, result.error) : generic.saveFailed;
      return coTenantBlockText(result.state, admin);
    });
  }
  const way = (value: typeof mode, label: string) => <label className="v3-cotenant-way">
    <input type="radio" name={`${id}-way`} checked={mode === value} disabled={ui.busy} onChange={() => setMode(value)} /> <span>{label}</span></label>;

  return <>
    <button type="button" className="v3-lease-text v3-cotenant-button" ref={ui.trigger} aria-haspopup="dialog" onClick={() => void open()} data-testid="cotenant-add">{copy.add}</button>
    <dialog ref={ui.dialog} className="v3-esign-dialog" aria-labelledby={`${id}-title`} onCancel={event => { event.preventDefault(); ui.close(); }}>
      <form onSubmit={submit} onChange={() => ui.setRefusal("")} aria-busy={ui.busy} noValidate>
        <h2 id={`${id}-title`}>{copy.title}</h2>
        <p>{copy.note}</p>
        {paper && <p data-testid="cotenant-paper">{copy.paper}</p>}
        <div role="radiogroup" aria-labelledby={`${id}-title`}>{way("new", t("i_new_tenant"))}{way("existing", t("i_existing_tenant"))}</div>
        {mode === "existing" ? <>
          <label className="v3-esign-field">{t("i_tenant_pick")}
            <input value={query} placeholder={t("i_tenant_search")} autoComplete="off" disabled={ui.busy} data-testid="cotenant-search"
              onChange={event => { setQuery(event.target.value); setPicked(null); }} /></label>
          <div className="v3-cotenant-list" role="group" aria-label={t("i_tenant_pick")}>
            {matches.map(person => <button type="button" key={person.id} aria-pressed={person.id === picked?.id} disabled={ui.busy} data-testid="cotenant-option"
              onClick={() => { setPicked(person); ui.setRefusal(""); }}>{[person.name, person.phone, person.email].filter(Boolean).join(" · ")}</button>)}
          </div>
          {tenants && !matches.length && <p>{t("i_tenant_none")}</p>}
          {picked?.joined && <p role="status" data-testid="cotenant-joins">{copy.joins(picked.name)}</p>}
        </> : <>
          <label className="v3-esign-field">{t("s_0c5acea")}
            <input value={name} autoComplete="off" disabled={ui.busy} onChange={event => setName(event.target.value)} data-testid="cotenant-name" /></label>
          <div className="v3-esign-field"><span>{t("s_522cf12")}</span>
            <PhoneField testId="cotenant-phone" callingCode={code} onCallingCode={setCode} value={phone} onChange={setPhone} /></div>
          <label className="v3-esign-field">{t("i_email_label")}
            <input type="email" value={email} autoComplete="off" disabled={ui.busy} onChange={event => setEmail(event.target.value)} data-testid="cotenant-email" /></label>
        </>}
        {ui.refusal && <p className="v3-esign-alert" role="alert" ref={ui.alert} tabIndex={-1}>{ui.refusal}</p>}
        <div className="v3-esign-actions">
          <button type="button" className="btn txt" disabled={ui.busy} onClick={ui.close}>{copy.cancel}</button>
          <button type="submit" className="btn pri" disabled={ui.busy} data-testid="cotenant-save">{copy.save}</button>
        </div>
      </form>
    </dialog>
  </>;
}

/** MGT-204-AC10: 「移除」 on a co-tenant's row. */
export function RemoveCoTenantDialog({ leaseId, contactId, name, invited, idempotencyKey, action }: {
  leaseId: string; contactId: string; name: string; invited: boolean; idempotencyKey: string; action: typeof actionRemoveCoTenant;
}) {
  const id = useId(), request = useRef(idempotencyKey), ui = useDialog(() => {});
  function submit(event: React.FormEvent) {
    event.preventDefault();
    void ui.send(async () => {
      const result = await action({ leaseId, contactId, idempotencyKey: request.current });
      if (result.state === "saved") { window.history.replaceState(null, "", `${page(leaseId)}#lease-tenants`); window.location.reload(); return null; }
      return result.state === "joined" ? copy.joined(result.name) : result.state === "stale" ? generic.stale
        : result.error ? errorText(t, result.error) : generic.saveFailed;
    });
  }
  return <>
    <button type="button" className="v3-lease-text v3-cotenant-button" ref={ui.trigger} aria-haspopup="dialog" aria-label={`${copy.remove} ${name}`}
      onClick={() => ui.dialog.current?.showModal()} data-testid="cotenant-remove">{copy.remove}</button>
    <dialog ref={ui.dialog} className="v3-esign-dialog" aria-labelledby={`${id}-title`} onCancel={event => { event.preventDefault(); ui.close(); }}>
      <form onSubmit={submit} aria-busy={ui.busy}>
        <h2 id={`${id}-title`}>{copy.removeTitle(name)}</h2>
        <p>{invited && copy.removeInvite}{copy.removeKept(name)}</p>
        {ui.refusal && <p className="v3-esign-alert" role="alert" ref={ui.alert} tabIndex={-1}>{ui.refusal}</p>}
        <div className="v3-esign-actions">
          <button type="button" className="btn txt" disabled={ui.busy} onClick={ui.close}>{copy.cancel}</button>
          <button type="submit" className="btn pri" disabled={ui.busy} data-testid="cotenant-remove-save">{copy.remove}</button>
        </div>
      </form>
    </dialog>
  </>;
}
