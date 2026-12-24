import type { LinePushMessage } from "./line/transport";

/** For tests only: a LINE message as lines. With the button these are the sentence, the button's words and its address. */
export function pushText(message: LinePushMessage): string {
  if (message.type === "text") return message.text;
  const { body } = message.contents as { body: { contents: [{ text: string }, { action: { label: string; uri: string } }] } };
  const [sentence, { action }] = body.contents;
  if (message.altText !== sentence.text) throw new Error("the preview is another sentence");
  return [sentence.text, action.label, action.uri].join("\n");
}
