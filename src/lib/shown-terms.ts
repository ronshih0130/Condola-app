/** Nobody accepts a text other than the one they were shown. A form sends the checksums of the texts it pointed to, and
 * the server compares them with the texts it serves now. A version alone isn't enough: a small change keeps it. */
export type TermsChange = "terms" | "privacy" | "both";
export type TermsRefusal = { change: TermsChange; shown: string };
export type LegalChecksums = { terms: string; privacy: string };

/** The hidden field of every form that accepts the terms and the privacy policy. */
export const SHOWN_TERMS_FIELD = "shownTerms";
/** The hidden field of the company's confirmation, which is about the privacy policy alone. */
export const SHOWN_PRIVACY_FIELD = "shownPrivacy";
/** `error=` of a page that comes back because its form didn't name the text it showed. Whether a text changed isn't
 * known then, so the page says only that nothing was saved. */
export const TERMS_CHANGED = "terms";

export const isChecksum = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
export const shownTermsValue = (now: LegalChecksums) => `${now.terms}.${now.privacy}`;

/** Null when the texts are the same, "unknown" when the form didn't say which texts it showed. */
export function termsChange(shown: unknown, now: LegalChecksums): TermsChange | "unknown" | null {
  const [terms, privacy, ...more] = typeof shown === "string" ? shown.split(".") : [];
  if (!isChecksum(terms) || !isChecksum(privacy) || more.length) return "unknown";
  if (terms !== now.terms) return privacy !== now.privacy ? "both" : "terms";
  return privacy !== now.privacy ? "privacy" : null;
}

export function isTermsRefusal<T>(result: T | TermsRefusal): result is T & TermsRefusal {
  return typeof result === "object" && result !== null && "change" in result && "shown" in result;
}
