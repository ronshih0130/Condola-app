"use client";

import React, { useActionState, useEffect, useRef, useState } from "react";
import Link from "@/components/link";
import { usePathname, useRouter } from "next/navigation";
import { makeT, type Locale } from "../../../i18n";
import { errorText } from "../../../i18n/errors";
import { esignCopy } from "../../../i18n/lanes/brand-v3-esign";
import { mgt172Copy } from "../../../i18n/lanes/brand-v3-mgt172";
import { actionMgt172RetryMail } from "../../../server/mgt172-actions";
import { inviteCardCopy, inviteElsewhereLine } from "../../../i18n/lanes/brand-v3-invite-card";
import { resendText } from "../../../i18n/portal-resend";
import { portalIssueFailureKey, startPortalCopy } from "../../../lib/portal-copy";
import { signingOwnerInviteTarget } from "./leases/esign-invite-target";
import { portalPageTarget, sameId, tenantInvitePageMatches, ticketInvitePageMatches } from "../../../lib/portal-page";
import { inviteQrSvg } from "../../../lib/staff-invite-qr";
import { actionIssuePortalInvite } from "../../../server/auth-actions";
import type { InviteCardData } from "../../../server/invite-card";
import { actionResendPortalInvite } from "../../../server/portal-resend-actions";

type CardData = Exclude<InviteCardData, { state: "joined" }>;
type Props = {
  /** The repair whose page hosts this card (MGT-205-AC8). */
  hostTicketId?: string;
  /** Brand 4.0: the signer's row is the only place of this invitation, so it also says where it went and can be renewed. */
  whole?: boolean;
  tenantPage?: boolean; targetId?: string; inline?: boolean; kind: "owner" | "tenant"; contactId: string; leaseId?: string; title: string; name: string;
  /** Tenant cards (R20-TEN-INVITE-MULTI): the party role shown on the 身分 row. */
  partyRole?: "primary" | "co_tenant";
  data: CardData; requestId: string; locale: Locale;
};

/** PLT-77-AC9: inviting this contact again is refused, so there is a sentence and nothing to press. On a lease the
 * tenant's card first says who has not joined (MGT-191-AC1): 今天 gives no row for a person nobody can invite. */
function InviteClosed({ title, inline, locale, unjoined }: Pick<Props, "title" | "inline" | "locale"> & { unjoined?: string }) {
  return <section className={inline ? "v3-invite-inline" : "v3-invite"} data-testid="v3-invite-closed">
    {!inline && <h2>{title}</h2>}
    {unjoined !== undefined && <p className="v3-invite-line" data-testid="v3-invite-not-joined">{inviteCardCopy(locale).notJoined.replace("{name}", () => unjoined)}</p>}
    <p className="v3-invite-line">{makeT(locale)("i_join_invite_closed")}</p>
  </section>;
}

/** MGT-160-AC9 (R20-INVITE-ELSEWHERE-L / -O): only the line and the link; no action that could revoke the other one. */
function InviteElsewhere({ title, name, data, locale, inline }: { inline?: boolean; title: string; name: string; data: Extract<CardData, { state: "elsewhere" }>; locale: Locale }) {
  const c = inviteCardCopy(locale);
  const line = inviteElsewhereLine(c, "elsewhere", { name, role: data.role, place: data.place });
  return <section className={inline ? "v3-invite-inline" : "v3-invite"} aria-label={inline ? [title, name].filter(Boolean).join("・") : undefined} data-testid={inline ? "v3-signing-invite" : "v3-invite-card"} data-state="elsewhere">
    {!inline && <h2>{title}</h2>}
    <p className="v3-invite-line" data-testid="v3-invite-elsewhere">{line}</p>
    <Link className="v3-invite-text" href={data.href} data-testid="v3-invite-elsewhere-link">{c.elsewhereLink}</Link>
  </section>;
}

/**
 * B-005 S2 — the 3.0 invite card (R14-OWN-INVITE, R17-TEN-INVITE, R17-INVITE-NONE, R17-INVITE-RESENT, R17-REGEN;
 * MGT-160-AC1…AC5; design note s2-design-note-r2.md §4). It uses the existing issue action and the existing mock
 * resend action only. The issue steps follow portal-invite-button.tsx: page-target check, the clipboard write started
 * before the server action, the contact check on the answer, and the read-only fallback when the clipboard refuses.
 * The page keys this card by kind/contact/lease, never by invitation, so the copied link and an open dialog survive
 * router.refresh(); only the resend form is keyed by its invitation (sourceId).
 */
export function InviteCardV3(props: Props) {
  if (props.data.state === "elsewhere") return <InviteElsewhere inline={props.inline} title={props.title} name={props.name} data={props.data} locale={props.locale} />;
  if (props.data.state === "none" && props.data.closed) return <InviteClosed title={props.title} inline={props.inline} locale={props.locale}
    unjoined={props.kind === "tenant" && props.leaseId && !props.inline && !props.tenantPage ? props.name : undefined} />;
  return <InviteActions {...props} data={props.data} />;
}

