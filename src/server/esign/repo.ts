import { recordUsage, usageDedupeKey } from '../usage-events';
import type { Client } from "pg";
import { svc } from "../db";
import { leaseIdentityReady } from "../id-docs";
import { identityRequiredForSigning } from "../id-sign-gate";
import { FlowError } from "../errors";
import { ensureThread, issueMoveInInvoice, moveInHeld, validateFirstPeriodSource, type FirstPeriodLeaseSource } from "../move-in-invoice";
import { lockSigningCase, lockSigningConsentCase, lockSigningLeaseForCreate, type SigningActor } from "./lock";
import { assertCurrentArchiveCaller } from "../record-archive-caller";
import { esignEnabled } from "./access";
import { signedFile } from "./contract-files";
import {
  createCase as createDomainCase,
  createCase3 as createDomainCase3,
  type PendingSigner,
  type SigningPair,
  type SignerRole,
  transition,
  replacementLine,
  type Event,
  type Role,
  type Signer,
  type SigningCase,
  type Version,
} from "./rules";
import type { GeneratedContractProof } from "./stamp";
import { recordAudit, svcAuditScope } from "../audit-write";

export type Connection = Pick<Client, "query">;
export type TransactionRunner = <T>(
  actorId: string,
  work: (client: Connection) => Promise<T>,
) => Promise<T>;

/** The implementation must check a single-use challenge bound to this signer/version.
 * Codes are passed only to this interface and are never persisted in e-sign tables.
 * No delivery implementation is installed here.
 */
export interface EmailVerifier {
  check(input: {
    caseId: string;
    versionId: string;
    signerId: string;
    email: string;
    response: string;
  }): Promise<boolean>;
}

export type Actor = SigningActor;
export type SignerInput = {
  id: string;
  role: "owner" | "tenant";
  email: string;
  documentCheckRequired?: boolean;
};

type StoredVersion = {
  id: string;
  state: Version;
  finished: boolean;
};

type SafeEvent = Exclude<Event, {
  type: "check_identity" | "sign" | "create_version";
}>;
type EventInput<T> = T extends unknown ? Omit<T, "actorId" | "role"> : never;
export type WorkflowEvent = EventInput<SafeEvent>;
export type SignatureInput = Omit<
  Extract<Event, { type: "sign" }>,
  "type" | "actorId" | "role" | "imageRef" | "finalDigest"
> & { imageBytes: Uint8Array; finalPdfBytes?: Uint8Array };

function status(v: Version): string {
  if (v.status === "completed") return "fully_signed";
  if (v.status === "signing") return "partially_signed";
  return v.status;
}

async function digest(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes);
  const hash = await crypto.subtle.digest("SHA-256", copy);
  return Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, "0")).join("");
}

