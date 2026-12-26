"use client";

import React, { useEffect, useState } from "react";
import type { JoinEmailCopy } from "../i18n/lanes/join-email-code";
import type { JoinAnswer, JoinError } from "../lib/join-code";

/** PLT-81: the card for the code from the mail, for tenants, owners and staff. The page around it keeps what was typed. */
export type JoinCodeLook = { title: string; Title: "h1" | "h2"; pri: string; txt: string; field: string; inp: string; error: string; note: string; actionsAfterSubmit?: boolean };

/** Seconds left, counted from when the answer came. */
export function useSecondsLeft(answer: JoinAnswer | null): number {
  const wait = answer?.wait ?? 0;
  const [left, setLeft] = useState(wait);
  useEffect(() => {
    setLeft(wait);
    if (!wait) return;
    const end = Date.now() + wait * 1000;
    const timer = setInterval(() => {
      const now = Math.max(0, Math.ceil((end - Date.now()) / 1000));
      setLeft(now);
      if (!now) clearInterval(timer);
    }, 500);
    return () => clearInterval(timer);
  }, [answer, wait]);
  return left;
}

/** After the right code, for an account that is used with LINE. `offersLine`: this page has the LINE button. */
export const lineAccountText = (copy: JoinEmailCopy, company: string, offersLine: boolean) =>
  offersLine ? copy.lineAccount : copy.lineAccountContact.replaceAll("{company}", () => company);

/** The app's existing sentences by key, the ones of this flow from its copy. Waiting for the next mail is shown on the button. */
export function joinErrorText(error: JoinError | undefined, copy: JoinEmailCopy, t: (key: string) => string, offersLine: boolean): string {
  if (!error || error === "wait") return "";
  const own: Partial<Record<JoinError, string>> = { mail: copy.mailFailed, hour: copy.hour, day: offersLine ? copy.dayLine : copy.day, expired: copy.code_expired };
  const keys: Partial<Record<JoinError, string>> = { consent: "i_reconsent_error", mismatch: "i_pw_mismatch", weak: "i_pw_weak", required: "i_required",
    email: "i_portal_email_unusable", timeout: "i_portal_timeout", bound: "i_portal_bound", seat: "i_seat_limit" };
  return own[error] ?? t(keys[error] ?? "i_portal_accept_failed");
}

export function JoinCodeCard({ look, copy, answer, identity, code, onCode, passwords, error, limit, busy, working, focus, onResend, out }: {
  look: JoinCodeLook; copy: JoinEmailCopy; answer: JoinAnswer; identity: React.ReactNode;
  code: string; onCode: (value: string) => void;
  /** After the page was loaded again: a password is kept nowhere. */
  passwords: React.ReactNode;
  error: string; limit: string; busy: boolean; working: string; focus: boolean;
  onResend: () => void; out: { label: string; onClick: () => void };
}) {
  const left = useSecondsLeft(answer), { Title, actionsAfterSubmit } = look;
  const over = answer.state === "code_locked" || answer.state === "code_expired";
  const resend = limit ? <p className={actionsAfterSubmit ? look.error : look.note} role={actionsAfterSubmit ? "alert" : undefined} data-testid="join-code-limit">{limit}</p>
    : left ? <p className={look.note} data-testid="join-code-wait">{copy.waiting.replace("{n}", String(left))}</p>
      : <button className={over ? look.pri : look.txt} type="button" disabled={busy} onClick={onResend} data-testid="join-code-resend">{over && busy ? working : copy.resend}</button>;
  const exit = <button className={look.txt} type="button" onClick={out.onClick} data-testid="join-code-out">{out.label}</button>;
  return <>
    <Title className={look.title} data-testid="join-code-title">{copy.title}</Title>
    <p style={{ margin: 0 }}>{copy.sentTo}<b style={{ overflowWrap: "anywhere" }} data-testid="join-code-email">{answer.email}</b>{copy.sentFor}</p>
    {identity}
    {over ? <>
      <p className={look.error} role="alert" data-testid="join-code-error">{copy[answer.state as "code_locked"]}</p>
      {error ? <p className={look.error} role="alert" data-testid="join-code-problem">{error}</p> : null}
      {resend}
    </> : <>
      <label className={look.field}>
        <span>{copy.code}</span>
        <input className={look.inp} name="code" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" maxLength={6} required autoFocus={focus}
          value={code} onChange={(event) => onCode(event.target.value)} aria-invalid={answer.state === "code_wrong" || undefined} data-testid="join-code-input" />
      </label>
      {answer.state === "code_wrong" ? <p className={look.error} role="alert" data-testid="join-code-error">{copy.code_wrong}</p> : null}
      {!actionsAfterSubmit || answer.state !== "code_wrong" ? <p className={look.note}>{copy.spam}</p> : null}
      {actionsAfterSubmit ? null : resend}
      {passwords}
      {error ? <p className={look.error} role="alert" data-testid="join-code-problem">{error}</p> : null}
      <button className={look.pri} type="submit" disabled={busy} aria-busy={busy || undefined} data-testid="join-code-submit">{busy ? working : copy.confirm}</button>
    </>}
    {actionsAfterSubmit ? <>
      {!over && (limit || left) ? resend : null}
      <div className="b4-row b4-gate-lks">{!over && !limit && !left ? resend : null}{exit}</div>
    </> : exit}
  </>;
}
