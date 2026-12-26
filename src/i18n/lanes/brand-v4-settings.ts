import type { Locale } from "../index";

/** Brand 4.0 settings (hub wave6 `s-set*`, NOTES-setup.md 新字; MGT-212 for the leases). Everything else is the words of today's page. */
const zh = {
  notify: "前往通知設定",
  notSet: "匯款資訊尚未設定", notSetWhy: "設定前，租客看不到要匯到哪個帳戶。", isDefault: "公司預設匯款帳戶", kind: "公司帳戶或屋主帳戶", edit: "修改", editTitle: "修改帳戶", defaultMeans: "租約未另外指定匯款帳戶時，使用這個帳戶。", ownerNoDefault: "屋主帳戶不能設為公司預設匯款帳戶。",
  noContact: "尚未填寫聯絡 Email 和電話", fill: "填寫", contactWhy: "寄給租客的信會附上聯絡方式。",
  leases: "各租約的匯款帳戶", counts: "{n} 份使用公司預設帳戶，{m} 份另外指定", none: "{n} 份租約尚無匯款帳戶", noAccount: "尚無匯款帳戶", account: "匯款帳戶", from: "{d} 起",
  before: "儲存後，租客會看到新的帳戶。尚未繳清的帳單也請匯到新帳戶。", noMatch: "找不到符合的租約。", search: "搜尋", next: "下一頁",
  ownerLease: "屋主仍可下載已簽署的租約，內含租客資料。",
  company: "公司資料", name: "公司", taxId: "統編",
  law: "法規檢查說明", lawText: "電價上限、押金上限與管理費規則已套用在這家管理公司。押金超過上限時，須填寫原因才能儲存。逾期費用只提醒，不擋下儲存。",
  separator: "・", comma: "，", colon: "：", bank: "{bank}（{code}）",
};
const en: typeof zh = {
  notify: "Go to notifications",
  notSet: "Payment details not set up yet", notSetWhy: "Until this is set, tenants can't see which account to pay into.", isDefault: "Company default account", kind: "Company or owner account", edit: "Edit", editTitle: "Edit account", defaultMeans: "Leases without an account of their own use this one.", ownerNoDefault: "An owner's account can't be the company default.",
  noContact: "No contact Email or phone yet", fill: "Add", contactWhy: "Emails to tenants include these contact details.",
  leases: "Payment account for each lease", counts: "{n} use the company default, {m} are set separately", none: "Leases without a payment account: {n}", noAccount: "No payment account yet", account: "Payment account", from: "From {d}",
  before: "After you save, the tenant sees the new account. Bills that aren't fully paid should also go to the new account.", noMatch: "No matching lease.", search: "Search", next: "Next page",
  ownerLease: "Owners can still download signed leases, which include the tenant's details.",
  company: "Company details", name: "Company", taxId: "Taiwan business ID (UBN)",
  law: "About the rule checks", lawText: "Electricity price, deposit cap and management-fee rules are applied to this company. When a deposit is over the cap, a reason is needed before it can be saved. Late fees only show a reminder and don't stop saving.",
  separator: " · ", comma: ", ", colon: ": ", bank: "{bank} ({code})",
};
export const brandV4SettingsCopy = (locale: Locale) => locale === "zh-TW" ? zh : en;
