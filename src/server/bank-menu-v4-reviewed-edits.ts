/**
 * Brand 4.0, following b4-bell-reviewed-edits.ts: the inherited manager layout tells the menu builder whether 銀行對帳 is
 * left out (bankMenuOffV4: brand_v4 on and the company's bank matching off).
 * Reversing exactly these two edits (with the other reviewed ones) must restore the layout of KIT_LAYOUT_BASE byte for byte.
 */
export const BANK_MENU_V4_IMPORT = `import { bankMenuOffV4 } from "@/server/bank-menu-v4";
`;
export const BANK_MENU_V4_NAV = `, bankOff: await bankMenuOffV4(session)`;

export function withoutBankMenuV4LayoutEdit(text: string): string {
  for (const edit of [BANK_MENU_V4_IMPORT, BANK_MENU_V4_NAV]) {
    if (text.split(edit).length - 1 !== 1) throw new Error("Bank menu layout edits must apply exactly once (import, menu fact)");
  }
  return text.replace(BANK_MENU_V4_IMPORT, () => "").replace(BANK_MENU_V4_NAV, () => "");
}
