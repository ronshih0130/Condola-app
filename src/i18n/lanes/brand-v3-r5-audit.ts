import type { Locale } from "../index";

// R5-AUDIT (設定 › 操作紀錄, company-wide part of MGT-136: AC2, AC3 company log, AC4, AC5; B-073). zh-TW is verbatim
// from the approved frame 「設定・操作紀錄（全公司）」 in brand-3.0.html (round 5): the lead (the frame's only new
// sentence, P52, approved as written by Ron in PENDING-RON PR-018), the filter placeholders 「全部的人」「全部項目」,
// the item names 租約・繳款・單位, the entry shape 「{誰}把{什麼}從 {舊} 改成 {新}・原因：{原因}」 with 「{哪一類}・{時間}」
// beside it, and 「下一頁」. 「上一頁」 from page 2 is the approved paging of 操作紀錄 (GS-56 = A, MGT-76-AC13).
// The no-match pair is MGT-136-AC5 (B-046 SRCH pattern); the read error and 「再試一次」 reuse the GS-02 lines of the
// other R5 slices (MGT-136-AC5). 「項目」 (the item filter's accessible name) is the lead's own word. Everything
// else on the page (action names, record names, field names, 成員, 系統, 篩選, 從, 到) keeps its existing catalog
// string. EN is a translation (draft).
const copy = {
  "zh-TW": {
    title: "操作紀錄",
    lead: "操作紀錄：全公司誰改了什麼，可以依人、日期、項目找。",
    allPeople: "全部的人",
    allItems: "全部項目",
    itemLabel: "項目",
    itemLease: "租約",
    itemPayment: "繳款",
    itemUnit: "單位",
    changed: "{who}把{record}的{field}從 {from} 改成 {to}",
    changedQuoted: "{who}把{record}的{field}從「{from}」改成「{to}」",
    // MGT-136-AC6 (Round 9, OQ-119 = A; Ron 2026-11-21): verbatim from frame R5-AUDIT-RELINK; 「・{時間}」 is the row's time.
    lineRelink: "{vendor}重新綁定了 LINE（同一個 LINE 帳號）",
    staffLinked: "{who}連結了 LINE", staffUnlinked: "{who}取消了 LINE 連結",
    // MGT-152-AC5 (B-119 B2; CoS approval pending, built from the approved MGT-152 words 代記錄 / 師傅已接 / the
    // source labels): the recorder, what was recorded, the source when one was chosen, and the file link label.
    proxyAccepted: "{who}代記錄：{vendor}已接下此案",
    proxyAcceptedNoVendor: "{who}代記錄：師傅已接下此案",
    proxySource: "・{source}",
    proxyFile: "截圖或照片",
    reason: "・原因：{reason}",
    itemTime: "{item}・{when}",
    sep: "・",
    next: "下一頁",
    prev: "上一頁",
    noMatch: "找不到符合的紀錄",
    clear: "清除篩選",
    readFailed: "目前無法載入，請再試一次。",
    retry: "再試一次",
  },
  en: {
    title: "Activity log",
    lead: "Activity log: who changed what across the company. Find it by person, date or item.",
    allPeople: "Everyone",
    allItems: "All items",
    itemLabel: "Item",
    itemLease: "Lease",
    itemPayment: "Payment",
    itemUnit: "Unit",
    changed: "{who} changed the {field} of {record} from {from} to {to}",
    changedQuoted: "{who} changed the {field} of {record} from “{from}” to “{to}”",
    lineRelink: "{vendor} relinked LINE (the same LINE account)",
    staffLinked: "{who} linked LINE", staffUnlinked: "{who} unlinked LINE",
    proxyAccepted: "{who} recorded on their behalf: {vendor} accepted this work order",
    proxyAcceptedNoVendor: "{who} recorded on their behalf: the vendor accepted this work order",
    proxySource: " · {source}",
    proxyFile: "Screenshot or photo",
    reason: " · Reason: {reason}",
    itemTime: "{item} · {when}",
    sep: " · ",
    next: "Next page",
    prev: "Previous page",
    noMatch: "No matching entries",
    clear: "Clear filters",
    readFailed: "This is temporarily unavailable. Please try again.",
    retry: "Try again",
  },
};
export type AuditV3Copy = (typeof copy)["zh-TW"];
/** MGT-152-AC5: the source labels, as the MGT-152 dialog writes them (zh-TW from the approved frame). */
const proxySources = {
  "zh-TW": { phone: "電話", line: "LINE", in_person: "當面", other: "其他" },
  en: { phone: "Phone", line: "LINE", in_person: "In person", other: "Other" },
} as const;
export function proxySourceLabel(locale: Locale, value: string): string | null {
  const labels: Record<string, string> = proxySources[locale];
  return Object.hasOwn(labels, value) ? labels[value] : null;
}
export function brandV3AuditCopy(locale: Locale): AuditV3Copy { return copy[locale]; }

const CJK = /[㐀-鿿豈-﫿]/;
const LATIN = /[A-Za-z0-9$%)]/;
const gap = (a: string | undefined, b: string | undefined) =>
  !!a && !!b && ((CJK.test(a) && LATIN.test(b)) || (LATIN.test(a) && CJK.test(b)));

/**
 * Fills `{name}` placeholders. In zh-TW a space is put where an inserted value meets the template with Chinese on one
 * side and a Latin letter or digit on the other, as the frame writes 「民生 3F 房間 A 的狀態」; the value itself is
 * never changed. EN fills as written.
 */
export function fillAudit(locale: Locale, template: string, values: Record<string, string>) {
  return template.replace(/\{(\w+)\}/g, (match, key: string, offset: number) => {
    if (!(key in values)) return match;
    const value = values[key];
    if (locale !== "zh-TW" || !value) return value;
    const before = template[offset - 1];
    const after = template[offset + match.length];
    return `${gap(before, value[0]) ? " " : ""}${value}${gap(value[value.length - 1], after) ? " " : ""}`;
  });
}
