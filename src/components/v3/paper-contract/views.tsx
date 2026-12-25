import React from "react";
import type { PaperContractView, PaperFailure, PaperFileSummary, PaperVoidHistory } from "../../../server/paper-contract-v3";
import { paperDay, paperTime, paperSignedDay, type PaperDateContext } from "./dates";
import { paperCopy as c, paperFileCopy } from "./copy";
import { isFinal, megabytes, totalBytes } from "./request";
import { PaperPhoto } from "./photo";
import { makeT, type Locale } from "../../../i18n";
import { esignCopy } from "../../../i18n/lanes/brand-v3-esign";

export function PaperStyles() {
  // eslint-disable-next-line @next/next/no-css-tags
  return <link rel="stylesheet" href="/brand/v3/paper-contract.css" />;
}
export function PaperFiles({ leaseId, files, attribution }: { leaseId: string; files: (Pick<PaperFileSummary, "id" | "name"> & { mime?: string })[]; attribution?: string }) {
  return <div className="v3-paper-files">{files.map(file => <div className="v3-paper-file" key={file.id}>
    <span><b>{file.name}</b><small>{attribution ?? (file.mime?.startsWith("image/") ? c.photoDetail.replace("{n}", "1") : c.pdf)}</small></span><a className="btn txt" download href={`/api/paper-contract/${encodeURIComponent(leaseId)}/${encodeURIComponent(file.id)}`}>{c.download}</a>
  </div>)}</div>;
}
export const Fact = ({ label, children }: { label: string; children: React.ReactNode }) =>
  <div className="v3-paper-kv"><span>{label}</span><b>{children}</b></div>;

