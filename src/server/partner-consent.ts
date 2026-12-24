import type { Client } from "pg";
import { PRIVACY_VERSION } from "./legal-versions";
import { tx, withClient } from "./db";
import { FlowError } from "./errors";
import type { Session } from "./types";
import { isChecksum, type TermsRefusal } from "../lib/shown-terms";
import {
  partnerConsentCovered,
  partnerDocumentConfig,
  resolvePartnerDocument,
  partnerFlag,
  partnerGateEnabled,
  selectPartnerDocuments,
  type PartnerDocument,
  type PartnerDocumentConfig,
  type PartnerDocType,
  type PartnerFlag,
  type PartnerEvidence,
  type SelectedPartnerDocument,
} from "./partner-consent-rules";

export type PartnerRuntime = {
  config: PartnerDocumentConfig;
  privacyVersion?: string;
  /** Tests only. The app always uses PARTNER_PRIVACY_MIN_VERSION. */
  minimum?: string;
  text(entry: PartnerDocument): string | Promise<string>;
  report(entry: { doc_type: PartnerDocType; locale: string }): void;
};

export const partnerRuntime: PartnerRuntime = {
  config: partnerDocumentConfig,
  privacyVersion: PRIVACY_VERSION,
  text: async (entry) => (await import("./partner-consent-bundle")).partnerBundledText(entry.source),
  report: (entry) => console.error(JSON.stringify({
    event: "partner_consent_config_mismatch", doc_type: entry.doc_type, locale: entry.locale,
  })),
};

export type PartnerConsentState = {
  active: boolean;
  required: boolean;
  admin: boolean;
  documents: SelectedPartnerDocument[];
};
const inactive = (): PartnerConsentState => ({
  active: false, required: false, admin: false, documents: [],
});

function reportPartnerReadFailure(stage: "flag" | "state" | "connection" | "signup" | "evidence"): void {
  const fallback = stage === "evidence" ? "required" : "off";
  console.error(JSON.stringify({ event: "partner_consent_read_failed", stage, fallback }));
}

export async function readPartnerFlagOn(client: Client): Promise<PartnerFlag> {
  try {
    const result = await client.query<{ value: unknown }>(
      "SELECT value FROM public.platform_settings WHERE key = 'design_partner_consent_gate'",
    );
    return partnerFlag(result.rows[0]?.value);
  } catch {
    reportPartnerReadFailure("flag");
    return "off";
  }
}

export async function verifiedPartnerDocuments(
  locale: string,
  runtime: PartnerRuntime = partnerRuntime,
): Promise<SelectedPartnerDocument[] | null> {
  let docs: SelectedPartnerDocument[];
  try {
    docs = selectPartnerDocuments(locale, runtime.config, runtime.privacyVersion);
  } catch {
    runtime.report({ doc_type: "privacy", locale: runtime.config.default_locale });
    return null;
  }
  const verified: SelectedPartnerDocument[] = [];
  for (const doc of docs) {
    try {
      verified.push(resolvePartnerDocument(doc, await runtime.text(doc), runtime.privacyVersion));
    } catch {
      // Do not log document contents, user identifiers, IPs or request headers.
      runtime.report({ doc_type: doc.doc_type, locale: doc.locale });
      return null;
    }
  }
  return verified;
}

/** OFF performs only the settings read. Once enabled, the company needs
 * verified privacy evidence, of the minimum version or later. Unrelated database read failures retain D2.
 */
export async function readPartnerStateOn(
  client: Client,
  session: Pick<Session, "kind" | "liveOrgId" | "userId" | "locale">,
  runtime: PartnerRuntime = partnerRuntime,
  knownFlag?: PartnerFlag,
): Promise<PartnerConsentState> {
  try {
    return await evaluatePartnerStateOn(client, session, runtime, knownFlag);
  } catch {
    reportPartnerReadFailure("state");
    return inactive();
  }
}

// Keep the signer checks identical for admission and idempotent inserts.
// Historical rows can predate the attestation constraints.
const validAttestation = `c.user_id IS NOT NULL AND c.authority_attested IS TRUE
  AND c.actor_role IN ('owner', 'admin')
  AND c.consenter_name ~ '[^[:space:]]' AND char_length(c.consenter_name) <= 200
  AND isfinite(c.consented_at) AND c.consented_at <= clock_timestamp()
  AND isfinite(c.recorded_at) AND c.recorded_at <= clock_timestamp()`;

