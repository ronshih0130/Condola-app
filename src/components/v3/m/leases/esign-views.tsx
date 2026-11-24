"use client";

import React, { useId, useRef, type ReactNode } from "react";
import type { OrgRole } from "../../../../server/types";
import { deadlineHelp, signingLead, signingTime, staffSigningRole, type OnlineSigning, type SendForm, type SigningLog } from "./esign-model";

export function SigningAlert({ message }: { message?: string }) {
  return message ? <p role="alert" className="v3-esign-alert">{message}</p> : null;
}
const foreignLabel = "外籍人士（以護照或居留證核對）";
export function SigningSendForm({ data, leaseId, pair, companySigner, date, foreign, busy = false, error, reusePdf = false,
  onPair, onCompany, onDate, onForeign, onSubmit, paperEntry,
}: { data: SendForm; leaseId: string; pair: string; companySigner: string; date: string; foreign: readonly string[];
  busy?: boolean; error?: string; reusePdf?: boolean; paperEntry?: ReactNode;
  onPair?: (pair: string) => void; onCompany?: (id: string) => void; onDate?: (date: string) => void;
  onForeign?: (id: string, checked: boolean) => void; onSubmit?: (event: React.FormEvent<HTMLFormElement>) => void }) {
  const id = useId(), self = data.organization.firm_kind === "self";
  const pdfInput = useRef<HTMLInputElement>(null);
  const current = data.companySigners.find(s => s.id === companySigner);
  const people = [...(pair === "company_tenant" ? [{ contactId: companySigner, name: current?.name ?? "", joined: true, label: self ? "出租人" : `代表${data.organization.name}` }]
    : pair === "owner_tenant" ? data.owners.map(p => ({ ...p, label: "屋主" })) : []), ...data.tenants.map(p => ({ ...p, label: "租客" }))];
  return <form onSubmit={onSubmit} className="v3-esign-send" aria-busy={busy}>
    <input type="hidden" name="leaseId" value={leaseId} />
    <h3>送出前請先確認租客資料</h3>
    <fieldset disabled={busy}><legend>簽約方式</legend>
      {self ? <><input type="hidden" name="pair" value="company_tenant" /><p>出租人與租客簽署</p><p className="v3-esign-note">由你以出租人身分簽署。</p></> : <>
        <label className="v3-esign-choice"><input type="radio" name="pair" value="company_tenant" checked={pair === "company_tenant"} onChange={() => onPair?.("company_tenant")} required />
          <span>管理公司與租客簽署<small>由{data.organization.name}指定人員代表公司簽署。</small></span></label>
        <label className="v3-esign-choice"><input type="radio" name="pair" value="owner_tenant" checked={pair === "owner_tenant"} onChange={() => onPair?.("owner_tenant")} required />
          <span>屋主與租客簽署<small>由屋主{data.owners.map(p => p.name).join("、")}本人簽署。</small></span></label>
      </>}
    </fieldset>
    <fieldset disabled={busy}><legend>簽署人</legend>
      {people.map(p => <div key={`${p.label}:${p.contactId}`} className="v3-esign-person">
        <div><strong>{p.name}</strong><span className="v3-esign-note">{p.label}</span></div>
        <span className="v3-esign-badge">{p.joined ? "已加入" : "尚未加入"}</span>
        <label className="v3-esign-foreign"><input type="checkbox" name="foreign" value={p.contactId} checked={foreign.includes(p.contactId)} onChange={e => onForeign?.(p.contactId, e.target.checked)} />{foreignLabel}</label>
        {!p.joined ? <p className="v3-esign-note">{p.name}尚未加入租多啦。送出後，邀請連結將一併用於簽署；加入後即可簽署。</p> : null}
      </div>)}
      {pair === "company_tenant" ? self ? <input type="hidden" name="companySignerId" value={companySigner} /> : <details>
        <summary className="btn txt">更換簽署人</summary>
        <label>簽署人<select name="companySignerId" value={companySigner} onChange={e => onCompany?.(e.target.value)}>
          <option value="" disabled>—</option>{data.companySigners.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
        </select></label>
      </details> : null}
    </fieldset>
    <label className="v3-esign-field">租約檔案<input ref={pdfInput} type="file" name="pdf" accept="application/pdf,.pdf" required={!reusePdf} disabled={busy} /></label>
    <button className="btn txt" type="button" disabled={busy} onClick={() => pdfInput.current?.click()}>更換檔案</button>
    <label className="v3-esign-field">簽署期限<input type="date" name="signBy" value={date} min={data.organization.today} max={data.organization.maximum}
      aria-describedby={`${id}-deadline`} required disabled={busy} onChange={e => onDate?.(e.target.value)} /></label>
    <p id={`${id}-deadline`} className="v3-esign-note">{deadlineHelp}</p>
    <p className="v3-esign-note">所有簽署人同時簽署，不分先後。</p>
    <button className="btn pri" type="submit" disabled={busy || !pair}>送出簽署</button>
    <SigningAlert message={error} />
    {!pair ? <p className="v3-esign-note">請先選擇簽約方式</p> : null}
    {paperEntry}
  </form>;
}

export function SigningStatus({ view, role, timezone, ownerSelf, onVoid, onLog, onResend, onDocument, signerHref, invitations,
  paperReady = false,
}: { view: OnlineSigning; role: OrgRole | null; timezone: string; ownerSelf: boolean; onVoid?: (paper: boolean) => void;
  onLog?: () => void; onResend?: () => void; onDocument?: (id: string) => void; signerHref?: string; invitations?: ReactNode; paperReady?: boolean }) {
  if (!staffSigningRole(role)) return null;
  const open = view.state === "open", halted = view.state === "halted", completed = view.state === "completed";
  const pdf = `/api/esign/${view.caseId}/${view.versionId}`;
  return <>
    <div className="v3-esign-lead"><h3>{signingLead(view, timezone, ownerSelf)}</h3>
      {open && view.selfSign ? signerHref ? <a className="btn pri" href={signerHref}>前往簽署</a>
        : <><button className="btn pri" disabled aria-describedby="esign-entry-gap">前往簽署</button><span id="esign-entry-gap" className="v3-esign-note">needs copy</span></> : null}
      {view.state === "expired" ? <button className="btn pri" onClick={onResend}>重新送出</button> : null}
      {halted && role === "admin" && view.canVoid && paperReady ? <button className="btn pri" onClick={() => onVoid?.(true)}>作廢並改用紙本</button> : null}
    </div>
    <dl className="v3-esign-method"><dt>方式</dt><dd>線上簽署・{ownerSelf ? "出租人與租客" : view.pair === "company_tenant" ? "管理公司與租客" : "屋主與租客"}</dd></dl>
    <ul className="v3-esign-people">{view.signers.map((s, i) => <li className="v3-esign-person" key={`${s.role}:${s.userId ?? s.contactId}:${i}`}>
      <div><strong>{s.name}</strong><span className="v3-esign-note">{s.role === "company" ? ownerSelf ? "出租人" : `代表${s.represents}` : s.role === "owner" ? "屋主" : "租客"}</span></div>
      <span className="v3-esign-badge">{halted && s.haltedBy ? view.halted === "objection" ? "不同意電子簽署" : "身分驗證未通過"
        : s.status === "signed" ? `已簽署${s.signedAt ? " " + signingTime(s.signedAt, timezone) : ""}` : view.state === "expired" ? "已過期"
        : s.status === "pending_join" ? "待加入並簽署" : s.documentCheckPending ? "待核對證件" : "待簽署"}</span>
      {open && view.v3 && s.documentCheckPending && s.userId ? <button className="btn txt" onClick={() => onDocument?.(s.userId!)}>核對證件</button> : null}
    </li>)}</ul>
    {open ? invitations : null}
    <div className="v3-esign-actions"><button className="btn txt" onClick={onLog}>簽署紀錄</button>
      {open || completed ? <a className="btn txt" href={pdf + (completed ? "?final=1" : "")} target="_blank" rel="noreferrer">{completed ? "下載已簽署的租約" : "下載租約"}</a> : null}
      {role === "admin" && view.canVoid && (open || (halted && !paperReady)) ? <button className="btn txt" onClick={() => onVoid?.(false)}>作廢此份簽署</button> : null}
    </div>
    {halted ? <p className="v3-esign-note">此份簽署已暫停，須先作廢，才能改用紙本或重新送出。</p> : null}
  </>;
}

export function SigningVoidForm({ reason, busy, error, onReason, onSubmit, onClose }: { reason: string; busy: boolean; error?: string;
  onReason?: (s: string) => void; onSubmit?: (e: React.FormEvent<HTMLFormElement>) => void; onClose?: () => void }) {
  return <form onSubmit={onSubmit} aria-busy={busy}><h2>確定作廢此份簽署？</h2>
    <p>作廢後，此份簽署即失效，已完成的簽名亦不生效。如需重新簽署，請重新送出。</p>
    <label className="v3-esign-field">原因<textarea name="reason" required maxLength={2000} value={reason} disabled={busy} onChange={e => onReason?.(e.target.value)} /></label>
    <SigningAlert message={error} /><div className="v3-esign-actions"><button className="btn txt" type="button" disabled={busy} onClick={onClose}>取消</button>
      <button className="btn pri" type="submit" disabled={busy || !reason.trim() || reason.length > 2000}>作廢</button></div></form>;
}
export function SigningDocumentForm({ name, documentType, busy, error, onType, onSubmit, onClose }: {
  name: string; documentType: string; busy: boolean; error?: string; onType?: (s: string) => void;
  onSubmit?: (e: React.FormEvent<HTMLFormElement>) => void; onClose?: () => void }) {
  return <form onSubmit={onSubmit} aria-busy={busy}><h2>核對{name}的證件</h2>
    <fieldset disabled={busy}><legend>外籍人士</legend>{[["passport", "護照"], ["residence_permit", "居留證"]].map(([value, label]) =>
      <label className="v3-esign-choice" key={value}><input type="radio" name="documentType" value={value} checked={documentType === value} required onChange={() => onType?.(value)} />{label}</label>)}</fieldset>
    <p>請核對證件正本與簽署人相符後再確認。</p><SigningAlert message={error} />
    <div className="v3-esign-actions"><button className="btn txt" type="button" disabled={busy} onClick={onClose}>取消</button>
      <button className="btn pri" type="submit" disabled={busy || !documentType}>確認已核對</button></div></form>;
}
export function SigningLogContent({ log, view, timezone, onClose }: { log: SigningLog; view: OnlineSigning; timezone: string; onClose?: () => void }) {
  return <><h2>簽署紀錄</h2>{log.map(row => <section key={`${row.role}:${row.userId}`}><h3>{view.signers.find(s => s.userId === row.userId && s.role === row.role)?.name}</h3>
    <dl className="v3-esign-log"><dt>開啟時間</dt><dd>{signingTime(row.openedAt, timezone)}</dd><dt>身分驗證</dt><dd>{row.identity === "line" ? "LINE 登入" : row.identity === "email" ? "Email 驗證碼" : row.identity ? "needs copy" : "—"}</dd>
      <dt>簽署時間</dt><dd>{signingTime(row.signedAt, timezone)}</dd><dt>IP</dt><dd>{row.ip ?? "—"}</dd><dt>裝置</dt><dd>{row.device?.startsWith("session:") ? "needs copy" : row.device ?? "—"}</dd></dl>
  </section>)}<button className="btn" type="button" onClick={onClose}>關閉</button></>;
}