/** The reader supplies only the live record. Never accept history as part of a party view. */
export function PaperRecorded({ leaseId, view, dates, staff = false }: { leaseId: string; view: PaperContractView; dates: PaperDateContext; staff?: boolean }) {
  const live = view.contract;
  if (!live && !view.legacy.length) return null;
  return <>
    <Fact label={staff ? c.method : c.signing}>{c.signed}</Fact>
    <Fact label={c.date}>{live ? paperSignedDay(live.signedOn, dates) : c.missing}</Fact>
    {live ? <>
      {staff && <Fact label={c.upload}>{[live.uploadedBy.name, paperTime(live.uploadedAt, dates)].filter(Boolean).join("・")}</Fact>}
      <PaperFiles leaseId={leaseId} files={live.files} />
    </> : view.legacy.map(file => <div key={file.id}>
      {staff && <Fact label={c.upload}>{paperDay(file.uploadedAt, dates)}{c.old}</Fact>}
      <PaperFiles leaseId={leaseId} files={[file]} />
    </div>)}
  </>;
}
export function PaperHistory({ leaseId, items, dates }: { leaseId: string; items: PaperVoidHistory["items"]; dates: PaperDateContext }) {
  return <>{items.map(item => <section className="v3-paper-record" key={item.contractId}>
    <Fact label={c.voidedAt}>{paperTime(item.voidedAt, dates)}</Fact>
    <Fact label={c.voidedBy}>{item.voidedBy.name ? `${item.voidedBy.name}（${c.admin}）` : c.admin}</Fact>
    <Fact label={c.reason}>{item.reason}</Fact>
    <Fact label={c.date}>{paperSignedDay(item.signedOn, dates)}</Fact>
    <PaperFiles leaseId={leaseId} files={item.files} attribution={[item.uploadedBy?.name, paperTime(item.recordedAt, dates)].filter(Boolean).join("・")} />
  </section>)}</>;
}
export function PaperCardView({ leaseId, view, dates, role, canUpload, canVoid, halted, onUpload, onVoid, onHistory, children, electronic, imported }: {
  leaseId: string; view: PaperContractView; dates: PaperDateContext; role: string; canUpload: boolean; canVoid: boolean; halted?: boolean; imported?: string | null;
  electronic?: React.ReactNode; onUpload?: () => void; onVoid?: () => void; onHistory?: () => void; children?: React.ReactNode;
}) {
  if (role !== "admin" && role !== "manager") return null;
  const recorded = !!view.contract || view.legacy.length > 0;
  const e = esignCopy(dates.locale);
  const blocked = !recorded && view.upload === "open" && !halted
    ? <><p>{c.blocked}</p>{role === "manager" && <p>{c.onlineManager}</p>}</> : null;
  return <section className="v3-paper" id="paper-contract" data-testid="paper-contract-card">
    {recorded && <div className="v3-paper-lead"><h2>{c.done}</h2></div>}
    {electronic ?? <section className="v3-paper-card card"><h2>{e.title}</h2>
      <PaperRecorded leaseId={leaseId} view={view} dates={dates} staff />
      {view.contract && (role === "manager" ? <p>{c.manager}</p> : canVoid ? <button className="btn txt" onClick={onVoid}>{c.voidEntry}</button> : null)}
      {!recorded && imported ? <ImportedFacts day={imported} dates={dates}>
        {canUpload && <button className="btn txt" onClick={onUpload}>{e.uploadPaper}</button>}
      </ImportedFacts> : !recorded && !blocked && <>
        {halted ? <p>{c.halted}</p> : view.upload === "signed" ? <p>{makeT(dates.locale)("s_ebfa1f3")}</p> : <p>{e.unsigned}</p>}
        {canUpload && !halted && <button type="button" className="btn pri" onClick={onUpload}>{e.uploadPaper}</button>}
        {canUpload && halted && role === "admin" && <button className="btn txt" onClick={onUpload}>{c.haltVoid}</button>}
      </>}
      {blocked}
    </section>}
    {electronic && blocked}
    {!!view.voidedCount && <section className="v3-paper-card card"><h2>{c.history}</h2><p>{`已作廢紙本租約 ${view.voidedCount} 份`}</p>
      <button className="btn txt" onClick={onHistory}>{c.historyEntry}</button></section>}
    {children}
  </section>;
}
/** R25-LEASE-IMPORTED (MGT-158-AC26): 方式 「既有租約（匯入）」, 匯入日 and the approved line. No 送出簽署, no reminder. */
function ImportedFacts({ day, dates, children }: { day: string; dates: PaperDateContext; children?: React.ReactNode }) {
  const e = esignCopy(dates.locale);
  return <div data-testid="paper-imported">
    <Fact label={c.method}>{e.imported}</Fact>
    <Fact label={e.importedOn}>{paperSignedDay(day, dates)}</Fact>
    <p>{e.importedNote}</p>
    {children}
  </div>;
}
export const PaperLimits = ({ locale }: { locale: Locale }) => <p>{paperFileCopy(locale).limits}</p>;
/**
 * MGT-158-AC13a: the chosen files as they will be stored, with one sentence under them. A refused file says so in its row.
 * Where trying again can't help, that row only offers 「移除」.
 */
