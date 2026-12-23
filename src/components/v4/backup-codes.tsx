"use client";

import { useEffect, useState } from "react";
import { actionClearBackup } from "@/server/auth-actions";

/** Drawing mfa-codes. Shown once: the cookie is cleared as soon as they are on screen, so this page keeps its own copy. */
export function BackupCodesV4({ codes, next, words }: { codes: string[]; next: string; words: Record<"title" | "say" | "copy" | "copied" | "go", string> }) {
  const [kept, setKept] = useState(codes), [done, setDone] = useState(false);
  useEffect(() => { void actionClearBackup(); }, []);
  // The browser can bring a left page back from its memory; the codes were said to be gone by then.
  useEffect(() => {
    const back = (event: PageTransitionEvent) => { if (event.persisted) setKept([]); };
    window.addEventListener("pageshow", back);
    return () => window.removeEventListener("pageshow", back);
  }, []);
  return <div className="b4-form">
    {kept.length ? <><h1 className="b4-h1">{words.title}</h1><p>{words.say}</p>
      <ul className="b4-codes" data-testid="backup-codes">{kept.map(code => <li key={code}><code>{code}</code></li>)}</ul>
      <button type="button" className="b4-btn wide" aria-live="polite" onClick={() => void navigator.clipboard?.writeText(kept.join("\n")).then(() => setDone(true), () => {})}>{done ? words.copied : words.copy}</button></> : null}
    <a className="b4-btn pri wide" href={next}>{words.go}</a>
  </div>;
}
