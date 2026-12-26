"use client";

import React, { useState, type RefObject } from "react";

/** Copies `text`. When the browser refuses, the text on the page (`source`) is selected and a line says so, so nobody
 * leaves believing it was copied. */
export function CopyText({ text, source, className, words }: {
  text: string; source: RefObject<HTMLElement | null>; className: string; words: Record<"copy" | "copied" | "copyFailed", string>;
}) {
  const [result, setResult] = useState<"copied" | "failed" | null>(null);
  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setResult("copied");
    } catch {
      if (source.current) getSelection()?.selectAllChildren(source.current);
      setResult("failed");
    }
  }
  return <>
    <button type="button" className={className} aria-live="polite" onClick={() => void copy()}>{result === "copied" ? words.copied : words.copy}</button>
    {result === "failed" ? <p className="b4-m b4-t b4-copy-failed" role="alert">{words.copyFailed}</p> : null}
  </>;
}
