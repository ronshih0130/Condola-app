import { shortDay } from "@/lib/short-day";

/** Approved zh-TW sentences. PLT-55 R8 + stories:1347,1373–1375,1388; tone-formal-r16.
 * Missing sentence copy or parameters prevent delivery.
 * The EN LINE button is PROPOSED (Design 2026-12-19, hub #508). */
export const b120Copy = {
  payment_confirmed: "{company}已確認你 {month} 月的繳款 NT${amount}。",
  handover_published: "{company}已留下{phase}點交紀錄，請查看。",
  repair_approval_requested: "{property}{item}估價 NT${amount}，要你核准。",
  handover_confirmed_on_behalf: "{company}已記錄你於 {date} 在現場確認點交",
  owner_agreement_recorded: "{company}已記錄你於 {date} 以{source}同意 NT${amount} 的估價。不是你同意的，可以在租多啦告訴他們。",
  vendor_case_reopened: "{company}已於 {date} 重開「{case}」，請再約時間。",
  visit_agreed_in_slots: "{property}的到場時間 {date} {time} 已確認。",
  vendor_acceptance_recorded: "{company}已記錄你接下此案（{date}）。",
  report_version_recorded: "{month} 月月報已出",
  report_version_updated: "{month} 月月報已更新",
  reportPlaceMany: "{n} 個物件",
  owner_agreement_disputed: "{owner}說沒有同意此筆估價",
  payment_report_edited: "租客已修改回報",
  payment_report_withdrawn: "租客已撤回回報",
  tenant_joined: "{tenant}已加入",
  owner_joined: "{owner}已加入",
  vendor_time_confirmed: "{property}的到場時間 {date} {time} 已確認。",
  vendor_time_in_slots: "{date} {time} {address}，在租客方便的時段內",
  dispatch_assigned: "{company}已將此案派給你，下一步：決定是否接單。",
  open: "開啟租多啦",
} as const;
const en = { open: "Open Condola" } as const;
export const b120OpenCopy = (locale: string) => locale === "en" ? en.open : b120Copy.open;

export type B120CopyKind = Exclude<keyof typeof b120Copy, "open" | "report_version_updated" | "reportPlaceMany">;
/** Shared formatting for the approved bell, LINE and Email sentence. */
export function b120Message(kind: string, locale: string, input: Record<string, string | undefined>): string | null {
  // J7 step 5 is bell-only: the same event kind covers every version.
  if (kind === "report_version_recorded") {
    const version = Number(input.version_no);
    if (locale !== "zh-TW" || !/^(?:[1-9]|1[0-2])$/.test(input.month ?? "")
      || !/^[1-9]\d*$/.test(input.version_no ?? "") || !Number.isInteger(version)) return null;
    return renderTemplate(version >= 2 ? b120Copy.report_version_updated : b120Copy.report_version_recorded, input);
  }
  const vars = { ...input };
  if (vars.amount_minor) {
    if (!/^\d{1,20}$/.test(vars.amount_minor)) return null;
    vars.amount = new Intl.NumberFormat("zh-TW").format((BigInt(vars.amount_minor) + BigInt(50)) / BigInt(100));
  }
  if (vars.time && /^\d{4}-\d{2}-\d{2}$/.test(vars.date ?? "")) vars.date = shortDay(vars.date!, locale);
  if (vars.phase) vars.phase = vars.phase === "move_in" ? "入住" : vars.phase === "move_out" ? "退租" : "";
  return renderB120Copy(kind, locale, vars);
}
/** The bell's own English (Design 2026-12-24). LINE and Email still take only the approved Chinese from b120Message. */
const bellEn: Partial<Record<string, string>> = { tenant_joined: "{tenant} has joined", owner_joined: "{owner} has joined" };
export function b120BellMessage(kind: string, locale: string, vars: Record<string, string | undefined>): string | null {
  const english = locale === "en" && Object.hasOwn(bellEn, kind) ? bellEn[kind] : undefined;
  return english ? renderTemplate(english, vars) : b120Message(kind, locale, vars);
}
export function renderB120Copy(kind: string, locale: string, vars: Record<string, string | undefined>): string | null {
  if (locale !== "zh-TW" || kind === "open" || kind === "report_version_updated" || kind === "reportPlaceMany"
    || !Object.hasOwn(b120Copy, kind)) return null;
  if (kind === "report_version_recorded") return b120Message(kind, locale, vars);
  return renderTemplate(b120Copy[kind as B120CopyKind], vars);
}
function renderTemplate(template: string, vars: Record<string, string | undefined>): string | null {
  let missing = false;
  const result = template.replace(/\{(\w+)\}/g, (_, key: string) => {
    const value = vars[key];
    if (!value || /[\r\n\u0000-\u001f]/.test(value)) { missing = true; return ""; }
    return value;
  });
  return missing ? null : result;
}
