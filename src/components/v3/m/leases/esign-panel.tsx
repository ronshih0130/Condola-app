import React from "react";
import { SigningReadError } from "../../paper-contract/views";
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
export async function EsignPanelV3({ session, leaseId, paper, preparedTerms, v4 }: { v4?: EsignCardProps["v4"]; preparedTerms?: string; session: Session; leaseId: string; paper: { esign: string; status: string; archived: boolean; place: string; tenant: string }; tenantCheck?: React.ReactNode; tenantReady?: boolean }) {
  if (!management(session)) return null;
  let card: React.ReactNode;
  try {
    card = await loadSigningCard(session, leaseId, paper, preparedTerms, v4);
  } catch {
    card = <SigningReadError leaseId={leaseId} locale={session.locale} electronic />;
  }
  return <>
    {/* eslint-disable-next-line @next/next/no-css-tags */}
    <link rel="stylesheet" href="/brand/v3/esign.css" />
    {/* eslint-disable-next-line @next/next/no-css-tags */}
    <link rel="stylesheet" href="/brand/v3/invite-card.css" />
    {card}
  </>;
}

async function loadSigningCard(session: Session, leaseId: string, paper: Parameters<typeof EsignPanelV3>[0]["paper"], preparedTerms?: string, v4?: EsignCardProps["v4"]) {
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
      const kind = s.role === "owner" ? "owner" : "tenant", only = kind === "tenant" && !!v4?.inRow?.includes(s.contactId!);
      const invitation = <InviteCardV3 key={`${kind}:${s.contactId}`} inline whole={only || undefined} kind={kind} contactId={s.contactId!}
        leaseId={leaseId} title={kind === "tenant" ? inviteCardCopy(session.locale).tenantTitle.replace("{name}", s.name) : inviteCardCopy(session.locale).ownerTitle}
        name={s.name} data={card} requestId={randomUUID()} locale={session.locale} />;
      // 4.0 has no second card, so the links to one tenant's invitation end here.
      signerInvitations[`${s.role}:${s.contactId}`] = only ? <div id={`tenant-invite-${s.contactId}`} className="v3-invite-inline">{invitation}</div> : invitation;
    }
  }
  const electronic: EsignCardProps = { leaseId, role: session.role, view, data, log, locale: session.locale, calendar: session.calendar,
    signerHref: view.mode === "online" && view.v3 && view.selfSign ? `/m/leases/${encodeURIComponent(leaseId)}/esign` : undefined,
    send: actionEsignSend3, step: actionEsignStep3, signerInvitations, ...(v4 ? { v4 } : {}) };
  if (await paperContractAvailableFor(session)) return await PaperContractEntry({ session, leaseId, ...paper, electronic });
  // MGT-158-AC26 with paper upload OFF: the imported card without upload, never the send form. A failed read is GS-02 (catch above).
  const imported = paper.esign === "imported" ? await importedLeaseDay(session, leaseId) : null;
  // The lease says imported, so a missing day is an unavailable read: throw to the GS-02 card above, never the send form.
  if (paper.esign === "imported" && imported === null) throw new Error("imported lease day unavailable");
  return <EsignCardV3 key={JSON.stringify(view)} {...electronic} imported={imported} />;
}
