import { createHash } from "node:crypto";
import rawConfig from "../../config/partner-consent-documents.json";
import { PRIVACY_VERSION } from "./legal-versions";

export const PARTNER_DOC_TYPES = ["privacy"] as const;
export type PartnerDocType = (typeof PARTNER_DOC_TYPES)[number];
export type PartnerFlag = "off" | "org" | "on";
export type PartnerDocument = {
  locale: string;
  version: string;
  effective_date: string;
  full_text_url: string;
  source: string;
  sha256?: string;
  min_privacy_version: string;
};
export type PartnerDocumentConfig = {
  default_locale: string;
  documents: Record<PartnerDocType, PartnerDocument[]>;
};
export type SelectedPartnerDocument = PartnerDocument & {
  doc_type: PartnerDocType;
  fallback: boolean;
  sha256: string;
};
export type PartnerEvidence = {
  doc_type: string;
  version: string;
  locale: string;
  document_sha256: string;
  attested: boolean | null;
};

export const partnerDocumentConfig = rawConfig as PartnerDocumentConfig;

/**
 * The oldest privacy document a company's acceptance may be of. A company is asked again only when this is raised.
 * Only Ron raises it, and he decides each time what is a major change. A major change gives the document a new number
 * and raises this minimum in the same change; for any other change of the text both stay as they are.
 */
export const PARTNER_PRIVACY_MIN_VERSION = "v3.0";

const DOCUMENT_NUMBER = /^v(0|[1-9]\d{0,3})\.(0|[1-9]\d{0,3})$/;

/** "v3.0" as numbers. Null for any other form. */
export function partnerDocumentNumber(version: unknown): readonly [number, number] | null {
  const parts = typeof version === "string" ? DOCUMENT_NUMBER.exec(version) : null;
  return parts && [Number(parts[1]), Number(parts[2])];
}

/**
 * Whether a stored version ("v3.0@2099-12-31") is at least this document number. The date behind the @ is not compared:
 * it can be a placeholder that is later than the real date.
 */
export function partnerVersionAtLeast(stored: unknown, minimum: string): boolean {
  if (typeof stored !== "string") return false;
  const [version, date, ...more] = stored.split("@");
  const own = partnerDocumentNumber(version), least = partnerDocumentNumber(minimum);
  if (!own || !least || more.length || !partnerISODate(date)) return false;
  return own[0] !== least[0] ? own[0] > least[0] : own[1] >= least[1];
}

export function partnerFlag(value: unknown): PartnerFlag {
  return value === "on" || value === "org" ? value : "off";
}

export function partnerGateEnabled(global: unknown, override: unknown): boolean {
  const flag = partnerFlag(global);
  return flag === "on" ? override !== false : flag === "org" && override === true;
}

export function partnerISODate(value: unknown): value is string {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value)
    && Number.isFinite(Date.parse(value))
    && new Date(value).toISOString().slice(0, 10) === value;
}

export function parsePartnerDocumentConfig(value: unknown): PartnerDocumentConfig {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("partner config");
  const config = value as PartnerDocumentConfig;
  if (typeof config.default_locale !== "string" || !config.default_locale.trim()
      || !config.documents || typeof config.documents !== "object") throw new Error("partner config");
  if (Object.keys(config.documents).length !== 1) throw new Error("partner config documents");
  const entries = config.documents.privacy;
  if (!Array.isArray(entries) || !entries.length) throw new Error("partner config entries");
  const locales = new Set<string>();
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") throw new Error("partner config entry");
    for (const key of ["locale", "version", "effective_date", "full_text_url", "source"] as const) {
      if (typeof entry[key] !== "string" || !entry[key].trim()) throw new Error("partner config field");
    }
    if (locales.has(entry.locale)) throw new Error("partner config duplicate locale");
    locales.add(entry.locale);
    if (!partnerISODate(entry.effective_date)
        || !entry.full_text_url.startsWith("/") || entry.full_text_url.startsWith("//")
        || !entry.source.startsWith("content/") || entry.source.split("/").includes("..")
        || !entry.source.endsWith(".md")) throw new Error("partner config field");
    if (!partnerISODate(entry.min_privacy_version)) throw new Error("privacy: invalid minimum");
  }
  if (!locales.has(config.default_locale)) throw new Error("partner config fallback");
  return config;
}

