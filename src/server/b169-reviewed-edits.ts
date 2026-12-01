/**
 * MGT-169 R1-BILL 帳單預覽 (hub 07-brand/brand-3.0-1113/stories.md § MGT-169), following the B-071 S2 precedent
 * (b071-renewal-reviewed-edits.ts) and kit-gallery-reviewed-edits.ts: the inherited manager layout gates the bills
 * route by static route identity (middleware-set x-pathname) — brand_v3 + billing_previews, then stmt.generate —
 * before its permission, cookie, chrome or trial reads. Every other path skips the block, so reversing exactly this
 * one edit (and the gallery's) must restore the layout of KIT_LAYOUT_BASE byte for byte.
 */
export const B169_LAYOUT_PATH = "src/app/m/layout.tsx";
/** The static route identity, never request input. */
export const B169_BILLS_ROUTE = /^\/m\/payments\/bills\/?$/;
export const B169_LAYOUT_EDIT = `  // MGT-169 R1-BILL (帳單預覽): static route identity before any permission, cookie, chrome or trial read. brand_v3 +
  // billing_previews OFF, or a failed lookup, is the 404; a viewer without stmt.generate is refused here, so neither
  // path reads business data. The page repeats both checks (withPageFlagGate, BillsRoute).
  if (/^\\/m\\/payments\\/bills\\/?$/.test(path)) {
    const { billsRouteEnabledForOrg } = await import("@/server/b169-bills");
    if (!await billsRouteEnabledForOrg(session.orgId)) notFound();
    if (session.kind !== "staff" || !can(session, "stmt.generate")) redirect("/m/noperm?need=stmt.generate");
  }
`;
/** The edit sits right before the layout's per-path permission check. */
export const B169_LAYOUT_ANCHOR = `  const routeDenied = noPermHref(path, session);
`;

export function withoutB169LayoutEdit(text: string): string {
  if (text.split(B169_LAYOUT_EDIT + B169_LAYOUT_ANCHOR).length - 1 !== 1) throw new Error("MGT-169 bills layout edit must apply exactly once, right before the permission check");
  return text.replace(B169_LAYOUT_EDIT + B169_LAYOUT_ANCHOR, B169_LAYOUT_ANCHOR);
}
