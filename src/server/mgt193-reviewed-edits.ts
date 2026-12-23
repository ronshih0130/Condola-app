/**
 * MGT-193 (lighter 今天), following b074-reviewed-edits.ts: with brand_v3 on, the inherited manager layout reads the
 * company once and skips the chrome figures the v3 shell does not show, and the trial reminder takes its switch from that same read;
 * with it off, loadManagerChrome and the reminder's own read as before.
 * Reversing exactly these three edits (with the other reviewed ones) must restore the layout of KIT_LAYOUT_BASE
 * byte for byte.
 */
export const MGT193_IMPORT_ANCHOR = `import { can, hasPersonalReminders, noPermHref } from "@/server/perms";
`;
export const MGT193_IMPORT = `import { companySwitchOn, loadShellV3, trialSwitchOn } from "@/server/company-switches";
`;
export const MGT193_BASE_LOAD = `  const { flags, firm, badge } = await loadManagerChrome(session);
  const banner = session.kind === "staff" ? await trialBannerFor(session) : null;
`;
export const MGT193_BRAND = `  // Each of moneyV3 / reportV3 / notifyV3 is itself this organization's brand_v3 answer (read only on its route), so
  // the v3 shell is chosen exactly when brand_v3 is ON.
  const brandV3 = moneyV3 ?? reportV3 ?? notifyV3 ?? await brandV3EnabledForOrg(session.orgId);
`;
export const MGT193_LOAD = `  // The v3 shell shows only the company's name: no transaction for the try-out marks and counts it does not show.
  // Its switches come from the same one read of the company.
  const { flags, firm, badge } = brandV3 ? await loadShellV3(session) : await loadManagerChrome(session);
  const banner = session.kind === "staff" ? await (brandV3 ? trialBannerFor(session, trialSwitchOn) : trialBannerFor(session)) : null;
`;
export const MGT193_BASE_NAV = `await maintUnitAssignEnabledForOrg(session.orgId) : false };
`;
export const MGT193_NAV = `await maintUnitAssignEnabledForOrg(session.orgId, orgId => companySwitchOn(orgId, "maint_unit_assign")) : false };
`;

export function withoutMgt193LayoutEdit(text: string): string {
  for (const edit of [MGT193_IMPORT_ANCHOR + MGT193_IMPORT, MGT193_BRAND + MGT193_LOAD, MGT193_NAV]) {
    if (text.split(edit).length - 1 !== 1) throw new Error("MGT-193 layout edits must apply exactly once (import, load, unit switch)");
  }
  return text.replace(MGT193_IMPORT_ANCHOR + MGT193_IMPORT, () => MGT193_IMPORT_ANCHOR)
    .replace(MGT193_BRAND + MGT193_LOAD, () => MGT193_BASE_LOAD + MGT193_BRAND)
    .replace(MGT193_NAV, () => MGT193_BASE_NAV);
}
