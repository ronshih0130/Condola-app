/** MGT-172 createLease-only adapter. The PDF and signer choices are the reviewed
 * B001-S3a inputs, not an invented default contract. */
import { createHash } from "node:crypto";
import { PDFDocument } from "pdf-lib";
import { svc } from "../db";
import type { Session } from "../types";
import { guardEffectiveSession } from "../b017-custom-role-governance";
import { requireManagement } from "./access";
import { FlowError } from "../errors";
import { validateForeignKeys } from "./send-preflight";
import { sendSigning3 } from "./send3";
import type { SendInput3 } from "./v3";
import { deliverCreateSigning, type CreateSigningResult } from "./create-signing-state";
import type { MailOptions3 } from "./mail-v3";
import { releaseMail } from "../mail";

export type LeaseCreateSigningInput = Omit<SendInput3, "leaseId"> & { coTenantContactIds?: string[] };
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

/** The idempotency receipt pins the reviewed document and signer choices. A
 * changed payload cannot become the signing for an earlier create request. */
export function leaseCreateSigningDigest(input:LeaseCreateSigningInput) {
  return createHash("sha256").update(JSON.stringify({
    pair:input.pair, companySignerId:input.companySignerId?.toLowerCase()??null,
    signBy:input.signBy??null, foreign:[...new Set(input.foreign.map(id=>id.toLowerCase()))].sort(),
    coTenantContactIds:[...new Set((input.coTenantContactIds??[]).map(id=>id.toLowerCase()))].sort(),
    pdf: createHash("sha256").update(input.pdf).digest("hex"),
  })).digest("hex");
}

/** Validate before the lease write. No legal document, signer pair or party
 * settings are synthesized. Existing clients are not read by the OFF branch. */
export async function validateLeaseCreateSigning(input: LeaseCreateSigningInput | undefined, newTenant = false): Promise<LeaseCreateSigningInput> {
  if (!input || !(input.pdf instanceof Uint8Array) || input.pdf.length === 0 || input.pdf.length > 7*1024*1024
    || new TextDecoder().decode(input.pdf.slice(0,5)) !== "%PDF-"
    || (input.pair !== "company_tenant" && input.pair !== "owner_tenant")
    || (input.companySignerId !== undefined && (typeof input.companySignerId !== "string" || !uuid.test(input.companySignerId)))
    || (input.signBy !== undefined && (typeof input.signBy !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(input.signBy)))
    || (input.coTenantContactIds !== undefined && (!Array.isArray(input.coTenantContactIds) || !input.coTenantContactIds.every(id=>typeof id==="string" && uuid.test(id)))))
    throw new FlowError("errors.required");
  try { validateForeignKeys(input.foreign, newTenant); } catch { throw new FlowError("errors.required"); }
  const pages = await PDFDocument.load(input.pdf).then(d=>d.getPageCount(),()=>0);
  if (pages < 1 || pages > 100) throw new FlowError("errors.required");
  return input;
}

// Spec-Change: MGT-172
/** Internal completion of an already committed start;
 * no business read, provider call, or renewed authority. A denial can settle
 * even if the caller's permission or flag has changed since the lease commit. */
async function settleCreateSigning(orgId:string,leaseId:string,requestId:string,digest:string,state:CreateSigningResult["state"]) {
  await svc(null, async c => {
    await c.query(`UPDATE app.mgt172_create_signing SET outcome=$5,settled_at=clock_timestamp()
      WHERE org_id=$1 AND lease_id=$2 AND request_id=$3 AND input_digest=$4
        AND started_at IS NOT NULL AND outcome IS NULL`, [orgId,leaseId,requestId,digest,state]);
  });
}

// Spec-Change: MGT-172 — the original lease transaction reserves the sole
// attempt under its lease-key advisory lock. A replay never acquires a signing
// lock, even if the original caller crashed before phase 0.
export async function runLeaseCreateSigning(session: Session, leaseId: string, requestId: string,
  signing: LeaseCreateSigningInput, replay: boolean, mail: MailOptions3 = {}, mappedForeign?: readonly string[]): Promise<CreateSigningResult> {
  const digest = leaseCreateSigningDigest(signing);
  if (replay) return deliverCreateSigning(session,leaseId,requestId,digest,true,mail);
  let result: CreateSigningResult = {state:"unavailable"};
  const createMail = {...mail};
  try {
    session = await guardEffectiveSession(session, "leases.edit");
    requireManagement(session);
    try {
      await sendSigning3(session,{...signing,foreign:mappedForeign ?? signing.foreign,leaseId},"",{createRequestId:requestId,createInputDigest:digest,createMail});
      result = await deliverCreateSigning(session,leaseId,requestId,digest,false,createMail);
    } finally {
      await releaseMail(createMail.held);
    }
  } catch {
    // Refusals and failures already map to unavailable in createLease.
    // Only settle the private receipt; never retry a business phase here.
  }
  await settleCreateSigning(session.orgId,leaseId,requestId,digest,result.state);
  return result;
}
