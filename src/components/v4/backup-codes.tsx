"use client";

import React, { useEffect, useRef, useState } from "react";
import { actionClearBackup } from "@/server/auth-actions";
import { CopyText } from "./copy-text";

/** Drawing mfa-codes. Shown once: the cookie is cleared as soon as they are on screen, so this page keeps its own copy. */
export function BackupCodesV4({ codes, next, words }: { codes: string[]; next?: string; words: Record<"title" | "say" | "copy" | "copied" | "copyFailed" | "go", string> }) {
  const [kept, setKept] = useState(codes), list = useRef<HTMLUListElement>(null);
  useEffect(() => { if (kept.length) void actionClearBackup(); }, [kept]);
  // The browser can bring a left page back from its memory; the codes were said to be gone by then.
  useEffect(() => {
    const back = (event: PageTransitionEvent) => { if (event.persisted) setKept([]); };
    window.addEventListener("pageshow", back);
    return () => window.removeEventListener("pageshow", back);
  }, []);
  return <div className="b4-form">
    {kept.length ? <>{next ? <h1 className="b4-h1">{words.title}</h1> : null}<p>{words.say}</p>
      <ul ref={list} className="b4-codes" data-testid="backup-codes">{kept.map(code => <li key={code}><code>{code}</code></li>)}</ul>
      <CopyText text={kept.join("\n")} source={list} className="b4-btn wide" words={words} /></> : null}
    {next ? <a className="b4-btn pri wide" href={next}>{words.go}</a> : null}
  </div>;
}
