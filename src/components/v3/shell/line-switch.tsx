"use client";
import React, { Fragment, useCallback, useEffect, useState } from "react";
import type { Locale } from "../../../i18n";
import { lineSwitchCopy } from "../../../i18n/lanes/line-switch";
import { brandV3OwnerStateCopy } from "../../../i18n/lanes/brand-v3";
import type { LineSwitchView, SwitchRow } from "../../../server/line/switch";

export type { LineSwitchView } from "../../../server/line/switch";
/** Server admission controls every switch request, including hydration, retry and close. */
export function useLineSwitch(enabled: boolean, onAutoOpen: () => void, initial?: LineSwitchView | null) {
 const [view, setView] = useState<LineSwitchView | null>(initial ?? null);
 const [failed, setFailed] = useState(false);
 const load = useCallback(async () => {
  if (!enabled) return;
  try {
   const response = await fetch("/api/line/switch", { credentials: "same-origin", cache: "no-store" });
   if (!response.ok) { if (response.status !== 404) setFailed(true); return; }
   const data: LineSwitchView = await response.json();
   setView(data); setFailed(false);
   if (data.autoOpen && data.rows.filter(row => !row.sample).length > 1) onAutoOpen();
  } catch { setFailed(true); }
 }, [enabled, onAutoOpen]);
 useEffect(() => { if (enabled && !initial) void load(); }, [enabled, load, initial]);
 const close = useCallback(() => {
  if (!enabled || !view) return;
  void fetch("/api/line/switch", { method: "POST", credentials: "same-origin", cache: "no-store", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "close", csrf: view.csrf }) }).catch(() => {});
  setView(current => current ? { ...current, autoOpen: false } : current);
 }, [enabled, view]);
 return { view: enabled ? view : null, failed: enabled && failed, load, close };
}
export async function selectLineSwitch(row: SwitchRow, csrf: string, deps = { fetch: (input: RequestInfo | URL, init?: RequestInit) => fetch(input, init), navigate: (path: string) => window.location.assign(path) }) {
 const response = await deps.fetch("/api/line/switch", { method: "POST", credentials: "same-origin", cache: "no-store", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "select", ref: row.ref, csrf }) });
 if (!response.ok) throw new Error("unavailable");
 const result = await response.json();
 if (row.staff ? result.next !== "/liff" : !/^\/liff\?portal=(tenant|owner|vendor)&flow=[\w-]{43}$/.test(result.next)) throw new Error("unavailable");
 deps.navigate(result.next);
}
export function LineSwitchRows({ view, locale, onClose, reload, readFailed = false }: { view: LineSwitchView; locale: Locale; onClose: () => void; reload: () => void; readFailed?: boolean }) {
 const [busy, setBusy] = useState(false), [failed, setFailed] = useState(false);
 const error = brandV3OwnerStateCopy(locale);
 return <div data-testid="line-switch-sheet">
  <button className="line-switch-grab" type="button" aria-label={lineSwitchCopy.close} onClick={onClose}><span aria-hidden="true" /></button>
  <div className="shell-menu-heading" role="presentation"><b lang="zh-TW">{lineSwitchCopy.title}</b><p lang="zh-TW">{lineSwitchCopy.hint}</p></div>
  {view.rows.map(row => <Fragment key={row.ref}>{row.sample ? <hr role="separator" /> : null}<button type="button" role="menuitem" className="line-switch-row" disabled={busy} aria-current={row.current ? "true" : undefined}
   onClick={async () => { setBusy(true); try { await selectLineSwitch(row, view.csrf); } catch { setFailed(true); } finally { setBusy(false); } }}>
   <span>{row.label}{row.unit ? <small>{row.unit}</small> : null}</span>{row.current ? <span aria-hidden="true">✓</span> : null}
  </button></Fragment>)}
  {failed || readFailed ? <div role="status"><p>{error.error}</p><button type="button" onClick={() => { setFailed(false); reload(); }}>{error.retry}</button></div> : null}
  <button type="button" className="line-switch-close" lang="zh-TW" onClick={onClose}>{lineSwitchCopy.close}</button>
 </div>;
}
