import type { Locale } from "../index";

// RO-UNITS (owner round, 總覽 › 我的物件; OWN-33-AC1). zh-TW: the section title and the status wording are P52
// APPROVED as drafted (Ron 2026-11-15 20:44 PT, PENDING-RON PR-023; frame 「總覽・我的物件」 approved ~13:01 PT).
// 「租客」 when names are hidden reuses the existing i_tenant_hidden wording. Read errors reuse O-STATES. EN translation.
// RO-UNIT (frame 「總覽・我的物件・信義路 2 樓」, approved with the owner round; new words per PENDING-RON PR-023):
// OWN-39 (adopted 2026-12-22): the lease that comes next, and 「待出租」 on day 0. 「其他簽署人」 is TEN-60-AC3's word.
// PLT-60: the days (OWN-41's words 7 to 7c), shown while owner_home_days is on. A day due says nothing about whether the money has arrived.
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
    paidOn: (date: string) => `已確認繳款，${date}`,
    reportedOn: (date: string) => `已回報 ${date} 繳款，待確認`,
    openUntil: (date: string) => `尚未確認繳款，${date} 到期`,
    openToday: "尚未確認繳款，今日到期",
    partialUntil: (rest: string, date: string) => `${rest}，${date} 到期`,
    partialToday: (rest: string) => `${rest}，今日到期`,
    partialLate: (date: string) => `已確認部分繳款，其餘 ${date} 到期`,
    vacant: (days: number) => `空租 ${days} 天`,
    tenant: "租客",
    recentPayments: "最近的繳款",
    openRepairs: "進行中的報修",
    finishedRepairs: "最近完成的報修",
    finishedOn: (date: string, state: string) => `${date} ${state}`,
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
    paidOn: (date: string) => `Payment confirmed, ${date}`,
    reportedOn: (date: string) => `Reported as paid on ${date}, waiting for confirmation`,
    openUntil: (date: string) => `Payment not confirmed yet, due ${date}`,
    openToday: "Payment not confirmed yet, due today",
    partialUntil: (rest: string, date: string) => `${rest}, due ${date}`,
    partialToday: (rest: string) => `${rest}, due today`,
    partialLate: (date: string) => `Partially paid, the rest was due ${date}`,
    vacant: (days: number) => `Vacant ${days} ${days === 1 ? "day" : "days"}`,
    tenant: "Tenant",
    recentPayments: "Recent payments",
    openRepairs: "Open maintenance requests",
    finishedRepairs: "Recently finished maintenance",
    finishedOn: (date: string, state: string) => `${state}, ${date}`,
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
