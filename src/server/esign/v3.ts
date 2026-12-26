/**
 * B001-S3a: the 3.0 e-sign back end (design: condola-hub 20-build/receipts/b001-s3a/design-note-r1.md + r2).
 * Stories MGT-158-AC1…AC19, TEN-60-AC1…AC8, OWN-37-AC1…AC4.
 *
 * Only session evidence enters this boundary: no actor, org, role, clock or identity result comes from a payload.
 * B001-S3a-mail: approved copy + live-only env kill switch gate the synchronous production mail adapter.
 */
import { joinedContactSql, signingJoinedSql, readCreateSigningOn, persistCreateSigningOn, queueJoinedSigningNoticeOn } from "./create-signing-state";
import { ownerPrivacy } from "../auth";
import { cancelledEmailOn, joinEmailTakenKey } from "../join-email";
import { brandV3ReadForOrg } from "../brand-v3";
import { maskSignerEmail3, signerState3 } from "../../lib/esign-signer-v3";
import { isIP } from "node:net";
import { PDFDocument } from "pdf-lib";
import { depositHoldEnabled, svc } from "../db";
import { roomInviteEnabledOn } from "../portal-tenant-gate";
import { admitFreshLeaseAncestry } from "../record-archive-admission";
import { paperContractAvailableFor, paperContractView3 } from "../paper-contract-v3";
import { portalInviteOrigin, portalInviteUrl, readPortalTokenForSigning, bindPortalInviteForSigning } from "../portal-invite";
import { dispatchMail3, holdNotices3, reserveNotices3, mailAvailable3, mailEnabled3, mailCopy3, renderMail3, codeMailOutcome3, MailDispatchError3, signingMailDeadline3, type MailOptions3 } from "./mail-v3";
import type { Session } from "../types";
import { mailLimited, type MailHold, type MailMessage } from "../mail";
import { EsignDenied, EsignUnavailable, esignEnabled, management, requireEsign, requireEsignOrganization, requireManagement } from "./access";
import { preserveSigningFailure } from "./failure-v3";
import { OWNER_SIGNING_MAIL_PATH, SIGNING_MAIL_PATH } from "../../lib/signing-mail";
import { requireSelfManagingSigner } from "./self-signer3";
import { SIGNING_TERMS_SQL, checkSigningTerms, signingTermsOn, TERMS_CORRECTED } from "./lease-terms";
import { originalFile, pageCount } from "./contract-files";
import { signingDeadline3 } from "./deadline3";
import { contractVersionDigest } from "./document";
import { emailCodeV3, matchesEmailCodeV3 } from "./email-v3";
import { signaturePng } from "./evidence";
import { defaultFont } from "./flow";
import { currentSigningPartySql, lockSigningCase, lockSigningConsentCase, lockSigningLeaseForCreate } from "./lock";
import { EsignRepo, requireSigningPhotos, signingPhotoGate, type Connection, type TransactionRunner } from "./repo";
import { requireReviewDelivery } from "./review";
import { waitingForAfter, type PendingSigner, type SigningPair, type Stroke, type Version } from "./rules";
import { stampSignature } from "./stamp";

export type SendInput3 = {
  leaseId: string;
  /** Required on prepared forms. Immediate internal sends have no earlier form. */
  preparedTerms?: string;
  /** MGT-158-AC1: required; there is no default on the 3.0 path. */
  pair: SigningPair;
  /** MGT-158-AC6: defaults to the sender for company_tenant. */
  companySignerId?: string;
  pdf: Uint8Array;
  /** MGT-158-AC22/AC24: org-local YYYY-MM-DD; omitted defaults to send date + 30. */
  signBy?: string;
  /** MGT-158-AC9: 外籍人士 rows, as tenant/owner contact ids or the company signer's user id. */
  foreign: readonly string[];
};
export type StepCommand3 =
  | { type: "consent" | "object" | "email" | "review"; caseId: string; versionId: string }
  | { type: "confirm"; caseId: string; versionId: string; response: string }
  | { type: "document"; caseId: string; versionId: string; signerId: string; documentType: "passport" | "residence_permit" }
  | { type: "void"; caseId: string; versionId: string; reason: string }
  | { type: "sign"; caseId: string; versionId: string; strokes: readonly Stroke[]; digest: string; ip: string; userAgent: string };

type Dependencies = MailOptions3 & {
  enabled?: () => boolean;
  run?: TransactionRunner;
  font?: () => Promise<Uint8Array>;
  secret?: string;
  now?: () => Date;
};
type Party = { contactId: string; userId: string | null; name: string; email: string | null; loginEmail: string | null; lineLinked: boolean; staff: boolean };
type StoredRow = { state: Version; sign_by: Date | null; status: string };

const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const MINTED = /^portal-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}@demo\.condola\.local$/;
function ensure(value: unknown, message = "Unavailable"): asserts value {
  if (!value) throw new EsignDenied(message);
}
function uuid(value: unknown) {
  ensure(typeof value === "string" && UUID.test(value));
  return value as string;
}
export const realEmail = (value: string | null | undefined) => {
  const v = (value ?? "").trim().toLowerCase();
  return v && !MINTED.test(v) && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v) ? v : null;
};
const methods = (email: string | null, line: boolean) =>
  [...(email ? ["email" as const] : []), ...(line ? ["line" as const] : [])];

function lastSigner(state: Version, signerId: string) {
  return !state.pendingSigners?.length && state.signers.every(s => s.id === signerId || s.status === "completed");
}

/** Shared by the reads and commands below and by 今天's one read (today-reads.ts). Arguments are SQL parameters. */
export const liveSessionSql = (id: string, user: string) =>
  `SELECT 1 FROM auth_sessions WHERE id=${id}::uuid AND user_id=${user}::uuid AND revoked_at IS NULL AND expires_at > clock_timestamp()`;
export const signingMemberSql = (org: string, user: string) =>
  `SELECT m.role::text, app.b056_member_paused(m.org_id, m.user_id) AS paused FROM org_members m
        WHERE m.org_id=${org} AND m.user_id=${user} AND m.status='active'`;
export const SIGNING_AUTHORIZE_SQL = "SELECT public.b017_authorize($1::uuid,$2::uuid,$3::uuid,'leases.edit',false)";
/** MGT-210: one open signing on 今天. `mine` = the viewer has to sign for the company; `companySigner` = a colleague has to;
 * `missing` = the tenants and owners who have not signed, joined or not. */
export type OpenSigningRow = { leaseId: string; versionId: string; place: string; tenantName: string | null; signBy: string; timezone: string;
  mine: boolean; companySigner: string | null; missing: { role: "tenant" | "owner"; name: string | null }[] };
/** A signing (alias v) that people can still sign now. */
export const OPEN_VERSION_SQL = `v.state->>'v3'='true' AND v.status IN ('sent','partially_signed')
            AND v.sign_by > clock_timestamp() AND coalesce(v.state->'halted','null'::jsonb)='null'::jsonb`;
/** $1 org, $2 the viewer: every signing of the company that somebody still has to sign, the viewer's own first. */
export const OPEN_SIGNINGS_SQL = `SELECT ec.lease_id::text AS "leaseId", v.id::text AS "versionId", concat_ws(' ', p.name, u.label, r.label) AS place,
                (SELECT string_agg(tc.display_name, '、' ORDER BY lp.role, tc.id) FROM lease_parties lp
                   JOIN contacts tc ON tc.id=lp.contact_id AND tc.org_id=lp.org_id
                  WHERE lp.lease_id=l.id AND lp.org_id=l.org_id AND lp.role IN ('primary','co_tenant') AND tc.archived_at IS NULL) AS "tenantName",
                v.state->>'signBy' AS "signBy", o.timezone, coalesce(company.id=$2, false) AS mine,
                CASE WHEN company.id<>$2 THEN company.name END AS "companySigner", others.missing
           FROM esign_versions v JOIN esign_cases ec ON ec.id=v.case_id JOIN organizations o ON o.id=ec.org_id
           JOIN leases l ON l.id=ec.lease_id AND l.org_id=ec.org_id
           JOIN properties p ON p.id=l.property_id AND p.org_id=l.org_id
           JOIN units u ON u.id=l.unit_id AND u.org_id=l.org_id
           LEFT JOIN rooms r ON r.id=l.target_room_id AND r.org_id=l.org_id
           LEFT JOIN LATERAL (SELECT s.id, coalesce(btrim(pr.display_name),'') AS name FROM esign_signers s JOIN profiles pr ON pr.id=s.id
             WHERE s.version_id=v.id AND s.party_role='company' AND s.signed_at IS NULL ORDER BY s.id LIMIT 1) company ON true
           CROSS JOIN LATERAL (SELECT coalesce(jsonb_agg(jsonb_build_object('role', w.role, 'name', c.display_name) ORDER BY w.role DESC, c.display_name, c.id), '[]'::jsonb) AS missing
             FROM (SELECT s.party_role AS role, s.state->>'contactId' AS contact FROM esign_signers s
                    WHERE s.version_id=v.id AND s.party_role IN ('tenant','owner') AND s.signed_at IS NULL
                   UNION SELECT w->>'role', w->>'contactId'
                     FROM jsonb_array_elements(CASE WHEN jsonb_typeof(v.state->'pendingSigners')='array' THEN v.state->'pendingSigners' ELSE '[]'::jsonb END) w) w
             LEFT JOIN contacts c ON c.id=CASE WHEN w.contact ~ '^[0-9a-f-]{36}$' THEN w.contact::uuid END AND c.org_id=ec.org_id) others
          WHERE ec.org_id=$1 AND ${OPEN_VERSION_SQL}
            AND (company.id IS NOT NULL OR jsonb_array_length(others.missing)>0)
          ORDER BY mine DESC, v.sign_by, v.id LIMIT 200`;

