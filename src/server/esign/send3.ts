/**
 * B001-S3a send (design r1 §4): phase 0 read-only check, phase 1 invitations, phase 2 the send transaction.
 * Phase 1 calls issuePortalInvite exactly as the MGT-160 card does, each call in its own transaction and lock
 * order (contact advisory lock → contact → invitations). It never shares a transaction with the e-sign locks.
 */
import { guardEffectiveSession } from "../b017-custom-role-governance";
import { PDFDocument } from "pdf-lib";
import { depositHoldEnabled, svc } from "../db";
import { checkSigningTerms, signingTermsOn } from "./lease-terms";
import { FlowError } from "../errors";
import { reinviteClosedOn } from "../join-records";
import { cancelledEmailOn, joinEmailTakenKey } from "../join-email";
import { issuePortalInvite } from "../portal-invite";
import type { Session } from "../types";
import { EsignDenied, esignEnabled, requireEsign, requireManagement } from "./access";
import { validateSigningEligibility, validateForeignKeys } from "./send-preflight";
import { signingJoinedSql, readCreateSigningOn } from "./create-signing-state";
import { assertCurrentArchiveCaller } from "../record-archive-caller";
import { holdNotices3, requireListedSigners3, type MailOptions3 } from "./mail-v3";
import { releaseMail } from "../mail";
import { esignFlowV3, realEmail, type EsignFlowV3, type SendInput3 } from "./v3";

type Invite = typeof issuePortalInvite;