function requireValue(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

/** TEN-62: after case admission, mirror the activation gate (never an active replacement or import).
 * Only the primary can upload. A last counterparty can learn that signing must wait, never ID details. */
export async function signingPhotoGate(client: Connection, actor: Pick<Actor, "orgId" | "userId" | "kind">,
  leaseId: string, lastSigner = false): Promise<{ needsIdPhotos?: boolean; waitingForId?: boolean }> {
  if (actor.kind !== "tenant" && !lastSigner) return {};
  const lease = (await client.query<{ is_primary: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM lease_parties lp JOIN contacts c ON c.id=lp.contact_id AND c.org_id=lp.org_id
                     WHERE lp.org_id=l.org_id AND lp.lease_id=l.id AND lp.role='primary'
                       AND c.user_id=$3 AND c.archived_at IS NULL) AS is_primary
       FROM leases l WHERE l.org_id=$1 AND l.id=$2 AND l.status IN ('draft','pending_signature')
         AND l.esign_status IS DISTINCT FROM 'imported'`, [actor.orgId, leaseId, actor.userId])).rows[0];
  const primary = actor.kind === "tenant" && lease?.is_primary;
  if (!lease || (!primary && !lastSigner) || !await identityRequiredForSigning(client as Client, actor.orgId)
      || await leaseIdentityReady(client as Client, leaseId)) return {};
  return primary ? { needsIdPhotos: true } : { waitingForId: true };
}

export async function requireSigningPhotos(client: Connection, actor: Actor, leaseId: string) {
  if ((await signingPhotoGate(client, actor, leaseId)).needsIdPhotos) throw new FlowError("errors.idDocRequired");
}

/** Each operation locks the case before reading domain state. The injected runner
 * must provide a service_role transaction and set the authenticated actor claim.
 * Exception: line-identity.ts injects its owner-login withClient transaction for
 * recordLineIdentity. Its owner-only record/consume helpers cannot run as service_role.
 * That runner sets actor/org/environment claims and holds signing locks; proof,
 * signer/version projections and existing audits commit or roll back together.
 * It does not use svcOn/withUsageTransaction: identity completion emits no usage event.
 * Actor IDs and org IDs must come from the authenticated server session.
 */
export class EsignRepo {
  constructor(
    private readonly emailVerifier: EmailVerifier,
    private readonly run: TransactionRunner = svc,
    private readonly enabled: () => boolean = esignEnabled,
  ) {}

  private async lock(client: Connection, actor: Actor, caseId: string, versionId?: string, active = false) {
    return lockSigningCase(client, actor, caseId, versionId, this.enabled(), active);
  }

  private async signerState(client: Connection, actor: Actor, caseId: string, versionId: string, active = true) {
    const leaseId = await this.lock(client, actor, caseId, versionId, active);
    const { state } = await this.load(client, caseId);
    const v = state.versions.find(x => x.id === versionId);
    // Objections remain available without uploading, including before lazy binding.
    if (active && v?.v3) await requireSigningPhotos(client, actor, leaseId);
    return { state, v, leaseId };
  }

  private async role(
    client: Connection,
    actor: Actor,
    version?: Version,
    signerEvent = false,
  ): Promise<Role> {
    // B001-S3a: on a 3.0 version a signer event resolves to the actor's signer role, so a company signer (an
    // admin or manager) acts as 'company'. Staff authority for that actor is checked by the 3.0 caller
    // (b017_authorize, contract A) before this runs.
    if (signerEvent && version?.v3) {
      const own = version.signers.find((s) => s.id === actor.userId);
      if (own) return own.role;
    }
    const member = await client.query<{ role: string }>(
      `SELECT role::text FROM org_members
       WHERE org_id = $1 AND user_id = $2 AND status = 'active'`,
      [actor.orgId, actor.userId],
    );
    if (member.rows[0]?.role === "admin") return "company_admin";
    if (member.rows[0]?.role === "manager") return "company_staff";
    const signer = version?.signers.find((s) => s.id === actor.userId);
    requireValue(signer, "Actor has no signing permission");
    return signer.role;
  }

  private async company(client: Connection, actor: Actor) {
    // TODO decision: "which Condola roles = 管理團隊"; M3 uses admin/manager.
    const role = await this.role(client, actor);
    requireValue(role === "company_admin" || role === "company_staff", "Company management required");
  }

  /** Every version of the case, without its files: contract-files.ts. */
  private async load(client: Connection, caseId: string) {
    const rows = await client.query<StoredVersion>(
      `SELECT id, state, final_pdf_bytes IS NOT NULL AS finished FROM esign_versions
       WHERE case_id = $1 ORDER BY created_at, id`,
      [caseId],
    );
    const events = await client.query<{ payload: SigningCase["audit"][number] }>(
      `SELECT payload FROM esign_audit_events
       WHERE case_id = $1 AND event_type = 'domain'
       ORDER BY sequence_no`,
      [caseId],
    );
    return {
      rows: rows.rows,
      state: {
        versions: rows.rows.map((r) => r.state),
        audit: events.rows.map((r) => r.payload),
      } satisfies SigningCase,
    };
  }

  private async insertVersion(
    client: Connection,
    caseId: string,
    version: Version,
    pdf: Uint8Array,
    emails: Map<string, string | null>,
    effective?: Version,
  ) {
    requireValue(await digest(pdf) === version.documentDigest, "PDF digest mismatch");
    // B001-S3a (S3-R13): the pair is always named; legacy versions are owner_tenant.
    await client.query(
      `INSERT INTO esign_versions
       (id, case_id, body, pdf_bytes, content_digest, previous_version_id,
        supersedes_version_id, replacement_text, state, retention_until, signing_pair, sign_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'infinity',$10,$11)`,
      [
        version.id, caseId, version.body, Buffer.from(pdf), version.documentDigest,
        version.previous_version_id ?? null, version.supersedes_version_id ?? null,
        effective?.completedAt ? replacementLine(effective.completedAt) : null,
        JSON.stringify(version), version.signingPair ?? "owner_tenant", version.signBy ?? null,
      ],
    );
    for (const signer of version.signers) {
      const email = emails.get(signer.id) ?? null;
      // A 3.0 signer may have no email when LINE-linked; the DB checks that fact (esign_signer_v3_guard).
      requireValue(email || version.v3, "Signer email required");
      await client.query(
        `INSERT INTO esign_signers(version_id, id, party_role, email, state)
         VALUES ($1,$2,$3,$4,$5)`,
        [version.id, signer.id, signer.role, email, JSON.stringify(signer)],
      );
    }
  }

  private async save(
    client: Connection,
    caseId: string,
    before: SigningCase,
    after: SigningCase,
    finalPdf?: Uint8Array,
  ) {
    // Signer rows and image evidence must exist before the version is finalized.
    for (const v of after.versions) {
      const old = before.versions.find((x) => x.id === v.id);
      if (!old || JSON.stringify(old) === JSON.stringify(v)) continue;
      for (const s of v.signers) {
        const prior = old.signers.find((x) => x.id === s.id);
        if (JSON.stringify(prior) === JSON.stringify(s)) continue;
        await client.query(
          `UPDATE esign_signers SET state = $3, email_step_state = $4,
             email_step_at = $5, signed_at = $6, identity_method = coalesce(identity_method, $7)
           WHERE version_id = $1 AND id = $2`,
          [
            v.id, s.id, JSON.stringify(s), s.identity?.result ?? "pending",
            s.identity?.at ?? null, s.signature?.signedAt ?? null,
            // B001-S3a: the method is recorded with a completed 3.0 identity step (MGT-158-AC16).
            v.v3 && s.identity?.result === "completed" ? s.identity.method : null,
          ],
        );
      }
    }

    // Persist the completed replacement before changing its predecessor.
    const changed = after.versions.filter((v) => {
      const old = before.versions.find((x) => x.id === v.id);
      return old && JSON.stringify(old) !== JSON.stringify(v);
    }).sort((a, b) => Number(a.status === "superseded") - Number(b.status === "superseded"));

    for (const v of changed) {
      const old = before.versions.find((x) => x.id === v.id)!;
      const completing = v.status === "completed" && old.status !== "completed";
      if (completing) requireValue(finalPdf, "Final PDF required");
      await client.query(
        `UPDATE esign_versions SET status = $2, state = $3,
          final_pdf_bytes = CASE WHEN $4::boolean THEN $5::bytea ELSE final_pdf_bytes END,
          final_digest = $6, completed_at = $7, void_reason = $8,
          voided_by = $9, voided_at = $10 WHERE id = $1`,
        [
          v.id, status(v), JSON.stringify(v), completing,
          completing ? Buffer.from(finalPdf!) : null,
          v.finalDigest ?? null, v.completedAt ?? null, v.voidReason ?? null,
          v.voided_by ?? null, v.voided_at ?? null,
        ],
      );
    }
    for (const event of after.audit.slice(before.audit.length)) {
      await client.query(
        `INSERT INTO esign_audit_events(case_id, version_id, event_type, payload)
         VALUES ($1,$2,'domain',$3)`,
        [caseId, event.versionId, JSON.stringify(event)],
      );
    }
  }

  async createCase(actor: Actor, input: {
    caseId: string;
    leaseId: string;
    versionId: string;
    body: string;
    pdfBytes: Uint8Array;
    signers: readonly SignerInput[];
    order?: "parallel" | "sequential";
  }): Promise<SigningCase> {
    return this.run(actor.userId, async (client) => {
      await lockSigningLeaseForCreate(client,actor,input.leaseId,this.enabled());
      await this.company(client, actor);
      const state = createDomainCase({
        versionId: input.versionId,
        body: input.body,
        documentDigest: await digest(input.pdfBytes),
        signers: input.signers,
        order: input.order,
      });
      await client.query(
        `INSERT INTO esign_cases(id, org_id, lease_id, created_by, retention_until)
         VALUES ($1,$2,$3,$4,'infinity')`,
        [input.caseId, actor.orgId, input.leaseId, actor.userId],
      );
      await this.insertVersion(
        client, input.caseId, state.versions[0], input.pdfBytes,
        new Map(input.signers.map((s) => [s.id, s.email])),
      );
      await assertCurrentArchiveCaller(client,actor);
      return state;
    });
  }

  async addSigner(actor: Actor, caseId: string, versionId: string, input: SignerInput) {
    return this.run(actor.userId, async (client) => {
      await this.lock(client, actor, caseId, versionId, true);
      await this.company(client, actor);
      const loaded = await this.load(client, caseId);
      const v = loaded.state.versions.find((x) => x.id === versionId);
      requireValue(v?.status === "draft", "Only drafts accept signers");
      requireValue(!v.signers.some((s) => s.id === input.id), "Duplicate signer");
      const signer: Signer = {
        id: input.id, role: input.role, status: "pending_consent",
        documentCheckRequired: input.documentCheckRequired === true,
      };
      v.signers.push(signer);
      await client.query(
        `INSERT INTO esign_signers(version_id,id,party_role,email,state)
         VALUES ($1,$2,$3,$4,$5)`,
        [versionId, input.id, input.role, input.email, JSON.stringify(signer)],
      );
      await client.query(`UPDATE esign_versions SET state = $2 WHERE id = $1`,
        [versionId, JSON.stringify(v)]);
      await assertCurrentArchiveCaller(client,actor);
    });
  }

  async apply(actor: Actor, caseId: string, event: WorkflowEvent): Promise<SigningCase> {
    return this.run(actor.userId, async (client) => {
      const { state, v } = await this.signerState(client, actor, caseId, event.versionId, event.type !== "void" && event.type !== "object");
      const role = await this.role(client, actor, v,
        ["consent", "object", "issue_identity", "review"].includes(event.type));
      // Runtime callers cannot bypass the trusted email/image adapters.
      requireValue(
        ["send","consent","object","issue_identity","check_foreign_document","review","void"]
          .includes(event.type),
        "Use the dedicated adapter",
      );
      // The original domain calls send authority company_admin. Both M3 company
      // roles may create/send; void still receives the actual role.
      const eventRole = event.type === "send" && role === "company_staff" ? "company_admin" : role;
      const after = transition(state, { ...event, actorId: actor.userId, role: eventRole } as Event);
      await this.save(client, caseId, state, after);
      if(event.type!=='void' && event.type!=='object')await assertCurrentArchiveCaller(client,actor);
      return after;
    });
  }

  /** Dedicated LINE adapter only. DB guard consumes protected evidence in this same transaction.
   * No boolean verifier or public WorkflowEvent can bypass that guard. */
  async recordLineIdentity(actor: Actor, caseId: string, versionId: string, at: string, proof: { flowId: string; sessionId: string }) {
    return this.run(actor.userId, async (client) => {
      requireValue(actor.kind === "tenant" || actor.kind === "owner", "LINE signer unavailable");
      const { state, v } = await this.signerState(client, actor, caseId, versionId);
      requireValue(v?.v3 && v.signers.some(s => s.id === actor.userId && s.role === actor.kind), "LINE signer unavailable");
      const after = transition(state, { type: "check_identity", versionId, signerId: actor.userId,
        actorId: actor.userId, role: actor.kind, method: "line", codeMatches: true, at });
      after.audit[after.audit.length - 1].identityProof = proof;
      await this.save(client, caseId, state, after);
      await assertCurrentArchiveCaller(client, actor);
      return after;
    });
  }

  async recordEmailStep(actor: Actor, caseId: string, input: {
    versionId: string; signerId: string; at: string; response: string;
  }): Promise<SigningCase> {
    return this.run(actor.userId, async (client) => {
      const { state, v } = await this.signerState(client, actor, caseId, input.versionId);
      const role = await this.role(client, actor, v, true);
      requireValue(input.signerId === actor.userId, "Signer may act only for self");
      const row = await client.query<{ email: string }>(
        `SELECT email FROM esign_signers WHERE version_id = $1 AND id = $2`,
        [input.versionId, input.signerId],
      );
      requireValue(row.rows[0], "Unknown signer");
      const codeMatches = await this.emailVerifier.check({
        caseId, versionId: input.versionId, signerId: input.signerId,
        email: row.rows[0].email, response: input.response,
      });
      const after = transition(state, {
        type: "check_identity", versionId: input.versionId,
        signerId: input.signerId, at: input.at,
        actorId: actor.userId, role, method: "email", codeMatches,
      });
      await this.save(client, caseId, state, after);
      await assertCurrentArchiveCaller(client,actor);
      return after;
    });
  }

  async recordSignature(actor: Actor, caseId: string, input: SignatureInput) {
    return this.run(actor.userId, async (client) => {
      const { state, v, leaseId } = await this.signerState(client, actor, caseId, input.versionId);
      const role = await this.role(client, actor, v, true);
      requireValue(input.imageBytes.length >= 8, "Signature image required");
      const after = transition(state, {
        type: "sign",
        versionId: input.versionId, signerId: input.signerId, at: input.at,
        actorId: actor.userId, role, strokes: input.strokes,
        imageRef: `${input.versionId}/${input.signerId}`,
        documentDigest: input.documentDigest,
        ip: input.ip, device: input.device, userAgent: input.userAgent,
        finalDigest: input.finalPdfBytes ? await digest(input.finalPdfBytes) : undefined,
      });
      await client.query(
        `INSERT INTO esign_signature_images
         (version_id,signer_id,image_bytes,image_digest,document_digest,
          signed_at,ip_address,device_id,user_agent)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [
          input.versionId, input.signerId, Buffer.from(input.imageBytes),
          await digest(input.imageBytes), input.documentDigest, input.at,
          input.ip, input.device, input.userAgent,
        ],
      );
      const completed = after.versions.find((item) => item.id === input.versionId);
      let activationHeld = false;
      // Only a signing already underway can reach this branch. The version trigger
      // verifies this exact audit and activates atomically with the final signature.
      // Decide before saving the version and keep the unit lock through issue.
      if (completed?.status === "completed" && v?.status !== "completed" && await moveInHeld(client as Client, leaseId)) {
        const held = (await client.query<FirstPeriodLeaseSource & { id: string; creator: string }>(
          `SELECT l.id, c.created_by AS creator, l.first_period_basis, l.rent_amount_minor::text, l.currency,
                  l.start_date::text, l.end_date::text, l.rent_frequency::text, l.prorate_first_period
             FROM esign_cases c JOIN leases l ON l.org_id=c.org_id AND l.id=c.lease_id
            WHERE c.id=$1 AND c.org_id=$2 AND l.deposit_hold IS NOT NULL
              AND l.status IN ('draft','pending_signature') AND l.esign_status!='imported'`, [caseId, actor.orgId])).rows[0];
        if (held) {
          activationHeld = true;
          validateFirstPeriodSource(held, true);
          if (await identityRequiredForSigning(client as Client, actor.orgId) && !(await leaseIdentityReady(client as Client, held.id)))
            throw new FlowError("errors.idDocRequired");
          await ensureThread(client as Client, held.id);
          await recordAudit(svcAuditScope({ orgId: actor.orgId, actorUserId: actor.userId, actorRole: actor.kind }), {
            table: "leases", rowId: held.id, action: "update", eventType: "esign_lease_activated",
            newRow: { case_id: caseId, version_id: input.versionId, case_creator_id: held.creator,
              invoice_id: null, no_amount_due: true, deposit_held: true },
          }, client);
        }
      }
      await this.save(client, caseId, state, after, input.finalPdfBytes);
      if (v?.status !== "completed" && completed?.status === "completed") {
        await recordUsage(client, { orgId: actor.orgId, dimension: 'signatures', quantity: BigInt(1), occurredAt: completed.completedAt!,
          sourceTable: 'esign_versions', sourceId: input.versionId,
          dedupeKey: usageDedupeKey('signatures', 'esign_versions', input.versionId, completed.finalDigest) });
        const result = await client.query<FirstPeriodLeaseSource & { id: string; status: string; esign_status: string; created_by: string }>(
          `SELECT l.id::text, l.status::text, l.esign_status::text, l.first_period_basis,
                  l.rent_amount_minor::text, l.currency, l.start_date::text, l.end_date::text,
                  l.rent_frequency::text, l.prorate_first_period, ec.created_by::text
             FROM esign_cases ec JOIN leases l ON l.id=ec.lease_id AND l.org_id=ec.org_id
            WHERE ec.id=$1 AND ec.org_id=$2`, [caseId, actor.orgId]);
        const lease = result.rows[0];
        requireValue(lease, "Signing lease unavailable");
        // A switch change must roll back the no-charge audit with the signature.
        if (activationHeld) requireValue(lease.status === "active", "Signing lease changed");
        if (["draft", "pending_signature"].includes(lease.status) && lease.esign_status !== "imported") {
          validateFirstPeriodSource(lease, true);
          if (await identityRequiredForSigning(client as Client, actor.orgId) && !(await leaseIdentityReady(client as Client, lease.id))) throw new FlowError("errors.idDocRequired");
          await client.query(`UPDATE leases SET status='active', esign_status='fully_signed', signed_at=coalesce(signed_at,now()) WHERE id=$1 AND org_id=$2`, [lease.id, actor.orgId]);
          await ensureThread(client as Client, lease.id);
          const invoiceId = await issueMoveInInvoice(client as Client, lease.id, actor.userId);
          const invoice = await client.query<{ total_minor: string; balance_minor: string }>(
            "SELECT total_minor::text, balance_minor::text FROM invoices WHERE id=$1 AND org_id=$2",
            [invoiceId, actor.orgId],
          );
          requireValue(invoice.rows[0], "First invoice unavailable");
          await recordAudit(
            svcAuditScope({ orgId: actor.orgId, actorUserId: actor.userId, actorRole: actor.kind }),
            {
              table: "leases",
              rowId: lease.id,
              action: "update",
              eventType: "esign_lease_activated",
              newRow: {
                case_id: caseId,
                version_id: input.versionId,
                case_creator_id: lease.created_by,
                invoice_id: invoiceId,
                no_amount_due: invoice.rows[0].total_minor === "0" && invoice.rows[0].balance_minor === "0",
              },
            },
            client,
          );
        } else if (lease.status === "active" && lease.esign_status !== "imported") {
          // AC25 / PR-080 V1,V3 / B2: replacement signing on an ACTIVE lease updates only its signing summary.
          // Preserve the legal/billing date; no ID activation gate, invoice, thread or activation audit.
          await client.query(`UPDATE leases SET esign_status='fully_signed', signed_at=coalesce(signed_at,now()) WHERE id=$1 AND org_id=$2`, [lease.id, actor.orgId]);
        }
      }
      await assertCurrentArchiveCaller(client,actor);
      return after;
    });
  }

  /** B001-S3a: a 3.0 version, as a new case or as a re-send in the lease's existing case (after a void or an
   * expiry; the DB allows only one open signing per lease). The caller holds the lease lock and has run contract A. */
  async createCase3(actor: Actor, input: {
    caseId: string;
    newCase: boolean;
    leaseId: string;
    versionId: string;
    previousVersionId: string | null;
    body: string;
    pdfBytes: Uint8Array;
    signingPair: SigningPair;
    signBy: string;
    leaseTerms?: string;
    signers: ReadonlyArray<{ id: string; role: SignerRole; email: string | null; documentCheckRequired: boolean;
      contactId?: string; identityMethods: ("email" | "line")[]; represents?: { orgId: string; name: string } }>;
    pending: readonly PendingSigner[];
  }): Promise<SigningCase> {
    return this.run(actor.userId, async (client) => {
      await this.company(client, actor);
      const fresh = createDomainCase3({
        versionId: input.versionId, body: input.body, documentDigest: await digest(input.pdfBytes),
        signingPair: input.signingPair, signBy: input.signBy, signers: input.signers, pending: input.pending,
      }).versions[0];
      if (input.previousVersionId) fresh.previous_version_id = input.previousVersionId;
      fresh.initiatedBy = actor.userId;
      if (input.leaseTerms) fresh.leaseTerms = input.leaseTerms;
      if (input.newCase) {
        await client.query(
          `INSERT INTO esign_cases(id, org_id, lease_id, created_by, retention_until)
           VALUES ($1,$2,$3,$4,'infinity')`,
          [input.caseId, actor.orgId, input.leaseId, actor.userId],
        );
      }
      await this.insertVersion(client, input.caseId, fresh, input.pdfBytes,
        new Map(input.signers.map((s) => [s.id, s.email ? s.email.toLowerCase() : null])));
      await assertCurrentArchiveCaller(client, actor);
      return (await this.load(client, input.caseId)).state;
    });
  }

  /** B001-S3a lazy bind (MGT-158-AC17/AC19): a joined party who was pending at send becomes a signer. Runs
   * after the case lock; the contact row and, for an owner, the property's ownership rows are then locked
   * FOR SHARE so an archive or ownership end cannot commit under the bind (S3A-R06). The DB re-checks every fact. */
  async bindPending(actor: Actor, caseId: string, versionId: string, input: {
    contactId: string; role: "owner" | "tenant"; email: string | null; identityMethods: ("email" | "line")[]; at: string;
  }) {
    return this.run(actor.userId, async (client) => {
      await lockSigningConsentCase(client, actor, caseId, versionId, this.enabled(), true);
      await client.query("SELECT 1 FROM contacts WHERE id=$1 AND org_id=$2 FOR SHARE", [input.contactId, actor.orgId]);
      if (input.role === "owner") {
        await client.query(
          `SELECT 1 FROM property_owners po JOIN esign_cases ec ON ec.id=$1 AND ec.org_id=po.org_id
             JOIN leases l ON l.id=ec.lease_id AND l.org_id=ec.org_id AND l.property_id=po.property_id
            WHERE po.org_id=$2 FOR SHARE OF po`, [caseId, actor.orgId]);
      }
      const { state } = await this.load(client, caseId);
      const after = transition(state, {
        type: "bind", versionId, signerId: actor.userId, actorId: actor.userId, role: input.role,
        at: input.at, contactId: input.contactId, identityMethods: input.identityMethods,
      });
      const signer = after.versions.find((v) => v.id === versionId)!.signers.find((s) => s.id === actor.userId)!;
      await client.query(
        `INSERT INTO esign_signers(version_id, id, party_role, email, state) VALUES ($1,$2,$3,$4,$5)`,
        [versionId, actor.userId, signer.role, input.email ? input.email.toLowerCase() : null, JSON.stringify(signer)],
      );
      await this.save(client, caseId, state, after);
      await assertCurrentArchiveCaller(client, actor);
      return after;
    });
  }

  /** Completion and predecessor supersession occur atomically with the last
   * signature. This method only returns that already-finalized artifact.
   */
  async finalize(actor: Actor, caseId: string, versionId: string) {
    return this.run(actor.userId, async (client) => {
      await this.lock(client, actor, caseId, versionId);
      const loaded = await this.load(client, caseId);
      const row = loaded.rows.find((x) => x.id === versionId);
      requireValue(row, "Unknown version");
      await this.role(client, actor, row.state);
      requireValue(row.state.status === "completed" && row.finished, "Both parties must sign");
      return { bytes: new Uint8Array(await signedFile(client, caseId, versionId)), digest: row.state.finalDigest! };
    });
  }

  async voidUnsigned(actor: Actor, caseId: string, versionId: string, reason: string, at: string) {
    return this.apply(actor, caseId, { type: "void", versionId, reason, at });
  }

  /** PLT-77-AC3, inside the caller's transaction. The caller has admitted a live administrator and holds the
   * lease, the case and the version. There is no rollout check: signing that has been switched off since must
   * not keep a wrong person's access open. */
  async voidLocked(client: Connection, administrator: string, caseId: string, versionId: string, reason: string, at: string) {
    const { state } = await this.load(client, caseId);
    const after = transition(state, { type: "void", versionId, reason, at, actorId: administrator, role: "company_admin" });
    await this.save(client, caseId, state, after);
  }

  /** Starts a replacement; the existing effective version stays fully signed. */
  async supersede(actor: Actor, caseId: string, input: {
    previousVersionId: string;
    newVersionId: string;
    body: string;
    pdfBytes: Uint8Array;
    documentProof?: GeneratedContractProof;
    at: string;
  }): Promise<SigningCase> {
    return this.run(actor.userId, async (client) => {
      await this.lock(client, actor, caseId, input.previousVersionId, true);
      await this.company(client, actor);
      const { state } = await this.load(client, caseId);
      const after = transition(state, {
        type: "create_version", versionId: input.previousVersionId,
        actorId: actor.userId, role: "company_admin", at: input.at,
        newVersionId: input.newVersionId, body: input.body,
        documentDigest: await digest(input.pdfBytes), documentProof: input.documentProof,
      });
      const fresh = after.versions.find((v) => v.id === input.newVersionId)!;
      const emails = await client.query<{ id: string; email: string }>(
        `SELECT id, email FROM esign_signers WHERE version_id = $1`,
        [input.previousVersionId],
      );
      await this.insertVersion(
        client, caseId, fresh, input.pdfBytes,
        new Map(emails.rows.map((s) => [s.id, s.email])),
        after.versions.find((v) => v.id === fresh.supersedes_version_id),
      );
      await this.save(client, caseId, state, after);
      await assertCurrentArchiveCaller(client,actor);
      return after;
    });
  }
}