// Finish the independent read first, but surface a failure only after the original access checks.
async function tenantNameSetting(session: Session) {
  if (session.kind !== "owner") return () => false;
  try {
    const { showName } = await ownerPrivacy(session.orgId);
    return () => showName;
  } catch (error) { return () => { throw error; }; }
}

export class EsignFlowV3 {
  private run: TransactionRunner;
  constructor(private deps: Dependencies = {}) {
    const run = deps.run ?? svc;
    this.run = (actor, work) => run(actor, async c => {
      try { return await work(c); } catch (error) { return preserveSigningFailure(error); }
    });
  }
  private enabled() { return this.deps.enabled?.() ?? esignEnabled(); }
  private now() { return (this.deps.now?.() ?? new Date()).toISOString(); }

  /** Shared effective-v3 predicate; the DB CHECK ensures v3 orgs also carry org v2. */
  private async v3Org(c: Connection, session: Session) {
    const enabled = await brandV3ReadForOrg(session.orgId, undefined, async orgId =>
      (await c.query<{ v2: unknown; v3: unknown }>(
        "SELECT feature_flags->'brand_v2' AS v2, feature_flags->'brand_v3' AS v3 FROM organizations WHERE id=$1", [orgId])).rows[0]);
    if (!enabled) throw new EsignUnavailable("3.0 signing unavailable");
  }
  /** Contract B (code r1 BLOCKING 2): the session row is still live, checked after every lock wait and in every
   * reader, so a revoked or expired session neither acts nor reads. Staff sessions also pass b017_authorize. */
  private async liveSession(c: Connection, session: Session) {
    const row = await c.query(
      liveSessionSql("$1", "$2"),
      [uuid(session.sessionId), session.userId]);
    ensure(row.rowCount === 1, "Session ended");
  }
  /** Contract A (design r1 §5.2): native role, membership not paused, and b017_authorize after the business locks. */
  private async staff(c: Connection, session: Session, admin = false) {
    requireManagement(session, admin);
    const row = await c.query<{ role: string; paused: boolean }>(
      signingMemberSql("$1", "$2"), [session.orgId, session.userId]);
    ensure(row.rows[0]?.role === session.role && !row.rows[0].paused, "Membership changed");
    await c.query(SIGNING_AUTHORIZE_SQL,
      [session.orgId, session.userId, uuid(session.sessionId)]);
  }
  private repo(c: Connection, at: string) {
    return new EsignRepo({
      check: async (input) => {
        const row = await c.query<{ state: Version }>("SELECT state FROM esign_versions WHERE id=$1", [input.versionId]);
        const challenge = row.rows[0]?.state.signers.find((s) => s.id === input.signerId)?.emailChallenge;
        if (!challenge || Date.parse(challenge.expiresAt) <= Date.parse(at)) return false;
        const expected = await emailCodeV3({ caseId: input.caseId, versionId: input.versionId, signerId: input.signerId,
          email: input.email, issuedAt: challenge.issuedAt }, this.deps.secret);
        return matchesEmailCodeV3(expected, input.response);
      },
    }, async (_actor, work) => work(c), () => this.enabled());
  }
  private async facts(c: Connection, orgId: string, userId: string) {
    const row = await c.query<{ login_email: string | null; line_linked: boolean }>(
      "SELECT login_email, line_linked FROM app.b001s3a_signer_facts($1::uuid,$2::uuid)", [orgId, userId]);
    return { loginEmail: row.rows[0]?.login_email ?? null, lineLinked: row.rows[0]?.line_linked === true };
  }
  /** Current tenant contacts (MGT-158-AC18) or current owner contacts (S3-R17), as DB facts. */
  private async parties(c: Connection, orgId: string, leaseId: string, role: "tenant" | "owner"): Promise<Party[]> {
    const user = `CASE WHEN ${signingJoinedSql} THEN c.user_id::text END`;
    const sql = role === "tenant"
      ? `SELECT DISTINCT c.id::text AS contact_id, ${user} AS user_id, c.display_name AS name, c.email::text AS email
           FROM lease_parties lp JOIN contacts c ON c.id=lp.contact_id AND c.org_id=lp.org_id
          WHERE lp.org_id=$1 AND lp.lease_id=$2 AND lp.role IN ('primary','co_tenant') AND c.archived_at IS NULL`
      : `SELECT DISTINCT c.id::text AS contact_id, ${user} AS user_id, c.display_name AS name, c.email::text AS email
           FROM leases l JOIN organizations o ON o.id=l.org_id
           JOIN property_owners po ON po.property_id=l.property_id AND po.org_id=l.org_id
           JOIN contacts c ON c.id=po.owner_contact_id AND c.org_id=po.org_id
          WHERE l.org_id=$1 AND l.id=$2 AND c.archived_at IS NULL
            AND po.effective_from <= (clock_timestamp() AT TIME ZONE o.timezone)::date
            AND (po.effective_to IS NULL OR po.effective_to > (clock_timestamp() AT TIME ZONE o.timezone)::date)`;
    const rows = await c.query<{ contact_id: string; user_id: string | null; name: string; email: string | null }>(sql, [orgId, leaseId]);
    const out: Party[] = [];
    for (const r of rows.rows.sort((a, b) => a.contact_id.localeCompare(b.contact_id))) {
      const f = r.user_id ? await this.facts(c, orgId, r.user_id) : { loginEmail: null, lineLinked: false };
      const staff = r.user_id ? (await c.query(
        "SELECT 1 FROM org_members WHERE org_id=$1 AND user_id=$2 AND status='active' AND role IN ('admin','manager')",
        [orgId, r.user_id])).rowCount !== 0 : false;
      out.push({ contactId: r.contact_id, userId: r.user_id, name: r.name, email: realEmail(r.email), ...f, staff });
    }
    return out;
  }

  // Eligibility is independent of provider readiness: an unavailable enabled transport
  // must fail inside phase 2, not silently convert the send into in-app-only delivery.
  private noticesAdmitted(session: Session) {
    return mailEnabled3(session) && !!mailCopy3("signing", this.deps)
      && new URL(portalInviteOrigin("")).protocol === "https:";
  }

  /** Where a daily limit applies: a slot for everyone phase 2 will mail, or a refusal, before phase 1 creates an
   * invitation. `unjoined` comes from phase 0. Phase 2 pays with these slots and reserves again for anyone new. */
  async holdNotices(session: Session, input: SendInput3, unjoined: string[]): Promise<MailHold | undefined> {
    if (!mailLimited() || this.deps.mail || !this.noticesAdmitted(session)) return undefined;
    const joined = await this.run(session.userId, async (c) => {
      const out: (string | null)[] = [];
      for (const role of input.pair === "owner_tenant" ? ["tenant", "owner"] as const : ["tenant"] as const)
        for (const p of await this.parties(c, session.orgId, uuid(input.leaseId), role))
          if (p.userId && p.userId !== session.userId) out.push(realEmail(p.email ?? p.loginEmail));
      const company = input.pair === "company_tenant" ? uuid(input.companySignerId ?? session.userId) : session.userId;
      if (company !== session.userId) out.push(realEmail((await this.facts(c, session.orgId, company)).loginEmail));
      return out.flatMap(email => email ?? []);
    });
    return holdNotices3(session, [...unjoined, ...joined], this.deps);
  }