function InviteActions({ inline = false, whole = !inline, hostTicketId, tenantPage, targetId, kind, contactId, leaseId, title, name, partyRole, data, requestId, locale }: Props & { data: Extract<CardData, { state: "none" | "pending" }> }) {
  const c = inviteCardCopy(locale), t = makeT(locale);
  const router = useRouter();
  const pathname = usePathname() || "";
  const [issuedHere, setIssuedHere] = useState(false);
  const [url, setUrl] = useState("");
  const [copied, setCopied] = useState(false);
  const [failed, setFailed] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState<"copy" | "qr" | "regenerate" | null>(null);
  const issueGuard = useRef(false);
  const [qrUrl, setQrUrl] = useState("");
  const regenDialog = useRef<HTMLDialogElement>(null), qrDialog = useRef<HTMLDialogElement>(null);
  const regenTrigger = useRef<HTMLButtonElement>(null), qrTrigger = useRef<HTMLButtonElement>(null);
  const propsRef = useRef({ kind, contactId, leaseId, tenantPage, targetId, hostTicketId });
  propsRef.current = { kind, contactId, leaseId, tenantPage, targetId, hostTicketId };

  // A different page target starts clean (portal-invite-button.tsx does the same); a refresh of this one does not.
  useEffect(() => {
    setIssuedHere(false); setUrl(""); setCopied(false); setFailed(false); setError(""); setBusy(null); setQrUrl("");
  }, [pathname, kind, contactId, leaseId, targetId]);

  // Once the authoritative pending state is observed, future refreshes can show expiry/revocation normally.
  useEffect(() => { if (data.state === "pending") setIssuedHere(false); }, [data.state]);

  /** Issue or reuse the link for the live page target. `clipboard` false is 顯示 QR (no copy). */
  async function issue(rotate: boolean, clipboard: boolean): Promise<string | null> {
    const current = propsRef.current;
    // B001-S3 AC19: the lease's owner row uses the existing owner action only while this lease is still open.
    const onTenant = current.tenantPage && current.kind === "tenant" && tenantInvitePageMatches(window.location.pathname,current.contactId);
    const onTicket = current.kind === "tenant" && current.leaseId && current.hostTicketId && ticketInvitePageMatches(window.location.pathname, current.hostTicketId);
    const live = (onTenant ? {kind:"tenant" as const,pageId:current.contactId} : null) ?? (onTicket ? {kind:"tenant" as const,pageId:current.leaseId!} : null) ?? (current.kind === "owner" ? signingOwnerInviteTarget(window.location.pathname, current.contactId, current.leaseId) : null)
      ?? portalPageTarget(window.location.pathname);
    if (!live || live.kind !== current.kind) { setError(t(rotate ? "i_portal_link_mismatch" : "i_portal_copy_failed")); return null; }
    const pageId = live.pageId;
    const contact = live.kind === "owner" ? live.pageId : current.contactId;
    const lease = live.kind === "tenant" ? (onTenant ? current.leaseId : live.pageId) : undefined;
    if (live.kind === "owner" && !sameId(contact, current.contactId)) { setError(t(rotate ? "i_portal_link_mismatch" : "i_portal_copy_failed")); return null; }
    if (live.kind === "tenant" && !sameId(lease ?? "", current.leaseId ?? "")) { setError(t(rotate ? "i_portal_link_mismatch" : "i_portal_copy_failed")); return null; }
    if (issueGuard.current) return null;
    issueGuard.current = true;
    setBusy(rotate ? "regenerate" : clipboard ? "copy" : "qr"); setError("");
    if (rotate) { setUrl(""); setCopied(false); setFailed(false); }
    let resolveLink: (value: string) => void = () => {};
    let rejectLink: (reason: unknown) => void = () => {};
    const link = new Promise<string>((resolve, reject) => { resolveLink = resolve; rejectLink = reject; });
    // Observe a rejection even when no clipboard subscribes to the link (Codex S2A-R01).
    void link.catch(() => undefined);
    const copyPromise = clipboard ? startPortalCopy(link, navigator.clipboard ?? {}) : null;
    try {
      const result = await actionIssuePortalInvite({ kind: live.kind, contactId: contact, pageId, leaseId: lease, rotate,
        ...(!clipboard && data.state === "pending" ? { qrInviteId: data.inviteId } : {}),
        ...(onTenant ? {targetId:current.targetId} : {}),
        ...(onTicket ? {hostTicketId:current.hostTicketId} : {}),
        ...(live.kind === "owner" && current.leaseId ? {hostLeaseId:current.leaseId} : {}) });
      if (!result.ok) { rejectLink(new Error("issue")); await copyPromise; setError(errorText(t, result.error)); return null; }
      if (!sameId(result.contactId, contact)) { rejectLink(new Error("mismatch")); await copyPromise; setError(t("i_portal_link_mismatch")); return null; }
      if (result.activated) { setIssuedHere(false); rejectLink(new Error("activated")); await copyPromise; router.refresh(); return null; }
      // Issuance succeeded independently of clipboard permission or refresh latency.
      setIssuedHere(data.state === "none");
      router.refresh();
      resolveLink(result.url);
      if (copyPromise) {
        const outcome = await copyPromise;
        setUrl(result.url);
        setCopied(outcome.ok);
        setFailed(!outcome.ok);
      }
      return result.url;
    } catch (caught) {
      rejectLink(caught);
      await copyPromise?.catch(() => undefined);
      setError(t(portalIssueFailureKey(caught, typeof navigator === "undefined" ? true : navigator.onLine)));
      return null;
    } finally {
      issueGuard.current = false;
      setBusy(null);
    }
  }

  function copyVisibleLink() {
    const text = url;
    if (!text) return;
    void startPortalCopy(Promise.resolve(text), navigator.clipboard ?? {}).then(outcome => {
      setFailed(!outcome.ok);
      setCopied(outcome.ok);
    });
  }

  function openRegen() { regenDialog.current?.showModal(); }
  function closeRegen() { regenDialog.current?.close(); regenTrigger.current?.focus(); }
  async function confirmRegen() { regenDialog.current?.close(); regenTrigger.current?.focus(); await issue(true, true); }
  async function openQr() {
    const shown = await issue(false, false);
    if (!shown) return;
    setQrUrl(shown);
    qrDialog.current?.showModal();
  }
  function closeQr() { qrDialog.current?.close(); qrTrigger.current?.focus(); }

  const pending = data.state === "pending" ? data : null;
  // MGT-160-AC11: without a real sender nothing was sent, so no "sent to", no resend and no "already resent" line.
  const live = pending?.sendLive === true;
  const resend = live && pending && pending.delivery !== "link" && pending.channel && pending.resend ? pending.resend : null;
  const sendFailed = pending?.delivery === "rejected";
  return <section className={inline ? "v3-invite-inline" : "v3-invite"} aria-label={inline ? [title, name].filter(Boolean).join("・") : undefined} data-testid={inline ? "v3-signing-invite" : "v3-invite-card"} data-state={pending ? (resend?.used ? "resent" : "pending") : issuedHere ? "pending" : "none"}>
    {!inline && <h2>{title}</h2>}
    {!inline && kind === "tenant" && partyRole ? <dl className="v3-invite-kv">
      <div><dt>{c.identity}</dt><dd data-testid="v3-invite-role">{partyRole === "primary" ? c.primary : c.coTenant}</dd></div>
    </dl> : null}
    {whole && (pending ? <dl className="v3-invite-kv">
      <div><dt>{c.sentAt}</dt><dd className="num" data-testid="v3-invite-sent-at">{pending.sentAt}</dd></div>
      {pending.to && (!live || pending.delivery !== "link") ? <div><dt>{live ? c.sentTo : c.invitedPerson}</dt><dd className="num" data-testid="v3-invite-sent-to">{pending.to}</dd></div> : null}
    </dl> : <p className="v3-invite-line" data-testid={issuedHere ? "v3-invite-issued" : "v3-invite-none"}>{issuedHere ? t("i_status_invited") : data.state === "none" && data.lapsed ? c.lapsed.replace("{name}", () => name) : c.none}</p>)}
    {sendFailed && <p role="alert" className="v3-invite-error" data-testid="mgt172-mail-failed">{mgt172Copy(locale).sendFailed}</p>}
    {resend?.used ? <p className="v3-invite-line" data-testid="v3-invite-resent">{c.resent}</p> : null}
    <div className="v3-invite-actions">
      <button type="button" className="v3-invite-text" disabled={busy !== null} aria-busy={busy === "copy" || undefined} onClick={() => void issue(false, true)} data-testid="v3-invite-copy">{busy === "copy" ? t("i_portal_issuing") : c.copy}</button>
      {pending ? <button ref={qrTrigger} type="button" className="v3-invite-text" disabled={busy !== null} aria-busy={busy === "qr" || undefined} onClick={() => void openQr()} data-testid="v3-invite-qr">{c.qr}</button> : null}
      {sendFailed && pending && !(tenantPage && !leaseId) ? <CreateSigningRetry invitationId={pending.inviteId} locale={locale} onDone={() => router.refresh()} /> : null}
      {!sendFailed && resend && !resend.used ? <InviteResend key={resend.sourceId} sourceId={resend.sourceId} requestId={requestId}
        label={inline ? esignCopy(locale).resendInvite : pending?.channel === "phone" ? c.resendSms : c.resendEmail} locale={locale} onDone={() => router.refresh()} /> : null}
      {pending && whole ? <button ref={regenTrigger} type="button" className="v3-invite-text" disabled={busy !== null} aria-busy={busy === "regenerate" || undefined} onClick={openRegen} data-testid="v3-invite-regenerate">{c.regenerate}</button> : null}
    </div>
    {pending && !resend?.used && whole ? <p className="v3-invite-note" data-testid="v3-invite-regen-line">{c.regenLine}</p> : null}
    {copied && url && !failed ? <p className="v3-invite-feedback" role="status" data-testid="v3-invite-copied" data-url={url}>
      {c.copied.replace("{name}", () => name)}</p> : null}
    {failed && url ? <div className="v3-invite-fallback" data-testid="v3-invite-fallback">
      <p role="alert">{t("i_portal_copy_failed")}</p>
      <input className="v3-invite-link" readOnly value={url} aria-label={c.copy} data-testid="v3-invite-link" onFocus={event => event.currentTarget.select()} />
      <button type="button" className="v3-invite-text" onClick={copyVisibleLink} data-testid="v3-invite-manual-copy">{t("i_portal_copy_manual")}</button>
    </div> : null}
    {error ? <p className="v3-invite-error" role="alert" data-testid="v3-invite-error">{error}</p> : null}
    <dialog ref={regenDialog} className="v3-invite-dialog" aria-labelledby={`v3-invite-regen-${inline ? "signing-" : ""}${contactId}`} data-testid="v3-invite-regen-dialog"
      onCancel={event => { event.preventDefault(); closeRegen(); }}>
      <h2 id={`v3-invite-regen-${inline ? "signing-" : ""}${contactId}`}>{c.dialogTitle}</h2>
      <p>{c.dialogBody}</p>
      <div className="v3-invite-dialog-actions">
        <button type="button" className="v3-invite-text" onClick={closeRegen} data-testid="v3-invite-regen-cancel">{c.cancel}</button>
        <button type="button" className="btn pri" onClick={() => void confirmRegen()} data-testid="v3-invite-regen-confirm">{c.confirm}</button>
      </div>
    </dialog>
    <dialog ref={qrDialog} className="v3-invite-dialog" aria-label={c.qr} data-testid="v3-invite-qr-dialog"
      onCancel={event => { event.preventDefault(); closeQr(); }}>
      {qrUrl ? <div className="v3-invite-qr" data-testid="v3-invite-qr-svg" dangerouslySetInnerHTML={{ __html: inviteQrSvg(qrUrl) }} /> : null}
      <button type="button" className="v3-invite-text" onClick={closeQr} data-testid="v3-invite-qr-close">{c.close}</button>
    </dialog>
  </section>;
}

