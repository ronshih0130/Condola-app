import type { Locale } from "../index";

const copy = {
  "zh-TW": { m: "管理方", t: "租客", o: "屋主", v: "廠商", account: "{role}：{name}" },
  en: { m: "Property management company", t: "Tenant", o: "Owner", v: "Vendor", account: "{role}: {name}" },
};

export function brandV3Copy(locale: Locale) {
  return copy[locale];
}

// B-043 AREAS / shell aria labels; PLT-44-AC11 identity pattern.
const navigationCopy = {
  "zh-TW": {
    properties: "物件與租客",
    money: "收款",
    maintenance: "維修",
    more: "更多",
    roles: "角色權限",
    // R5-TEAM frame crumb 「設定 › 團隊」 (MGT-133; brand_v3 navigation only).
    team: "團隊",
    import: "資料匯入",
    navigation: "主要導覽",
    context: "{company}｜{name}（{role}）",
    // SH-NONAME: no display name → drop the name and its 「｜」.
    contextNoName: "{company}（{role}）",
    brandParty: "{brand}・{party}",
  },
  en: {
    properties: "Properties and tenants",
    money: "Payments",
    maintenance: "Maintenance",
    more: "More",
    roles: "Role permissions",
    team: "Team",
    import: "Data import",
    navigation: "Main navigation",
    context: "{company} · {name} ({role})",
    contextNoName: "{company} ({role})",
    brandParty: "{brand} · {party}",
  },
};
export type NavigationCopyKey = keyof typeof navigationCopy.en;
export function brandV3NavigationCopy(locale: Locale) { return navigationCopy[locale]; }

// screens.md, Shell strings and states (Ron 2026-11-14 15:24 PT); EN is draft.
export function brandV3ShellCopy(locale: Locale) {
  return locale === "en"
    ? { menuContext: "{role} · {company}", close: "Close" }
    : { menuContext: "{role}・{company}", close: "關閉" };
}

/** Server supplies the rendered date to avoid a midnight hydration mismatch. */
export function shellTodayTitle(now: Date, locale: Locale) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Taipei", month: "numeric", day: "numeric", weekday: "short",
  }).formatToParts(now);
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find(p => p.type === type)!.value;
  const weekday = part("weekday");
  if (locale === "en") {
    const month = new Intl.DateTimeFormat("en-US", { timeZone: "Asia/Taipei", month: "short" }).format(now);
    return `Today · ${weekday} ${part("day")} ${month}`;
  }
  const week: Record<string, string> = { Mon: "一", Tue: "二", Wed: "三", Thu: "四", Fri: "五", Sat: "六", Sun: "日" };
  return `今天・${part("month")} 月 ${part("day")} 日（${week[weekday]}）`;
}

