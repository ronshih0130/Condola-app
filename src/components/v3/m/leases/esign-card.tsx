"use client";

import React, { useEffect, useRef, useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { esignCopy, esignText } from "../../../../i18n/lanes/brand-v3-esign";
import { inviteCardCopy, inviteElsewhereLine } from "../../../../i18n/lanes/brand-v3-invite-card";
import type { Locale } from "../../../../i18n";
import type { CalendarMode, OrgRole } from "../../../../server/types";
import { importedSigningDay, importedSigningShown, refusalSentence, sendRefusal, staffSigningRole, type SendForm, type SigningAction, type SigningLog, type SigningView } from "./esign-model";
import { SendSheet } from "../../../v4/send-sheet";
import { SigningDocumentForm, SigningLogContent, SigningSendForm, SigningStatus, SigningVoidForm } from "./esign-views";

export type EsignCardProps = { leaseId: string; role: OrgRole | null; view: SigningView; data: SendForm; log: SigningLog;
  send: SigningAction; step: SigningAction; invitations?: ReactNode; signerInvitations?: Record<string, ReactNode>; locale?: Locale; calendar?: CalendarMode;
  /** Paper is wired by the shared card; a signer link requires a real 3.0 staff destination. */
  signerHref?: string; paperEntry?: ReactNode; onPaper?: () => void;
  /** MGT-158-AC26: the org-local 匯入日 (YYYY-MM-DD) of an imported lease; null/absent for any other lease. */
  imported?: string | null;
  /** Brand 4.0: the long form opens in a panel; `headline`: the page heading already says the sentence of this card;
   * `inRow`: tenants whose invitation stands only in their row here. */
  v4?: { headline: boolean; inRow?: string[] } };

// Re-exported for the paper card (a client module that already depends on this one).
export { importedSigningShown } from "./esign-model";
export function EsignCardV3(props: EsignCardProps) {
  if (!staffSigningRole(props.role)) return null;
  if (props.data.onlineSendBlocked && (props.view.mode === "none" || props.view.state === "voided")) return null;
  if (props.imported && importedSigningShown(props.view)) return <ImportedSigning {...props} imported={props.imported} />;
  if (props.data.depositHeld && importedSigningShown(props.view)) {
    const c = esignCopy(props.locale);
    return <section id="esign" className="v3-esign" data-testid="esign-v3">
      <h2>{c.title}</h2><p className="v3-esign-note">{c.held}</p>{props.paperEntry}
    </section>;
  }
  return <SigningController key={props.data.preparedTerms} {...props} />;
}
/** R25-LEASE-IMPORTED (MGT-158-AC26): 方式, 匯入日 and the approved line; no 送出簽署 and no reminder. Paper upload, when admitted, is the caller's paperEntry. */
function ImportedSigning({ imported, paperEntry, locale = "zh-TW", calendar = "gregorian", data }: EsignCardProps & { imported: string }) {
  const c = esignCopy(locale);
  return <section id="esign" className="v3-esign" data-testid="esign-v3" aria-label={c.title}><h2>{c.title}</h2>
    <dl className="v3-esign-method" data-testid="esign-imported"><dt>{c.method}</dt><dd>{c.imported}</dd>
      <dt>{c.importedOn}</dt><dd>{importedSigningDay(imported, data.organization.timezone, calendar, locale)}</dd></dl>
    <p className="v3-esign-note">{c.importedNote}</p>
    {paperEntry}
  </section>;
}
function SigningController({ leaseId, role, view, data, log, send, step, invitations, signerInvitations, signerHref, paperEntry, onPaper, locale = "zh-TW", calendar = "gregorian", v4 }: EsignCardProps) {
  const c = esignCopy(locale);
  const router = useRouter();
  const self = data.organization.firm_kind === "self";
  const resend = view.mode === "online" ? view.resend : null;
  // MGT-188-AC3: the earlier file carries the earlier amounts, so 重新送出 keeps it only while the lease is unchanged.
  const reusePdf = !!resend?.leaseTerms && resend.leaseTerms === data.preparedTerms;
  const unsent = view.mode === "none" || view.state === "voided";
  const [editing, setEditing] = useState(unsent);
  const [pair, setPair] = useState(self ? "company_tenant" : resend?.pair ?? "");
  const [company, setCompany] = useState(self ? data.organization.created_by : resend?.companySignerId ?? data.defaultCompanySigner ?? "");
  const [date, setDate] = useState(data.organization.maximum);
  const [foreign, setForeign] = useState<string[]>(resend?.foreign ?? []);
  const [busy, setBusy] = useState(false), [error, setError] = useState("");
  const [errorLink, setErrorLink] = useState<{ href: string; label: string }>();
  const sent = useRef(false);
  const locked = useRef(false);
  const [modal, setModal] = useState<"void" | "document" | "log" | null>(null);
  const [reason, setReason] = useState("");
  const [documentSigner, setDocumentSigner] = useState("");
  const [documentType, setDocumentType] = useState("");
  const [afterVoidPaper, setAfterVoidPaper] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const trigger = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (modal && dialog.current && !dialog.current.open) dialog.current.showModal();
  }, [modal]);
  function close() {
    if (locked.current) return;
    dialog.current?.close(); setModal(null); setError(""); trigger.current?.focus();
  }
  function open(kind: "void" | "document" | "log") {
    trigger.current = document.activeElement as HTMLElement;
    setError(""); setModal(kind);
  }
  async function submitSend(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (locked.current || !pair) return;
    setErrorLink(undefined);
    const refusal = sendRefusal(data, pair, company, date, view);
    if (refusal) {
      setError(refusalSentence(refusal, data.companySigners.find(s => s.id === company)?.name ?? "", data.organization.name, undefined, locale));
      return;
    }
    const form = new FormData(event.currentTarget);
    form.set("preparedTerms", data.preparedTerms ?? "");
    const file = form.get("pdf");
    locked.current = true; setBusy(true); setError("");
    try {
      if (reusePdf && resend && (!(file instanceof File) || file.size === 0) && view.mode === "online") {
        const response = await fetch(`/api/esign/${view.caseId}/${resend.previousVersionId}`, { cache: "no-store" });
        if (!response.ok) throw new Error("PDF unavailable");
        form.set("pdf", new File([await response.blob()], "contract.pdf", { type: "application/pdf" }));
      }
      // Browser DATE remains YYYY-MM-DD. No Date.toISOString() on submitted input.
      const result = await send(form);
      if (!result.ok && "elsewhere" in result && result.elsewhere) {
        const invite = inviteCardCopy(locale);
        setError(inviteElsewhereLine(invite, "elsewhereSigning", result.elsewhere));
        setErrorLink({ href: result.elsewhere.href, label: invite.elsewhereLink });
        return;
      }
      if (!result.ok) { setError(refusalSentence(result.reason, data.companySigners.find(s => s.id === company)?.name ?? "", data.organization.name, result.retryAfterSeconds, locale)); return; }
      // Refresh replaces the keyed card with authoritative state; never show an optimistic success.
      sent.current = true; router.refresh();
      return;
    } catch { setError(c.saveFailure); }
    finally { if (!sent.current) { locked.current = false; setBusy(false); } }
  }
  async function submitStep(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (locked.current || view.mode !== "online" || modal === "log" || !modal) return;
    if (modal === "void" && (role !== "admin" || !view.canVoid || !reason.trim() || reason.length > 2000)) return;
    if (modal === "document" && (!documentSigner || !["passport", "residence_permit"].includes(documentType))) return;
    const form = new FormData(event.currentTarget);
    form.set("caseId", view.caseId); form.set("versionId", view.versionId); form.set("step", modal);
    if (modal === "document") form.set("signerId", documentSigner);
    locked.current = true; setBusy(true); setError("");
    try {
      const result = await step(form);
      if (!result.ok) { setError(refusalSentence(result.reason, data.companySigners.find(s => s.id === company)?.name ?? "", data.organization.name, result.retryAfterSeconds, locale)); return; }
      locked.current = false;
      close(); router.refresh();
      if (modal === "void" && afterVoidPaper) onPaper?.();
    } catch { setError(c.saveFailure); }
    finally { locked.current = false; setBusy(false); }
  }
  const status = view.mode === "online" ? <SigningStatus locale={locale} calendar={calendar} view={view} role={role} timezone={data.organization.timezone} ownerSelf={self}
      invitations={invitations} signerInvitations={signerInvitations} signerHref={signerHref} paperReady={!!onPaper} headline={v4?.headline} onResend={() => { setError(""); setEditing(true); }}
      onVoid={paper => { setAfterVoidPaper(paper); setReason(paper && view.halted === "objection" ? c.objectionVoidReason : ""); open("void"); }}
      onLog={() => open("log")} onDocument={id => { setDocumentSigner(id); setDocumentType(""); open("document"); }} /> : null;
  const sendForm = (paper?: ReactNode) => <>
      {resend && view.mode === "online" ? <a className="btn txt" href={`/api/esign/${view.caseId}/${resend.previousVersionId}`} target="_blank" rel="noreferrer">{c.download}</a> : null}
      <SigningSendForm locale={locale} data={data} leaseId={leaseId} pair={pair} companySigner={company} date={date} foreign={foreign}
        busy={busy} error={error} errorLink={errorLink} reusePdf={reusePdf} paperEntry={paper} onPair={setPair} onCompany={setCompany} onDate={setDate}
        onForeign={(id, checked) => setForeign(list => checked ? [...new Set([...list, id])] : list.filter(v => v !== id))} onSubmit={submitSend} />
    </>;
  return <section id="esign" className="v3-esign" data-testid="esign-v3" aria-label={c.title}><h2>{c.title}</h2>
    {view.mode === "online" && view.state === "voided" && <p className="v3-esign-note">{c.voided}</p>}
    {v4 ? <>
      {unsent || view.mode === "online" && view.state === "expired" ? <SendSheet label={unsent ? c.send : c.resend} title={c.send} close={c.close} busy={busy} alert={error}>{sendForm()}</SendSheet> : null}
      {unsent ? paperEntry : status}
    </> : editing ? sendForm(paperEntry) : status}
    {!editing && view.mode === "online" && view.state === "expired" && paperEntry}
    {modal && view.mode === "online" ? <dialog ref={dialog} className="v3-esign-dialog" aria-label={modal === "void" ? c.voidTitle : modal === "log" ? c.log : esignText(c.documentTitle, { name: view.signers.find(s => s.userId === documentSigner)?.name ?? "" })}
      onCancel={event => { event.preventDefault(); close(); }}>
      {modal === "void" ? <SigningVoidForm locale={locale} reason={reason} busy={busy} error={error} onReason={setReason} onClose={close} onSubmit={submitStep} />
        : modal === "document" ? <SigningDocumentForm locale={locale} name={view.signers.find(s => s.userId === documentSigner)?.name ?? ""} documentType={documentType} busy={busy} error={error} onType={setDocumentType} onClose={close} onSubmit={submitStep} />
          : <SigningLogContent locale={locale} calendar={calendar} log={log} view={view} timezone={data.organization.timezone} onClose={close} />}
    </dialog> : null}
  </section>;
}