async function evaluatePartnerStateOn(
  client: Client,
  session: Pick<Session, "kind" | "liveOrgId" | "userId" | "locale">,
  runtime: PartnerRuntime,
  knownFlag?: PartnerFlag,
): Promise<PartnerConsentState> {
  if (session.kind !== "staff" || !session.liveOrgId) return inactive();
  const flag = knownFlag ?? await readPartnerFlagOn(client);
  if (flag === "off") return inactive();
  const company = await client.query<{ override: unknown; role: string | null }>(
    `SELECT o.feature_flags -> 'design_partner_consent_gate' AS override, m.role::text AS role
       FROM public.organizations o
       LEFT JOIN public.org_members m ON m.org_id = o.id AND m.user_id = $2 AND m.status = 'active'
      WHERE o.id = $1 AND o.environment = 'live'`,
    [session.liveOrgId, session.userId],
  );
  const member = company.rows[0];
  if (!member || !partnerGateEnabled(flag, member.override)) return inactive();
  const documents = await verifiedPartnerDocuments(session.locale, runtime);
  const admin = member.role === "admin";
  if (!documents) return { active: true, required: true, admin, documents: [] };
  try {
    const result = await client.query<PartnerEvidence>(
      `SELECT doc_type, version, locale, document_sha256, (${validAttestation}) AS attested
         FROM public.partner_agreement_consents c
        WHERE c.company_id = $1 AND c.doc_type = 'privacy'`,
      [session.liveOrgId],
    );
    return { active: true, required: !partnerConsentCovered(documents, result.rows, runtime.minimum), admin, documents };
  } catch {
    reportPartnerReadFailure("evidence");
    return { active: true, required: true, admin, documents: [] };
  }
}

export async function readPartnerState(session: Session): Promise<PartnerConsentState> {
  if (session.kind !== "staff" || !session.liveOrgId) return inactive();
  try {
    return await withClient((client) => readPartnerStateOn(client, session));
  } catch {
    reportPartnerReadFailure("connection");
    return inactive();
  }
}

/** No company exists yet: org overrides cannot apply to signup. */
export async function signupPartnerDocuments(
  locale: string,
  runtime: PartnerRuntime = partnerRuntime,
): Promise<SelectedPartnerDocument[] | null> {
  const flag = await withClient(readPartnerFlagOn);
  // null means enabled but unavailable; [] means OFF.
  return flag === "on" ? verifiedPartnerDocuments(locale, runtime) : [];
}

/** The company's confirmation is refused: this is the text now, with its version and date. */
export type PartnerTextRefusal = TermsRefusal & { documents: SelectedPartnerDocument[] };

/** Null when the form showed exactly the document served now, in its language. "unknown": it didn't say what it showed. */
export function refuseOtherPartnerText(shown: unknown, documents: SelectedPartnerDocument[]): PartnerTextRefusal | "unknown" | null {
  if (!isChecksum(shown)) return "unknown";
  return shown === documents[0]?.sha256 ? null : { change: "privacy", shown: documents[0]?.sha256 ?? "", documents };
}

export type PartnerRequestMeta = { ip: string | null; ua: string | null };

export function partnerRequestMeta(headers: { get(name: string): string | null }): PartnerRequestMeta {
  return {
    ip: headers.get("x-forwarded-for")?.split(",")[0]?.trim() || headers.get("x-real-ip"),
    ua: headers.get("user-agent")?.slice(0, 512) ?? null,
  };
}