// 今天: screens B3A-TODAY/ROW/NUM, T-ROWS/LINE/WAIT/CLEAR/FAIL/NUM-ZERO/MORE,
// SH-NONAME/SANDBOX; DECISIONS 2026-11-14 20:50. English is a plain-language translation.
const todayCopy = {
  "zh-TW": {
    title: "今天", greeting: "{name}，", greetingOnly: "{name}早。", headline: "今天有 {count} 件待你處理。",
    waitingHeadline: "今天沒有待你處理的事項。", clearHeadline: "今天的事項皆已處理完成。", clear: "今天的事項皆已處理完成",
    failure: "待辦暫時讀不到。", failureDetail: "你的資料均已保留，請稍後再試。", retry: "再試一次",
    // MGT-193-AC1 (adopted 2026-12-22): one line per source that couldn't be read. The group titles are the approved
    // 「待你處理・{count} 件」／「等待他人・{count} 件」 without the count, which isn't known then.
    sourceFailed: "{item}目前無法載入，請再試一次。", setupFailed: "目前無法載入，請再試一次。", minePartial: "待你處理", othersPartial: "等待他人",
    sourcePayments: "繳款", sourceRentals: "租約", sourceOverdue: "逾期", sourceRepairs: "維修", sourceBank: "銀行對帳",
    sourceMonthClose: "月結", sourceReply: "訊息", sourceInvites: "邀請", sourceReminders: "繳款提醒", // MGT-229-AC3
    sandbox: "此處的人名、地址和金額皆為範例。", mine: "待你處理・{count} 件", others: "等待他人・{count} 件",
    paymentSummary: "確認 {count} 筆繳款", vacantSummary: "找新租客 {count} 件",
    renewalSummary: "詢問 {count} 份續約", earlySummary: "提早找租客 {count} 件",
    waitingSummary: "另外 {count} 件在等{parties}。", summaryEnd: "。", separator: "、", separatorDot: "・",
    partyTenant: "租客", partyOwner: "屋主", partyVendor: "廠商", partyManager: "管理方", partyLast: "和",
    rentals: "出租與租約", checked: "{areas}都看過了，沒有要處理的事。",
    // MGT-210 (hub stories.md, 2026-12-22), verbatim.
    signCompany: "代表公司簽署", signLine: "{name}・簽署期限 {date}", signBy: "簽署期限 {date}", waitCompanySign: "等待{name}代表公司簽署", colleague: "同事",
    waitSign: "等待{name}簽署", waitSignMany: "等待 {count} 位簽署",
    // MGT-191-AC1 (hub stories.md, 2026-12-22), verbatim.
    stepCreate: "建立租約", stepInvite: "邀請租客", stepSign: "簽約", stepJoin: "待{name}加入",
    stepCreateLine: "{name}已加入・{room}", stepInviteLine: "租約已建立，尚未邀請{name}", stepLapsed: "{name}的邀請已失效", stepSignLine: "{name}已加入・尚未簽約",
    confirm: "確認已繳款", vacant: "找新租客", renewal: "詢問續約意願", early: "提早找租客",
    yourStep: "待你處理・{step}", reReport: "等租客{name}重新回報", overdueTurn: "等租客{name}繳款",
    reported: "已回報・待確認", vacantBadge: "待出租", earlyBadge: "即將空出",
    vacantDays: "空了 {days} 天", vacantRent: "每月少收 {amount}",
    renewalDate: "租約 {date} 到期", renewalDays: "{days} 天後到期", departureDate: "{date} 搬出", overdueRent: "{month} 月租金 {amount}", overdueOpen: "逾期未繳 {amount}", declined: "{name}不續約",
    overdue: "逾期 {days} 天", more: "看全部 {count} 件",
    confirmedBills: "{month} 月帳單，已確認繳款", noConfirmed: "尚無已確認的繳款", source: "查來源",
    billProgress: "應繳 {amount}・已確認 {percent}%・{paid}／{total} 筆",
    billProgressWithoutPercent: "應繳 {amount}・已確認 {paid}／{total} 筆",
    // T-ROWS-2 / T-REPAIR (Round 7 batch 2, approved 2026-11-16 by standing delegation). B6 step words; new words
    // verbatim from screens.md § Round 7 batch 2; supporting-line entries follow the approved T-LINE template.
    repairConfirm: "核對費用", repairDispatch: "派工", repairReEstimate: "重新估價", repairInProgress: "處理中",
    repairApprove: "核准估價", repairDo: "到場維修", repairReport: "回報費用",
    waitManager: "等管理方{step}", waitOwner: "等屋主{step}", waitVendor: "等廠商{step}", repairDay: "第 {days} 天",
    whyDeclined: "廠商沒有接", whyLink: "廠商的連結已失效",
    whyUnshared: "尚未把連結傳給廠商。請先確認分享內容。",
    reply: "回覆", replyTitle: "待你回覆", replyLine: "{count} 則・最久 {wait}", waitHours: "{count} 小時", waitDays: "{count} 天",
    bank: "開始對帳", bankTitle: "銀行對帳", bankLine: "{count} 筆銀行明細尚未對帳",
    monthClose: "開始月結", monthCloseTitle: "月結", monthCloseLine: "{month} 月尚未月結・{count} 位屋主待收報表", monthCloseOnlyLine: "{month} 月尚未月結",
    // Supporting-line entries as drawn in the Round 7 batch 2 manager frame 「今天・全部種類的列都在（經理）」 (the
    // accountant frame drops the 對帳／月結 numbers; the manager frame wins). T-HEAD-VAR (Round 7 batch 4, approved
    // 2026-11-16 by standing delegation) adds 「處理中 {n} 件」 and 管理方 as the last waiting party, verbatim.
    confirmCostSummary: "核對 {count} 筆費用", dispatchSummary: "派工 {count} 件", reEstimateSummary: "重新估價 {count} 件",
    inProgressSummary: "處理中 {count} 件",
    // MGT-191-AC4: the phrases for the leases' rows, each at the place its row has.
    companySignSummary: "代表公司簽署 {count} 份", leaseCreateSummary: "建立 {count} 份租約", leaseInviteSummary: "邀請租客 {count} 件", leaseSignSummary: "簽約 {count} 份",
    companySignSummaryOne: "代表公司簽署 1 份", leaseCreateSummaryOne: "建立 1 份租約", leaseInviteSummaryOne: "邀請租客 1 件", leaseSignSummaryOne: "簽約 1 份",
    inviteResendSummary: "再寄 {count} 份邀請", inviteResendSummaryOne: "再寄 1 份邀請",
    replySummary: "回覆 {count} 則", bankSummary: "對帳 {count} 筆", monthCloseSummary: "月結 {count} 個月",
    // MGT-229: beside 管, and the line under the heading. The second one is for a run that broke off, which has no number.
    contactTenants: "聯絡租客", contactSummary: "聯絡 {count} 位租客", contactSummaryOne: "聯絡 1 位租客", contactDaySummary: "聯絡租客",
    // T-SETUP (Round 7 batch 3, GS-47; approved 2026-11-16 by standing delegation): new words verbatim from screens.md.
    setupHeadline: "{name}，還有 {k} 個設定步驟尚未完成。", setupHeadlineNoName: "還有 {k} 個設定步驟尚未完成。",
  },
  en: {
    title: "Today", greeting: "Good morning, {name}. ", greetingOnly: "Good morning, {name}.", headline: "It's your turn on {count} items today.",
    waitingHeadline: "Nothing needs your action today.", clearHeadline: "Everything is handled today.", clear: "Everything is handled today",
    failure: "Your tasks are temporarily unavailable.", failureDetail: "Your data is still here. Check again shortly.", retry: "Try again",
    sourceFailed: "{item}: temporarily unavailable. Please try again.", setupFailed: "This is temporarily unavailable. Please try again.",
    minePartial: "Your turn", othersPartial: "Waiting on others",
    sourcePayments: "Payments", sourceRentals: "Leases", sourceOverdue: "Overdue", sourceRepairs: "Maintenance", sourceBank: "Bank reconciliation",
    sourceMonthClose: "Month close", sourceReply: "Messages", sourceInvites: "Invitations", sourceReminders: "Payment reminders",
    sandbox: "The names, addresses and amounts here are examples.", mine: "Your turn · {count} items", others: "Waiting on others · {count} items",
    paymentSummary: "Confirm {count} payments", vacantSummary: "Find new tenants: {count} items",
    renewalSummary: "Ask about renewal: {count} items", earlySummary: "Find tenants early: {count} items",
    waitingSummary: "Another {count} items are waiting on {parties}.", summaryEnd: ". ", separator: ", ", separatorDot: " · ",
    partyTenant: "tenants", partyOwner: "owners", partyVendor: "vendors", partyManager: "the management team", partyLast: " and ",
    rentals: "Rentals and leases", checked: "{areas} have been checked. Nothing needs action.",
    signCompany: "sign for the company", signLine: "{name}, sign by {date}", signBy: "Sign by {date}", waitCompanySign: "Waiting for {name} to sign for the company", colleague: "a colleague",
    waitSign: "Waiting for {name} to sign", waitSignMany: "Waiting for {count} people to sign",
    stepCreate: "create the lease", stepInvite: "invite the tenant", stepSign: "get the lease signed", stepJoin: "Waiting for {name} to join",
    stepCreateLine: "{name} has joined · {room}", stepInviteLine: "Lease created. {name} hasn't been invited yet", stepLapsed: "{name}'s invitation is no longer valid", stepSignLine: "{name} has joined · lease not yet signed",
    confirm: "Confirm payment", vacant: "Find a new tenant", renewal: "Ask about renewal", early: "Find a tenant early",
    yourStep: "Your turn · {step}", reReport: "Waiting for the tenant{name} to submit payment details again", overdueTurn: "Waiting for the tenant{name} to pay",
    reported: "Payment details submitted · awaiting confirmation", vacantBadge: "Vacant", earlyBadge: "Available soon",
    vacantDays: "Vacant for {days} days", vacantRent: "Missing {amount} per month",
    renewalDate: "Lease ends {date}", renewalDays: "Ends in {days} days", departureDate: "Moving out {date}", overdueRent: "Rent for month {month}, {amount}", overdueOpen: "Overdue, unpaid {amount}", declined: "{name} is not renewing",
    overdue: "{days} days overdue", more: "See all {count} items",
    confirmedBills: "Month {month} bills, payments confirmed", noConfirmed: "No payments confirmed yet", source: "View source",
    billProgress: "Due {amount} · Confirmed {percent}% · {paid}/{total} items",
    billProgressWithoutPercent: "Due {amount} · Confirmed {paid}/{total} items",
    repairConfirm: "check the cost", repairDispatch: "dispatch", repairReEstimate: "re-estimate", repairInProgress: "in progress",
    repairApprove: "approve the estimate", repairDo: "do the repair", repairReport: "report the cost",
    waitManager: "Waiting for the management team to {step}", waitOwner: "Waiting for the owner to {step}", waitVendor: "Waiting for the vendor to {step}", repairDay: "day {days}",
    whyDeclined: "The vendor declined", whyLink: "The vendor's link no longer works",
    whyUnshared: "The link hasn't been sent to the vendor yet. First confirm what to share.",
    reply: "Reply", replyTitle: "Waiting for your reply", replyLine: "{count} messages · longest {wait}", waitHours: "{count} hours", waitDays: "{count} days",
    bank: "Reconcile", bankTitle: "Bank reconciliation", bankLine: "{count} bank lines not matched yet",
    monthClose: "Close the month", monthCloseTitle: "Month-close", monthCloseLine: "Month {month} not closed yet · {count} owners waiting for owner statements", monthCloseOnlyLine: "Month {month} not closed yet",
    confirmCostSummary: "Check {count} costs", dispatchSummary: "Dispatch {count} items", reEstimateSummary: "Re-estimate {count} items",
    inProgressSummary: "In progress: {count} items",
    companySignSummary: "Sign {count} leases for the company", leaseCreateSummary: "Create {count} leases", leaseInviteSummary: "Invite tenants: {count} leases", leaseSignSummary: "Get {count} leases signed",
    companySignSummaryOne: "Sign 1 lease for the company", leaseCreateSummaryOne: "Create 1 lease", leaseInviteSummaryOne: "Invite tenants: 1 lease", leaseSignSummaryOne: "Get 1 lease signed",
    inviteResendSummary: "Resend {count} invitations", inviteResendSummaryOne: "Resend 1 invitation",
    replySummary: "Reply to {count} messages", bankSummary: "Reconcile {count} lines", monthCloseSummary: "Close {count} month",
    contactTenants: "contact tenants", contactSummary: "Contact {count} tenants", contactSummaryOne: "Contact 1 tenant", contactDaySummary: "Contact tenants",
    setupHeadline: "Good morning, {name}. Steps left before setup is done: {k}.", setupHeadlineNoName: "Steps left before setup is done: {k}.",
  },
};
export function brandV3TodayCopy(locale: Locale) { return todayCopy[locale]; }

