"use client";

import { useState } from "react";

export function VendorLinkField({ url, copyLabel, copiedLabel }: { url: string; copyLabel: string; copiedLabel: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="fg">
      <input
        className="inp"
        readOnly
        value={url}
        data-testid="vendor-link"
        onFocus={(event) => event.currentTarget.select()}
      />
      <button
        className="btn sm"
        type="button"
        data-testid="vendor-copy"
        style={{ marginTop: 8 }}
        onClick={() => {
          const clipboard = navigator.clipboard;
          if (!clipboard?.writeText) return;
          clipboard.writeText(url).then(
            () => setCopied(true),
            () => setCopied(false),
          );
        }}
      >
        {copied ? copiedLabel : copyLabel}
      </button>
    </div>
  );
}

/** VEN-33-AC5 「分享連結」. Where the browser can't share, it copies the link. */
export function VendorLinkShare({ url, label, copiedLabel, solid }: { url: string; label: string; copiedLabel: string; solid: boolean }) {
  const [copied, setCopied] = useState(false);
  async function share() {
    setCopied(false);
    if (typeof navigator.share === "function" && navigator.canShare?.({ url }) === true) {
      try { await navigator.share({ url }); } catch { /* Closed without sharing. */ }
      return;
    }
    try { await navigator.clipboard.writeText(url); setCopied(true); } catch { /* The link stands above, to be selected. */ }
  }
  return <>
    <button type="button" className={solid ? "btn pri" : "btn"} data-testid="vendor-share" onClick={share}>{label}</button>
    <span className="small" role="status">{copied ? ` ${copiedLabel}` : null}</span>
  </>;
}
