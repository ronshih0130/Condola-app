import type { Locale } from "../index";

const copy = {
  "zh-TW": {
    brand: "租多啦・廠商", context: "{name} 你好｜管理方：{company}", contextNoName: "管理方：{company}",
    title: "本案", status: "狀態", address: "地址", appointment: "約定到場", contactWindow: "聯絡時段",
    off: "工作台尚未開放。請先處理本案，或等候管理方通知。",
    hint: "請先處理本案；如需查看全部案件，請登入。", report: "回報進度",
    workbench: "工作台", notifications: "通知", navigation: "廠商導覽",
    sheetTitle: "登入後才能看全部未結案件",
    sheetBody: "單案連結僅能處理此張工單，無法查看歷史清單。", back: "回到本案",
  },
  en: {
    brand: "Condola · Vendor", context: "Hello {name} | Managed by: {company}", contextNoName: "Managed by: {company}",
    title: "This work order", status: "Status", address: "Address", appointment: "Agreed arrival", contactWindow: "Contact hours",
    off: "The workbench is not available yet. Handle this work order first, or wait for an update from the property management company.",
    hint: "Handle this work order first. Sign in to see all work orders.", report: "Report progress",
    workbench: "Workbench", notifications: "Notifications", navigation: "Vendor navigation",
    sheetTitle: "Sign in to see all open work orders",
    sheetBody: "This link only lets you handle this work order. It does not give access to work order history.", back: "Back to this work order",
  },
} as const;
export function vendorTokenCopy(locale: Locale) { return copy[locale]; }
