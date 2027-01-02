/**
 * Following lease-menu-reviewed-edits.ts: the inherited manager layout tells the menu builder whether 屋主群組 is there
 * (ownerGroupMenu: PLT-82, admin and manager of a live company on 4.0 with owner_group on).
 * Reversing exactly these two edits (with the other reviewed ones) must restore the layout of KIT_LAYOUT_BASE byte for byte.
 */
export const OWNER_GROUP_MENU_IMPORT = `import { ownerGroupMenu } from "@/server/owner-group-setup";
`;
export const OWNER_GROUP_MENU_NAV = `, ownerGroups: await ownerGroupMenu(session)`;

export function withoutOwnerGroupMenuLayoutEdit(text: string): string {
  for (const edit of [OWNER_GROUP_MENU_IMPORT, OWNER_GROUP_MENU_NAV]) {
    if (text.split(edit).length - 1 !== 1) throw new Error("Owner group menu layout edits must apply exactly once (import, menu fact)");
  }
  return text.replace(OWNER_GROUP_MENU_IMPORT, () => "").replace(OWNER_GROUP_MENU_NAV, () => "");
}