  /**
   * Phase 2 of the send (design r1 §4): one svc transaction in the global order (archive → lease → case →
   * version). Phase 1 (`sendSigning3` in send3.ts) has already created or reused each unjoined party's
   * MGT-160 invitation through issuePortalInvite.
   */
  async send(session: Session, input: SendInput3, createRequestId?: string, createInputDigest?: string, held?: MailHold) {
    requireEsign(session, this.enabled());
    requireManagement(session);
    const noticesAdmitted = this.noticesAdmitted(session);
    const notices: { message: MailMessage; options: MailOptions3 }[] = [];
    return this.run(session.userId, async (c) => {
      const leaseId = uuid(input.leaseId);
      await lockSigningLeaseForCreate(c, session, leaseId, this.enabled());
      await this.v3Org(c, session);
      await this.staff(c, session);
      if (createRequestId) {
        const receipt = await readCreateSigningOn(c,session.orgId,leaseId,createRequestId,true);
        ensure(receipt && createInputDigest && receipt.input_digest===createInputDigest, "Signing receipt unavailable");
        if (receipt.version_id && receipt.case_id) return {leaseId,caseId:receipt.case_id,versionId:receipt.version_id};
        ensure(receipt.started_at && receipt.outcome === null, "Signing receipt unavailable");
      }
      const leaseTerms = await signingTermsOn(c, session.orgId, leaseId);
      if (input.preparedTerms !== undefined) checkSigningTerms(input.preparedTerms, leaseTerms);
      const at = this.now(); // Send clock after lock waits; also persisted in state.sentNotice.
      ensure(input.pair === "company_tenant" || input.pair === "owner_tenant", "Signing pair required");
      await requireSelfManagingSigner(c, session, input);
      const signBy = await signingDeadline3(c, session.orgId, input.signBy, at);
      ensure(input.pdf.length > 0 && input.pdf.length <= 7 * 1024 * 1024, "PDF size");
      ensure(new TextDecoder().decode(input.pdf.slice(0, 5)) === "%PDF-", "PDF required");
      const pages = (await PDFDocument.load(input.pdf)).getPageCount();
      ensure(pages > 0 && pages <= 100, "PDF page limit");
      const foreign = new Set(Array.isArray(input.foreign) ? input.foreign.map(uuid) : []);

      const signers: Parameters<EsignRepo["createCase3"]>[1]["signers"][number][] = [];
      const pending: PendingSigner[] = [];
      const roles: ("tenant" | "owner")[] = input.pair === "owner_tenant" ? ["tenant", "owner"] : ["tenant"];
      for (const role of roles) {
        const parties = await this.parties(c, session.orgId, leaseId, role);
        ensure(parties.length > 0, role === "tenant" ? "Tenant required" : "Owner required");
        for (const p of parties) {
          if (p.userId) {
            ensure(!p.staff, "Signer not eligible");
            const email = p.email ?? p.loginEmail;
            ensure(email || p.lineLinked, "Signer not eligible");
            signers.push({ id: p.userId, role, email, contactId: p.contactId, identityMethods: methods(email, p.lineLinked),
              documentCheckRequired: foreign.has(p.contactId) });
          } else {
            // The join can be cancelled after the first look (PLT-77-AC4).
            ensure(!await cancelledEmailOn(c, session.orgId, p.contactId), "Invitation unavailable: " + joinEmailTakenKey(role));
            // The invitation is the signing entry (MGT-158-AC17 / AC19): it must be live now.
            const invitation = await c.query<{ id: string }>(
              `SELECT id::text FROM invitations WHERE org_id=$1 AND contact_id=$2 AND kind=$3::invitation_kind
                  AND status='pending' AND expires_at > clock_timestamp() AND ($3 = 'owner' OR lease_id=$4)
                ORDER BY created_at DESC LIMIT 1`, [session.orgId, p.contactId, role, leaseId]);
            ensure(invitation.rows[0], "Invitation required");
            pending.push({ contactId: p.contactId, role, invitationId: invitation.rows[0].id, documentCheckRequired: foreign.has(p.contactId) });
          }
        }
      }
      if (input.pair === "company_tenant") {
        const companySignerId = uuid(input.companySignerId ?? session.userId);
        const f = await this.facts(c, session.orgId, companySignerId);
        const eligible = await c.query<{ ok: boolean }>("SELECT app.b001s3a_company_signer_ok($1::uuid,$2::uuid) AS ok", [session.orgId, companySignerId]);
        ensure(eligible.rows[0]?.ok === true && (f.loginEmail || f.lineLinked), "Signer not eligible: company");
        const org = await c.query<{ name: string }>("SELECT name FROM organizations WHERE id=$1", [session.orgId]);
        signers.push({ id: companySignerId, role: "company", email: f.loginEmail, identityMethods: methods(f.loginEmail, f.lineLinked),
          documentCheckRequired: foreign.has(companySignerId), represents: { orgId: session.orgId, name: org.rows[0].name } });
      }

      // 重新送出 (MGT-158-AC3 / AC8): a new version in the lease's latest case, after a void or an expiry.
      const prior = await c.query<{ case_id: string; version_id: string | null }>(
        `SELECT ec.id::text AS case_id, (SELECT v.id::text FROM esign_versions v WHERE v.case_id=ec.id
            ORDER BY v.created_at DESC, v.id DESC LIMIT 1) AS version_id
           FROM esign_cases ec WHERE ec.lease_id=$1 AND ec.org_id=$2 ORDER BY ec.created_at DESC, ec.id DESC LIMIT 1`,
        [leaseId, session.orgId]);
      const caseId = prior.rows[0]?.case_id ?? crypto.randomUUID();
      const versionId = crypto.randomUUID();
      const repo = this.repo(c, at);
      await repo.createCase3(session, {
        caseId, newCase: !prior.rows[0], leaseId, versionId, previousVersionId: prior.rows[0]?.version_id ?? null,
        body: "Uploaded contract PDF", pdfBytes: input.pdf, signingPair: input.pair, signBy, leaseTerms,
        signers, pending,
      });
      await repo.apply(session, caseId, { type: "send", versionId, at, termsVersion: "esign-explicit-v1",
        presumedConsentDeadline: signBy });
      // Round 24: the server binds the exact pending invitations, never a caller-supplied expiry.
      for (const p of pending) await bindPortalInviteForSigning(c, session.orgId, p.invitationId, versionId);
      // Bell rows (S3-bell writers, esign_bell OFF ⇒ 0): every joined signer; the writer skips a sender-signer.
      for (const s of signers) await c.query("SELECT app.b001s3_bell_signer($1::uuid,$2::uuid,$3::uuid)", [session.orgId, versionId, s.id]);
      // MGT-172 commits the version + binding + delivery claims before provider I/O.
      // The existing signing-bell fanout handles joined parties; no signing email for them.
      if (createRequestId) {
        await persistCreateSigningOn(c,session.orgId,leaseId,createRequestId,caseId,versionId,
          signers.filter(s=>s.role==="tenant").length,pending.map(p=>p.invitationId));
        for(const s of signers) if(s.role==="tenant" && s.contactId)
          await queueJoinedSigningNoticeOn(c,session,leaseId,versionId,s.contactId,s.id);
        return {leaseId,caseId,versionId};
      }
      // PR-081 / amendment 1: validate all recipients, then dispatch synchronously inside phase 2.
      if (noticesAdmitted) {
        // TEN-60-AC11 subject: {place} is the property and, for a room lease, the room. A whole unit has no room part.
        const labels = (await c.query<{ company: string; property: string; place: string; deadline: string }>(
          `SELECT o.name AS company, p.name AS property, concat_ws(' ', p.name, r.label) AS place,
            (($3::timestamptz - interval '1 microsecond') AT TIME ZONE o.timezone)::date::text AS deadline FROM leases l JOIN organizations o ON o.id=l.org_id
            JOIN properties p ON p.id=l.property_id AND p.org_id=l.org_id
            LEFT JOIN rooms r ON r.id=l.target_room_id AND r.org_id=l.org_id WHERE l.id=$1 AND l.org_id=$2`,
          [leaseId, session.orgId, signBy])).rows[0];
        ensure(labels, "Email unavailable");
        const notice = async (to: string, url: string, locale: string, pending = false) => {
          const options = { ...this.deps, locale, pending };
          notices.push({ message: { to, ...renderMail3("signing", { ...labels, deadline: signingMailDeadline3(labels.deadline), url }, options) }, options });
        };
        for (const s of signers) {
          if (!s.email || s.id === session.userId) continue;
          const email = await this.signerEmail(c, session, versionId, s);
          const path = s.role === "tenant" ? SIGNING_MAIL_PATH : s.role === "owner" ? OWNER_SIGNING_MAIL_PATH : "/m/leases/" + leaseId + "/esign";
          const url = new URL(path, portalInviteOrigin(""));
          url.searchParams.set("caseId", caseId);
          url.searchParams.set("versionId", versionId);
          await notice(email, url.toString(), "zh-TW");
        }
        // Round 24: generic invitation delivery is suppressed by the binding and delivery guard.
        // This path never consumes MGT-160 resend usage.
        for (const p of pending) {
          const recipient = (await c.query<{ contact_email: string | null; invitation_email: string | null; locale: string }>(
            `SELECT c.email::text AS contact_email, i.email::text AS invitation_email, c.locale
               FROM contacts c JOIN invitations i ON i.contact_id=c.id AND i.org_id=c.org_id
              WHERE c.org_id=$1 AND c.id=$3 AND c.archived_at IS NULL AND NOT ${signingJoinedSql}
                AND i.id=$4 AND i.kind::text=$5 AND i.status='pending' AND i.expires_at > clock_timestamp()
                AND ($5='owner' OR i.lease_id=$2)`,
            [session.orgId, leaseId, p.contactId, p.invitationId, p.role])).rows[0];
          ensure(recipient, "Email unavailable");
          const email = realEmail(recipient.contact_email);
          if (!email) continue;
          ensure(email === realEmail(recipient.invitation_email), "Email unavailable");
          const token = await readPortalTokenForSigning(c, session.orgId, p.invitationId);
          ensure(token, "Email unavailable");
          await notice(email, portalInviteUrl("", token), recipient.locale, true);
        }
      }
      // Failure (including an unknown provider outcome) escapes the transaction and rolls it back.
      await reserveNotices3(session, notices.map(n => n.message), { ...this.deps, held });
      for (const { message, options } of notices) await dispatchMail3(session, "signing", message, options);
      return { leaseId, caseId, versionId };
    });
  }