export function selectPartnerDocuments(
  locale: string,
  config: PartnerDocumentConfig = partnerDocumentConfig,
  privacyVersion: string = PRIVACY_VERSION,
): SelectedPartnerDocument[] {
  parsePartnerDocumentConfig(config);
  return PARTNER_DOC_TYPES.map((doc_type) => {
    const entries = config.documents[doc_type];
    const own = entries.find((entry) => entry.locale === locale);
    const entry = own ?? entries.find((entry) => entry.locale === config.default_locale)!;
    return {
      ...entry, doc_type, fallback: !own, sha256: entry.sha256 ?? "",
      version: `${entry.version}@${privacyVersion}`,
    };
  });
}

/** A single header avoids ambiguous evidence when a document contains duplicates. */
export function partnerDocumentHeader(text: string, name: string): string | null {
  const pattern = new RegExp("^[ \\t]*(?:-[ \\t]*)?" + name + "：[ \\t]*(.*?)[ \\t]*$", "gm");
  const matches = [...text.matchAll(pattern)];
  if (matches.length > 1) throw new Error("duplicate document header");
  return matches[0]?.[1] ?? null;
}

/** This also computes the exact served UTF-8 byte hash used at signing. */
export function resolvePartnerDocument(
  entry: SelectedPartnerDocument,
  text: string,
  privacyVersion: string = PRIVACY_VERSION,
): SelectedPartnerDocument {
  if (entry.doc_type !== "privacy") throw new Error("unexpected partner document");
  if (!partnerISODate(privacyVersion)) throw new Error("privacy: invalid PRIVACY_VERSION");
  if (!partnerISODate(entry.min_privacy_version)) throw new Error("privacy: invalid minimum");
  if (privacyVersion < entry.min_privacy_version) {
    throw new Error(`privacy: PRIVACY_VERSION ${privacyVersion} < min ${entry.min_privacy_version}`);
  }
  const version = partnerDocumentHeader(text, "版本");
  if (!version?.trim() || `${version}@${privacyVersion}` !== entry.version) {
    throw new Error("privacy: 版本 header mismatch");
  }
  if (!partnerDocumentNumber(version)) throw new Error("privacy: 版本 must be a number like v3.0");
  if (entry.effective_date !== privacyVersion || partnerDocumentHeader(text, "生效日期") !== privacyVersion) {
    throw new Error(`privacy: 生效日期 header must equal PRIVACY_VERSION ${privacyVersion}`);
  }
  return { ...entry, sha256: createHash("sha256").update(text, "utf8").digest("hex") };
}

// Privacy v3.0 only (no partner agreement). B-027's separate DB check
// app.b027_require_partner_consent still demands an agreement row, so its
// partner_consent_gate flag must stay OFF until a privacy-only migration.
/** An acceptance counts from the minimum version on. It doesn't have to be of the text that is served now. */
export function partnerConsentCovered(
  docs: readonly SelectedPartnerDocument[],
  rows: readonly PartnerEvidence[],
  minimum: string = PARTNER_PRIVACY_MIN_VERSION,
): boolean {
  const [privacy] = docs;
  return docs.length === 1 && privacy.doc_type === "privacy" && /^[0-9a-f]{64}$/.test(privacy.sha256)
    && rows.some(row => row.doc_type === "privacy" && partnerVersionAtLeast(row.version, minimum)
      && row.locale === privacy.locale && /^[0-9a-f]{64}$/.test(row.document_sha256) && row.attested === true);
}