/** Caller holds the company row lock, or has just created that company in this transaction. */
export async function insertPartnerDocumentsOn(
  client: Client,
  companyId: string,
  userId: string,
  docs: readonly SelectedPartnerDocument[],
  meta: PartnerRequestMeta,
  submittedName?: string | null,
): Promise<void> {
  if (docs.length !== 1 || docs[0].doc_type !== "privacy" || !/^[0-9a-f]{64}$/.test(docs[0].sha256)) {
    throw new FlowError("errors.consentRequired");
  }
  // Lock membership as well as the company: a concurrent suspension/removal
  // must serialize with this authorization check and immutable snapshot.
  const member = await client.query<{ role: string; is_billing_owner: boolean }>(
    `SELECT role::text AS role, is_billing_owner
       FROM public.org_members
      WHERE org_id = $1 AND user_id = $2 AND status = 'active'
      FOR SHARE`,
    [companyId, userId],
  );
  if (member.rows[0]?.role !== "admin") throw new FlowError("errors.consentRequired");
  const actorRole = member.rows[0].is_billing_owner ? "owner" : "admin";
  let consenter = submittedName?.trim();
  // Signup still snapshots the profile created inside its own transaction.
  if (submittedName === undefined) {
    const profile = await client.query<{ consenter: string }>(
      `SELECT display_name AS consenter
         FROM public.profiles WHERE id = $1::uuid FOR SHARE`,
      [userId],
    );
    consenter = profile.rows[0]?.consenter;
  }
  if (!consenter?.trim() || Array.from(consenter).length > 200) {
    throw new FlowError("errors.partnerConsenterNameRequired");
  }
  await client.query(
    `INSERT INTO public.partner_agreement_consents
       (company_id, user_id, doc_type, version, locale, document_sha256, ip_address, user_agent,
        authority_attested, actor_role, consenter_name)
     SELECT $1::uuid, $2::uuid, d.doc_type, d.version, d.locale, d.sha256, $4::inet, $5,
            true, $6, $7
       FROM jsonb_to_recordset($3::jsonb)
         AS d(doc_type text, version text, locale text, sha256 text)
      WHERE NOT EXISTS (
        SELECT 1 FROM public.partner_agreement_consents c
         WHERE c.company_id = $1 AND c.doc_type = d.doc_type AND c.version = d.version
           AND c.locale = d.locale AND c.document_sha256 = d.sha256
           AND ${validAttestation}
      )`,
    [companyId, userId, JSON.stringify(docs), meta.ip, meta.ua?.slice(0, 512) ?? null,
      actorRole, consenter],
  );
}

/** Runs inside svc(): fresh authorization and privacy evidence share its transaction. Returns a refusal, and stores
 * nothing, when `shown` isn't the checksum of the document served now. */
export async function recordPartnerConsentOn(
  client: Client,
  session: Session,
  checked: boolean,
  authority: boolean,
  meta: PartnerRequestMeta,
  submittedName: string,
  shown: unknown,
  runtime: PartnerRuntime = partnerRuntime,
): Promise<PartnerTextRefusal | "unknown" | null> {
  if (checked !== true || authority !== true || session.kind !== "staff" || !session.liveOrgId) {
    throw new FlowError("errors.consentRequired");
  }
  const flag = await readPartnerFlagOn(client);
  if (flag === "off") throw new FlowError("errors.consentRequired");
  // Serialize double submissions, including submissions from different admins.
  await client.query("SELECT id FROM public.organizations WHERE id = $1 FOR UPDATE", [session.liveOrgId]);
  const state = await readPartnerStateOn(client, session, runtime, flag);
  if (!state.active || !state.admin || state.documents.length !== 1) throw new FlowError("errors.consentRequired");
  const refused = refuseOtherPartnerText(shown, state.documents);
  // The company accepted in the meantime: nothing is asked any more, and nothing is stored for a text nobody was shown.
  if (refused) return state.required ? refused : null;
  await insertPartnerDocumentsOn(client, session.liveOrgId, session.userId, state.documents, meta, submittedName);
  return null;
}

export type PartnerHistoryRow = {
  doc_type: PartnerDocType | "partner_agreement";
  version: string;
  consented_at: Date | string;
  consenter: string;
};

export async function partnerConsentHistory(session: Session): Promise<PartnerHistoryRow[]> {
  const state = session.partnerConsent ?? await readPartnerState(session);
  if (session.kind !== "staff" || !state.active) return [];
  // Pin to live even when the viewer is using the other environment.
  return tx(session.userId, async (client) => {
    const rows = await client.query<PartnerHistoryRow>(
      `SELECT DISTINCT ON (c.doc_type) c.doc_type, c.version, c.consented_at,
              coalesce(c.consenter_name, '—') AS consenter
         FROM public.partner_agreement_consents c
        WHERE c.company_id = $1
        ORDER BY c.doc_type, c.consented_at DESC, c.recorded_at DESC, c.id DESC`,
      [session.liveOrgId],
    );
    return rows.rows;
  }, { orgId: session.liveOrgId, environment: "live" });
}

/** Used only by the signup transaction; flags and integrity were resolved server-side. */
export async function insertSignupPartnerConsentOn(
  client: Client,
  companyId: string,
  userId: string,
  docs: readonly SelectedPartnerDocument[],
  meta: PartnerRequestMeta,
) {
  if (!docs.length) return;
  await client.query("SET LOCAL ROLE service_role");
  await insertPartnerDocumentsOn(client, companyId, userId, docs, meta);
  await client.query("RESET ROLE");
}

