import type { Locale } from "../index";

// RO-UNITS (owner round, 總覽 › 我的物件; OWN-33-AC1). zh-TW: the section title and the status wording are P52
// APPROVED as drafted (Ron 2026-11-15 20:44 PT, PENDING-RON PR-023; frame 「總覽・我的物件」 approved ~13:01 PT).
// 「租客」 when names are hidden reuses the existing i_tenant_hidden wording. Read errors reuse O-STATES. EN translation.
// RO-UNIT (frame 「總覽・我的物件・信義路 2 樓」, approved with the owner round; new words per PENDING-RON PR-023):
// OWN-39 (adopted 2026-12-22): the lease that comes next, and 「待出租」 on day 0. 「其他簽署人」 is TEN-60-AC3's word.
// 「租客」 (row label), 「最近的繳款」, 「進行中的報修」 and 「{n} 月」. 「電話」, 「租期」 and 「月租」 reuse the existing
// dictionary words i_phone_label / i_term / i_rent_label. EN is a draft translation.
const copy = {
  "zh-TW": {
    title: "我的物件",
    tenantHidden: "租客",
    paid: "已確認繳款",
    // MGT-157-AC9: settled in 退租結算. Nothing here says who holds the deposit.
    settled: "已用押金扣抵",
    partial: (rest: string) => `部分已繳・還差 ${rest}`,
    overdue: "逾期未繳",
    vacant: (days: number) => `空租 ${days} 天`,
    tenant: "租客",
    recentPayments: "最近的繳款",
    openRepairs: "進行中的報修",
    month: (n: number) => `${n} 月`,
    available: "待出租",
    waiting: (who: string) => `你已簽署，等待${who}簽署`,
    waitingTenant: "租客",
    waitingOthers: "其他簽署人",
    signed: (date: string) => `已簽約・${date}起租`,
    next: "下一份租約",
    download: "下載已簽署的租約",
  },
  en: {
    title: "My properties",
    tenantHidden: "Tenant",
    paid: "Payment confirmed",
    settled: "Deducted from security deposit",
    partial: (rest: string) => `Partially paid · ${rest} to go`,
    overdue: "Overdue",
    vacant: (days: number) => `Vacant ${days} ${days === 1 ? "day" : "days"}`,
    tenant: "Tenant",
    recentPayments: "Recent payments",
    openRepairs: "Open maintenance requests",
    month: (n: number) => ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][n - 1] ?? String(n),
    available: "Available",
    waiting: (who: string) => `You've signed. Waiting for ${who} to sign`,
    waitingTenant: "the tenant",
    waitingOthers: "the other signers",
    signed: (date: string) => `Signed, starts ${date}`,
    next: "Next lease",
    download: "Download the signed lease",
  },
};
export function brandV3OwnerUnitsCopy(locale: Locale) { return copy[locale]; }
