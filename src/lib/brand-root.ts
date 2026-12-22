import { BRAND_V2_PAGE_STYLES } from "../server/brand-v2";

/** v3 is a delta; it can never attach without its v2 base. */
export function brandRoot({ v2, v3 }: { v2: boolean; v3: boolean }) {
  const attributes: { "data-brand"?: "v2"; "data-brand-v3"?: "1" } = {};
  const stylesheets: string[] = [];
  if (v2) {
    attributes["data-brand"] = "v2";
    stylesheets.push("/brand/v2/theme.css", ...BRAND_V2_PAGE_STYLES);
    if (v3) {
      attributes["data-brand-v3"] = "1";
      stylesheets.push("/brand/v3/theme.css", "/brand/v3/shell.css", "/brand/v3/today.css", "/brand/v3/money.css", "/brand/v3/owner.css");
    }
  }
  return { attributes, stylesheets };
}

export const BRAND_V4_STYLES = ["/brand/v4/tokens.css", "/brand/v4/bridge.css", "/brand/v4/components.css", "/brand/v4/shell.css"] as const;

/**
 * Brand 4.0 step 0: attaches last, over whichever v2 base the document has. The 4.0 rules need all three attributes, so
 * a sign-in page (v2 base, no organization) also gets the v3 attribute, never the v3 sheets. Without v2 it does nothing.
 */
export function attachBrandV4(root: ReturnType<typeof brandRoot>) {
  if (root.attributes["data-brand"] !== "v2") return root;
  Object.assign(root.attributes, { "data-brand-v3": "1", "data-brand-v4": "1" });
  root.stylesheets.push(...BRAND_V4_STYLES);
  return root;
}
