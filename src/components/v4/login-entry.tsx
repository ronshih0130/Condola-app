"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { flushSync } from "react-dom";

/**
 * Brand 4.0 sign-in, the two ways in. Computer: Email fields, then LINE. Phone: LINE first, and Email opens in place.
 * The fields are always in the document, so a password manager finds them; with scripts off they simply show.
 */
export function LoginEntryV4({ line, startOpen, copy, children }: {
  /** The LINE app address, or null while LINE sign-in is off: then the fields show everywhere. */
  line: string | null;
  /** The person came back to the Email form (a failed try, a new password), so it starts open. */
  startOpen: boolean;
  copy: { line: string; email: string; or: string };
  children: ReactNode;
}) {
  const [open, setOpen] = useState(startOpen || !line), box = useRef<HTMLDivElement>(null);
  function openEmail() {
    flushSync(() => setOpen(true));
    box.current?.querySelector<HTMLInputElement>('input[name="email"]')?.focus();
  }
  return (
    <div className="b4-login" data-open={open ? "1" : undefined} ref={box}>
      {line ? <a className={`b4-btn wide b4-login-phone${open ? "" : " pri"}`} href={line} data-testid="login-line-entry">{copy.line}</a> : null}
      {open ? null : <button type="button" className="b4-btn wide b4-login-phone" onClick={openEmail} data-testid="login-email-open">{copy.email}</button>}
      {open ? null : <noscript><style>{".b4.b4.b4.b4 .b4-login .b4-login-mail.b4-login-mail.b4-login-mail{display:block}.b4.b4.b4.b4 .b4-login button.b4-login-phone{display:none}"}</style></noscript>}
      <div className="b4-login-mail">{children}</div>
      {line ? <div className="b4-login-wide"><p className="b4-or">{copy.or}</p><a className="b4-btn wide" href={line} data-testid="login-line-entry-wide">{copy.line}</a></div> : null}
    </div>
  );
}

let typed = "";

/** After a wrong password the page is built again without a reload, so the typed Email is kept beside it, in this page's
 * memory only: never in the address, never stored, and gone when the form opens for any other reason. */
export function EmailFieldV4({ keep }: { keep: boolean }) {
  const [email, setEmail] = useState(() => keep ? typed : "");
  useEffect(() => { if (!keep) typed = ""; }, [keep]);
  return <input className="b4-inp" name="email" type="email" data-testid="login-email" autoComplete="username" value={email} onChange={event => { typed = event.target.value; setEmail(typed); }} />;
}
