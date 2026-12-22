/**
 * MGT-26, following b074-reviewed-edits.ts: the /m layout and 更多 also tell the menu whether bank_matching is on
 * (b3-bank-menu.ts), in the v3 branch only. Reversing exactly these two edits restores either file byte for byte.
 */
const EDITS = ['import { bankMatchingInMenu } from "@/server/b3-bank-menu";\n', ", bankMatching: await bankMatchingInMenu(session)"];

export function withoutBankMenuEdit(text: string): string {
  return EDITS.reduce((out, edit) => {
    if (out.split(edit).length - 1 !== 1) throw new Error("MGT-26 bank menu edit must apply exactly once");
    return out.replace(edit, "");
  }, text);
}
