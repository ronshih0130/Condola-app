"use client";
import React, { useRef, useState } from "react";
import { continueInLine } from "../../../app/v/[token]/continue-in-line";
import type { Locale } from "../../../i18n";
import { vendorLineConnectCopy } from "../../../i18n/lanes/brand-v3-vendor-line-connect";
import type { VendorLineReturn } from "../../../lib/vendor-line-return";
import type { VendorJobLine } from "../../../server/line/vendor-connect";

/** One visit to LINE, started from this job. `failed` is the page's own sentence for "LINE can't be opened". */
function LineButton({ token, purpose, className, failed, children }: {
 token: string; purpose: "connect" | "settings"; className: string; failed: string; children: React.ReactNode;
}) {
 const running = useRef(false);
 const [busy, setBusy] = useState(false), [wrong, setWrong] = useState(false);
 async function start() {
  if (running.current) return;
  running.current = true; setBusy(true); setWrong(false);
  const ok = await continueInLine(token, { fetch: (url, init) => fetch(url, init), navigate: path => {
   const a = document.createElement("a"); a.href = path; a.rel = "noreferrer"; a.hidden = true;
   document.body.appendChild(a); a.click(); a.remove();
  } }, purpose);
  running.current = false; setBusy(false); setWrong(!ok);
 }
 return <><button type="button" className={className} onClick={start} disabled={busy} aria-busy={busy}>{children}</button>
  {wrong ? <p role="alert">{failed}</p> : null}</>;
}

/** AC2: said once, right after connecting, and only when messages can really come. */
export function VendorLineDone({ locale, line, returned }: { locale: Locale; line: VendorJobLine; returned: VendorLineReturn | null }) {
 return returned === "connected" && line.state === "connected" && line.friend === "yes" && line.receives
  ? <p className="v-token-note" role="status" data-testid="vendor-line-done">{vendorLineConnectCopy(locale).done}</p> : null;
}

/** VEN-33-AC1, AC3, AC4, AC6 and AC7, below the job's next step. Outline buttons and links only. */
export function VendorLineSection({ locale, token, company, line, offer, accepted, returned, failed }: {
 locale: Locale; token: string; company: string; line: VendorJobLine; returned: VendorLineReturn | null; failed: string;
 /** A visit to LINE can start from this link. */
 offer: boolean;
 /** The vendor has accepted the job. Before that nothing is offered. */
 accepted: boolean;
}) {
 const copy = vendorLineConnectCopy(locale), named = (text: string) => text.replace("{company}", () => company);
 const signedIn = line.state === "connected" && line.signedIn;
 const settings = line.state === "connected" || line.state === "taken" ? signedIn
  ? <a className="v-token-text" href="/vendor-account/notifications">{copy.settings}</a>
  : <LineButton token={token} purpose="settings" className="v-token-text" failed={failed}>{copy.settings}</LineButton> : null;
 const parts: React.ReactNode[] = [];
 if (accepted) {
  if (returned === "refused") parts.push(<p key="refused" role="status">{copy.refused}</p>);
  if (returned === "error") parts.push(<p key="error" role="alert">{failed}</p>);
  if (line.state === "offer" && offer && returned !== "refused") parts.push(<p key="offer">{named(copy.offer)}</p>,
   <LineButton key="connect" token={token} purpose="connect" className="v-token-secondary" failed={failed}>{copy.offerButton}</LineButton>);
  if (line.state === "taken") parts.push(<p key="taken">{named(copy.taken)}</p>);
  if (line.state === "connected" && line.friend !== "yes" && line.receives) {
   // Not known is not "no": then the page offers the way without claiming anything.
   if (line.friend === "no") parts.push(<p key="friend">{copy.notFriend}</p>);
   if (line.friendId && /^@[a-zA-Z0-9_-]+$/.test(line.friendId)) parts.push(
    <a key="add" className="v-token-secondary" href={`https://line.me/R/ti/p/${encodeURIComponent(line.friendId)}`}>{copy.addFriend}</a>);
  }
 }
 if (settings) parts.push(<React.Fragment key="settings">{settings}</React.Fragment>);
 return parts.length ? <div className="v-token-line" data-testid="vendor-line">{parts}</div> : null;
}
