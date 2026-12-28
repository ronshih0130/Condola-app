"use client";

import React, { useState } from "react";
import type { Locale } from "../../../i18n";
import { ownerGroupOwnCopy } from "../../../i18n/lanes/line-owner-group";
import type { OwnerGroupOwn } from "../../../server/owner-group-own";
import type { saveOwnerGroupOwn } from "../../../server/owner-group-own-action";

type Note = { group: string; why: "changed" | "failed" | "unsure" } | null;

/** 屋主 › 通知: the LINE groups in which the helper answers about this owner's homes, and the one press that ends it (3.0 and 4.0). */
export function OwnerGroupsOwn({ locale, v4, initial, org, account, save }: { locale: Locale; v4: boolean; initial: OwnerGroupOwn[]; org: string; account: string; save: typeof saveOwnerGroupOwn }) {
  const [groups, setGroups] = useState(initial), [busy, setBusy] = useState(false), [note, setNote] = useState<Note>(null);
  const c = ownerGroupOwnCopy[locale], button = v4 ? "b4-btn" : "v3-self-action";
  if (!groups.length) return null;
  async function press(group: OwnerGroupOwn, stop: boolean) {
    if (busy) return;
    setBusy(true); setNote(null);
    const said = await save({ org, account, group: group.id, stop }).catch(() => "unsure" as const);
    if (said === "ok") setGroups(now => now.map(one => one.id === group.id ? { ...one, stopped: stop, paused: undefined } : one)); else setNote({ group: group.id, why: said });
    setBusy(false);
  }
  return <section className={v4 ? "b4-form" : "v3-self-notify"} aria-busy={busy || undefined} data-testid="owner-groups-own">
    <h2>{c.title}</h2>
    {groups.map(group => { const why = note?.group === group.id ? note.why : null; return <div key={group.id}>
      <h3><bdi>{group.name ?? c.unnamed}</bdi></h3>
      <p aria-live="polite">{group.stopped ? c.stopped : group.paused ? c.paused : /* Just resumed. Which homes, the server says: another owner's end may still keep one out. */ !group.homes.length ? c.resumed : c.on.replace("{homes}", () => group.homes.join(locale === "en" ? ", " : "、"))}</p>
      {group.stopped ? null : <p>{c.shared}</p>}
      {why ? <p role="alert" className={v4 ? "b4-err" : "v3-notify-error"}>{c[why]}</p> : null}
      {why === "unsure" || why === "changed" ? <button type="button" className={button} onClick={() => window.location.reload()}>{c.reload}</button>
        : /* Paused: they can say either. */ (group.stopped ? [false] : group.paused ? [true, false] : [true]).map(stop => <button type="button" key={String(stop)} className={button} disabled={busy} aria-label={`${stop ? c.stop : c.resume} ${group.name ?? c.unnamed}`} onClick={() => void press(group, stop)}>{stop ? c.stop : c.resume}</button>)}
    </div>; })}
  </section>;
}
