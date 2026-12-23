import { createHash } from "node:crypto";
import { SHOWN_TERMS_FIELD, shownTermsValue, termsChange, type LegalChecksums, type TermsRefusal } from "../lib/shown-terms";

const checksum = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
let checksums: LegalChecksums | undefined;

/** Of the texts that /terms and /privacy serve. They are part of the build, so one release has one pair. */
async function legalChecksums(): Promise<LegalChecksums> {
  if (!checksums) {
    const { termsText, privacyText } = await import("./legal-texts");
    checksums = { terms: checksum(termsText), privacy: checksum(privacyText) };
  }
  return checksums;
}

/** For the page: what its form sends back. */
export async function shownTerms(): Promise<string> {
  return shownTermsValue(await legalChecksums());
}

/** What the form showed against what is served now. */
export async function compareShownTerms(shown: unknown): Promise<TermsRefusal | "unknown" | null> {
  const now = await legalChecksums(), change = termsChange(shown, now);
  return change === null || change === "unknown" ? change : { change, shown: shownTermsValue(now) };
}

/**
 * Call it before anything is read or written for a ticked box. Null: go on. Otherwise return the refusal to the form,
 * which stays as it is, with an empty tick. When the form doesn't name its text, as on a page of an earlier release,
 * `again` redirects to that page with `error=terms`, and stale-form.mjs makes the browser load it anew.
 */
export async function refuseOtherTerms(form: FormData, again: () => never): Promise<TermsRefusal | null> {
  if (form.get("consent") !== "on") return null;
  const result = await compareShownTerms(form.get(SHOWN_TERMS_FIELD));
  return result === "unknown" ? again() : result;
}