/** 「再寄一次」: the unchanged mock resend action; keyed by its invitation so a regenerated one starts fresh. */
function InviteResend({ sourceId, requestId, label, locale, onDone }: {
  sourceId: string; requestId: string; label: string; locale: Locale; onDone: () => void;
}) {
  const [result, action, pending] = useActionState(actionResendPortalInvite, null);
  const done = useRef(false);
  useEffect(() => {
    if (result && result.status !== "rejected" && !done.current) { done.current = true; onDone(); }
  }, [result, onDone]);
  return <form action={action} className="v3-invite-resend" data-testid="v3-invite-resend">
    <input type="hidden" name="sourceId" value={sourceId} />
    <input type="hidden" name="requestId" value={requestId} />
    <button type="submit" className="v3-invite-text" disabled={pending} data-testid="v3-invite-resend-button">{label}</button>
    {pending ? <span role="status">{resendText(locale, "processing")}</span> : null}
    {result ? <span role="status" data-testid="v3-invite-resend-result" data-status={result.status}>{resendText(locale, result.status)}</span> : null}
  </form>;
}

// AC10: a create-mail retry is independent of the one MGT-160 resend.
function CreateSigningRetry({invitationId,locale,onDone}:{invitationId:string;locale:Locale;onDone:()=>void}) {
  const [busy,setBusy]=useState(false);
  const guard=useRef(false);
  return <><button type="button" className="v3-invite-text" disabled={busy} data-testid="mgt172-mail-retry" onClick={async()=>{
    if(guard.current)return;
    guard.current=true;setBusy(true);
    const form=new FormData();form.set("invitationId",invitationId);form.set("requestId",crypto.randomUUID());
    try {
      await actionMgt172RetryMail(form);
      onDone();
    } catch { /* The parent card already displays the send-failure alert. */ }
    finally {guard.current=false;setBusy(false);}
  }}>{inviteCardCopy(locale).resendEmail}</button></>;
}