export function PaperUploads<T extends { id: string; file: File; refused?: PaperFailure; held?: boolean }>({ items, over, locale, disabled, onRemove, onRetake }: {
  items: readonly T[]; over: boolean; locale: Locale; disabled: boolean; onRemove: (item: T) => void; onRetake: (item: T, file: File) => void;
}) {
  if (!items.length) return null;
  const words = paperFileCopy(locale);
  return <div className="v3-paper-uploads">
    {items.map(item => {
      const about = <span><b>{item.file.name}</b><small>{megabytes(item.file.size)} MB</small>{item.refused && <small role="alert">{isFinal(item.refused) ? words.refused : c.failed}</small>}</span>;
      const remove = <button type="button" className="btn txt" disabled={disabled} onClick={() => onRemove(item)}>{c.remove}</button>;
      // A held photo still has its original size, and there can be many, so no picture is opened for it.
      return item.file.type.startsWith("image/") && !item.held
        ? <PaperPhoto key={item.id} file={item.file} words={{ enlarge: words.enlargeFile.replace("{file}", item.file.name), retake: words.retake, close: c.close }} about={about} remove={remove} disabled={disabled} onRetake={isFinal(item.refused) ? undefined : file => onRetake(item, file)} />
        : <div className="v3-paper-row" key={item.id}><span className="v3-paper-thumb" aria-hidden="true">{item.file.type === "application/pdf" && c.pdf}</span>{about}<span className="v3-paper-row-actions">{remove}</span></div>;
    })}
    {over ? <p role="alert">{words.tooLarge.replace("{n}", megabytes(totalBytes(items.filter(item => !item.held).map(item => item.file))))}</p>
      : items.some(item => item.file.type.startsWith("image/") && !item.held) && <p>{words.enlarge}</p>}
  </div>;
}
export function PaperUploadError({ reason, locale }: { reason: PaperFailure | "save" | "read"; locale: Locale }) {
  const t = makeT(locale);
  const message = reason === "signed" ? t("s_ebfa1f3")
    : reason === "open" ? c.blocked : reason === "limit" ? paperFileCopy(locale).limits : c.failed;
  return <p role="alert">{message}</p>;
}
export function PaperBlocked({ admin, canVoid, onVoid, onCancel }: { admin: boolean; canVoid: boolean; onVoid?: () => void; onCancel: () => void }) {
  return <><p>{c.blocked}</p>{!admin && <p>{c.onlineManager}</p>}<div className="v3-paper-actions"><button className="btn txt" onClick={onCancel}>{c.cancel}</button>{admin && canVoid && <button className="btn pri" onClick={onVoid}>{c.onlineVoid}</button>}</div></>;
}
export function VoidFields({ online = false, subtitle, reason, busy, onReason, onCancel, onSubmit, valid, error }: {
  online?: boolean; subtitle?: string; reason: string; busy: boolean; onReason: (reason: string) => void; onCancel: () => void;
  onSubmit: () => void; valid: boolean; error: boolean;
}) {
  return <form onSubmit={e => { e.preventDefault(); if (!busy && valid) onSubmit(); }}>
    <h2>{online ? c.onlineVoidTitle : c.voidTitle}</h2>{subtitle && <p>{subtitle}</p>}<p>{online ? c.onlineVoidBody : c.voidBody}</p>
    <label className="v3-paper-field"><span>{c.reason}</span><textarea required value={reason} disabled={busy}
      onChange={e => onReason(e.target.value)} /><small>{c.reasonHint}</small></label>
    {error && <p role="alert">{c.failed}</p>}
    <div className="v3-paper-actions"><button type="button" className="btn txt" disabled={busy} onClick={onCancel}>{c.cancel}</button>
      <button type="submit" className="btn pri" disabled={busy || !valid}>{c.void}</button></div>
  </form>;
}
// R15-OWN-FILES has no approved empty-state or hidden-tenant phrase; needs-copy slots are tracked in hub 20-build/receipts/b001-s3-paper-ui/fix-r1-notes.md.
export function OwnerPaperView({ leaseId, view, tenant, period, dates }: { leaseId: string; view: PaperContractView; tenant: string; period: string; dates: PaperDateContext }) {
  return <section className="v3-paper" data-testid="owner-paper-contract"><PaperStyles /><h1>{c.ownerTitle}</h1>
    <section className="v3-paper-card card"><h2>{c.current}</h2>{tenant && <Fact label={c.tenant}>{tenant}</Fact>}<Fact label={c.period}>{period}</Fact>
      <PaperRecorded leaseId={leaseId} view={view} dates={dates} />
    </section></section>;
}

/** MGT-191-AC5: retry the lease read via GET, including before hydration. */
export function SigningReadError({ leaseId, locale, electronic = false }: { leaseId: string; locale: Locale; electronic?: boolean }) {
  const e = esignCopy(locale);
  return <section id={electronic ? "esign" : "paper-contract"} className={electronic ? "v3-esign" : "v3-paper v3-paper-card card"} aria-label={e.title}>
    {!electronic && <PaperStyles />}
    <h2>{e.title}</h2><p role="alert">{e.readFailure}</p>
    <form method="get" action={`/m/leases/${encodeURIComponent(leaseId)}`}>
      <button type="submit" className="btn txt" name="tab" value="sign">{e.retry}</button>
    </form>
  </section>;
}
