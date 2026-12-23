import { createHash } from "node:crypto";
import { PRIVACY_VERSION } from "./legal-versions";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { partnerDocumentConfig } from "./partner-consent-rules";
import type { PartnerRuntime } from "./partner-consent";

// Original v0.1 evidence pins, independent of the active privacy configuration.
export const archivedAgreements = [
  { locale: "zh-TW", version: "v0.1", source: "content/partner/partner-agreement.zh-TW.md",
    sha256: "466c1ea98c2161bee2e55035603f00999ded51364c7046e88ef586868a35aa4b" },
  { locale: "en", version: "v0.1", source: "content/partner/partner-agreement.en.md",
    sha256: "b1a05c377de167f7101d2dfb1cc0554df4aab82fda4bc9e12f740d63dc1be0a2" },
] as const;

export function partnerTestRuntime(
  privacyText = readFileSync(resolve("content/legal/privacy.md"), "utf8"),
  privacyVersion = PRIVACY_VERSION,
): PartnerRuntime {
  const config = structuredClone(partnerDocumentConfig);
  return {
    config,
    privacyVersion,
    text: () => privacyText,
    report: () => {},
  };
}

/** What a form sends that showed the text of this runtime. */
export const shownBy = (runtime: PartnerRuntime) =>
  createHash("sha256").update(runtime.text(runtime.config.documents.privacy[0]) as string).digest("hex");
