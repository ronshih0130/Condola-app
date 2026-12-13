import type { Locale } from "../index";
// B-071 R3-LIST (Round 3: 租約, approved Ron 2026-11-15 00:05 PT, 「全部核准」).
// Only strings from the R3-LIST row and frame, MGT-112-AC6/AC8 and the GS-02 answer (2026-11-15).
// B-057 S3 (daily_ops_panel): the R3-LIST lead 「有 {n} 份租約，{k} 份還要補資料。」, 待補資料／補資料 and `panel`
// (R3-PANEL, Round 7 batch 1 「沒有要補的資料。」, R10-LEASE-GAP / Round 10 batch 4 Q61 「租客 Email」 + 「name@example.com」,
// GS-02 「沒有存成功，請再試一次。」). The lease page itself stays the existing /m/leases/[id] page.
const copy = {
  "zh-TW": {
    active: "進行中", endingSoon: "即將到期", view: "查看",
    empty: "尚無租約", emptyHint: "建立第一筆租約後，將顯示於此。", create: "建立租約",
    noResult: "找不到符合的結果", noResultHint: "換個關鍵字，或清除搜尋看全部。", clearSearch: "清除搜尋",
    permission: "你沒有查看此頁的權限", permissionHint: "此頁僅限管理員和經理查看。",
    failed: "資料載入失敗", retry: "再試一次",
    lead: "有 {n} 份租約，{k} 份還要補資料。", gap: "待補資料", fill: "補資料",
    panel: { title: "租約．{租客}", tenant: "租客", term: "租期", unit: "單位", gapsHead: "還要補的資料", gapsHint: "這些項目不影響日常作業",
      fillOne: "補此筆資料", terms: "查看租約條件", close: "關閉", noGap: "沒有要補的資料。", email: "租客 Email", emailPh: "name@example.com",
      saveFailed: "沒有存成功，請再試一次。", failed: "資料載入失敗", retry: "再試一次" },
  },
  en: {
    active: "In progress", endingSoon: "Ending soon", view: "View",
    empty: "No leases yet", emptyHint: "Leases appear here once you create the first one.", create: "Create lease",
    noResult: "No matching results", noResultHint: "Try another keyword, or clear the search to see everything.", clearSearch: "Clear search",
    permission: "You don't have permission to view this page", permissionHint: "Only admins and property managers can see this page.",
    failed: "Could not load data", retry: "Try again",
    lead: "{n} leases, {k} still need details.", gap: "Needs details", fill: "Add details",
    panel: { title: "Lease · {租客}", tenant: "Tenant", term: "Term", unit: "Unit", gapsHead: "Details still to add", gapsHint: "These won't block your daily work",
      fillOne: "Save these details", terms: "View lease terms", close: "Close", noGap: "Nothing left to add.", email: "Tenant email", emailPh: "name@example.com",
      saveFailed: "That didn't save. Please try again.", failed: "Could not load data", retry: "Try again" },
  },
};
export const leasesCopy = (locale: Locale) => copy[locale];
