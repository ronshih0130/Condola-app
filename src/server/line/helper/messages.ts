import { helperGroupCopy as copy } from "@/i18n/lanes/line-helper";
import type { SlotKind } from "../../b088-visit-rules";
import type { RepairFields } from "./extract";
import type { LineReplyAction, LineReplyMessage } from "../transport";
import type { Danger } from "./danger";
import { plainText } from "./words";

/** LINE's limit for one reply. */
export const HELPER_REPLY_MAX = 5;
export const textMessage = (...lines: string[]): LineReplyMessage => ({ type: "text", text: lines.filter(Boolean).join("\n") });

/** Lines with buttons inside the message, so another message cannot make the buttons disappear. */
export function cardMessage(lines: string[], buttons: LineReplyAction[], styles?: readonly ("primary" | "secondary" | "link")[]): LineReplyMessage {
  const shown = lines.filter(Boolean);
  return {
    type: "flex", altText: shown.join("\n").slice(0, 400) || buttons[0].label,
    contents: {
      type: "bubble",
      body: { type: "box", layout: "vertical", spacing: "sm", contents: shown.map(text => ({ type: "text", text, wrap: true, size: "md" })) },
      footer: { type: "box", layout: "vertical", spacing: "sm",
        contents: buttons.map((action, index) => ({ type: "button", height: "sm", style: styles?.[index] ?? (index ? "secondary" : "primary"), action })) },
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
export const joinMessages = () => [textMessage(copy.joined, copy.aiNotice)];
/** The notice alone, in a group that is already set up. Whoever sends it, or setUpMessages, also notes that LINE took it (`store.told`). */
export const aiNoticeMessages = () => [textMessage(copy.hello, copy.aiNotice, copy.setUpVisible)];
/** Somebody joined a group that is set up. Whoever sends it notes that LINE took it. */
export const welcomeMessages = (explain: string | null) => [linked([copy.welcome, copy.aiNotice, copy.setUpVisible], link(copy.explain, explain), "link")];
const fill = (text: string, values: Record<string, string>) => text.replace(/\{(\w+)\}/g, (_, key: string) => values[key] ?? "");
const link = (label: string, uri: string | null): LineReplyAction[] => uri ? [{ type: "uri", label, uri }] : [];
/** Without a working LIFF entry the sentence still goes out, without its button. */
/** Solid is for what does something: 「送出報修」 and 「建立報修」 only. Every other link is lighter. */
const linked = (lines: string[], buttons: LineReplyAction[], style: "primary" | "secondary" | "link") => buttons.length ? cardMessage(lines, buttons, [style]) : textMessage(...lines);

/** Section 0. */
export const setUpMessages = (explain: string | null) =>
  [linked([copy.setUpDone, copy.setUpExample, copy.aiNotice, copy.setUpVisible], link(copy.explain, explain), "link")];

/** 「要建立報修嗎？」, 「需要什麼協助？」 and 「不好意思，我沒有看懂。…」 all lead to the form. */
export const formMessages = (kind: "offer" | "need" | "unclear", form: string | null) => [linked([copy[kind]], link(copy.create, form), "primary")];
export const personMessages = (company: string) => [textMessage(fill(copy.person, { company: company.trim().slice(0, 200) }))];

export const SLOT_LABELS: Record<SlotKind, string> = { weekday_day: copy.weekdayDay, weekday_evening: copy.weekdayEvening, weekend: copy.weekend };
export type CardAct = "send" | "drop" | SlotKind;
/** What each button posts in the tapper's name, always with the repair it is about, so no tap can mean another card. */
export function sentences(fields: RepairFields): { time: Record<SlotKind, string>; drop: string; send: string } {
  const matter = `${fields.item ?? ""}${fields.symptom ?? ""}`, time = (slot: SlotKind) => fill(copy.saySlot, { slot: SLOT_LABELS[slot], matter });
  return { time: { weekday_day: time("weekday_day"), weekday_evening: time("weekday_evening"), weekend: time("weekend") }, drop: fill(copy.sayNoRepair, { matter }),
    send: fill(copy.saySend, { slots: slotText(fields.slots), matter: [matter, fields.started].filter(Boolean).join("，") }) };
}
const slotText = (slots: readonly SlotKind[]) => slots.map(slot => SLOT_LABELS[slot]).join("、");
const SLOT = Object.values(SLOT_LABELS).join("|");
const POSTED = new RegExp(`^(?:(?:${SLOT})(?:、(?:${SLOT}))*(，送出報修)?|${copy.noRepair}):`);
/** The form of a button's sentence. Whether a card has it, only the database knows. */
export function postedAct(text: string): "send" | "time" | "drop" | null {
  const value = plainText(text).replace(/,/g, "，"), found = value.match(POSTED);
  return !found ? null : value.startsWith(copy.noRepair) ? "drop" : found[1] ? "send" : "time";
}
const post = (label: string, text: string): LineReplyAction => ({ type: "message", label, text });
/** The time question. The buttons are in the card, so they stay when somebody else writes; typing works as well. */
export function askTimeMessages(fields: RepairFields, after: boolean, note = ""): LineReplyMessage[] {
  const say = sentences(fields), kinds = Object.keys(SLOT_LABELS) as SlotKind[];
  return [cardMessage([note, fill(after ? copy.askTimeAfter : copy.askTime, { item: fields.item ?? "", symptom: fields.symptom ?? "" })],
    [...kinds.map(kind => post(SLOT_LABELS[kind], say.time[kind])), post(copy.noRepair, say.drop)], ["secondary", "secondary", "secondary", "link"])];
}
export function askSymptomMessages(item: string, note = ""): LineReplyMessage[] {
  const hints = /冷氣|空調|冰箱/.test(item) ? copy.hintsAir : /熱水/.test(item) ? copy.hintsWater
    : /馬桶|水管|水槽|排水|洗手台|浴缸/.test(item) ? copy.hintsDrain : copy.hintsOther;
  return [textMessage(note, fill(copy.askSymptom, { item, hints }))];
}
/** Section 1: only the server's place and the four checked fields; every AI field is marked. */
export function draftMessages(place: string, fields: RepairFields, form: string | null, note = "", chosen = false): LineReplyMessage[] {
  const lines = [note, copy.draftTitle, place, `${fields.item}：${[fields.symptom, fields.started].filter(Boolean).join("，")}${copy.arranged}`,
    `${fill(copy.times, { slots: slotText(fields.slots) })}${chosen ? "" : copy.arranged}`, copy.check], say = sentences(fields);
  return [cardMessage(lines, [post(copy.send, say.send), ...link(copy.change, form), post(copy.noRepair, say.drop)], ["primary", "link", "link"])];
}
export const sentMessages = (place: string, item: string, repairs: string | null): LineReplyMessage[] =>
  [textMessage(copy.sent), linked([fill(copy.sentMatter, { place, item })], link(copy.view, repairs), "secondary")];
