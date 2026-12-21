import privacy from "../../content/legal/privacy.md";

export function partnerBundledText(source: string): string {
  if (source !== "content/legal/privacy.md") throw new Error("partner document not bundled");
  return privacy;
}
