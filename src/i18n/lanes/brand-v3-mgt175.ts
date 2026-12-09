import type { Locale } from "../index";

// MGT-175 copy card, Ron 2026-12-08. English pending Design.
const zh = {
  properties: "共 {n} 個物件，出租 {a}／{b} 間。",
  leases: "有 {n} 份租約，{k} 份待你處理。",
  tenants: "有 {n} 位租客，{k} 位尚未加入。",
  accountant: "有 {n} 位租客。",
  units: "共 {n} 間房，出租 {a} 間，{k} 間待出租。",
  emptyTab: "此分頁目前沒有項目。",
  propertySearch: "搜尋物件名稱、地址", leaseSearch: "搜尋租客、物件、房間", unitSearch: "搜尋物件、房間",
  property: "物件", occupied: "出租", status: "狀態", owner: "屋主", tenant: "租客",
  end: "到期日", rent: "月租", debt: "欠款", room: "房間", phone: "手機", lease: "租約", joined: "加入", due: "到期",
};
const en: typeof zh = {
  properties: "{n} properties, {a}/{b} rooms occupied.",
  leases: "{n} leases, {k} need your attention.",
  tenants: "{n} tenants, {k} have not joined.",
  accountant: "{n} tenants.",
  units: "{n} rooms, {a} occupied, {k} available.",
  emptyTab: "There are currently no items in this tab.",
  propertySearch: "Search property name or address", leaseSearch: "Search tenant, property or room", unitSearch: "Search property or room",
  property: "Property", occupied: "Occupied", status: "Status", owner: "Owner", tenant: "Tenant",
  end: "End date", rent: "Monthly rent", debt: "Outstanding", room: "Room", phone: "Mobile", lease: "Lease", joined: "Joined", due: "Ends",
};
export const mgt175Copy = (locale: Locale) => locale === "zh-TW" ? zh : en;