// 今天「稍後再說」 (B-077 / MGT-142). zh-TW verbatim: 稍後再說, 明天／下週一／到期前 7 天, the explanation line, 已收起 {n} 件
// and 現在放回來 from PR-023 (screens.md R6-SNOOZE); 沒有收起的事。 from Round 7 batch 1 (G-EMPTY); 沒有存成功，請再試一次。,
// 再試一次 and 暫時讀不到 from MGT-142-AC7 / GS-02; 明天回來, 下週一回來, {M}/{D} 回來, 收起中… and 輪到你的事都先收起來了。
// from MGT-142-AC9 (Round 10 batch 3, Ron 2026-11-21 「All A」). English is a plain-language translation.
const snoozeCopy = {
  "zh-TW": {
    later: "稍後再說", tomorrow: "明天", monday: "下週一", beforeDue: "到期前 7 天",
    explain: "只對你收起，其他同事的今天不受影響；有新進展會提早放回來。",
    collapsed: "已收起 {count} 件", putBack: "現在放回來", empty: "沒有收起的事。", saving: "收起中…",
    saveFailed: "沒有存成功，請再試一次。", retry: "再試一次", collapsedFailed: "已收起・暫時讀不到",
    backTomorrow: "明天回來", backMonday: "下週一回來", backDate: "{month}/{day} 回來", allSnoozed: "待你處理的事項已暫時收合。",
  },
  en: {
    later: "Later", tomorrow: "Tomorrow", monday: "Next Monday", beforeDue: "7 days before due",
    explain: "Hidden for you only; your colleagues' Today is unchanged. It comes back early if something changes.",
    collapsed: "{count} put away", putBack: "Put back now", empty: "Nothing put away.", saving: "Putting away…",
    saveFailed: "Didn't save. Please try again.", retry: "Try again", collapsedFailed: "Put away · Temporarily unavailable",
    backTomorrow: "Back tomorrow", backMonday: "Back next Monday", backDate: "Back {month}/{day}", allSnoozed: "Everything on your turn is put away for now.",
  },
};
export type SnoozeCopy = typeof snoozeCopy["zh-TW"];
export function brandV3SnoozeCopy(locale: Locale): SnoozeCopy { return snoozeCopy[locale]; }

