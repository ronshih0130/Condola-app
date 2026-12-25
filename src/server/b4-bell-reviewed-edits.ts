/**
 * Brand 4.0 row B4 (hub 07-brand/brand-4.0/wave6/BUILD-ORDER.md), following b074-reviewed-edits.ts: the inherited manager
 * layout tells the v3 shell whether staff have a bell (staffBellV4: brand_v4 and the notification switch on, no assigned custom role).
 * Reversing exactly these two edits (with the other reviewed ones) must restore the layout of KIT_LAYOUT_BASE byte for byte.
 */
export const B4_BELL_IMPORT_ANCHOR = `import { companySwitchOn, loadShellV3, trialSwitchOn } from "@/server/company-switches";
`;
export const B4_BELL_IMPORT = `import { staffBellV4 } from "@/server/staff-bell-v4";
`;
export const B4_BELL_PROP_ANCHOR = `      buildSha={BUILD_SHA}
      // The layout is kept`;
export const B4_BELL_PROP = `      bell={await staffBellV4(session)}
`;

export function withoutB4BellLayoutEdit(text: string): string {
  for (const edit of [B4_BELL_IMPORT_ANCHOR + B4_BELL_IMPORT, B4_BELL_PROP + B4_BELL_PROP_ANCHOR]) {
    if (text.split(edit).length - 1 !== 1) throw new Error("B4 bell layout edits must apply exactly once (import, shell prop)");
  }
  return text.replace(B4_BELL_IMPORT_ANCHOR + B4_BELL_IMPORT, () => B4_BELL_IMPORT_ANCHOR).replace(B4_BELL_PROP + B4_BELL_PROP_ANCHOR, () => B4_BELL_PROP_ANCHOR);
}
