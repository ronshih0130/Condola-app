import React from "react";
import { esignCopy } from "../../../../i18n/lanes/brand-v3-esign";
import { randomUUID } from "node:crypto";
import type { Session } from "../../../../server/types";
import { esignFlowV3 } from "../../../../server/esign/v3";
import { actionEsignSend3, actionEsignStep3 } from "../../../../server/esign/actions-v3";
import { inviteCardV3, leaseInviteCardsV3 } from "../../../../server/invite-card";
import { inviteCardCopy } from "../../../../i18n/lanes/brand-v3-invite-card";
import { InviteCardV3 } from "../invite-card";
import { PaperContractEntry } from "../../paper-contract/entry";
import { paperContractAvailableFor } from "../../../../server/paper-contract-v3";
import { importedLeaseDay } from "../../../../server/paper-contract-ui";
import { EsignCardV3, type EsignCardProps } from "./esign-card";
import { management } from "../../../../server/esign/access";

/** Existing layout has already admitted consent, management, org e-sign and effective brand_v3. */
export async function EsignPanelV3({ session, leaseId, paper, preparedTerms }: { preparedTerms?: string; session: Session; leaseId: string; paper: { esign: string; status: string; archived: boolean; place: string; tenant: string }; tenantCheck?: React.ReactNode; tenantReady?: boolean }) {
  if (!management(session)) return null;
  let card: React.ReactNode;
  try {
    card = await loadSigningCard(session, leaseId, paper, preparedTerms);
  } catch {
    const c = esignCopy(session.locale);
    card = <section id="esign" className="v3-esign" aria-label={c.title}>
      <h2>{c.title}</h2><p role="alert">{c.readFailure}</p>
      <a className="btn txt" href={`/m/leases/${encodeURIComponent(leaseId)}?tab=sign#esign`}>{c.retry}</a>
    </section>;
  }
  return <>
    {/* eslint-disable-next-line @next/next/no-css-tags */}
    <link rel="stylesheet" href="/brand/v3/esign.css" />
    {/* eslint-disable-next-line @next/next/no-css-tags */}
    <link rel="stylesheet" href="/brand/v3/invite-card.css" />
    {card}
  </>;
}

async function loadSigningCard(session: Session, leaseId: string, paper: Parameters<typeof EsignPanelV3>[0]["paper"], preparedTerms?: string) {
  const [view, data] = await Promise.all([esignFlowV3.view(session, leaseId), esignFlowV3.sendForm(session, leaseId)]);
  // The summary and this panel load separately. Never pair old displayed amounts with a newer file revision.
  if (preparedTerms) data.preparedTerms = preparedTerms;
  const records = view.mode === "online" ? await esignFlowV3.log(session, view.caseId, view.versionId) : [];
  // The reader prefers the recorded user agent. Defense in depth: never send a session identifier as device copy.
  const log = records.map(row => ({ ...row, device: row.device?.startsWith("session:") ? null : row.device }));
  const signerInvitations: Record<string, React.ReactNode> = {};
  if (view.mode === "online" && view.state === "open" && view.signers.some(s => s.status === "pending_join")) {
    const tenants = await leaseInviteCardsV3(session, leaseId);
    for (const s of view.signers.filter(s => s.status === "pending_join" && s.contactId)) {
      const card = s.role === "tenant" ? tenants?.find(t => t.contactId === s.contactId)?.data
        : s.role === "owner" ? await inviteCardV3(session, { kind: "owner", contactId: s.contactId! }) : null;
      if (!card || card.state === "joined") continue;
      const kind = s.role === "owner" ? "owner" : "tenant";
      signerInvitations[`${s.role}:${s.contactId}`] = <InviteCardV3 key={`${kind}:${s.contactId}`} inline kind={kind} contactId={s.contactId!}
        leaseId={leaseId} title={kind === "tenant" ? inviteCardCopy(session.locale).tenantTitle.replace("{name}", s.name) : inviteCardCopy(session.locale).ownerTitle}
        name={s.name} data={card} requestId={randomUUID()} locale={session.locale} />;
    }
  }
  const electronic: EsignCardProps = { leaseId, role: session.role, view, data, log, locale: session.locale, calendar: session.calendar,
    send: actionEsignSend3, step: actionEsignStep3, signerInvitations };
  if (await paperContractAvailableFor(session)) return await PaperContractEntry({ session, leaseId, ...paper, electronic });
  // MGT-158-AC26 with paper upload OFF: the imported card without upload, never the send form. A failed read is GS-02 (catch above).
  const imported = paper.esign === "imported" ? await importedLeaseDay(session, leaseId) : null;
  // The lease says imported, so a missing day is an unavailable read: throw to the GS-02 card above, never the send form.
  if (paper.esign === "imported" && imported === null) throw new Error("imported lease day unavailable");
  return <EsignCardV3 key={JSON.stringify(view)} {...electronic} imported={imported} />;
}
