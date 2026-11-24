import React from "react";
import type { PaperContractView, PaperFileSummary, PaperVoidHistory } from "../../../server/paper-contract-v3";
import { paperCopy as c } from "./copy";

export function PaperStyles() {
  // eslint-disable-next-line @next/next/no-css-tags
  return <link rel="stylesheet" href="/brand/v3/paper-contract.css" />;
}
export function PaperFiles({ leaseId, files }: { leaseId: string; files: Pick<PaperFileSummary, "id" | "name">[] }) {
  return <div className="v3-paper-files">{files.map(file => <div className="v3-paper-file" key={file.id}>
    <b>{file.name}</b><a className="btn txt" download href={`/api/paper-contract/${encodeURIComponent(leaseId)}/${encodeURIComponent(file.id)}`}>{c.download}</a>
  </div>)}</div>;
}
export const Fact = ({ label, children }: { label: string; children: React.ReactNode }) =>
  <div className="v3-paper-kv"><span>{label}</span><b>{children}</b></div>;

/** The reader supplies only the live record. Never accept history as part of a party view. */
export function PaperRecorded({ leaseId, view, staff = false }: { leaseId: string; view: PaperContractView; staff?: boolean }) {
  const live = view.contract;
  if (!live && !view.legacy.length) return null;
  return <>
    <Fact label={c.method}>{c.signed}</Fact>
    <Fact label={c.date}>{live?.signedOn ?? c.missing}</Fact>
    {live ? <>
      {staff && <Fact label={c.upload}>{[live.uploadedBy.name, live.uploadedAt].filter(Boolean).join("・")}</Fact>}
      <PaperFiles leaseId={leaseId} files={live.files} />
    </> : view.legacy.map(file => <div key={file.id}>
      {staff && <Fact label={c.upload}>{file.uploadedAt}{c.old}</Fact>}
      <PaperFiles leaseId={leaseId} files={[file]} />
    </div>)}
  </>;
}
export function PaperHistory({ leaseId, items }: { leaseId: string; items: PaperVoidHistory["items"] }) {
  return <>{items.map(item => <section className="v3-paper-record" key={item.contractId}>
    <Fact label={c.voidedAt}>{item.voidedAt}</Fact>
    <Fact label={c.voidedBy}>{item.voidedBy.name}</Fact>
    <Fact label={c.reason}>{item.reason}</Fact>
    <Fact label={c.date}>{item.signedOn}</Fact>
    <PaperFiles leaseId={leaseId} files={item.files} />
  </section>)}</>;
}
export function PaperCardView({ leaseId, view, role, canUpload, canVoid, halted, onUpload, onVoid, onHistory, children }: {
  leaseId: string; view: PaperContractView; role: string; canUpload: boolean; canVoid: boolean; halted?: boolean;
  onUpload?: () => void; onVoid?: () => void; onHistory?: () => void; children?: React.ReactNode;
}) {
  if (role !== "admin" && role !== "manager") return null;
  const recorded = !!view.contract || view.legacy.length > 0;
  return <section className="v3-paper" id="paper-contract" data-testid="paper-contract-card">
    {recorded && <div className="v3-paper-lead"><h2>{c.done}</h2></div>}
    <section className="v3-paper-card card"><h2>{c.title}</h2>
      <PaperRecorded leaseId={leaseId} view={view} staff />
      {view.contract && (role === "manager" ? <p>{c.manager}</p> : canVoid ? <button className="btn txt" onClick={onVoid}>{c.voidEntry}</button> : null)}
      {!recorded && <>
        {halted && <p>{c.halted}</p>}
        {canUpload && <button className="btn txt" onClick={onUpload}>{halted && role === "admin" ? c.haltVoid : c.entry}</button>}
      </>}
    </section>
    {!!view.voidedCount && <section className="v3-paper-card card"><h2>{c.history}</h2><p>{`已作廢紙本租約 ${view.voidedCount} 份`}</p>
      <button className="btn txt" onClick={onHistory}>{c.historyEntry}</button></section>}
    {children}
  </section>;
}
export function PaperBlocked({ admin, canVoid, onVoid }: { admin: boolean; canVoid: boolean; onVoid?: () => void }) {
  return <><p>{c.blocked}</p>{admin ? canVoid && <button className="btn pri" onClick={onVoid}>{c.onlineVoid}</button> : <p>{c.onlineManager}</p>}</>;
}
export function VoidFields({ online = false, reason, busy, onReason, onCancel, onSubmit, valid, error }: {
  online?: boolean; reason: string; busy: boolean; onReason: (reason: string) => void; onCancel: () => void;
  onSubmit: () => void; valid: boolean; error: boolean;
}) {
  return <form onSubmit={e => { e.preventDefault(); if (!busy && valid) onSubmit(); }}>
    <h2>{online ? c.onlineVoidTitle : c.voidTitle}</h2><p>{online ? c.onlineVoidBody : c.voidBody}</p>
    <label className="v3-paper-field"><span>{c.reason}</span><textarea required value={reason} disabled={busy}
      onChange={e => onReason(e.target.value)} /><small>{c.reasonHint}</small></label>
    {error && <p role="alert">{c.failed}</p>}
    <div className="v3-paper-actions"><button type="button" className="btn txt" disabled={busy} onClick={onCancel}>{c.cancel}</button>
      <button type="submit" className="btn pri" disabled={busy || !valid}>{c.void}</button></div>
  </form>;
}
export function OwnerPaperView({ leaseId, view, tenant, period }: { leaseId: string; view: PaperContractView; tenant: string; period: string }) {
  return <section className="v3-paper" data-testid="owner-paper-contract"><PaperStyles /><h1>{c.ownerTitle}</h1>
    <section className="v3-paper-card card"><h2>{c.current}</h2><Fact label={c.tenant}>{tenant}</Fact><Fact label={c.period}>{period}</Fact>
      <PaperRecorded leaseId={leaseId} view={view} />
    </section></section>;
}