export async function sendSigning3(
  session: Session,
  input: SendInput3,
  requestOrigin: string,
  deps: { flow?: EsignFlowV3; invite?: Invite; enabled?: () => boolean; run?: typeof svc; createRequestId?: string; createInputDigest?: string; createMail?: MailOptions3 } = {},
) {
  session = await guardEffectiveSession(session, "leases.edit");
  const enabled = deps.enabled?.() ?? esignEnabled();
  requireEsign(session, enabled);
  requireManagement(session);
  if (input.pair !== "company_tenant" && input.pair !== "owner_tenant") throw new EsignDenied("Signing pair required");
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(input.leaseId)) throw new EsignDenied("Unavailable");

  if (input.preparedTerms !== undefined && !/^[a-f0-9]{64}$/.test(input.preparedTerms)) throw new EsignDenied("Lease terms changed");
  validateForeignKeys(input.foreign);

  // Phase 0 (design r1 §4, code r1 SHOULD 4): every common refusal is checked read-only BEFORE any invitation is
  // created; phase 2 re-checks all of it under the lease lock.
  if (!(input.pdf instanceof Uint8Array) || input.pdf.length === 0 || input.pdf.length > 7 * 1024 * 1024) throw new EsignDenied("PDF size");
  if (new TextDecoder().decode(input.pdf.slice(0, 5)) !== "%PDF-") throw new EsignDenied("PDF required");
  const pages = await PDFDocument.load(input.pdf).then((d) => d.getPageCount(), () => 0);
  if (pages < 1 || pages > 100) throw new EsignDenied("PDF page limit");
  const preflight = await (deps.run ?? svc)(session.userId, async (c) => {
    if (deps.createRequestId) {
      await assertCurrentArchiveCaller(c, session);
      const receipt = await readCreateSigningOn(c,session.orgId,input.leaseId,deps.createRequestId);
      if (!receipt || !deps.createInputDigest || receipt.input_digest !== deps.createInputDigest) throw new EsignDenied("Signing receipt unavailable");
      if (receipt.version_id && receipt.case_id) return { replay: { leaseId: input.leaseId, caseId: receipt.case_id, versionId: receipt.version_id } };
      if (!receipt.started_at || receipt.outcome !== null) throw new EsignDenied("Signing receipt unavailable");
    }
    let preparedTerms = "";
    await validateSigningEligibility(c, session, input, async () => {
      preparedTerms = await signingTermsOn(c, session.orgId, input.leaseId);
      if (input.preparedTerms !== undefined) checkSigningTerms(input.preparedTerms, preparedTerms);
      const lease = await c.query<{ held: boolean; open: boolean; signed: boolean; paper: boolean; tenants: number; owners: number }>(
        `SELECT EXISTS (SELECT 1 FROM esign_versions v JOIN esign_cases ec ON ec.id=v.case_id WHERE ec.lease_id=l.id AND ec.org_id=l.org_id
                  AND v.status IN ('draft','sent','partially_signed') AND (v.sign_by IS NULL OR v.sign_by > clock_timestamp())) AS open, l.deposit_hold IS NOT NULL AS held,
                EXISTS (SELECT 1 FROM esign_versions v JOIN esign_cases ec ON ec.id=v.case_id WHERE ec.lease_id=l.id AND ec.org_id=l.org_id
                  AND v.status IN ('fully_signed','superseded')) AS signed,
                EXISTS (SELECT 1 FROM lease_signed_pdfs p WHERE p.lease_id=l.id AND p.org_id=l.org_id) AS paper,
                (SELECT count(*)::int FROM lease_parties lp JOIN contacts c ON c.id=lp.contact_id AND c.org_id=lp.org_id
                  WHERE lp.lease_id=l.id AND lp.org_id=l.org_id AND lp.role IN ('primary','co_tenant') AND c.archived_at IS NULL) AS tenants,
                (SELECT count(*)::int FROM property_owners po JOIN contacts c ON c.id=po.owner_contact_id AND c.org_id=po.org_id
                  JOIN organizations o ON o.id=po.org_id
                  WHERE po.property_id=l.property_id AND po.org_id=l.org_id AND c.archived_at IS NULL
                    AND po.effective_from <= (clock_timestamp() AT TIME ZONE o.timezone)::date
                    AND (po.effective_to IS NULL OR po.effective_to > (clock_timestamp() AT TIME ZONE o.timezone)::date)) AS owners
           FROM leases l WHERE l.id=$1 AND l.org_id=$2 AND l.status<>'cancelled'`, [input.leaseId, session.orgId]);
      const facts = lease.rows[0];
      if (!facts) throw new EsignDenied("Unavailable");
      if (facts.held && await depositHoldEnabled(session.orgId, c)) throw new EsignDenied("Held lease requires paper");
      if (facts.open) throw new EsignDenied("Online signing already open");
      if (facts.signed) throw new EsignDenied("Lease already signed");
      if (facts.paper) throw new EsignDenied("Paper contract recorded");
      return facts;
    });
    const rows = await c.query<{ contact_id: string; role: "tenant" | "owner"; email: string | null }>(
      `SELECT DISTINCT c.id::text AS contact_id, 'tenant'::text AS role, c.email::text AS email
         FROM lease_parties lp JOIN contacts c ON c.id=lp.contact_id AND c.org_id=lp.org_id
        WHERE lp.org_id=$1 AND lp.lease_id=$2 AND lp.role IN ('primary','co_tenant') AND c.archived_at IS NULL AND NOT ${signingJoinedSql}
       UNION
       SELECT DISTINCT c.id::text, 'owner'::text, c.email::text
         FROM leases l JOIN organizations o ON o.id=l.org_id
         JOIN property_owners po ON po.property_id=l.property_id AND po.org_id=l.org_id
         JOIN contacts c ON c.id=po.owner_contact_id AND c.org_id=po.org_id
        WHERE $3 AND l.org_id=$1 AND l.id=$2 AND c.archived_at IS NULL AND NOT ${signingJoinedSql}
          AND po.effective_from <= (clock_timestamp() AT TIME ZONE o.timezone)::date
          AND (po.effective_to IS NULL OR po.effective_to > (clock_timestamp() AT TIME ZONE o.timezone)::date)
        ORDER BY 2, 1`,
      [session.orgId, input.leaseId, input.pair === "owner_tenant"]);
    // PLT-77-AC9: a contact a cancelled join left something on cannot be invited yet. Say so before phase 1 invites
    // anyone else. The database refuses that invitation as well.
    for (const party of rows.rows) {
      if (await reinviteClosedOn(c, session.orgId, party.contact_id)) throw new EsignDenied("Invitation unavailable: errors.joinInviteClosed");
      if (await cancelledEmailOn(c, session.orgId, party.contact_id)) throw new EsignDenied("Invitation unavailable: " + joinEmailTakenKey(party.role));
    }
    // MGT-172 option 1: main's signing-invite trigger refuses a live owner
    // invitation already bound to another version. Refuse a known conflict
    // before phase 1 creates any new tenant invite for the kept lease.
    // The trigger remains the authority if the binding changes after this read.
    if (deps.createRequestId && input.pair === "owner_tenant") {
      const owners = rows.rows.filter(p => p.role === "owner").map(p => p.contact_id);
      if (owners.length) {
        const bound = await c.query(
          `SELECT 1 FROM invitations WHERE org_id=$1 AND contact_id=ANY($2::uuid[])
            AND kind='owner' AND status='pending' AND expires_at>clock_timestamp()
            AND signing_version_id IS NOT NULL LIMIT 1`, [session.orgId, owners]);
        if (bound.rowCount) throw new EsignDenied("Unavailable");
      }
    }
    return { unjoined: rows.rows, preparedTerms };
  });

  if (preflight.replay) return preflight.replay;

  // A refused address stops everything, also the send from the new-lease form, before an invitation is created.
  const unjoined = preflight.unjoined.flatMap(p => realEmail(p.email) ?? []);
  if (!deps.flow) await requireListedSigners3(session, unjoined);
  // So does a used-up daily limit: every Email of this send has its slot now, or none has.
  // The new-lease form mails only the unjoined parties, after the signing has committed.
  if (deps.createMail) deps.createMail.held = await holdNotices3(session, unjoined, deps.createMail);
  const held = deps.flow || deps.createRequestId ? undefined : await esignFlowV3.holdNotices(session, input, unjoined);

  try {
    // Phase 1: create or reuse each unjoined party's MGT-160 invitation (the signing entry, MGT-158-AC17 / AC19).
    const invite = deps.invite ?? issuePortalInvite;
    for (const party of preflight.unjoined) {
      try {
        await invite(session, party.role === "tenant"
          ? { kind: "tenant", contactId: party.contact_id, pageId: input.leaseId, leaseId: input.leaseId, signing: true }
          : { kind: "owner", contactId: party.contact_id, pageId: party.contact_id, signing: true, signingLeaseId: input.leaseId }, requestOrigin);
      } catch (error) {
        // MGT-160-AC9 (pending elsewhere), timeouts and other refusals stop the send before phase 2.
        if (error instanceof FlowError) throw new EsignDenied("Invitation unavailable: " + error.key);
        throw error;
      }
    }

    // Phase 2: the send itself.
    // MGT-188-AC3: always pinned to what phase 0 read, and compared again under the lease lock.
    const pinned = { ...input, preparedTerms: preflight.preparedTerms };
    // Awaited here: the slots may go back only when the send has ended.
    return await (deps.createRequestId
      ? (deps.flow ?? esignFlowV3).send(session,pinned,deps.createRequestId,deps.createInputDigest)
      : held ? esignFlowV3.send(session, pinned, undefined, undefined, held)
      : (deps.flow ?? esignFlowV3).send(session, pinned));
  } finally {
    // Whatever did not reach the provider goes back to today's count. The new-lease form gives back its own.
    await releaseMail(held);
  }
}
