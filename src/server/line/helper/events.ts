import type { WebhookEvent } from "../webhook";

type Common = { at: Date; groupId: string; userId: string | null };
export type HelperEvent = Common & (
  | { kind: "join" } | { kind: "leave" }
  /** People, not the helper, joined or left. */
  | { kind: "joined"; people: string[] } | { kind: "parted"; people: string[]; /** Somebody left and LINE didn't say who, so `people` isn't all of them. */ nameless?: true }
  /** `mentioned` = the helper itself was called; `others` = somebody else was; `called` = LINE itself marked the call, so no text was looked at for it. `text` has the @ names removed.
   * `text` and `mentioned` are made when somebody asks for them: until a group is started nobody does. */
  | { kind: "message" | "edit"; messageId: string; text: string; raw: string; mentioned: boolean; others: boolean; called: boolean }
  /** A photo, a sticker, …: only who sent it matters. */
  | { kind: "seen" }
  | { kind: "postback"; data: string }
  | { kind: "unsend"; messageId: string });

export const HELPER_NAME = "租多啦小幫手";
const GROUP_ID = /^C[0-9a-f]{32}$/, USER_ID = /^U[0-9a-f]{32}$/;
const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
const id = (value: unknown): string | null => typeof value === "string" && value.length >= 1 && value.length <= 200 ? value : null;

function mentions(message: Record<string, unknown>, raw: string, destination: string) {
  const list = record(message.mention)?.mentionees;
  let byMark = false, others = false, called = false, seen: { text: string; mentioned: boolean } | undefined;
  const cuts: { index: number; length: number }[] = [];
  for (const value of Array.isArray(list) ? list.slice(0, 100) : []) {
    const one = record(value);
    if (!one) continue;
    if (one.isSelf === true) called = true;
    if (one.isSelf === true || one.userId === destination) byMark = true; else others = true;
    const { index, length } = one as { index?: unknown; length?: unknown };
    if (Number.isSafeInteger(index) && Number.isSafeInteger(length) && (index as number) >= 0 && (length as number) > 0
      && (index as number) + (length as number) <= raw.length) cuts.push({ index: index as number, length: length as number });
  }
  const words = () => {
    if (seen) return seen;
    let text = raw, mentioned = byMark;
    for (const cut of cuts.sort((a, b) => b.index - a.index)) text = `${text.slice(0, cut.index)} ${text.slice(cut.index + cut.length)}`;
    // Typed by hand instead of picked from LINE's list.
    const typed = new RegExp(`[@\uff20]${HELPER_NAME}`, "g");
    if (typed.test(text)) { mentioned = true; text = text.replace(typed, " "); }
    return seen = { text: text.trim(), mentioned };
  };
  return { others, called, words };
}

/** A group event the helper knows, or null. A malformed or unknown event is ignored, never an error. */
export function readHelperEvent(event: WebhookEvent, destination: string): HelperEvent | null {
  const source = record(event.source), groupId = source?.groupId;
  if (source?.type !== "group" || typeof groupId !== "string" || !GROUP_ID.test(groupId)) return null;
  const common: Common = { at: new Date(event.timestamp), groupId, userId: event.source?.userId ?? null };
  const body = event as unknown as Record<string, unknown>;
  if (event.type === "join" || event.type === "leave") return { ...common, kind: event.type };
  if (event.type === "memberJoined" || event.type === "memberLeft") {
    const joined = event.type === "memberJoined", members = record(joined ? body.joined : body.left)?.members;
    const people = (Array.isArray(members) ? members.slice(0, 100) : []).map(one => record(one)?.userId).filter((one): one is string => typeof one === "string" && USER_ID.test(one));
    return joined ? { ...common, kind: "joined", people } : { ...common, kind: "parted", people, ...(!Array.isArray(members) || people.length < members.length) && { nameless: true } };
  }
  if (event.type === "postback") {
    const data = record(body.postback)?.data;
    return typeof data === "string" && data.length <= 300 ? { ...common, kind: "postback", data } : null;
  }
  if (event.type === "unsend") {
    const messageId = id(record(body.unsend)?.messageId);
    return messageId ? { ...common, kind: "unsend", messageId } : null;
  }
  // LINE's reference (read 2026-12-22): an edit is "messageEdited" and carries the same message id as the original.
  const edit = event.type === "messageEdited";
  if (event.type !== "message" && !edit) return null;
  const message = record(body.message);
  if (typeof message?.type === "string" && message.type !== "text" && !edit) return { ...common, kind: "seen" };
  if (message?.type !== "text" || typeof message.text !== "string") return null;
  const messageId = id(message.id);
  if (!messageId || message.text.length > 10_000) return null;
  const { others, called, words } = mentions(message, message.text, destination);
  return { ...common, kind: edit ? "edit" : "message", messageId, raw: message.text, others, called, get text() { return words().text; }, get mentioned() { return words().mentioned; } };
}
