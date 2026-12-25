import { b120OpenCopy } from "@/i18n/b120-handoff";
import type { LineFlexMessage } from "./transport";

/** LINE's longest preview. */
const PREVIEW = 1500;
/** PLT-55-AC3: one sentence and one button, 「開啟租多啦」. The phone's notification and the chat list show the preview, which is the
 * sentence without the address. Only what is passed in decides the bytes: a repeat with the same retry key must be the same request. */
export function openButtonMessage(sentence: string, locale: string, url: string): LineFlexMessage {
  return { type: "flex", altText: sentence.slice(0, PREVIEW), contents: { type: "bubble", body: { type: "box", layout: "vertical", spacing: "lg", contents: [
    { type: "text", text: sentence, wrap: true },
    { type: "button", style: "primary", color: "#1F4FD1", height: "sm", action: { type: "uri", label: b120OpenCopy(locale), uri: url } },
  ] } } };
}
