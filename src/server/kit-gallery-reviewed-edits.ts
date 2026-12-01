/**
 * Components gallery (hub 07-brand/brand-3.0-1113/components-basic-spec.md §8; Codex r1 finding 1 on #7), following
 * the B-071 S2 precedent (b071-renewal-reviewed-edits.ts): the inherited manager layout admits the gallery's static
 * route identity — effective brand_v3 and a native company administrator, the same rule as
 * src/components/v3/kit/admission.ts — before its cookie, permission, chrome or trial reads. Every other path skips
 * the line, so reversing exactly this one edit must restore the layout of KIT_LAYOUT_BASE byte for byte.
 */
export const KIT_LAYOUT_BASE = "135bb2ea";
export const KIT_LAYOUT_PATH = "src/app/m/layout.tsx";
/** The static route identity (middleware-set x-pathname), never request input. */
export const KIT_GALLERY_ROUTE = /^\/m\/settings\/components\/?$/;
export const KIT_LAYOUT_EDIT = `  // components-basic-spec §8 (kit-gallery-reviewed-edits.ts): the gallery's admission, effective brand_v3 and a native
  // company administrator, before any cookie, permission or business read in this layout. Other paths skip this line.
  if (/^\\/m\\/settings\\/components\\/?$/.test(path) && !(session.kind === "staff" && session.role === "admin" && session.customRole?.assigned !== true && await brandV3EnabledForOrg(session.orgId))) notFound();
`;
export const KIT_LAYOUT_ANCHOR = `  await requireCurrentConsent(session, "page", path || "/m");\n`;

export function withoutKitGalleryLayoutEdit(text: string): string {
  if (text.split(KIT_LAYOUT_ANCHOR + KIT_LAYOUT_EDIT).length - 1 !== 1) throw new Error("kit gallery layout edit must apply exactly once, right after consent");
  return text.replace(KIT_LAYOUT_ANCHOR + KIT_LAYOUT_EDIT, KIT_LAYOUT_ANCHOR);
}
