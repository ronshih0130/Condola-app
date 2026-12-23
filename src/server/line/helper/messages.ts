import { helperGroupCopy as copy } from "@/i18n/lanes/line-helper";
import type { SlotKind } from "../../b088-visit-rules";
import type { RepairFields } from "./extract";
import type { LineReplyAction, LineReplyMessage } from "../transport";
import type { Danger } from "./danger";

/** LINE's limit for one reply. */
export const HELPER_REPLY_MAX = 5;
export const textMessage = (...lines: string[]): LineReplyMessage => ({ type: "text", text: lines.filter(Boolean).join("\n") });

/** Lines with buttons inside the message, so another message cannot make the buttons disappear. */
export function cardMessage(lines: string[], buttons: LineReplyAction[]): LineReplyMessage {
  const shown = lines.filter(Boolean);
  return {
    type: "flex", altText: shown.join("\n").slice(0, 400) || buttons[0].label,
    contents: {
      type: "bubble",
      body: { type: "box", layout: "vertical", spacing: "sm", contents: shown.map(text => ({ type: "text", text, wrap: true, size: "md" })) },
      footer: { type: "box", layout: "vertical", spacing: "sm",
        contents: buttons.map((action, index) => ({ type: "button", height: "sm", style: index ? "secondary" : "primary", action })) },
    },
  };
}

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
/** An outside AI service handles the messages, possibly abroad. Whoever sends it must also note that LINE took it (`store.told`). */
export const joinMessages = () => [textMessage(copy.joined, copy.aiNotice)];
/** The notice alone, in a group that is already set up. */
export const aiNoticeMessages = () => [textMessage(copy.hello, copy.aiNotice, copy.setUpVisible)];
const fill = (text: string, values: Record<string, string>) => text.replace(/\{(\w+)\}/g, (_, key: string) => values[key] ?? "");
const link = (label: string, uri: string | null): LineReplyAction[] => uri ? [{ type: "uri", label, uri }] : [];
/** Without a working LIFF entry the sentence still goes out, without its button. */
const linked = (lines: string[], buttons: LineReplyAction[]) => buttons.length ? cardMessage(lines, buttons) : textMessage(...lines);

/** Section 0. */
export const setUpMessages = (explain: string | null, tell: boolean) =>
  [linked([copy.setUpDone, copy.setUpExample, tell ? copy.aiNotice : "", copy.setUpVisible], link(copy.explain, explain))];

/** 「要建立報修嗎？」, 「需要什麼協助？」 and 「不好意思，我沒有看懂。…」 all lead to the form. */
export const formMessages = (kind: "offer" | "need" | "unclear", form: string | null) => [linked([copy[kind]], link(copy.create, form))];
export const personMessages = (company: string) => [textMessage(fill(copy.person, { company: company.trim().slice(0, 200) }))];

export const SLOT_LABELS: Record<SlotKind, string> = { weekday_day: copy.weekdayDay, weekday_evening: copy.weekdayEvening, weekend: copy.weekend };
/** The time question. Quick replies are the tenant's own typed words, so they carry who said them; typing works as well. */
export function askTimeMessages(fields: RepairFields, after: boolean, form: string | null): LineReplyMessage[] {
  const say = (label: string): LineReplyAction => ({ type: "message", label, text: label });
  const actions = [...Object.values(SLOT_LABELS).map(say), ...link(copy.enterWhileAway, form), say(copy.noRepair)];
  return [{ type: "text", text: fill(after ? copy.askTimeAfter : copy.askTime, { item: fields.item ?? "", symptom: fields.symptom ?? "" }),
    quickReply: { items: actions.map(action => ({ type: "action", action })) } }];
}
export function askSymptomMessages(item: string): LineReplyMessage[] {
  const hints = /冷氣|空調|冰箱/.test(item) ? copy.hintsAir : /熱水/.test(item) ? copy.hintsWater
    : /馬桶|水管|水槽|排水|洗手台|浴缸/.test(item) ? copy.hintsDrain : copy.hintsOther;
  return [textMessage(fill(copy.askSymptom, { item, hints }))];
}
/** Section 1: only the server's place and the four checked fields; every AI field is marked. */
export function draftMessages(place: string, fields: RepairFields, handle: string, form: string | null): LineReplyMessage[] {
  const lines = [copy.draftTitle, place, `${fields.item}：${[fields.symptom, fields.started].filter(Boolean).join("，")}${copy.arranged}`,
    fill(copy.times, { slots: fields.slots.map(slot => SLOT_LABELS[slot]).join("、") }) + copy.arranged, copy.check];
  return [cardMessage(lines, [{ type: "postback", label: copy.confirm, data: handle }, ...link(copy.change, form)])];
}
export const sentMessages = (place: string, item: string, repairs: string | null): LineReplyMessage[] =>
  [textMessage(copy.sent), linked([fill(copy.sentMatter, { place, item })], link(copy.view, repairs))];
