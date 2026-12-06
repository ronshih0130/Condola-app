/**
 * B-074 R6-FAB (hub 07-brand/brand-3.0-1113/stories.md § MGT-143), following b169-reviewed-edits.ts and
 * kit-gallery-reviewed-edits.ts: the inherited manager layout passes the phone 「＋」 actions this session may do to the
 * v3 shell (server-derived by loadQuickActions; each destination re-admits). Reversing exactly these two edits (with
 * the gallery's and MGT-169's) must restore the layout of KIT_LAYOUT_BASE byte for byte.
 */
export const B074_LAYOUT_IMPORT = `import { loadQuickActions } from "@/server/b074-quick-action-access";
`;
/** The import sits right after the first line of the layout. */
export const B074_IMPORT_ANCHOR = `import { shellTodayTitle } from "@/i18n/lanes/brand-v3";
`;
export const B074_LAYOUT_BASE_PROP = `next="/m" /> : null}>
`;
export const B074_LAYOUT_PROP = `next="/m" /> : null}
      // B-074 R6-FAB (MGT-143): phone 「＋」 with only the actions this session may do; each destination re-admits.
      quickActions={await loadQuickActions(session)}>
`;

export function withoutB074LayoutEdit(text: string): string {
  if (text.split(B074_IMPORT_ANCHOR + B074_LAYOUT_IMPORT).length - 1 !== 1 || text.split(B074_LAYOUT_PROP).length - 1 !== 1) {
    throw new Error("B-074 quick-action layout edit must apply exactly once (import after the first line, the shell prop)");
  }
  return text.replace(B074_IMPORT_ANCHOR + B074_LAYOUT_IMPORT, B074_IMPORT_ANCHOR).replace(B074_LAYOUT_PROP, B074_LAYOUT_BASE_PROP);
}
