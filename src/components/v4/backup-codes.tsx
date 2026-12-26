"use client";

import React, { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { actionClearBackup } from "@/server/auth-actions";
import { CopyText } from "./copy-text";

/** Drawing mfa-codes. Shown once: the cookie is cleared as soon as they are on screen, so this page keeps its own copy. */
export function BackupCodesV4({ codes, next, gone, words }: { codes: string[]; next?: string; /** Where a panel goes when there is nothing to show: opened again later, or brought back. */ gone?: string; words: Record<"title" | "say" | "copy" | "copied" | "copyFailed" | "go", string> }) {
  const [kept, setKept] = useState(codes), list = useRef<HTMLUListElement>(null), empty = !kept.length;
  useEffect(() => { if (kept.length) void actionClearBackup(); }, [kept]);
  // In a panel the close button comes first: one Enter too many would close it, and the codes with it.
  useEffect(() => { if (gone && !empty) list.current?.parentElement?.querySelector("button")?.focus(); }, [gone, empty]);
  // The browser can bring a left page back from its memory; the codes were said to be gone by then.
  useEffect(() => {
    const back = (event: PageTransitionEvent) => { if (event.persisted) setKept([]); };
    window.addEventListener("pageshow", back);
    return () => window.removeEventListener("pageshow", back);
  }, []);
  if (gone && empty) return <Gone to={gone} />;
  return <div className="b4-form">
    {kept.length ? <>{next ? <h1 className="b4-h1">{words.title}</h1> : null}<p>{words.say}</p>
      <ul ref={list} className="b4-codes" data-testid="backup-codes">{kept.map(code => <li key={code}><code>{code}</code></li>)}</ul>
      <CopyText text={kept.join("\n")} source={list} className="b4-btn wide" words={words} /></> : null}
    {next ? <a className="b4-btn pri wide" href={next}>{words.go}</a> : null}
  </div>;
}

function Gone({ to }: { to: string }) {
  const router = useRouter();
  useEffect(() => { router.replace(to, { scroll: false }); }, [router, to]);
  return null;
}
