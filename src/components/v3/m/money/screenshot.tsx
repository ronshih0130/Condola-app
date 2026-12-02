"use client";
import React, { useEffect, useRef, useState } from "react";
import { b086Copy as c } from "../../../../i18n/lanes/brand-v3-b086";
/** One backdrop rule for both the staff panel and the owner opener (the existing frozen raw colour, not a new one). */
const BACKDROP_CSS = ".b086-image-dialog::backdrop{background:rgba(10,16,26,.82)}";
/** R10-PAY-SHOT-PANEL / full-size frame; MGT-156-AC3, AC7. */
export function ConfirmScreenshot({ paymentId, view = "confirm", statementId }: { paymentId: string;
  /** MGT-169-AC3: "history" for 看紀錄 (R10-PAY-SHOT-HIST), served by the same route under B-086's history rules.
   * MGT-156-AC4/AC6 (hub #281): "own" for the tenant's own report in 修改; the route authorizes view=own for that tenant only. */
  view?: "confirm" | "history" | "own" | "owner"; statementId?: string }) {
  const [state, setState] = useState<"loading" | "ready" | "failed">("loading");
  const [attempt, setAttempt] = useState(0);
  const [expanded, setExpanded] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null), opener = useRef<HTMLButtonElement>(null);
  useEffect(() => { const node = dialog.current; return () => node?.close(); }, []);
  const src = `/api/payment-report-screenshots/${encodeURIComponent(paymentId)}?view=${view}&retry=${attempt}`
    + (view === "owner" && statementId ? `&statement=${encodeURIComponent(statementId)}` : "");
  // R10-OWN-SHOT: a text opener, not a thumbnail. Do not request the image until opened.
  if (view === "owner") return <div data-testid="owner-screenshot" style={{ display: "inline" }}>
    <button ref={opener} type="button" className="btn txt sm" onClick={() => { setState("loading"); setExpanded(true); dialog.current?.showModal(); }}>{c.ownerOpen}</button>
    <style>{BACKDROP_CSS}</style>
    <dialog className="b086-image-dialog" ref={dialog} aria-label={c.thumbnail} onClose={() => { setExpanded(false); opener.current?.focus(); }} onKeyDown={event => { if (event.key === "Escape" || event.key === "Tab") event.stopPropagation(); }} style={{ maxWidth: "95vw", maxHeight: "90vh", overflow: "auto", border: 0, borderRadius: 12 }}>
      {expanded && <div aria-busy={state === "loading" || undefined} style={state === "ready" ? undefined : { minHeight: "12em", minWidth: "10em", background: "var(--c-surface-2)" }}>
        {state === "failed" ? <div role="alert"><p>{c.readFailed}</p><button type="button" className="btn sec" onClick={() => { setState("loading"); setAttempt(n => n + 1); }}>{c.retry}</button></div>
          // eslint-disable-next-line @next/next/no-img-element
          : <img key={attempt} src={src} alt={c.thumbnail} onLoad={() => setState("ready")} onError={() => setState("failed")} style={{ display: "block", maxWidth: "none", visibility: state === "loading" ? "hidden" : "visible" }} />}
      </div>}
      <button type="button" className="btn sec" onClick={() => { setExpanded(false); dialog.current?.close(); }}>{c.close}</button>
    </dialog>
  </div>;
  return <div data-testid="confirm-screenshot">
    <div style={{ minHeight: "12em", padding: ".6em", background: "var(--c-surface-2)", borderRadius: "var(--r-md)", display: "grid", placeItems: "center" }} aria-busy={state === "loading" || undefined}>
      {state === "failed" ? <div role="alert"><p>{c.readFailed}</p><button type="button" className="btn sec" onClick={() => { setState("loading"); setAttempt(n => n + 1); }}>{c.retry}</button></div>
        : <button ref={opener} type="button" className="btn txt" style={{ display: "flex", flexDirection: "column", gap: ".35em" }} disabled={state !== "ready"} onClick={() => { setExpanded(true); dialog.current?.showModal(); }}>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img key={attempt} src={src} alt={c.thumbnail} onLoad={() => setState("ready")} onError={() => setState("failed")}
            style={{ width: "6em", height: "10em", objectFit: "contain", visibility: state === "loading" ? "hidden" : "visible" }} />
          {state === "ready" ? c.enlarge : null}
        </button>}
    </div>
    <style>{BACKDROP_CSS}</style>
    <dialog className="b086-image-dialog" ref={dialog} aria-label={c.thumbnail} onClose={() => { setExpanded(false); opener.current?.focus(); }} onKeyDown={event => { if (event.key === "Escape" || event.key === "Tab") event.stopPropagation(); }} style={{ maxWidth: "95vw", maxHeight: "90vh", overflow: "auto", border: 0, borderRadius: 12 }}>
      {/* eslint-disable-next-line @next/next/no-img-element */}
      {expanded && state === "ready" && <img src={src} alt={c.thumbnail} onError={() => { setState("failed"); setExpanded(false); dialog.current?.close(); }} style={{ display: "block", maxWidth: "none" }} />}
      <button type="button" className="btn sec" disabled={!expanded} onClick={() => { setExpanded(false); dialog.current?.close(); }}>{c.close}</button>
    </dialog>
  </div>;
}