// OV-SH-PHONE / OV-SH-NONAME. Owner navigation; 總覽 is the OWN-27-AC5 tab (B-062 O-OVW).
const ownerShellCopy = {
  "zh-TW": { home: "首頁", overview: "總覽", statements: "月報", context: "{name} 你好｜管理方：{company}", contextNoName: "管理方：{company}" },
  en: { home: "Home", overview: "Overview", statements: "Owner statements", context: "Hello {name} · Managed by: {company}", contextNoName: "Managed by: {company}" },
};
export function brandV3OwnerShellCopy(locale: Locale) { return ownerShellCopy[locale]; }

// Batch 2 O-STATES, shared by owner lanes (screens.md). EN translation.
export function brandV3OwnerStateCopy(locale: Locale) {
  return locale === "en"
    ? { error: "This is temporarily unavailable. Please try again.", retry: "Try again" }
    : { error: "目前無法載入，請再試一次。", retry: "再試一次" };
}
// O-RPT / O-RPT-SRC, D14. O-RPT-EMPTY heading: P52 approved 2026-11-15 11:42 PT (PR-018).
// Supporting sentence: MF-03 S9 approved string (10-product/mgmt-fee-mf03-1110/screens.md:33), formal tone per
// tone-formal-r16; added under the heading by the CoS 2026-12-05 (tier 2). No one-off/other-source proposals.
export function brandV3OwnerReportCopy(locale: Locale) {
  return locale === "en"
    ? { title: "Owner statement · {month}", empty: "No owner statements yet", emptyNote: "After the first month ends, rent, management fees and company-advanced costs will appear here.", note: "Opening this owner statement does not constitute confirmation or agreement.", source: "View source", sourceLine: "{n} confirmed payments · {date}" }
    : { title: "{month} 月月報", empty: "尚無月報", emptyNote: "第一個月結束後，此處會顯示租金、管理費和公司代墊的明細。", note: "打開月報不構成確認或同意。", source: "查來源", sourceLine: "{n} 筆已確認的繳款・{date}" };
}
// O-HOME / O-EST / O-EMPTY / O-STATES, revision 9. FE-OWNEMPTY (2026-11-15) replaces the zero-lead title fallback.
export function brandV3OwnerHomeCopy(locale: Locale) {
  return locale === "en" ? {
    lead: "{name}, {count} items need your attention.", leadNoName: "{count} items need your attention.",
    leadEmpty: "{name}, nothing needs you right now.", // P52 approved by Ron 2026-11-15 20:44 PT (PENDING-RON PR-023)
    leadEmptyNoName: "Nothing needs you right now.", // P52 approved by Ron 2026-11-15 20:44 PT (PENDING-RON PR-023)
    leadSign: "{name}, {n} leases are waiting for your signature.", leadSignNoName: "{n} leases are waiting for your signature.", // MGT-203-AC5
    tasks: "Needs your attention", estimate: "Estimate", pending: "Awaiting approval", approve: "Approve estimate",
    empty: "Nothing needs your attention", emptyDetail: "Nothing needs your attention right now. Rest easy.", overview: "See overview",
    failure: "This is temporarily unavailable. Please try again.", title: "Approve this estimate",
    prompt: "The estimate for {item} is {amount}. Approve it?", property: "Property", item: "Item", vendor: "Vendor",
    description: "Description", version: "Version", versionNumber: "Version {n}",
    emergencyNote: "已緊急處理・仍可核准",
    note: "This exceeds the property management company's threshold. Until you approve, the vendor cannot mark the work order as in progress.",
    back: "Send back", reason: "Reason", done: "Estimate approved", approvedVersion: "Approved version", amount: "Amount", status: "Status",
    handoff: "The company and vendor now see the same version. The vendor can start as agreed.",
  } : {
    lead: "{name}，有 {count} 件事項待你處理。", leadNoName: "有 {count} 件事項待你處理。",
    leadEmpty: "{name}，目前沒有待你處理的事項。", // P52 approved by Ron 2026-11-15 20:44 PT (PENDING-RON PR-023)
    leadEmptyNoName: "目前沒有待你處理的事項。", // P52 approved by Ron 2026-11-15 20:44 PT (PENDING-RON PR-023)
    leadSign: "{name}，有 {n} 份租約待你簽署。", leadSignNoName: "有 {n} 份租約待你簽署。", // MGT-203-AC5
    tasks: "待你處理", estimate: "估價", pending: "待核准", approve: "核准估價",
    empty: "目前沒有待你處理的事項", emptyDetail: "目前沒有待你處理的事項。", overview: "看總覽",
    failure: "目前無法載入，請再試一次。", title: "核准此筆估價",
    prompt: "{item}估價 {amount}，要不要核准？", property: "物件", item: "項目", vendor: "廠商",
    description: "說明", version: "版本", versionNumber: "第 {n} 版",
    emergencyNote: "已緊急處理・仍可核准",
    note: "此筆超過管理公司門檻。你核准前，廠商無法將工單標為施工中。",
    back: "退回", reason: "原因", done: "估價已核准", approvedVersion: "核准版本", amount: "金額", status: "狀態",
    handoff: "管理方和廠商現在會看到同一版，廠商可以依約定開工。",
  };
}