  /** Lock, admit and load one 3.0 version for a signer or staff command. Its files stay in the database: contract-files.ts. */
  private async load(c: Connection, session: Session, caseId: string, versionId: string, active: boolean | "if-unbound", allowLegacy = false, consentScope = false) {
    const leaseId = consentScope
      ? await lockSigningConsentCase(c, session, uuid(caseId), uuid(versionId), this.enabled(), active, true)
      : await lockSigningCase(c, session, uuid(caseId), uuid(versionId), this.enabled(), active === true, true);
    await this.liveSession(c, session);
    await this.v3Org(c, session);
    const row = await c.query<StoredRow>(
      "SELECT state, sign_by, status FROM esign_versions WHERE case_id=$1 AND id=$2", [caseId, versionId]);
    ensure(row.rows[0]);
    if (!allowLegacy && !row.rows[0].state.v3) throw new EsignUnavailable("Use the 3.0 signing path");
    return { ...row.rows[0], leaseId };
  }
  /** The signer row this session acts as: company for a staff session, the session kind otherwise. */
  private signerOf(state: Version, session: Session) {
    const role = session.kind === "staff" ? "company" : session.kind;
    return state.signers.find((s) => s.id === session.userId && s.role === role);
  }
  /** Lazy bind (design r1 §4.1): the pending entry whose contact is linked to this session user. */
  private async pendingFor(c: Connection, session: Session, state: Version, leaseId: string) {
    if (session.kind !== "tenant" && session.kind !== "owner") return null;
    // Resolve only the pending contact that is still a current party to this exact lease.
    const current = session.kind === "tenant"
      ? `EXISTS (SELECT 1 FROM lease_parties lp WHERE lp.org_id=c.org_id AND lp.lease_id=$4
          AND lp.contact_id=c.id AND lp.role IN ('primary','co_tenant'))`
      : `EXISTS (SELECT 1 FROM leases l JOIN organizations o ON o.id=l.org_id
          JOIN property_owners po ON po.org_id=l.org_id AND po.property_id=l.property_id
          WHERE l.org_id=c.org_id AND l.id=$4 AND po.owner_contact_id=c.id
            AND po.effective_from <= (clock_timestamp() AT TIME ZONE o.timezone)::date
            AND (po.effective_to IS NULL OR po.effective_to > (clock_timestamp() AT TIME ZONE o.timezone)::date))`;
    for (const p of state.pendingSigners ?? []) {
      if (p.role !== session.kind) continue;
      const contact = await c.query<{ email: string | null }>(
        `SELECT c.email::text FROM contacts c WHERE c.id=$1 AND c.org_id=$2 AND c.user_id=$3
          AND c.archived_at IS NULL AND ${current}`,
        [p.contactId, session.orgId, session.userId, leaseId]);
      if (contact.rows[0]) return { pending: p, contactEmail: realEmail(contact.rows[0].email) };
    }
    return null;
  }

  /** Frozen destination plus current server facts, never session/form email. PR-078 OQ-2. */
  private async signerEmail(c: Connection, session: Session, versionId: string,
    signer: { id: string; role: string; contactId?: string }) {
    const row = await c.query<{ email: string | null }>(
      "SELECT email FROM esign_signers WHERE version_id=$1 AND id=$2", [versionId, signer.id]);
    const email = realEmail(row.rows[0]?.email);
    ensure(email, "Email unavailable");
    const facts = await this.facts(c, session.orgId, signer.id);
    if (signer.role === "company") ensure(email === realEmail(facts.loginEmail), "Email unavailable");
    else {
      const contact = await c.query<{ email: string | null }>(
        "SELECT email::text FROM contacts WHERE org_id=$1 AND id=$2 AND user_id=$3 AND archived_at IS NULL",
        [session.orgId, signer.contactId, signer.id]);
      ensure(contact.rows[0], "Email unavailable");
      ensure(email === (realEmail(contact.rows[0].email) ?? realEmail(facts.loginEmail)), "Email unavailable");
    }
    return email;
  }

  /** For actions before FormData and signer UI after normal admission; no business input or send. */
  async signingMailAvailable(session: Session) {
    requireEsign(session, this.enabled());
    if (!(await mailAvailable3(session, "signing", this.deps))) return false;
    // Approved copy/provider readiness alone is insufficient: notice links must be HTTPS.
    // Local in-app signing (including pending binding) must not enter a renderer that
    // rejects its HTTP fallback origin. In-app sending remains available when mail is off.
    return new URL(portalInviteOrigin("")).protocol === "https:";
  }

  async emailAvailable(session: Session) {
    requireEsign(session, this.enabled());
    return mailAvailable3(session, "code", { ...this.deps, locale: session.locale });
  }

