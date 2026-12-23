"use client";

import { useEffect, useState, type ReactNode } from "react";
import { PendingSubmit } from "@/components/pending-submit";

type Action = (formData: FormData) => void | Promise<void>;
export type TwoStepWords = Record<"title" | "say" | "code" | "wrong" | "go" | "other" | "toBackup" | "toApp" | "backupTitle" | "backupSay" | "backup" | "backupHelp"
  | "setup" | "setupSay" | "scanSay" | "openApp" | "byHand" | "copy" | "copied" | "demo", string>;

/** 「不打中間的「-」也可以」: the page puts it back, so the sign-in check stays as it is. */
export function backupCode(text: string) {
  const plain = text.replace(/[^0-9a-z]/gi, "").toUpperCase();
  return plain.length === 8 ? `${plain.slice(0, 4)}-${plain.slice(4)}` : text.trim();
}

function Copy({ text, words }: { text: string; words: TwoStepWords }) {
  const [done, setDone] = useState(false);
  return <button type="button" className="b4-lk" aria-live="polite" onClick={() => void navigator.clipboard?.writeText(text).then(() => setDone(true), () => {})}>{done ? words.copied : words.copy}</button>;
}

/** The page is built again after a wrong code, so the tab remembers which field it was. Never the code itself. */
const WAY = "condola-two-step-way";

/** Drawings login-code, login-backup, mfa-setup, mfa-desktop. One field, one action and one name (`code`), as in 3.0; the
 * choice between the app and a backup code is only which field is drawn, and it stays after a wrong code. */
export function TwoStepV4({ setup, enroll, next, wrong, words, action }: {
  /** First set-up: the key, its address for the phone, and the QR drawing when the address fits in it. */
  setup: { secret: string; otpauth: string; qr: ReactNode } | null;
  /** The step as the address names it, also when the set-up has run out and there is no key to show. */
  enroll: boolean;
  next: string; wrong: boolean; words: TwoStepWords; action: Action;
}) {
  const [backup, setBackup] = useState(false), [failed, setFailed] = useState<"app" | "backup">("app");
  const show = wrong && failed === (backup ? "backup" : "app"), way = backup ? "backup" : "app";
  useEffect(() => {
    try { if (wrong && !enroll && sessionStorage.getItem(WAY) === "backup") { setBackup(true); setFailed("backup"); } } catch { /* storage is off: the app field shows */ }
  }, [wrong, enroll]);
  return <form className="b4-form" action={action} onSubmit={event => {
    try { sessionStorage.setItem(WAY, way); } catch { /* as above */ }
    const field = event.currentTarget.elements.namedItem("code");
    if (backup && field instanceof HTMLInputElement) field.value = backupCode(field.value);
  }}>
    <h1 className="b4-h1">{setup ? words.setup : backup ? words.backupTitle : words.title}</h1>
    {setup ? <><p className="b4-two-phone">{words.setupSay}</p><p className="b4-two-wide">{setup.qr ? words.scanSay : words.setupSay}</p></> : <p>{backup ? words.backupSay : words.say}</p>}
    <input type="hidden" name="step" value={enroll ? "enroll" : "2fa"} />
    <input type="hidden" name="next" value={next} />
    {setup ? <div data-testid="enroll-key">
      <a className="b4-btn wide b4-two-phone" href={setup.otpauth}>{words.openApp}</a>
      {setup.qr ? <div className="b4-qr b4-two-wide">{setup.qr}</div> : null}
      <p className="b4-m b4-t">{words.byHand}</p>
      <div className="b4-key"><code>{setup.secret.match(/.{1,4}/g)?.join(" ")}</code><Copy text={setup.secret} words={words} /></div>
    </div> : null}
    <label className="b4-f" key={way}>{backup ? words.backup : words.code}
      <input className="b4-inp" name="code" data-testid="mfa-code" autoFocus={!setup} aria-invalid={show || undefined} aria-describedby={show ? "two-step-wrong" : undefined}
        {...(backup ? { autoCapitalize: "characters", autoComplete: "off", spellCheck: false } : { inputMode: "numeric" as const, autoComplete: "one-time-code" })} />
      {show ? <span className="b4-err" role="alert" id="two-step-wrong" data-testid="login-error">{words.wrong}</span> : null}
      {backup ? <span className="b4-help">{words.backupHelp}</span> : null}
    </label>
    {words.demo ? <p className="b4-m b4-t">{words.demo}</p> : null}
    <PendingSubmit className="b4-btn pri wide" idle={words.go} pending={words.go} testId="mfa-submit" />
    <div className="b4-row b4-gate-lks">
      {enroll ? null : <button type="button" className="b4-lk" data-testid="mfa-way" onClick={() => setBackup(!backup)}>{backup ? words.toApp : words.toBackup}</button>}
      <a className="b4-lk" href="/login">{words.other}</a>
    </div>
  </form>;
}
