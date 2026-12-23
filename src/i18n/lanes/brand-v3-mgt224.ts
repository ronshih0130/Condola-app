import type { Locale } from "../index";

/** MGT-224 (adopted with all strings, CoS 2026-12-23): a deposit recorded before the signing isn't billed again. */
const copy = {
  "zh-TW": {
    received: (agreed: string) => `押金 ${agreed} 已收，不列入這張帳單。`,
    rest: (agreed: string, paid: string, rest: string) => `押金 ${agreed}，簽約前已付 ${paid}，這張帳單應繳 ${rest}。`,
    unrecorded: (amount: string) => `這張帳單包含其餘押金 ${amount}，尚未記錄收到。`,
    open: (amount: string) => `押金還差 ${amount}，不會自動列入帳單。收到後，請在這裡記錄。`,
  },
  en: {
    received: (agreed: string) => `The security deposit of ${agreed} was received, so it isn't on this bill.`,
    rest: (agreed: string, paid: string, rest: string) => `Security deposit ${agreed}: ${paid} was paid before signing, ${rest} is due on this bill.`,
    unrecorded: (amount: string) => `This bill includes the rest of the security deposit, ${amount}, which hasn't been recorded as received.`,
    open: (amount: string) => `${amount} of the security deposit is still open. It isn't billed by itself. When you receive it, record it here.`,
  },
};
export const mgt224Copy = (locale: Locale) => copy[locale];