  async step(session: Session, command: StepCommand3) {
    requireEsign(session, this.enabled());
    if (command.type === "email" && !(await this.emailAvailable(session))) throw new MailDispatchError3("paused");
    let codeDeliveryCompleted = false;
    try { return await this.run(session.userId, async (c) => {
      const caseId = uuid(command.caseId), versionId = uuid(command.versionId);
      const active = command.type === "object" && session.kind !== "staff"
        ? "if-unbound" as const : command.type !== "void" && command.type !== "object";
      const loaded = await this.load(c, session, caseId, versionId, active, command.type === "void",
        command.type === "consent" || command.type === "object");
      const at = this.now(); // after all lock waits
      const repo = this.repo(c, at);
      let state = loaded.state;

      if (command.type === "void") {
        await this.staff(c, session, true);
        ensure(typeof command.reason === "string" && command.reason.trim().length > 0 && command.reason.length <= 2000);
        await repo.voidUnsigned(session, caseId, versionId, command.reason, at);
        return { leaseId: loaded.leaseId };
      }
      if (command.type === "document") {
        await this.staff(c, session);
        await repo.apply(session, caseId, { type: "check_foreign_document", versionId, at,
          signerId: uuid(command.signerId), documentType: command.documentType });
        // TEN-60-AC7 / R22-BELL-DOCCHECK: same transaction, this signer only; flag OFF is a no-op.
        await c.query("SELECT app.b001s3_bell_document_checked($1::uuid,$2::uuid,$3::uuid)",
          [session.orgId, versionId, uuid(command.signerId)]);
        return { leaseId: loaded.leaseId };
      }

      if (session.kind === "staff") {
        ensure(management(session), "Only the signer may act");
        await this.staff(c, session);
      }
      let signer = this.signerOf(state, session);
      if (!signer && (command.type === "consent" || command.type === "object")) {
        const match = await this.pendingFor(c, session, state, loaded.leaseId);
        ensure(match, "Only the signer may act");
        if (command.type === "consent") await requireSigningPhotos(c, session, loaded.leaseId);
        const f = await this.facts(c, session.orgId, session.userId);
        const email = match.contactEmail ?? f.loginEmail;
        ensure(email || f.lineLinked, "Signer not eligible");
        state = (await repo.bindPending(session, caseId, versionId, { contactId: match.pending.contactId, role: match.pending.role,
          email, identityMethods: methods(email, f.lineLinked), at })).versions.find((v) => v.id === versionId)!;
        signer = this.signerOf(state, session);
      }
      ensure(signer, "Only the signer may act");
      const signerId = signer.id;

      switch (command.type) {
        case "consent":
          await repo.apply(session, caseId, { type: "consent", kind: "explicit", versionId, signerId, at });
          break;
        case "object": {
          await repo.apply(session, caseId, { type: "object", versionId, signerId, at });
          await c.query("SELECT app.b001s3_bell_halted($1::uuid,$2::uuid,$3::uuid)", [session.orgId, versionId, signerId]);
          break;
        }
        case "email": {
          // TEN-60-AC5: the first code, or a resend (60 s, 5 a day in the org timezone); a new code kills the old.
          if (!(await this.emailAvailable(session))) throw new MailDispatchError3("paused");
          const email = await this.signerEmail(c, session, versionId, signer);
          ensure(!state.halted && signer.status === "pending_identity", "Identity out of order");
          const day = (await c.query<{ day: string }>(
            "SELECT (($1::timestamptz) AT TIME ZONE timezone)::date::text AS day FROM organizations WHERE id=$2", [at, session.orgId])).rows[0].day;
          // The reducer enforces cooldown/cap and counts a resend exactly once.
          const expiresAt = new Date(Date.parse(at) + 10 * 60 * 1000).toISOString();
          await repo.apply(session, caseId, { type: "issue_identity", versionId, signerId, at, day,
            method: "email", expiresAt, attemptCap: 5 });
          const code = await emailCodeV3({ caseId, versionId, signerId, email, issuedAt: at }, this.deps.secret);
          const company = (await c.query<{ name: string }>("SELECT name FROM organizations WHERE id=$1", [session.orgId])).rows[0]?.name;
          ensure(company, "Email unavailable");
          const options = { ...this.deps, locale: session.locale };
          const emailOutcome = await codeMailOutcome3(() => dispatchMail3(session, "code", {
            to: email, ...renderMail3("code", { code, minutes: String(Math.max(0, Math.ceil((Date.parse(expiresAt) - Date.parse(this.now())) / 60_000))), company }, options),
          }, options));
          codeDeliveryCompleted = true;
          // Return normally on unknown: commit the challenge/budget/countdown, never auto-resend.
          return { leaseId: loaded.leaseId, emailOutcome };
        }
        case "confirm": {
          ensure(typeof command.response === "string" && command.response.length <= 128);
          const after = await repo.recordEmailStep(session, caseId, { versionId, signerId, response: command.response, at });
          if (after.versions.find((v) => v.id === versionId)?.halted === "identity_failed") {
            await c.query("SELECT app.b001s3_bell_halted($1::uuid,$2::uuid,$3::uuid)", [session.orgId, versionId, signerId]);
          }
          break;
        }
        case "review": {
          ensure(!state.halted && signer.status === "pending_review", "Review out of order");
          await requireReviewDelivery(c, { caseId, versionId, signerId, digest: state.documentDigest },
            await pageCount(await originalFile(c, caseId, versionId)));
          await repo.apply(session, caseId, { type: "review", versionId, signerId, scrolledToEnd: true, at });
          break;
        }
        case "sign": {
          ensure(isIP(command.ip) !== 0 && command.userAgent.length > 0 && command.userAgent.length <= 1000, "Request audit missing");
          ensure(command.digest === state.documentDigest, "Document changed");
          // The signature page no longer opens the file, so a damaged one is refused here, for every signer.
          const original = await originalFile(c, caseId, versionId);
          const intact = await contractVersionDigest(original) === state.documentDigest;
          // The signer only reads that it wasn't saved, and trying again can't help, so this line is how we hear of it.
          if (!intact) console.error("esign.sign original does not match its checksum", { versionId });
          ensure(intact, "Document digest mismatch");
          const imageBytes = signaturePng(command.strokes);
          let finalPdfBytes: Uint8Array | undefined;
          if (lastSigner(state, signerId)) {
            const rows = await c.query<{ signer_id: string; image_bytes: Buffer; signed_at: Date | string }>(
              "SELECT signer_id::text, image_bytes, signed_at FROM esign_signature_images WHERE version_id=$1", [versionId]);
            const names = await c.query<{ id: string; name: string }>(
              "SELECT id::text, coalesce(nullif(display_name,''), id::text) AS name FROM profiles WHERE id = ANY($1::uuid[])",
              [state.signers.map((s) => s.id)]);
            // MGT-158-AC15: the company signer is labelled 「{名字}（代表{公司}）」 from the send-time snapshot.
            const label = (s: Version["signers"][number]) => {
              const name = names.rows.find((r) => r.id === s.id)?.name ?? s.id;
              return s.role === "company" && s.represents ? `${name}（代表${s.represents.name}）` : name;
            };
            const stamps = state.signers.map((s) => s.id === signerId
              ? { bytes: imageBytes, at, name: label(s) }
              : (() => {
                  const r = rows.rows.find((x) => x.signer_id === s.id);
                  ensure(r, "Signature evidence missing");
                  return { bytes: new Uint8Array(r.image_bytes), at: new Date(r.signed_at).toISOString(), name: label(s) };
                })());
            let bytes = new Uint8Array(original);
            const fontBytes = await (this.deps.font ?? defaultFont)();
            for (const stamp of stamps) {
              bytes = new Uint8Array((await stampSignature(bytes, stamp.bytes, {
                signerDisplayName: stamp.name, signedAt: stamp.at, documentDigest: await contractVersionDigest(bytes), fontBytes,
              })).bytes);
            }
            finalPdfBytes = bytes;
          }
          const signed = await repo.recordSignature(session, caseId, { versionId, signerId, at, strokes: command.strokes, imageBytes,
            documentDigest: command.digest, ip: command.ip, userAgent: command.userAgent, device: "session:" + session.sessionId, finalPdfBytes });
          return { leaseId: loaded.leaseId, completion: signed.versions.find(v => v.id === versionId)?.status === "completed" ? "complete" as const : "done" as const };
        }
      }
      return { leaseId: loaded.leaseId };
    }); } catch (error) {
      // Even an acknowledged delivery can be followed by a lost commit response.
      if (codeDeliveryCompleted) throw new MailDispatchError3("unknown");
      throw error;
    }
  }

  // PDF content for 3.0 versions goes through the shared route and EsignFlow.pdf (flow.ts), which writes
  // content_open (MGT-158-AC16) and review delivery for the 3.0 signer, including a company signer.

  // ---------------------------------------------------------------------------------------------- readers

  private async staffRead(c: Connection, session: Session, leaseId: string) {
    await requireEsignOrganization(c, session, false, this.enabled());
    await this.v3Org(c, session);
    await this.staff(c, session);
    ensure((await c.query("SELECT 1 FROM leases WHERE id=$1 AND org_id=$2", [uuid(leaseId), session.orgId])).rowCount === 1);
  }

  /** MGT-158-AC2/AC6/AC8/AC9/AC10/AC17: the manager 簽約 card data (online part; paper is S3b). */
  async view(session: Session, leaseId: string) {
    requireEsign(session, this.enabled());
    return this.run(session.userId, async (c) => {
      await this.staffRead(c, session, leaseId);
      const rows = await c.query<{ case_id: string; id: string; status: string; state: Version; sign_by: Date | null; expired: boolean }>(
        `SELECT v.case_id::text, v.id::text, v.status, v.state, v.sign_by, (v.sign_by IS NOT NULL AND v.sign_by <= clock_timestamp()) AS expired
           FROM esign_versions v JOIN esign_cases ec ON ec.id=v.case_id
          WHERE ec.lease_id=$1 AND ec.org_id=$2 ORDER BY v.created_at DESC, v.id DESC LIMIT 1`, [leaseId, session.orgId]);
      const v = rows.rows[0];
      if (!v) return { mode: "none" as const, canVoid: false };
      const names = await c.query<{ id: string; name: string }>(
        "SELECT id::text, coalesce(nullif(display_name,''), id::text) AS name FROM profiles WHERE id = ANY($1::uuid[])",
        [v.state.signers.map((s) => s.id)]);
      const pendingNames = await c.query<{ id: string; name: string }>(
        "SELECT id::text, display_name AS name FROM contacts WHERE org_id=$1 AND id = ANY($2::uuid[])",
        [session.orgId, (v.state.pendingSigners ?? []).map((p) => p.contactId)]);
      const open = ["draft", "sent", "partially_signed"].includes(v.status) && !v.expired;
      const state = v.status === "fully_signed" || v.status === "superseded" ? "completed" : v.status === "voided" ? "voided"
        : v.expired ? "expired" : v.state.halted ? "halted" : "open";
      const remaining = v.state.signers.filter(s => s.status !== "completed");
      const finalStep = v.state.v3 && state === "open" && v.status !== "draft" && remaining.length === 1
        && remaining[0].status === "pending_signature" && !v.state.pendingSigners?.length;
      return {
        ...(finalStep ? await signingPhotoGate(c, session, leaseId, true) : {}),
        mode: "online" as const, caseId: v.case_id, versionId: v.id, v3: v.state.v3 === true, state,
        halted: v.state.halted ?? null, pair: v.state.signingPair ?? "owner_tenant", signBy: v.state.signBy ?? null,
        signers: [
          ...v.state.signers.map((s) => ({
            userId: s.id, contactId: s.contactId ?? null, name: names.rows.find((r) => r.id === s.id)?.name ?? "", role: s.role,
            represents: s.represents?.name ?? null,
            status: s.status === "completed" ? "signed" : v.expired ? "expired" : "pending",
            signedAt: s.signature?.signedAt ?? null, foreign: s.documentCheckRequired,
            haltedBy: v.state.halted === "objection" ? !!s.objectionAt
              : v.state.halted === "identity_failed" && s.identity?.result === "failed"
                && (s.identity.method === "line" ? s.identity.attempts >= 5 : !s.emailChallenge),
            documentCheckPending: s.documentCheckRequired && !s.foreignDocumentCheck,
          })),
          ...(v.state.pendingSigners ?? []).map((p) => ({
            userId: null, contactId: p.contactId, name: pendingNames.rows.find((r) => r.id === p.contactId)?.name ?? "", role: p.role,
            represents: null, status: v.expired ? "expired" : "pending_join", signedAt: null,
            foreign: p.documentCheckRequired, documentCheckPending: p.documentCheckRequired, haltedBy: false,
          })),
        ],
        selfSign: v.state.signers.some((s) => s.role === "company" && s.id === session.userId && s.status !== "completed") && open,
        canVoid: session.role === "admin" && open,
        resend: state === "expired" || state === "voided" ? {
          pair: v.state.signingPair ?? null,
          companySignerId: v.state.signers.find((s) => s.role === "company")?.id ?? null,
          previousVersionId: v.id,
          // AC3: its file may be reused only while the lease still says the same.
          leaseTerms: v.state.voidReason === TERMS_CORRECTED ? null : v.state.leaseTerms ?? null,
          foreign: [...v.state.signers.filter(s => s.documentCheckRequired).map(s => s.contactId ?? s.id),
            ...(v.state.pendingSigners ?? []).filter(p => p.documentCheckRequired).map(p => p.contactId)],
        } : null,
      };
    });
  }

