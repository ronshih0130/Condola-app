import type { EsignFlowV3 } from "../../../../server/esign/v3";
import type { OrgRole } from "../../../../server/types";

export type SigningView = Awaited<ReturnType<EsignFlowV3["view"]>>;
export type OnlineSigning = Extract<SigningView, { mode: "online" }>;
export type SendForm = Awaited<ReturnType<EsignFlowV3["sendForm"]>>;
export type SigningLog = Awaited<ReturnType<EsignFlowV3["log"]>>;
export type SigningResult = { ok: true; leaseId: string } | { ok: false; error: string };
export type SigningAction = (form: FormData) => Promise<SigningResult>;
export const staffSigningRole = (role: OrgRole | null) => role === "admin" || role === "manager";
export const deadlineHelp = "預設為 30 天，亦為最長期限；可改為較早的日期。期限過後，尚未簽署的人即無法簽署。";

/** MGT-158-AC22: exclusive end-of-day instant -> the date the sender actually picked (DST safe). */
export function pickedSigningDate(exclusive: string | null, timezone: string): string {
  if (!exclusive) return "";
  const at = new Date(Date.parse(exclusive) - 1);
  if (!Number.isFinite(at.getTime())) return "";
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(at);
  return ["year", "month", "day"].map(key => parts.find(p => p.type === key)?.value).join("-");
}
export function signingTime(at: string | null, timezone: string): string {
  if (!at) return "—";
  return new Intl.DateTimeFormat("zh-TW", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(at));
}
export type Refusal = "open" | "tenant" | "owner" | "company" | "deadline";
/** MGT-158-AC24. Never infer a specific refusal from errors.forbidden. */
export function refusalSentence(reason: Refusal, name = "", company = ""): string {
  switch (reason) {
    case "open": return "此租約已有一份進行中的簽署。如需重新送出，請先作廢該份簽署。";
    case "tenant": case "owner": {
      const role = reason === "tenant" ? "租客" : "屋主";
      return `此租約尚無${role}，無法送出簽署。請先在租約中加入${role}。`;
    }
    case "company": return `${name}目前無法代表${company}簽署，請改選其他簽署人。`;
    case "deadline": return "簽署期限最長為送出後 30 天，請重新選擇日期。";
  }
}
export function sendRefusal(form: SendForm, pair: string, signer: string, date: string, view: SigningView): Refusal | null {
  if (view.mode === "online" && ["open", "halted"].includes(view.state)) return "open";
  if (!form.tenants.length) return "tenant";
  if (pair === "owner_tenant" && !form.owners.length) return "owner";
  if (pair === "company_tenant" && !form.companySigners.some(s => s.id === signer)) return "company";
  if (date > form.organization.maximum) return "deadline";
  return null;
}
export function signingLead(view: OnlineSigning, timezone: string, ownerSelf: boolean): string {
  const date = pickedSigningDate(view.signBy, timezone);
  if (view.state === "completed") return "租約已完成簽署。";
  if (view.state === "expired") return `簽署已過期（期限 ${date}）。`;
  if (view.state === "halted") {
    const names = view.signers.filter(s => s.haltedBy).map(s => s.name).join("、");
    if (!names) return "needs copy"; // No invented actor when legacy state lacks evidence.
    return view.halted === "objection" ? `${names}不同意以電子方式簽署。` : `${names}的身分驗證未通過。`;
  }
  if (view.selfSign && !ownerSelf) return `請代表${view.signers.find(s => s.role === "company")?.represents ?? ""}簽署租約。`;
  const pending = view.signers.filter(s => s.status !== "signed");
  const names = pending.map(s => s.name).join("、");
  return pending.length && pending.every(s => s.status === "pending_join")
    ? `待${names}加入並簽署・期限 ${date}` : `待${names}簽署・期限 ${date}`;
}
