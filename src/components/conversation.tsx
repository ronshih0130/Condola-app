import React from "react";
import type { Locale } from "@/i18n";
import { conversationCopy } from "@/i18n/lanes/brand-v3-messages";
import { visitWhen } from "@/server/b088-visit-rules";
import type { ConversationMessage } from "@/server/conversations";
import { displaySampleName } from "@/server/sandbox-data";

/** MGT-207-AC1: every message with its sender and time, oldest first. Names come as the server gives them. */
export function ConversationMessages({ messages, locale }: { messages: ConversationMessage[]; locale: Locale }) {
  const copy = conversationCopy(locale);
  return messages.map(message => {
    const { date, time } = visitWhen(message.at, message.timezone, locale);
    const from = message.from ? `${displaySampleName(message.from)}${message.roommate ? copy.roommate : ""}${copy.dot}` : "";
    return <div key={message.id} data-testid="conversation-message" style={{ marginBottom: 14 }}>
      <div className="small muted">{from}{date} {time}</div>
      <p className={message.mine ? "b" : ""} style={{ margin: 0 }}>{message.body}</p>
    </div>;
  });
}