  private async sendFormCompany(c: Connection, session: Session) {
    const staff = await c.query<{ id: string; name: string }>(
      `SELECT m.user_id::text AS id, coalesce(nullif(p.display_name,''), m.user_id::text) AS name
         FROM org_members m LEFT JOIN profiles p ON p.id=m.user_id
        WHERE m.org_id=$1 AND m.status='active' AND m.role IN ('admin','manager')
          AND app.b001s3a_company_signer_ok(m.org_id, m.user_id)
        ORDER BY name, id`, [session.orgId]);
    // B001-S3 UI read wiring only: organization-local bounds and the recorded signup kind.
    const org = (await c.query<{ name: string; timezone: string; firm_kind: string | null; created_by: string;
      today: string; maximum: string }>(
      `SELECT name, timezone, firm_kind, created_by::text,
        (statement_timestamp() AT TIME ZONE timezone)::date::text AS today,
        ((statement_timestamp() AT TIME ZONE timezone)::date + 30)::text AS maximum
       FROM organizations WHERE id=$1`, [session.orgId])).rows[0];
    ensure(org);
    return {
      organization: org,
      companySigners: staff.rows,
      defaultCompanySigner: staff.rows.some(r => r.id === session.userId) ? session.userId : null,
    };
  }

  /** MGT-172 AC6/7/9: prospective form data. No writes or client-supplied org/property authority.
   * A new tenant has no contact id yet; do not fabricate a signer identity. */
  async sendFormForCreate(session: Session, selection: { roomId: string; tenantContactId?: string; tenantName?: string }) {
    requireEsign(session, this.enabled());
    return this.run(session.userId, async c => {
      if (!await roomInviteEnabledOn(c, session.orgId).catch(() => false)) throw new EsignUnavailable("Unavailable");
      await requireEsignOrganization(c, session, false, this.enabled());
      await this.v3Org(c, session);
      await this.liveSession(c, session);
      await this.staff(c, session);
      const { ancestry } = await admitFreshLeaseAncestry(c, session.orgId, uuid(selection.roomId));
      const tenants = selection.tenantContactId ? (await c.query<{ contactId: string; name: string; joined: boolean }>(
        `SELECT c.id::text AS "contactId", c.display_name AS name, ${joinedContactSql("c")} AS joined
         FROM contacts c WHERE c.org_id=$1 AND c.id=$2 AND c.is_tenant AND c.archived_at IS NULL`,
        [session.orgId, uuid(selection.tenantContactId)])).rows : [];
      ensure(!selection.tenantContactId || tenants.length === 1, "Unavailable");
      const owners = (await c.query<{ contactId: string; name: string; joined: boolean }>(
        `SELECT DISTINCT c.id::text AS "contactId", c.display_name AS name, ${joinedContactSql("c")} AS joined
           FROM property_owners po JOIN organizations o ON o.id=po.org_id
           JOIN contacts c ON c.id=po.owner_contact_id AND c.org_id=po.org_id
          WHERE po.org_id=$1 AND po.property_id=$2 AND c.archived_at IS NULL
            AND po.effective_from <= (clock_timestamp() AT TIME ZONE o.timezone)::date
            AND (po.effective_to IS NULL OR po.effective_to > (clock_timestamp() AT TIME ZONE o.timezone)::date)
          ORDER BY "contactId"`, [session.orgId, ancestry.propertyId])).rows;
      return {
        ...await this.sendFormCompany(c, session), onlineSendBlocked: false,
        tenants, owners, ownerOption: owners.length > 0,
        // Draft-only display facts, never a persisted signer/contact identifier.
        prospectiveTenant: !selection.tenantContactId && selection.tenantName?.trim()
          ? { name: selection.tenantName.trim(), joined: false as const } : null,
      };
    });
  }

  /** MGT-158-AC1/AC17/AC19: the send form's parties, owner option and eligible company signers. */
  async sendForm(session: Session, leaseId: string) {
    requireEsign(session, this.enabled());
    const form = await this.run(session.userId, async (c) => {
      await this.staffRead(c, session, leaseId);
      const tenants = await this.parties(c, session.orgId, leaseId, "tenant");
      const owners = await this.parties(c, session.orgId, leaseId, "owner");
      const company = await this.sendFormCompany(c, session);
      // AC11/14: only an online send eligibility bit; paper display belongs to the paper UI slice.
      const recorded = (await c.query<{ blocked: boolean; held: boolean; terms: string }>(
        `SELECT (l.esign_status='fully_signed'
          OR EXISTS (SELECT 1 FROM lease_signed_pdfs p WHERE p.org_id=l.org_id AND p.lease_id=l.id)) AS blocked, l.deposit_hold IS NOT NULL AS held, ${SIGNING_TERMS_SQL} AS terms
         FROM leases l WHERE l.org_id=$1 AND l.id=$2`, [session.orgId, leaseId])).rows[0];
      ensure(recorded);
      const onlineSendBlocked = recorded.blocked === true;
      const shape = (p: Party) => ({ contactId: p.contactId, name: p.name, joined: !!p.userId });
      return {
        ...company, onlineSendBlocked, ...(recorded.held && await depositHoldEnabled(session.orgId, c) ? { depositHeld: true } : {}), preparedTerms: recorded.terms,
        tenants: tenants.map(shape), owners: owners.map(shape), ownerOption: owners.length > 0,
      };
    });
    if (!form.onlineSendBlocked && await paperContractAvailableFor(session)) {
      // The paper gateway only informs the form. The database guards the actual version insert.
      const paper = await paperContractView3(session, leaseId).catch(() => null);
      form.onlineSendBlocked = !!paper?.contract;
    }
    return form;
  }

  /** MGT-158-AC4/AC16: 簽署紀錄 per signer (no hash on screen). */
  async log(session: Session, caseId: string, versionId: string) {
    requireEsign(session, this.enabled());
    return this.run(session.userId, async (c) => {
      const loaded = await this.load(c, session, caseId, versionId, false, true);
      ensure(session.kind === "staff");
      await this.staff(c, session);
      const opened = await c.query<{ signer_id: string; at: Date }>(
        `SELECT payload->>'signerId' AS signer_id, min(occurred_at) AS at FROM esign_audit_events
          WHERE case_id=$1 AND version_id=$2 AND event_type='content_open' GROUP BY 1`, [caseId, versionId]);
      const methodsRow = await c.query<{ id: string; identity_method: string | null }>(
        "SELECT id::text, identity_method FROM esign_signers WHERE version_id=$1", [versionId]);
      return loaded.state.signers.map((s) => ({
        userId: s.id, role: s.role,
        openedAt: opened.rows.find((r) => r.signer_id === s.id)?.at?.toISOString() ?? null,
        identity: s.identity?.result === "completed"
          ? (methodsRow.rows.find((r) => r.id === s.id)?.identity_method ?? s.identity.method) : null,
        signedAt: s.signature?.signedAt ?? null, ip: s.signature?.ip ?? null, device: s.signature?.userAgent?.trim() || (s.signature?.device?.startsWith("session:") ? null : s.signature?.device) || null,
      }));
    });
  }

  /** TEN-60-AC1 / OWN-37-AC1 / MGT-158-AC6: 「待簽署的租約」 for this user (signer rows and pending contacts). */
  async tasks(session: Session, selectedLeaseId?: string) {
    requireEsign(session, this.enabled());
    return this.run(session.userId, async (c) => {
      await requireEsignOrganization(c, session, false, this.enabled());
      await this.liveSession(c, session);
      await this.v3Org(c, session);
      const role = session.kind === "staff" ? "company" : session.kind;
      if (session.kind === "staff") await this.staff(c, session);
      const rows = await c.query<{ case_id: string; version_id: string; lease_id: string; sign_by: Date }>(
        `SELECT ec.id::text AS case_id, v.id::text AS version_id, ec.lease_id::text, v.sign_by
           FROM esign_versions v JOIN esign_cases ec ON ec.id=v.case_id JOIN organizations o ON o.id=ec.org_id
          WHERE ec.org_id=$1 AND v.state->>'v3'='true' AND v.status IN ('sent','partially_signed')
            AND v.sign_by > clock_timestamp() AND coalesce(v.state->'halted','null'::jsonb)='null'::jsonb
            AND (EXISTS (SELECT 1 FROM esign_signers s WHERE s.version_id=v.id AND s.id=$2 AND s.party_role=$3
                      AND (s.signed_at IS NULL OR ($3='tenant' AND ec.lease_id=$4::uuid))
                      AND ($3='company' OR ${currentSigningPartySql("s.state->>'contactId'", "tasks")}))
              OR ($3 IN ('tenant','owner') AND EXISTS (
                SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(v.state->'pendingSigners')='array' THEN v.state->'pendingSigners' ELSE '[]'::jsonb END) p
                 WHERE p->>'role'=$3 AND ${currentSigningPartySql("p->>'contactId'", "tasks")})))
            AND ($3 = 'company' OR NOT EXISTS (SELECT 1 FROM org_members m WHERE m.org_id=ec.org_id AND m.user_id=$2
                  AND m.status='active' AND m.role IN ('admin','manager')))
          ORDER BY v.sign_by, v.id`, [session.orgId, session.userId, role, selectedLeaseId ?? null]);
      return rows.rows.map((r) => ({ caseId: r.case_id, versionId: r.version_id, leaseId: r.lease_id, signBy: r.sign_by.toISOString() }));
    });
  }

