"use client";

import { ManagerStatusTag } from "../status-tag";
import React, { useId, useRef, type ReactNode } from "react";
import { esignCopy, esignText } from "../../../../i18n/lanes/brand-v3-esign";
import { makeT, type Locale } from "../../../../i18n";
import type { CalendarMode } from "../../../../server/types";
import type { OrgRole } from "../../../../server/types";
import { signingDeviceLabel, signingLead, signingTime, staffSigningRole, type OnlineSigning, type SendForm, type SigningLog } from "./esign-model";

export function SigningAlert({ message }: { message?: string }) {
  return message ? <p role="alert" className="v3-esign-alert">{message}</p> : null;
}
function useSigningFields({ data, pair, companySigner, date, foreign, busy = false, reusePdf = false,
  onPair, onCompany, onDate, onForeign, locale = "zh-TW", wizard = false, fileSelected = false, fileName, onFile, fileWords,
}: { data: SendForm; leaseId: string; pair: string; companySigner: string; date: string; foreign: readonly string[];
  busy?: boolean; error?: string; reusePdf?: boolean; paperEntry?: ReactNode; locale?: Locale;
  onPair?: (pair: string) => void; onCompany?: (id: string) => void; onDate?: (date: string) => void;
  onForeign?: (id: string, checked: boolean) => void; onSubmit?: (event: React.FormEvent<HTMLFormElement>) => void; wizard?: boolean; fileSelected?: boolean; fileName?: string; /** Brand 4.0: a drawn field instead of the browser's own, whose words follow the browser. */ fileWords?: { label: string; pick: string }; showDetails?: boolean; onFile?: (file: File | null) => void }) {
  const c = esignCopy(locale);
  const id = useId(), self = data.organization.firm_kind === "self";
  const pdfInput = useRef<HTMLInputElement>(null);
  const current = data.companySigners.find(s => s.id === companySigner);
  const people = [...(pair === "company_tenant" ? [{ contactId: companySigner, name: current?.name ?? "", joined: true, label: self ? c.lessor : esignText(c.represents, { company: data.organization.name }) }]
    : pair === "owner_tenant" ? data.owners.map(p => ({ ...p, label: c.owner })) : []), ...data.tenants.map(p => ({ ...p, label: c.tenant }))];
  const parties = <>
    <fieldset disabled={busy}><legend>{c.pair}</legend>
      {self ? <><input type="hidden" name="pair" value="company_tenant" /><p>{c.selfPair}</p><p className="v3-esign-note">{c.selfHelp}</p></> : <>
        <label className="v3-esign-choice"><input type="radio" name="pair" value="company_tenant" checked={pair === "company_tenant"} onChange={() => onPair?.("company_tenant")} required />
          <span>{c.companyPair}<small>{esignText(c.companyHelp, { company: data.organization.name })}</small></span></label>
        <label className="v3-esign-choice"><input type="radio" name="pair" value="owner_tenant" checked={pair === "owner_tenant"} onChange={() => onPair?.("owner_tenant")} required />
          <span>{c.ownerPair}<small>{esignText(c.ownerHelp, { name: data.owners.map(p => p.name).join("、") })}</small></span></label>
      </>}
    </fieldset>
    <fieldset disabled={busy}><legend>{c.signer}</legend>
      {people.map(p => <div key={`${p.label}:${p.contactId}`} className="v3-esign-person">
        <div><strong>{p.name}</strong><span className="v3-esign-note">{p.label}</span></div>
        <ManagerStatusTag status={p.joined ? "已加入" : "未加入"}>{p.joined ? c.joined : c.notJoined}</ManagerStatusTag>
        <label className="v3-esign-foreign"><input type="checkbox" name="foreign" value={p.contactId} checked={foreign.includes(p.contactId)} onChange={e => onForeign?.(p.contactId, e.target.checked)} />{c.foreign}</label>
        {!p.joined ? <p className="v3-esign-note">{esignText(c.inviteHelp, { name: p.name })}</p> : null}
      </div>)}
      {pair === "company_tenant" ? self ? <input type="hidden" name="companySignerId" value={companySigner} /> : <details>
        <summary className="btn txt">{c.changeSigner}</summary>
        <label>{c.signer}<select name="companySignerId" value={companySigner} onChange={e => onCompany?.(e.target.value)}>
          <option value="" disabled>—</option>{data.companySigners.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
        </select></label>
      </details> : null}
    </fieldset>
  </>;
  const pdfInputField = <input ref={pdfInput} type="file" name={!wizard || fileSelected ? "pdf" : undefined} accept="application/pdf,.pdf" required={!wizard && !reusePdf} disabled={busy} hidden={wizard && Boolean(fileName) ? true : undefined} onChange={wizard ? e => onFile?.(e.currentTarget.files?.[0] ?? null) : undefined} />;
  const pdfField = fileWords ? <div className="b4-f"><span aria-hidden="true">{fileWords.label}</span><label className="b4-imp-file" hidden={Boolean(fileName) || undefined}><span className="b4-lk"><span className="sr-only">{fileWords.label} </span>{fileWords.pick}</span>{pdfInputField}</label></div>
    : <label className="v3-esign-field">{c.file}{pdfInputField}</label>;
  const changeFile = <button className="btn txt" type="button" disabled={busy} onClick={() => pdfInput.current?.click()}>{c.changeFile}</button>;
  const file = wizard && fileName ? <div className="v3-esign-wizard-file">
    {pdfField}<div><strong>{fileName}</strong>{changeFile}</div>
  </div> : <>{pdfField}{!wizard || fileSelected ? changeFile : null}</>;
  const deadline = <>
    <label className="v3-esign-field">{c.deadline}<input type="date" name="signBy" value={date} min={data.organization.today} max={data.organization.maximum}
      aria-describedby={`${id}-deadline`} required disabled={busy} onChange={e => onDate?.(e.target.value)} /></label>
    <p id={`${id}-deadline`} className="v3-esign-note">{c.deadlineHelp}</p>
    <p className="v3-esign-note">{c.simultaneous}</p>
  </>;
  return { parties, file, deadline };
}

export function SigningSendForm({ data, leaseId, pair, companySigner, date, foreign, busy = false, error, errorLink, reusePdf = false,
  onPair, onCompany, onDate, onForeign, onSubmit, paperEntry, locale = "zh-TW",
}: { data: SendForm; leaseId: string; pair: string; companySigner: string; date: string; foreign: readonly string[];
  busy?: boolean; error?: string; errorLink?: { href: string; label: string }; reusePdf?: boolean; paperEntry?: ReactNode; locale?: Locale;
  onPair?: (pair: string) => void; onCompany?: (id: string) => void; onDate?: (date: string) => void;
  onForeign?: (id: string, checked: boolean) => void; onSubmit?: (event: React.FormEvent<HTMLFormElement>) => void }) {
  const c = esignCopy(locale);
  const fields = useSigningFields({ data, leaseId, pair, companySigner, date, foreign, busy, reusePdf, onPair, onCompany, onDate, onForeign, locale });
  return <form onSubmit={onSubmit} className="v3-esign-send" aria-busy={busy}>
    <input type="hidden" name="leaseId" value={leaseId} />
    <h3>{c.checkTitle}</h3>
    {fields.parties}
    {fields.file}
    {fields.deadline}
    <button className="btn pri" type="submit" disabled={busy || !pair || !data.tenants.length}>{c.send}</button>
    <SigningAlert message={error} />
    {error && errorLink ? <a className="btn txt" href={errorLink.href}>{errorLink.label}</a> : null}
    {!pair ? <p className="v3-esign-note">{c.choosePair}</p> : null}
    {paperEntry}
  </form>;
}

/** MGT-172: PDF first; no nested form or independent send button. */
export function WizardSigningFields(props: Parameters<typeof useSigningFields>[0]) {
  const fields = useSigningFields({...props, wizard: true});
  return <section className="v3-esign-send v3-esign-wizard" data-testid="wizard-signing">
    <h2>{esignCopy(props.locale).title}</h2>
    {fields.file}
    {props.fileSelected && props.showDetails !== false ? <>{fields.parties}{fields.deadline}</> : null}
  </section>;
}

export function SigningStatus({ view, role, timezone, ownerSelf, onVoid, onLog, onResend, onDocument, signerHref, invitations, signerInvitations,
  paperReady = false, locale = "zh-TW", calendar = "gregorian", headline,
}: { /** Brand 4.0: set there; true when the page heading already says the sentence. 「重新送出」 is then the panel's own button. */ headline?: boolean; view: OnlineSigning; role: OrgRole | null; timezone: string; ownerSelf: boolean; onVoid?: (paper: boolean) => void;
  locale?: Locale; calendar?: CalendarMode; onLog?: () => void; onResend?: () => void; onDocument?: (id: string) => void; signerHref?: string; invitations?: ReactNode; signerInvitations?: Record<string, ReactNode>; paperReady?: boolean }) {
  if (!staffSigningRole(role)) return null;
  const c = esignCopy(locale);
  const lead = view.waitingForId ? makeT(locale)("idv_sign_wait") : signingLead(view, timezone, ownerSelf, calendar, locale);
  const open = view.state === "open", halted = view.state === "halted", completed = view.state === "completed";
  const pdf = `/api/esign/${view.caseId}/${view.versionId}`;
  return <>
    <div className="v3-esign-lead">{lead && !(headline && !view.waitingForId) ? <h3>{lead}</h3> : null}
      {open && !view.waitingForId && view.selfSign && signerHref ? <a className="btn pri" href={signerHref}>{c.goSign}</a> : null}
      {view.state === "expired" && headline === undefined ? <button className="btn pri" onClick={onResend}>{c.resend}</button> : null}
      {halted && role === "admin" && view.canVoid && paperReady ? <button className="btn pri" onClick={() => onVoid?.(true)}>{c.voidPaper}</button> : null}
    </div>
    <dl className="v3-esign-method"><dt>{c.method}</dt><dd>{c.online}{ownerSelf ? c.selfAndTenant : view.pair === "company_tenant" ? c.companyAndTenant : c.ownerAndTenant}</dd></dl>
    <ul className="v3-esign-people">{view.signers.map((s, i) => <li className="v3-esign-person" key={`${s.role}:${s.userId ?? s.contactId}:${i}`}>
      <div><strong>{s.name}</strong><span className="v3-esign-note">{s.role === "company" ? ownerSelf ? c.lessor : esignText(c.represents, { company: s.represents ?? "" }) : s.role === "owner" ? c.owner : c.tenant}</span></div>
      <ManagerStatusTag status={halted && s.haltedBy ? view.halted === "objection" ? "不同意電子簽署" : "身分驗證未通過" : s.status === "signed" ? "已簽署" : view.state === "expired" ? "已過期" : s.status === "pending_join" ? "待加入並簽署" : s.documentCheckPending ? "待核對證件" : "待簽署"}>{halted && s.haltedBy ? view.halted === "objection" ? c.objected : c.identityFailed
        : s.status === "signed" ? `${c.signed}${s.signedAt ? " " + signingTime(s.signedAt, timezone, calendar, locale) : ""}` : view.state === "expired" ? c.expired
        : s.status === "pending_join" ? c.pendingJoin : s.documentCheckPending ? c.pendingDocument : c.pendingSign}</ManagerStatusTag>
      {open && view.v3 && s.documentCheckPending && s.userId ? <button className="btn txt" onClick={() => onDocument?.(s.userId!)}>{c.checkDocument}</button> : null}
      {open && s.contactId ? signerInvitations?.[`${s.role}:${s.contactId}`] : null}
    </li>)}</ul>
    {open ? invitations : null}
    <div className="v3-esign-actions"><button className="btn txt" onClick={onLog}>{c.log}</button>
      {open || completed ? <a className="btn txt" href={pdf + (completed ? "?final=1" : "")} target="_blank" rel="noreferrer">{completed ? c.downloadSigned : c.download}</a> : null}
      {role === "admin" && view.canVoid && (open || (halted && !paperReady)) ? <button className="btn txt" onClick={() => onVoid?.(false)}>{c.voidEntry}</button> : null}
    </div>
    {halted ? <p className="v3-esign-note">{c.halted}</p> : null}
  </>;
}

export function SigningVoidForm({ reason, busy, error, onReason, onSubmit, onClose, locale = "zh-TW" }: { reason: string; busy: boolean; error?: string; locale?: Locale;
  onReason?: (s: string) => void; onSubmit?: (e: React.FormEvent<HTMLFormElement>) => void; onClose?: () => void }) {
  const c = esignCopy(locale);
  return <form onSubmit={onSubmit} aria-busy={busy}><h2>{c.voidTitle}</h2>
    <p>{c.voidBody}</p>
    <label className="v3-esign-field">{c.reason}<textarea name="reason" required maxLength={2000} value={reason} disabled={busy} onChange={e => onReason?.(e.target.value)} /></label>
    <SigningAlert message={error} /><div className="v3-esign-actions"><button className="btn txt" type="button" disabled={busy} onClick={onClose}>{c.cancel}</button>
      <button className="btn pri" type="submit" disabled={busy || !reason.trim() || reason.length > 2000}>{c.void}</button></div></form>;
}
export function SigningDocumentForm({ name, documentType, busy, error, onType, onSubmit, onClose, locale = "zh-TW" }: {
  name: string; documentType: string; busy: boolean; error?: string; locale?: Locale; onType?: (s: string) => void;
  onSubmit?: (e: React.FormEvent<HTMLFormElement>) => void; onClose?: () => void }) {
  const c = esignCopy(locale);
  return <form onSubmit={onSubmit} aria-busy={busy}><h2>{esignText(c.documentTitle, { name })}</h2>
    <fieldset disabled={busy}><legend>{c.foreignPerson}</legend>{[["passport", c.passport], ["residence_permit", c.residencePermit]].map(([value, label]) =>
      <label className="v3-esign-choice" key={value}><input type="radio" name="documentType" value={value} checked={documentType === value} required onChange={() => onType?.(value)} />{label}</label>)}</fieldset>
    <p>{c.documentHelp}</p><SigningAlert message={error} />
    <div className="v3-esign-actions"><button className="btn txt" type="button" disabled={busy} onClick={onClose}>{c.cancel}</button>
      <button className="btn pri" type="submit" disabled={busy || !documentType}>{c.documentConfirm}</button></div></form>;
}
export function SigningLogContent({ log, view, timezone, onClose, locale = "zh-TW", calendar = "gregorian" }: { log: SigningLog; view: OnlineSigning; timezone: string; onClose?: () => void; locale?: Locale; calendar?: CalendarMode }) {
  const c = esignCopy(locale);
  return <><h2>{c.log}</h2>{log.map(row => {
    const device = signingDeviceLabel(row.device);
    return <section key={`${row.role}:${row.userId}`}><h3>{view.signers.find(s => s.userId === row.userId && s.role === row.role)?.name}</h3>
    <dl className="v3-esign-log"><dt>{c.openedAt}</dt><dd>{signingTime(row.openedAt, timezone, calendar, locale)}</dd><dt>{c.identity}</dt><dd>{row.identity === "line" ? c.line : row.identity === "email" ? c.email : c.identityIncomplete}</dd>
      <dt>{c.signedAt}</dt><dd>{signingTime(row.signedAt, timezone, calendar, locale)}</dd><dt>{c.ip}</dt><dd>{row.ip ?? "—"}</dd>{device ? <><dt>{c.device}</dt><dd>{device}</dd></> : null}</dl>
  </section>; })}<button className="btn" type="button" onClick={onClose}>{c.close}</button></>;
}
