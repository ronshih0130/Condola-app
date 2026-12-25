"use server";

import { randomUUID } from "node:crypto";
import { redirect } from "next/navigation";
import { makeT } from "@/i18n";
import { errorText } from "@/i18n/errors";
import { expenseCorrectStaffCopy } from "@/i18n/lanes/brand-v3-expense-correct-staff";
import { guardEffectiveSession } from "./b017-custom-role-governance";
import { requireCurrentConsent } from "./consent-gate";
import { FlowError, logServerError } from "./errors";
import { calculatedText, olderText, type CalculatedText } from "./expense-correction-view";
import { parseAmountCents } from "./expenses";
import { getSession } from "./session";
import { correctReportedExpense, correctUnpaidBill, previewBillCorrection, previewExpenseCorrection, settleExpenseCorrections, collectSettledRent } from "./statement-corrections";

const field = (form: FormData, name: string) => String(form.get(name) ?? "").trim();
export type CorrectTyped = { amount: string; billTo: string; reason: string };
/** MGT-198-AC8g: the form, or what 試算 found. `error` stands beside its field, above the form, or where 試算 shows its result. */
export type CorrectState = { typed: CorrectTyped; error?: { at: "amount" | "reason" | "top" | "result"; text: string }; attempt: number;
  check?: { token: string; requestId: string; expenseId: string; text: CalculatedText } };

const minorOf = (text: string) => /^0+(\.0{1,2})?$/.test(text.replace(/,/g, "")) ? 0 : parseAmountCents(text);
const failed = (scope: string, error: unknown) => {
  if (error instanceof FlowError) return error.key;
  logServerError(scope, error);
  return "errors.generic";
};

/** 試算, 修改 and 確認更正 of one form. Only 確認更正 writes, and only what 試算 showed. */
export async function actionCorrectExpense(previous: CorrectState, form: FormData): Promise<CorrectState> {
  await requireCurrentConsent();
  const typed = { amount: field(form, "amount"), billTo: field(form, "billTo"), reason: field(form, "reason") }, attempt = previous.attempt + 1;
  const intent = field(form, "intent"), runId = field(form, "runId"), isBill = field(form, "bill") === "1";
  if (intent === "edit") return { typed, attempt };
  let expenseId = field(form, "expenseId"), done = "";
  try {
    const session = await guardEffectiveSession(await getSession(), "exp.add"), c = expenseCorrectStaffCopy(session.locale);
    const refuse = (at: "amount" | "reason" | "top" | "result", text: string): CorrectState => ({ typed, attempt, error: { at, text } });
    const owner = typed.billTo === "owner", same = isBill ? c.sameBill : c.same;
    // A Taipower bill that the owner pays is a correction to 0, whatever the amount field says.
    const amountMinor = isBill && !owner ? 0 : minorOf(typed.amount);
    if (Number.isNaN(amountMinor)) return refuse("amount", c.badAmount);
    if (!typed.reason) return refuse("reason", c.noReason);
    if (runId && (!owner || amountMinor === 0)) return refuse("amount", same);
    const input = { expenseId, amountMinor, billTo: owner ? "owner" as const : "manager" as const }, bill = { runId, expenseId, amountMinor };
    if (intent === "confirm") {
      const confirmed = { reason: typed.reason, requestId: field(form, "requestId"), token: field(form, "token") };
      const result = runId ? await correctUnpaidBill(session, { ...bill, ...confirmed }) : await correctReportedExpense(session, { ...input, ...confirmed });
      if (result.state === "no_amounts") return refuse("result", olderText([result.month], session.locale));
      if (result.state !== "recorded") return refuse("top", result.state === "unchanged" ? same : c.changed);
      done = result.expenseId;
    } else {
      if (runId) expenseId = bill.expenseId = randomUUID();
      const preview = runId ? await previewBillCorrection(session, bill) : await previewExpenseCorrection(session, input);
      if (preview.state === "unchanged") return refuse("amount", same);
      if (preview.state === "no_amounts") return refuse("result", olderText([preview.month], session.locale));
      if (preview.state !== "ready") return refuse("top", preview.state === "invalid" ? c.badAmount : c.changed);
      return { typed, attempt, check: { token: preview.token, requestId: randomUUID(), expenseId, text: calculatedText(preview, expenseId, session.locale) } };
    }
  } catch (error) {
    return { typed, attempt, error: { at: "top", text: errorText(makeT((await getSession()).locale), failed("mgt198_correct", error)) } };
  }
  redirect(`/m/expenses/${encodeURIComponent(done)}?corrected=1`);
}

export type SettleState = { attempt: number; note: string; date: string; error?: { at: "note" | "top"; text: string }; /** Recorded, and the page that asked stays open. */ done?: true };
/** MGT-198-AC8i: 記錄已退還 and 記錄已收取. */
export async function actionSettleCorrection(previous: SettleState, form: FormData): Promise<SettleState> {
  await requireCurrentConsent();
  const expenseId = field(form, "expenseId"), note = field(form, "note"), date = field(form, "date"), attempt = previous.attempt + 1;
  try {
    const session = await guardEffectiveSession(await getSession(), "stmt.generate"), c = expenseCorrectStaffCopy(session.locale);
    if (!note) return { attempt, note, date, error: { at: "note", text: c.noNote } };
    const result = await settleExpenseCorrections(session, { differenceIds: field(form, "ids").split(","), amountMinor: Number(field(form, "amount")), settledOn: date, note, requestId: field(form, "requestId") });
    if (result.state !== "recorded") return { attempt, note, date, error: { at: "top", text: result.state === "changed" ? c.changed : errorText(makeT(session.locale), "errors.required") } };
  } catch (error) {
    return { attempt, note, date, error: { at: "top", text: errorText(makeT((await getSession()).locale), failed("mgt198_settle", error)) } };
  }
  redirect(`/m/expenses/${encodeURIComponent(expenseId)}`);
}

/** MGT-236-AC12: 記錄已收取 on 退租結算. */
export async function actionCollectSettledRent(previous: SettleState, form: FormData): Promise<SettleState> {
  await requireCurrentConsent();
  const note = field(form, "note"), date = field(form, "date"), attempt = previous.attempt + 1;
  try {
    const session = await guardEffectiveSession(await getSession(), "stmt.generate"), c = expenseCorrectStaffCopy(session.locale);
    if (!note) return { attempt, note, date, error: { at: "note", text: c.noNote } };
    const result = await collectSettledRent(session, { settlementId: field(form, "settlementId"), ownerId: field(form, "ownerId"), netMinor: field(form, "amount"), collectedOn: date, note, requestId: field(form, "requestId") });
    if (result.state !== "recorded") return { attempt, note, date, error: { at: "top", text: result.state === "changed" ? c.changed : errorText(makeT(session.locale), "errors.required") } };
    return { attempt, note: "", date, done: true };
  } catch (error) {
    return { attempt, note, date, error: { at: "top", text: errorText(makeT((await getSession()).locale), failed("mgt236_collect", error)) } };
  }
}