  /** MGT-210: the company's open signings for 今天: whose turn it is and who still has to sign. One read; the signing page
   * re-checks everything. */
  async openSignings(session: Session) {
    requireEsign(session, this.enabled());
    return this.run(session.userId, async (c) => {
      await requireEsignOrganization(c, session, false, this.enabled());
      await this.liveSession(c, session);
      await this.v3Org(c, session);
      await this.staff(c, session);
      return (await c.query<OpenSigningRow>(OPEN_SIGNINGS_SQL, [session.orgId, session.userId])).rows;
    });
  }

  /** Select the lease's latest version BEFORE party filtering, never an owner's stale version. */
  async signerLeaseVersion(session: Session, leaseId: string, link?: string | null) {
    requireEsign(session, this.enabled());
    return this.run(session.userId, async (c) => {
      await requireEsignOrganization(c, session, false, this.enabled());
      await this.liveSession(c, session);
      await this.v3Org(c, session);
      // MGT-158-AC6: a staff session reads as the company, only while its live membership may still sign.
      const company = session.kind === "staff";
      if (company) await this.staff(c, session);
      // Only an explicitly linked void can take precedence over latest. Return
      // company-only notices, including for accepted parties awaiting consent.
      // Never broaden the document or command lock.
      const rows = await c.query<{ case_id: string; id: string; v3: boolean; cancelled_company: string | null; voided_company: string | null }>(
        `WITH latest AS (
           SELECT v.* FROM esign_versions v JOIN esign_cases ec ON ec.id=v.case_id
            WHERE ec.org_id=$1 AND ec.lease_id=$2
            ORDER BY ${link ? "(v.status='voided' AND v.case_id::text || '/' || v.id::text = $5) DESC, " : ""}v.created_at DESC, v.id DESC LIMIT 1
         )
         SELECT v.case_id::text, v.id::text, v.state->>'v3'='true' AS v3,
                CASE WHEN l.status='cancelled' AND v.status='voided' THEN o.name END AS cancelled_company,
                CASE WHEN l.status<>'cancelled' AND v.status='voided' THEN o.name END AS voided_company
           FROM latest v
           JOIN organizations o ON o.id=$1
           JOIN leases l ON l.org_id=o.id AND l.id=$2
          WHERE ${company ? `v.state->>'v3'='true' AND EXISTS (SELECT 1 FROM esign_signers s
              WHERE s.version_id=v.id AND s.id=$3 AND s.party_role=$4)` : `(EXISTS (SELECT 1 FROM esign_signers s WHERE s.version_id=v.id AND s.id=$3 AND s.party_role=$4
                      AND ${currentSigningPartySql("s.state->>'contactId'", "lease")})
              OR (v.state->>'v3'='true' AND EXISTS (
                SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(v.state->'pendingSigners')='array' THEN v.state->'pendingSigners' ELSE '[]'::jsonb END) p
                WHERE p->>'role'=$4 AND ${currentSigningPartySql("p->>'contactId'", "lease")}
                  AND ((v.status IN ('sent','partially_signed') AND v.sign_by > clock_timestamp()
                        AND coalesce(v.state->'halted','null'::jsonb)='null'::jsonb)
                    OR (v.status='voided' AND EXISTS (
                      SELECT 1 FROM invitations i WHERE i.org_id=o.id AND i.signing_version_id=v.id
                        AND i.id::text=p->>'invitationId' AND i.status='accepted' AND i.accepted_by=$3))
                  )
                )
              )
            )
            AND NOT EXISTS (SELECT 1 FROM org_members m WHERE m.org_id=$1 AND m.user_id=$3
              AND m.status='active' AND m.role IN ('admin','manager'))`}`,
        [session.orgId, uuid(leaseId), session.userId, company ? "company" : session.kind, ...(link ? [link] : [])]);
      const row = rows.rows[0];
      return row?.v3 === true ? { caseId: row.case_id, versionId: row.id,
        ...(row.voided_company ? { voidedCompany: row.voided_company } : {}),
        ...(row.cancelled_company ? { cancelledCompany: row.cancelled_company } : {}) } : null;
    });
  }

  /** The signer's own step state (TEN-60-AC2/AC5/AC6/AC7). A pending (unbound) party sees step 1 only. `pages` is counted for the
   * step that shows them, reading, and is null at every other: only counting needs the file. */
  async signerView(session: Session, caseId: string, versionId: string) {
    requireEsign(session, this.enabled());
    const showNames = await tenantNameSetting(session);
    return this.run(session.userId, async (c) => {
      const loaded = await this.load(c, session, caseId, versionId, false, false, true);
      if (session.kind === "staff") await this.staff(c, session);
      const at = Date.parse(this.now());
      const s = this.signerOf(loaded.state, session);
      const pending = s ? null : await this.pendingFor(c, session, loaded.state, loaded.leaseId);
      ensure(s || pending, "Only the signer may read");
      const day = (await c.query<{ day: string }>(
        "SELECT (clock_timestamp() AT TIME ZONE timezone)::date::text AS day FROM organizations WHERE id=$1", [session.orgId])).rows[0].day;
      const issued = s?.emailChallenge ? Date.parse(s.emailChallenge.issuedAt) : null;
      const open = !loaded.state.halted && ["sent", "partially_signed"].includes(loaded.status)
        && !!loaded.sign_by && loaded.sign_by.getTime() > at;
      const photos = open ? await signingPhotoGate(c, session, loaded.leaseId,
        !!s && s.status !== "completed" && lastSigner(loaded.state, s.id)) : {};
      let emailAvailable = !!s && s.identityMethods?.includes("email") === true && s.status === "pending_identity"
        && open && !photos.needsIdPhotos && await this.emailAvailable(session);
      if (emailAvailable) {
        try { await this.signerEmail(c, session, versionId, s!); } catch { emailAvailable = false; }
      }
      const showTenantNames = showNames();
      const context = (await c.query<{ cancelled?: boolean; company: string; timezone: string; place: string; tenantName: string | null }>(
        `SELECT o.name AS company, o.timezone, l.status='cancelled' AS cancelled,
                concat_ws(' ', p.name, u.label, r.label) AS place,
                ${showTenantNames ? `(SELECT string_agg(tc.display_name, '、' ORDER BY tc.id) FROM lease_parties lp
                  JOIN contacts tc ON tc.id=lp.contact_id AND tc.org_id=lp.org_id
                 WHERE lp.lease_id=l.id AND lp.org_id=l.org_id AND lp.role IN ('primary','co_tenant')
                   AND tc.archived_at IS NULL)` : "NULL::text"} AS "tenantName"
           FROM leases l JOIN organizations o ON o.id=l.org_id
           JOIN properties p ON p.id=l.property_id AND p.org_id=l.org_id
           JOIN units u ON u.id=l.unit_id AND u.org_id=l.org_id
           LEFT JOIN rooms r ON r.id=l.target_room_id AND r.org_id=l.org_id
          WHERE l.id=$1 AND l.org_id=$2`, [loaded.leaseId, session.orgId])).rows[0];
      ensure(context);
      const email = s ? (await c.query<{ email: string | null }>(
        "SELECT email FROM esign_signers WHERE version_id=$1 AND id=$2 AND party_role=$3",
        [versionId, s.id, s.role])).rows[0]?.email : null;
      // Pending invitees have not bound a signer row yet; determine only their own methods.
      const pendingFacts = pending ? await this.facts(c, session.orgId, session.userId) : null;
      const ownEmail = email ?? (pending ? pending.contactEmail ?? pendingFacts?.loginEmail : null);
      // Only the current party's masked address crosses the client boundary.
      const maskedEmail = maskSignerEmail3(ownEmail);
      const view = {
        ...photos, emailAvailable,
        canRequestCode: emailAvailable && (issued === null || issued + 60_000 <= at)
          && (issued === null || (s?.emailResends ?? []).filter((r) => r.day === day).length < 5),
        challengeExpiresAt: s?.emailChallenge?.expiresAt ?? null,
        retryAt: issued === null ? null : new Date(issued + 60_000).toISOString(),
        remainingResends: Math.max(0, 5 - (s?.emailResends ?? []).filter((r) => r.day === day).length),
        caseId, versionId, leaseId: loaded.leaseId, ...context, maskedEmail,
        versionStatus: loaded.state.status, digest: loaded.state.documentDigest,
        challenge: s?.emailChallenge ? { issuedAt: s.emailChallenge.issuedAt, expiresAt: s.emailChallenge.expiresAt } : null,
        identityAvailable: { email: s?.status === "pending_identity" ? emailAvailable : await this.emailAvailable(session), line: false },
        identityFailed: s?.identity?.result === "failed" && (!s.emailChallenge || Date.parse(s.identity.at) >= Date.parse(s.emailChallenge.issuedAt)),
        ...(session.kind === "tenant" && s?.status === "completed" ? { waitingFor: waitingForAfter(loaded.state, s.id) } : {}),
        status: s?.status ?? "pending_consent", identityMethods: s?.identityMethods ?? methods(ownEmail ?? null, pendingFacts?.lineLinked ?? false), signBy: loaded.state.signBy ?? null,
        halted: loaded.state.halted ?? null, expired: !!loaded.sign_by && loaded.sign_by.getTime() <= at,
        secondsUntilResend: issued === null ? 0 : Math.max(0, Math.ceil((issued + 60_000 - at) / 1000)),
        resendsLeftToday: Math.max(0, 5 - (s?.emailResends ?? []).filter((r) => r.day === day).length),
        documentCheckPending: !!s && s.documentCheckRequired && !s.foreignDocumentCheck,
      };
      return { ...view, pages: signerState3(view) === "review" ? await pageCount(await originalFile(c, caseId, versionId)) : null };
    });
  }

  /** OWN-37-AC2/AC3 read wiring for the current owner's lease/files row (including a non-signing owner).
   * Unit selection follows RO-UNIT: active/pending_signature, started in property-local time, latest start/id.
   */
  async ownerLeaseFiles(session: Session, target: { leaseId: string } | { unitId: string; roomId: string | null }) {
    requireEsign(session, this.enabled());
    ensure(session.kind === "owner");
    const showNames = await tenantNameSetting(session);
    return this.run(session.userId, async (c) => {
      await requireEsignOrganization(c, session, false, this.enabled());
      await this.liveSession(c, session);
      await this.v3Org(c, session);
      const showTenantNames = showNames();
      const byLease = "leaseId" in target;
      const row = (await c.query<{ lease_id: string; case_id: string | null; version_id: string | null; completed: boolean; v3: boolean; tenant_names: string | null;
        start_date: string; end_date: string; signed_date: string | null; signed_on: string | null; place: string; final_pdf_bytes: Buffer | null; waiting: boolean }>(
        `SELECT l.id::text AS lease_id, v.case_id::text, v.id::text AS version_id,
                coalesce(v.state->>'v3'='true' AND v.status IN ('fully_signed','superseded'), false) AS completed,
                coalesce(v.state->>'v3'='true', false) AS v3,
                -- OWN-39-AC3: this owner has signed and others haven't, on a lease that isn't running.
                coalesce(v.state->>'v3'='true' AND v.status IN ('sent','partially_signed') AND v.sign_by > clock_timestamp()
                  AND coalesce(v.state->'halted','null'::jsonb)='null'::jsonb
                  AND l.status IN ('draft','active','pending_signature')
                  AND NOT (l.status='active' AND l.start_date <= (clock_timestamp() AT TIME ZONE p.timezone)::date)
                  AND EXISTS (SELECT 1 FROM esign_signers s WHERE s.version_id=v.id AND s.id=$2 AND s.party_role='owner' AND s.signed_at IS NOT NULL), false) AS waiting,
                l.start_date::text, l.end_date::text,
                to_char(v.completed_at AT TIME ZONE o.timezone, 'MM/DD') AS signed_date,
                -- Brand 4.0's page names the home and the whole day; the same place as 今天's signing rows.
                to_char(v.completed_at AT TIME ZONE o.timezone, 'YYYY-MM-DD') AS signed_on, concat_ws(' ', p.name, u.label, r.label) AS place,
                CASE WHEN v.status IN ('fully_signed','superseded') THEN v.final_pdf_bytes END AS final_pdf_bytes,
                ${showTenantNames ? `(SELECT string_agg(tc.display_name, '、' ORDER BY tc.id) FROM lease_parties lp
                  JOIN contacts tc ON tc.id=lp.contact_id AND tc.org_id=lp.org_id
                 WHERE lp.lease_id=l.id AND lp.org_id=l.org_id AND lp.role IN ('primary','co_tenant')
                   AND tc.archived_at IS NULL)` : "NULL::text"} AS tenant_names
           FROM leases l JOIN organizations o ON o.id=l.org_id
           JOIN properties p ON p.id=l.property_id AND p.org_id=l.org_id
           LEFT JOIN units u ON u.id=l.unit_id AND u.org_id=l.org_id
           LEFT JOIN rooms r ON r.id=l.target_room_id AND r.org_id=l.org_id
           LEFT JOIN LATERAL (SELECT ev.* FROM esign_versions ev JOIN esign_cases ec ON ec.id=ev.case_id
             WHERE ec.lease_id=l.id AND ec.org_id=l.org_id ORDER BY ev.created_at DESC, ev.id DESC LIMIT 1) v ON true
          WHERE l.org_id=$1 AND (($3::uuid IS NOT NULL AND l.id=$3) OR ($3::uuid IS NULL AND l.unit_id=$4
            AND l.target_room_id IS NOT DISTINCT FROM $5::uuid AND l.status IN ('active','pending_signature')
            AND l.start_date <= (clock_timestamp() AT TIME ZONE p.timezone)::date))
            AND EXISTS (SELECT 1 FROM property_owners po JOIN contacts c ON c.id=po.owner_contact_id AND c.org_id=po.org_id
              WHERE po.org_id=l.org_id AND po.property_id=l.property_id AND c.user_id=$2 AND c.archived_at IS NULL
                AND po.effective_from <= (clock_timestamp() AT TIME ZONE o.timezone)::date
                AND (po.effective_to IS NULL OR po.effective_to > (clock_timestamp() AT TIME ZONE o.timezone)::date))
            AND NOT EXISTS (SELECT 1 FROM org_members m WHERE m.org_id=l.org_id AND m.user_id=$2
              AND m.status='active' AND m.role IN ('admin','manager'))
          ORDER BY l.start_date DESC, l.id LIMIT 1`,
        [session.orgId, session.userId, byLease ? uuid(target.leaseId) : null,
          byLease ? null : uuid(target.unitId), byLease || target.roomId === null ? null : uuid(target.roomId)])).rows[0];
      return row ? { leaseId: row.lease_id, completed: row.completed,
        caseId: row.case_id, versionId: row.version_id, v3: row.v3, waiting: row.waiting, tenantName: row.tenant_names,
        startDate: row.start_date, endDate: row.end_date, signedDate: row.signed_date, signedOn: row.signed_on, place: row.place,
        pages: row.completed && row.final_pdf_bytes ? (await PDFDocument.load(row.final_pdf_bytes)).getPageCount() : null } : null;
    });
  }

  /** OWN-37-AC2: a current owner reads the final PDF of a completed signing of that lease (incl. company_tenant). */
  async ownerFinalPdf(session: Session, leaseId: string, caseId: string, versionId: string) {
    requireEsign(session, this.enabled());
    ensure(session.kind === "owner");
    return this.run(session.userId, async (c) => {
      await requireEsignOrganization(c, session, false, this.enabled());
      await this.liveSession(c, session);
      await this.v3Org(c, session);
      const row = await c.query<{ final_pdf_bytes: Buffer; final_digest: string }>(
        `SELECT v.final_pdf_bytes, v.final_digest FROM esign_versions v JOIN esign_cases ec ON ec.id=v.case_id
           JOIN leases l ON l.id=ec.lease_id AND l.org_id=ec.org_id JOIN organizations o ON o.id=l.org_id
          WHERE v.id=$1 AND v.case_id=$2 AND ec.lease_id=$3 AND ec.org_id=$4 AND v.status IN ('fully_signed','superseded')
            AND EXISTS (SELECT 1 FROM property_owners po JOIN contacts c ON c.id=po.owner_contact_id AND c.org_id=po.org_id
                         WHERE po.org_id=l.org_id AND po.property_id=l.property_id AND c.user_id=$5 AND c.archived_at IS NULL
                           AND po.effective_from <= (clock_timestamp() AT TIME ZONE o.timezone)::date
                           AND (po.effective_to IS NULL OR po.effective_to > (clock_timestamp() AT TIME ZONE o.timezone)::date))
            AND NOT EXISTS (SELECT 1 FROM org_members m WHERE m.org_id=l.org_id AND m.user_id=$5 AND m.status='active' AND m.role IN ('admin','manager'))`,
        [uuid(versionId), uuid(caseId), uuid(leaseId), session.orgId, session.userId]);
      ensure(row.rows[0], "Not completed");
      const bytes = new Uint8Array(row.rows[0].final_pdf_bytes);
      ensure(await contractVersionDigest(bytes) === row.rows[0].final_digest, "Document digest mismatch");
      return { bytes, digest: row.rows[0].final_digest };
    });
  }
}

export const esignFlowV3 = new EsignFlowV3();
