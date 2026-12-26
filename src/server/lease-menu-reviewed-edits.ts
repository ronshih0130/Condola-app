/**
 * Following bank-menu-v4-reviewed-edits.ts: the inherited manager layout tells the menu builder whether 租約 is left out
 * (leaseListClosed: the lease list asks for leases.edit, and this session doesn't have it).
 * Reversing exactly these two edits (with the other reviewed ones) must restore the layout of KIT_LAYOUT_BASE byte for byte.
 */
export const LEASE_MENU_IMPORT = `import { leaseListClosed } from "@/server/lease-menu";
`;
export const LEASE_MENU_NAV = `, leasesOff: await leaseListClosed(session)`;

export function withoutLeaseMenuLayoutEdit(text: string): string {
  for (const edit of [LEASE_MENU_IMPORT, LEASE_MENU_NAV]) {
    if (text.split(edit).length - 1 !== 1) throw new Error("Lease menu layout edits must apply exactly once (import, menu fact)");
  }
  return text.replace(LEASE_MENU_IMPORT, () => "").replace(LEASE_MENU_NAV, () => "");
}
