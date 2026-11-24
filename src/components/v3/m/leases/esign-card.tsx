"use client";

import React, { useEffect, useRef, useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import type { OrgRole } from "../../../../server/types";
import { refusalSentence, sendRefusal, staffSigningRole, type SendForm, type SigningAction, type SigningLog, type SigningView } from "./esign-model";
import { SigningDocumentForm, SigningLogContent, SigningSendForm, SigningStatus, SigningVoidForm } from "./esign-views";

type Props = { leaseId: string; role: OrgRole | null; view: SigningView; data: SendForm; log: SigningLog;
  send: SigningAction; step: SigningAction; invitations?: ReactNode;
  /** Later slices supply real destinations/slots; never fabricate a signing or paper endpoint. */
  signerHref?: string; paperEntry?: ReactNode; onPaper?: () => void };

export function EsignCardV3(props: Props) {
  if (!staffSigningRole(props.role)) return null;
  if (props.data.onlineSendBlocked && (props.view.mode === "none" || props.view.state === "voided")) return null;
  return <SigningController {...props} />;
}
function SigningController({ leaseId, role, view, data, log, send, step, invitations, signerHref, paperEntry, onPaper }: Props) {
  const router = useRouter();
  const self = data.organization.firm_kind === "self";
  const resend = view.mode === "online" ? view.resend : null;
  const [editing, setEditing] = useState(view.mode === "none" || view.state === "voided");
  const [pair, setPair] = useState(self ? "company_tenant" : resend?.pair ?? "");
  const [company, setCompany] = useState(self ? data.organization.created_by : resend?.companySignerId ?? data.defaultCompanySigner ?? "");
  const [date, setDate] = useState(data.organization.maximum);
  const [foreign, setForeign] = useState<string[]>(resend?.foreign ?? []);
  const [busy, setBusy] = useState(false), [error, setError] = useState("");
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
    const refusal = sendRefusal(data, pair, company, date, view);
    if (refusal) {
      setError(refusalSentence(refusal, data.companySigners.find(s => s.id === company)?.name ?? "", data.organization.name));
      return;
    }
    const form = new FormData(event.currentTarget);
    // Preserve the previous PDF on 重新送出; selecting another file explicitly replaces it.
    const file = form.get("pdf");
    locked.current = true; setBusy(true); setError("");
    try {
      if (resend && (!(file instanceof File) || file.size === 0) && view.mode === "online") {
        const response = await fetch(`/api/esign/${view.caseId}/${resend.previousVersionId}`, { cache: "no-store" });
        if (!response.ok) throw new Error("PDF unavailable");
        form.set("pdf", new File([await response.blob()], "contract.pdf", { type: "application/pdf" }));
      }
      // Browser DATE remains YYYY-MM-DD. No Date.toISOString() on submitted input.
      const result = await send(form);
      if (!result.ok) { setError("needs copy"); return; }
      // Refresh replaces the keyed card with authoritative state; never show an optimistic success.
      sent.current = true; router.refresh();
      return;
    } catch { setError("needs copy"); }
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
      if (!result.ok) { setError("needs copy"); return; }
      locked.current = false;
      close(); router.refresh();
      if (modal === "void" && afterVoidPaper) onPaper?.();
    } catch { setError("needs copy"); }
    finally { locked.current = false; setBusy(false); }
  }
  return <section id="esign" className="v3-esign" data-testid="esign-v3" aria-label="簽約"><h2>簽約</h2>
    {editing ? <>
      {resend && view.mode === "online" ? <a className="btn txt" href={`/api/esign/${view.caseId}/${resend.previousVersionId}`} target="_blank" rel="noreferrer">下載租約</a> : null}
      <SigningSendForm data={data} leaseId={leaseId} pair={pair} companySigner={company} date={date} foreign={foreign}
        busy={busy} error={error} reusePdf={!!resend} paperEntry={paperEntry} onPair={setPair} onCompany={setCompany} onDate={setDate}
        onForeign={(id, checked) => setForeign(list => checked ? [...new Set([...list, id])] : list.filter(v => v !== id))} onSubmit={submitSend} />
    </> : view.mode === "online" ? <SigningStatus view={view} role={role} timezone={data.organization.timezone} ownerSelf={self}
      invitations={invitations} signerHref={signerHref} paperReady={!!onPaper} onResend={() => { setError(""); setEditing(true); }}
      onVoid={paper => { setAfterVoidPaper(paper); setReason(paper && view.halted === "objection" ? "租客不同意以電子方式簽署" : ""); open("void"); }}
      onLog={() => open("log")} onDocument={id => { setDocumentSigner(id); setDocumentType(""); open("document"); }} /> : null}
    {modal && view.mode === "online" ? <dialog ref={dialog} className="v3-esign-dialog" aria-label={modal === "void" ? "確定作廢此份簽署？" : modal === "log" ? "簽署紀錄" : `核對${view.signers.find(s => s.userId === documentSigner)?.name ?? ""}的證件`}
      onCancel={event => { event.preventDefault(); close(); }}>
      {modal === "void" ? <SigningVoidForm reason={reason} busy={busy} error={error} onReason={setReason} onClose={close} onSubmit={submitStep} />
        : modal === "document" ? <SigningDocumentForm name={view.signers.find(s => s.userId === documentSigner)?.name ?? ""} documentType={documentType} busy={busy} error={error} onType={setDocumentType} onClose={close} onSubmit={submitStep} />
          : <SigningLogContent log={log} view={view} timezone={data.organization.timezone} onClose={close} />}
    </dialog> : null}
  </section>;
}