// R1-BANK / R1-BANK-ROW (Round 1, 2026-11-14 18:53); scope follows phase 3 §3.2.
// A single partial stored suggestion uses the possible-count wording, never the all-three claim.
export function brandV3BankCopy(locale: Locale) {
  return locale === "en" ? {
    lead: "Month {month} has {all} bank lines, {matched} matched and {review} needing your review.",
    upload: "Upload bank statement", lastUpload: "Last upload {time}",
    uploadScope: "Across this organization's active accounts, all months.",
    review: "Needs your review", matched: "Matched", all: "All", ignored: "Ignored",
    exact: "All three match, not confirmed yet", possible: "{count} possible matches",
    same_day: "{count} payments on the same date for the same amount", none: "No matching bill",
    confirm: "Confirm match", reject: "Not this payment", choose: "Choose one", manual: "Match manually",
    dateLast5: "Posted date · last five digits", last5: "Last five digits {last5}",
    suggestion: "Suggestion", month: "Month", previous: "Previous month", next: "Next month",
    more: "Next page", shown: "Showing {shown} of {total}", failure: "Couldn't load the data", retry: "Try again",
    loading: "Loading", close: "Close", noRows: "No unmatched bank lines",
  } : {
    lead: "{month} 月銀行明細共 {all} 筆，{matched} 筆已對帳，{review} 筆待你查看。",
    upload: "上傳銀行明細", lastUpload: "最後上傳 {time}",
    uploadScope: "本組織未封存帳戶，不限月份。",
    review: "待你查看", matched: "已對上", all: "全部", ignored: "已忽略",
    exact: "三項皆相符，尚未確認", possible: "有 {count} 筆可能",
    same_day: "同一天同金額有 {count} 筆", none: "沒有對得上的帳單",
    confirm: "確認配對", reject: "不是此筆", choose: "選一筆", manual: "手動配對",
    dateLast5: "交易日・末五碼", last5: "末五碼 {last5}", suggestion: "建議",
    month: "月份", previous: "上一個月", next: "下一個月", more: "下一頁", shown: "顯示 {shown}／{total} 筆",
    failure: "資料載入失敗", retry: "再試一次", loading: "載入中", close: "關閉", noRows: "沒有未配對銀行明細",
  };
}
