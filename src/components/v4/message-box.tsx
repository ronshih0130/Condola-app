"use client";

import React, { useEffect, useRef, useState } from "react";
import { PendingSubmit } from "@/components/pending-submit";

/** The box under a conversation. The newest message stands right above it, so a long conversation opens there; an empty message never leaves the page. */
export function MessageBoxV4({ action, fields, count, label, send, sending, required, error, maxLength, testId }: {
  action: (form: FormData) => void | Promise<void>; fields: Record<string, string>; count: number; label: string; send: string; sending: string; required: string; error: string | null; maxLength?: number; testId?: string;
}) {
  const form = useRef<HTMLFormElement>(null), body = useRef<HTMLTextAreaElement>(null), [empty, setEmpty] = useState(false), said = empty ? required : error;
  useEffect(() => {
    if (count && form.current && form.current.getBoundingClientRect().bottom > window.innerHeight) form.current.scrollIntoView({ block: "end" });
  }, [count]);
  useEffect(() => { if (error) body.current?.focus({ preventScroll: true }); }, [error]);
  return <form ref={form} action={action} className="b4-form b4-chat-box" data-testid={testId} noValidate onSubmit={event => {
    if (body.current?.value.trim()) return;
    event.preventDefault(); setEmpty(true); body.current?.focus();
  }}>
    {Object.entries(fields).map(([name, value]) => <input key={name} type="hidden" name={name} value={value} />)}
    <div><label className="b4-f">{label}<textarea ref={body} className="b4-inp" name="body" rows={3} maxLength={maxLength} aria-invalid={Boolean(said) || undefined} aria-describedby={said ? "b4-chat-err" : undefined} onChange={() => setEmpty(false)} /></label>
      {said ? <p className="b4-err" role="alert" id="b4-chat-err">{said}</p> : null}</div>
    <PendingSubmit className="b4-btn pri wide" idle={send} pending={sending} />
  </form>;
}
