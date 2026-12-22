import { helperGroupCopy as copy } from "@/i18n/lanes/line-helper";
import type { LineReplyMessage } from "../transport";
import type { Danger } from "./danger";

/** LINE's limit for one reply. */
export const HELPER_REPLY_MAX = 5;
export const textMessage = (...lines: string[]): LineReplyMessage => ({ type: "text", text: lines.filter(Boolean).join("\n") });

/** One line of plain text that LINE cannot refuse: no control characters, no half character. */
const plain = (text: string, max: number) => [...text.replace(/\p{C}/gu, " ").trim()].slice(0, max).join("");
/**
 * Section 3. Text messages only: LINE refuses a whole reply when one message in it is invalid, and its documents do not say
 * that the reply token still works after that. So there is no card (and no 「聯絡管理方」 button) that could cost the safety lines.
 */
export function dangerMessages(danger: Danger, company: { name: string; phone: string }, urgent: "saved" | "failed" | "unknown"): LineReplyMessage[] {
  const contact = [plain(company.name, 200), plain(company.phone, 60)].filter(Boolean).join(" ");
  return [
    textMessage(danger.line, copy.dangerContact),
    ...(contact ? [textMessage(contact)] : []),
    ...(urgent === "saved" ? [textMessage(copy.urgentSaved)] : urgent === "failed" ? [textMessage(copy.urgentFailed)] : []),
  ];
}
export const joinMessages = () => [textMessage(copy.joined, copy.joinedPrivacy)];
export const setUpMessages = () => [textMessage(copy.setUpDone, copy.setUpReadFirst, copy.setUpVisible)];
