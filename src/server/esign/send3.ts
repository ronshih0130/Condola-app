/**
 * B001-S3a send (design r1 §4): phase 0 read-only check, phase 1 invitations, phase 2 the send transaction.
 * Phase 1 calls issuePortalInvite exactly as the MGT-160 card does, each call in its own transaction and lock
 * order (contact advisory lock → contact → invitations). It never shares a transaction with the e-sign locks.
 */
import { guardEffectiveSession } from "../b017-custom-role-governance";
import { PDFDocument } from "pdf-lib";
import { svc } from "../db";
import { FlowError } from "../errors";
import { issuePortalInvite } from "../portal-invite";
import type { Session } from "../types";
import { EsignDenied, EsignUnavailable, esignEnabled, requireEsign, requireManagement } from "./access";
import { requireSelfManagingSigner } from "./self-signer3";
import { signingDeadline3 } from "./deadline3";
import { joinedContactSql, readCreateSigningOn } from "./create-signing-state";
import { roomInviteEnabledOn } from "../portal-tenant-gate";
import { assertCurrentArchiveCaller } from "../record-archive-caller";
import { esignFlowV3, type EsignFlowV3, type SendInput3 } from "./v3";

type Invite = typeof issuePortalInvite;

export async function sendSigning3(
  session: Session,
  input: SendInput3,
  requestOrigin: string,
  deps: { flow?: EsignFlowV3; invite?: Invite; enabled?: () => boolean; run?: typeof svc; createRequestId?: string; createInputDigest?: string } = {},
) {
  session = await guardEffectiveSession(session, "leases.edit");
  const enabled = deps.enabled?.() ?? esignEnabled();
  requireEsign(session, enabled);
  requireManagement(session);
  if (input.pair !== "company_tenant" && input.pair !== "owner_tenant") throw new EsignDenied("Signing pair required");
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(input.leaseId)) throw new EsignDenied("Unavailable");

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
    const org = await c.query<{ v3: boolean }>("SELECT app.org_brand_v3_effective($1::uuid) AS v3", [session.orgId]);
    if (org.rows[0]?.v3 !== true) throw new EsignUnavailable("3.0 signing unavailable");
    await requireSelfManagingSigner(c, session, input);
    await signingDeadline3(c, session.orgId, input.signBy, new Date().toISOString());
    const lease = await c.query<{ open: boolean; signed: boolean; paper: boolean; tenants: number; owners: number }>(
      `SELECT EXISTS (SELECT 1 FROM esign_versions v JOIN esign_cases ec ON ec.id=v.case_id WHERE ec.lease_id=l.id AND ec.org_id=l.org_id
                AND v.status IN ('draft','sent','partially_signed') AND (v.sign_by IS NULL OR v.sign_by > clock_timestamp())) AS open,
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
         FROM leases l WHERE l.id=$1 AND l.org_id=$2`, [input.leaseId, session.orgId]);
    const facts = lease.rows[0];
    if (!facts) throw new EsignDenied("Unavailable");
    if (facts.open) throw new EsignDenied("Online signing already open");
    if (facts.signed) throw new EsignDenied("Lease already signed");
    if (facts.paper) throw new EsignDenied("Paper contract recorded");
    if (facts.tenants < 1) throw new EsignDenied("Tenant required");
    if (input.pair === "owner_tenant" && facts.owners < 1) throw new EsignDenied("Owner required");
    if (input.pair === "company_tenant") {
      const signer = input.companySignerId ?? session.userId;
      const ok = await c.query<{ ok: boolean }>("SELECT app.b001s3a_company_signer_ok($1::uuid,$2::uuid) AS ok", [session.orgId, signer]);
      if (ok.rows[0]?.ok !== true) throw new EsignDenied("Signer not eligible: company");
    }
    const useJoinedPredicate = Boolean(deps.createRequestId) || await roomInviteEnabledOn(c, session.orgId);
    const unjoined = useJoinedPredicate ? `NOT ${joinedContactSql("c")}` : "c.user_id IS NULL";
    const rows = await c.query<{ contact_id: string; role: "tenant" | "owner" }>(
      `SELECT DISTINCT c.id::text AS contact_id, 'tenant'::text AS role
         FROM lease_parties lp JOIN contacts c ON c.id=lp.contact_id AND c.org_id=lp.org_id
        WHERE lp.org_id=$1 AND lp.lease_id=$2 AND lp.role IN ('primary','co_tenant') AND c.archived_at IS NULL AND ${unjoined}
       UNION
       SELECT DISTINCT c.id::text, 'owner'::text
         FROM leases l JOIN organizations o ON o.id=l.org_id
         JOIN property_owners po ON po.property_id=l.property_id AND po.org_id=l.org_id
         JOIN contacts c ON c.id=po.owner_contact_id AND c.org_id=po.org_id
        WHERE $3 AND l.org_id=$1 AND l.id=$2 AND c.archived_at IS NULL AND ${unjoined}
          AND po.effective_from <= (clock_timestamp() AT TIME ZONE o.timezone)::date
          AND (po.effective_to IS NULL OR po.effective_to > (clock_timestamp() AT TIME ZONE o.timezone)::date)
        ORDER BY 2, 1`,
      [session.orgId, input.leaseId, input.pair === "owner_tenant"]);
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
    return { unjoined: rows.rows };
  });

  if (preflight.replay) return preflight.replay;

  // Phase 1: create or reuse each unjoined party's MGT-160 invitation (the signing entry, MGT-158-AC17 / AC19).
  const invite = deps.invite ?? issuePortalInvite;
  for (const party of preflight.unjoined) {
    try {
      await invite(session, party.role === "tenant"
        ? { kind: "tenant", contactId: party.contact_id, pageId: input.leaseId, leaseId: input.leaseId, signing: true }
        : { kind: "owner", contactId: party.contact_id, pageId: party.contact_id, signing: true }, requestOrigin);
    } catch (error) {
      // MGT-160-AC9 (pending elsewhere), timeouts and other refusals stop the send before phase 2.
      if (error instanceof FlowError) throw new EsignDenied("Invitation unavailable: " + error.key);
      throw error;
    }
  }

  // Phase 2: the send itself.
  return deps.createRequestId
    ? (deps.flow ?? esignFlowV3).send(session,input,deps.createRequestId,deps.createInputDigest)
    : (deps.flow ?? esignFlowV3).send(session, input);
}
