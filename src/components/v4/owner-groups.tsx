"use client";

import React, { useEffect, useRef, useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import Link from "@/components/link";
import type { Locale } from "@/i18n";
import { brandV3NavigationCopy } from "@/i18n/lanes/brand-v3";
import { ownerGroupSetupCopy, type OwnerGroupSetupCopy } from "@/i18n/lanes/owner-group-setup";
import type { OwnerGroup, OwnerGroupPage } from "@/server/owner-group-setup";
import type { startOwnerGroup, stopOwnerGroup } from "@/server/owner-group-setup-actions";
import { SheetV4 } from "./sheet";

const HOME = "/m/owner-groups";
export const dayOf = (time: string) => new Intl.DateTimeFormat("zh-Hant-TW", { year: "numeric", month: "numeric", day: "numeric", timeZone: "Asia/Taipei" }).format(new Date(time));

const Back = () => <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M15 6l-6 6 6 6" /></svg>;
type Problem = "failed" | "changed" | "unsure" | null;
const Trouble = ({ problem, c }: { problem: Problem; c: OwnerGroupSetupCopy }) => problem ? <div role="alert"><p className="b4-err">{c[problem]}</p>
  {problem === "unsure" ? <button type="button" className="b4-btn" onClick={() => window.location.reload()}>{c.reload}</button> : null}</div> : null;

export type OwnerGroupsProps = { locale: Locale; org: string; page: OwnerGroupPage; /** From the button in LINE. It goes back to the server with the press and nowhere else. */ token: string | null;
  startGroup: typeof startOwnerGroup; stopGroup: typeof stopOwnerGroup };

/** Brand 4.0 設定 › 屋主群組 (PLT-60): the group behind a button in LINE, or the list of the groups in use. */
export function OwnerGroupsV4({ locale, org, page, token, startGroup, stopGroup }: OwnerGroupsProps) {
  const c: OwnerGroupSetupCopy = ownerGroupSetupCopy[locale], router = useRouter();
  const [busy, setBusy] = useState(false), [problem, setProblem] = useState<Problem>(null), [stopping, setStopping] = useState<OwnerGroup | null>(null);
  const press = async (run: () => Promise<"ok" | "changed" | "failed">, saved: () => void) => {
    if (busy) return;
    setBusy(true); setProblem(null);
    const result = await run().catch(() => null);
    setBusy(false);
    if (result === "ok") return saved();
    // The page behind it is read again and shows how it is now.
    if (result === "changed") { setStopping(null); router.refresh(); }
    setProblem(result ?? "unsure");
  };
  const trouble = <Trouble problem={problem} c={c} />, start = page.start;
  return <div className="b4"><div className="b4-region"><section className="b4-set b4-set-groups" aria-busy={busy || undefined} data-testid="owner-groups-v4">
    {start === undefined ? <List {...{ c, locale, page, busy }} stop={group => { setProblem(null); setStopping(group); }} trouble={stopping ? null : trouble} />
      : <Start {...{ c, page, busy, trouble }} press={() => void press(() => startGroup({ org, token: token ?? "" }), () => router.refresh())} />}
    {stopping ? <SheetV4 title={c.askStop.replace("{name}", () => stopping.name)} close={c.close} back={{ cancel: () => { if (!busy) setStopping(null); }, busy }}><p>{c.askStopWhy}</p>{trouble}
      <div className="b4-acts"><button type="button" className="b4-btn del wide" disabled={busy} aria-busy={busy || undefined} data-testid="owner-group-stop-yes"
        onClick={() => void press(() => stopGroup({ org, group: stopping.id }), () => { setStopping(null); /* With the switch off the page is only there for the groups that are left. */ if (page.on || page.groups.length > 1) router.refresh(); else router.push("/m/more"); })}>{c.stop}</button>
        <button type="button" className="b4-lk" disabled={busy} onClick={() => setStopping(null)}>{c.cancel}</button></div></SheetV4> : null}
  </section></div></div>;
}

function List({ c, locale, page, busy, stop, trouble }: { c: OwnerGroupSetupCopy; locale: Locale; page: OwnerGroupPage; busy: boolean; stop: (group: OwnerGroup) => void; trouble: ReactNode }) {
  return <><Link className="b4-back b4-phone" href="/m/more"><Back />{brandV3NavigationCopy(locale).more}</Link>
    <h1 className="b4-h1">{c.title}</h1>{trouble}<p>{c.about}</p>
    {page.groups.length ? <ul className="b4-list" data-testid="owner-groups">{page.groups.map(group => <li key={group.id}><div><b><bdi>{group.name}</bdi></b>
      <span className={`b4-st b4-line ${group.silent ? "warn" : "ok"}`}>{group.silent ? group.silent === "channel" ? c.channel : c.off : c.inUse}</span><span className="b4-m b4-line">{c.since.replace("{date}", dayOf(group.startedAt))}</span></div>
      <button type="button" className="b4-lk" disabled={busy} aria-label={`${c.stop} ${group.name}`} onClick={() => stop(group)}>{c.stop}</button></li>)}</ul> : <p className="b4-m">{c.none}</p>}
    {page.on ? <ol className="b4-set-steps">{c.how.map(line => <li key={line}>{line}</li>)}</ol> : null}</>;
}

function Start({ c, page, busy, press, trouble }: { c: OwnerGroupSetupCopy; page: OwnerGroupPage; busy: boolean; press: () => void; trouble: ReactNode }) {
  const router = useRouter(), start = page.start, title = useRef<HTMLHeadingElement>(null), before = useRef(start?.started);
  // The press changed the screen without a new address, so the focus goes to its title.
  useEffect(() => { if (before.current === false && start?.started !== false) title.current?.focus(); before.current = start?.started; }, [start?.started]);
  const facts = start?.name ? <dl className="b4-facts"><div><dt>{c.group}</dt><dd><bdi>{start.name}</bdi></dd></div><div><dt>{c.company}</dt><dd><bdi>{page.company}</bdi></dd></div></dl> : null;
  const heading = (text: string) => <h1 className="b4-h1" ref={title} tabIndex={-1}>{text}</h1>, list = <Link className="b4-btn" href={HOME}>{c.list}</Link>;
  // One sentence for every reason. It doesn't say whether there is such a group, or whose it is.
  if (!start) return <>{heading(c.title)}<p className="b4-note" role="status">{c.bad}</p>{list}</>;
  if (start.started) return <>{heading(c.done)}<p>{c.doneNext}</p>{facts}{list}</>;
  if (!start.name) return <>{heading(c.ask)}<div className="b4-note warn"><p><b>{c.noName}</b></p><p>{c.noNameNext}</p></div>{trouble}<button type="button" className="b4-btn pri wide" onClick={() => router.refresh()}>{c.reload}</button></>;
  return <>{heading(c.ask)}{facts}<p>{c.next}</p>{trouble}<button type="button" className="b4-btn pri wide" disabled={busy} aria-busy={busy || undefined} onClick={press} data-testid="owner-group-start">{c.yes}</button></>;
}
