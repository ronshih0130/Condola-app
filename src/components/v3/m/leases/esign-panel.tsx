import React from "react";
import { randomUUID } from "node:crypto";
import type { Session } from "../../../../server/types";
import { esignFlowV3 } from "../../../../server/esign/v3";
import { actionEsignSend3, actionEsignStep3 } from "../../../../server/esign/actions-v3";
import { inviteCardV3, leaseInviteCardsV3 } from "../../../../server/invite-card";
import { inviteCardCopy } from "../../../../i18n/lanes/brand-v3-invite-card";
import { InviteCardV3 } from "../invite-card";
import { EsignCardV3 } from "./esign-card";
import { management } from "../../../../server/esign/access";

/** Existing layout has already admitted consent, management, org e-sign and effective brand_v3. */
export async function EsignPanelV3({ session, leaseId }: { session: Session; leaseId: string }) {
  if (!management(session)) return null;
  const [view, data] = await Promise.all([esignFlowV3.view(session, leaseId), esignFlowV3.sendForm(session, leaseId)]);
  const records = view.mode === "online" ? await esignFlowV3.log(session, view.caseId, view.versionId) : [];
  // The legacy evidence device is a session identifier, not a human-readable device label.
  // Strip it before the RSC payload, not just from the visible dialog.
  const log = records.map(row => ({ ...row, device: row.device?.startsWith("session:") ? "needs copy" : row.device }));
  const invitations: React.ReactNode[] = [];
  if (view.mode === "online" && view.state === "open" && view.signers.some(s => s.status === "pending_join")) {
    const tenants = await leaseInviteCardsV3(session, leaseId);
    for (const s of view.signers.filter(s => s.status === "pending_join" && s.contactId)) {
      const card = s.role === "tenant" ? tenants?.find(t => t.contactId === s.contactId)?.data
        : s.role === "owner" ? await inviteCardV3(session, { kind: "owner", contactId: s.contactId! }) : null;
      if (!card || card.state === "joined") continue;
      const kind = s.role === "owner" ? "owner" : "tenant";
      invitations.push(<InviteCardV3 key={`${kind}:${s.contactId}`} kind={kind} contactId={s.contactId!}
        leaseId={leaseId} title={kind === "tenant" ? inviteCardCopy(session.locale).tenantTitle.replace("{name}", s.name) : "邀請"}
        name={s.name} data={card} requestId={randomUUID()} locale={session.locale} />);
    }
  }
  return <>
    {/* eslint-disable-next-line @next/next/no-css-tags */}
    <link rel="stylesheet" href="/brand/v3/esign.css" />
    {/* eslint-disable-next-line @next/next/no-css-tags */}
    <link rel="stylesheet" href="/brand/v3/invite-card.css" />
    <EsignCardV3 key={JSON.stringify(view)} leaseId={leaseId} role={session.role} view={view} data={data} log={log}
      send={actionEsignSend3} step={actionEsignStep3} invitations={invitations} />
  </>;
}
