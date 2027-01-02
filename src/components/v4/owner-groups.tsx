"use client";

import React, { useEffect, useRef, useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import Link from "@/components/link";
import type { Locale } from "@/i18n";
import { brandV3NavigationCopy } from "@/i18n/lanes/brand-v3";
import { ownerGroupSetupCopy, type OwnerGroupSetupCopy } from "@/i18n/lanes/owner-group-setup";
import { staffLineCopy } from "@/i18n/lanes/staff-line";
import type { OwnerByHand, OwnerGroup, OwnerGroupPage, OwnerToAdd } from "@/server/owner-group-setup";
import type { addGroupOwner, keepGroupOwner, settleGroupStop, startOwnerGroup, stopOwnerGroup } from "@/server/owner-group-setup-actions";
import { SheetV4 } from "./sheet";

const HOME = "/m/owner-groups";
export const dayOf = (time: string) => new Intl.DateTimeFormat("zh-Hant-TW", { year: "numeric", month: "numeric", day: "numeric", timeZone: "Asia/Taipei" }).format(new Date(time));
const timeOf = (time: string) => `${dayOf(time)} ${new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: "Asia/Taipei" }).format(new Date(time))}`;

const Back = () => <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M15 6l-6 6 6 6" /></svg>;
type Problem = "failed" | "changed" | "ownerStopped" | "ownerKnown" | "unsure" | "unsureStop" | null;
const Trouble = ({ problem, c }: { problem: Problem; c: OwnerGroupSetupCopy }) => problem ? <div role="alert"><p className="b4-err">{c[problem]}</p>
  {problem === "unsure" || problem === "unsureStop" ? <button type="button" className="b4-btn" onClick={() => window.location.reload()}>{c.reload}</button> : null}</div> : null;

export type OwnerGroupsProps = { locale: Locale; org: string; /** null = this person or this company may not start anything: the same words as for a link that doesn't work. */ page: OwnerGroupPage | null; /** From the button in the group. It goes back to the server with the press and nowhere else. */ token: string | null;
  /** This person could start a group with one tap, but hasn't linked LINE yet. */ linkLine?: boolean;
  startGroup: typeof startOwnerGroup; stopGroup: typeof stopOwnerGroup; addOwner: typeof addGroupOwner; keepOwner: typeof keepGroupOwner; settleStop: typeof settleGroupStop };

/** Brand 4.0 設定 › 屋主群組 (PLT-60): the group behind a button in LINE, or the list of the groups in use. */
export function OwnerGroupsV4({ locale, org, page, token, linkLine, startGroup, stopGroup, addOwner, keepOwner, settleStop }: OwnerGroupsProps) {
  const c: OwnerGroupSetupCopy = ownerGroupSetupCopy[locale], router = useRouter();
  const [busy, setBusy] = useState(false), [problem, setProblem] = useState<Problem>(null), [stopping, setStopping] = useState<OwnerGroup | null>(null), [adding, setAdding] = useState<OwnerGroup | null>(null);
  const press = async (run: () => Promise<"ok" | "changed" | "failed" | "ownerStopped" | "ownerKnown">, saved: () => void, unclear: "unsure" | "unsureStop") => {
    if (busy) return;
    setBusy(true); setProblem(null);
    const result = await run().catch(() => null);
    setBusy(false);
    if (result === "ok") return saved();
    // The page behind it is read again and shows how it is now.
    if (result === "changed") { setStopping(null); setAdding(null); router.refresh(); }
    setProblem(result ?? unclear);
  };
  const trouble = <Trouble problem={problem} c={c} />, start = page?.start;
  return <div className="b4"><div className="b4-region"><section className="b4-set b4-set-groups" aria-busy={busy || undefined} data-testid="owner-groups-v4">
    {page && start === undefined ? <List {...{ c, locale, page, busy, linkLine }} stop={group => { setProblem(null); setStopping(group); }} add={group => { setProblem(null); setAdding(group); }} trouble={stopping || adding ? null : trouble}
        keep={(group, owner, keep) => void press(() => keepOwner({ org, group: group.id, owner: owner.id, keep, seen: owner.seen }), () => router.refresh(), "unsureStop")}
        settle={(group, seen) => void press(() => settleStop({ org, group: group.id, seen }), () => router.refresh(), "unsureStop")} />
      : <Start {...{ c, page, busy, trouble }} press={() => void press(() => startGroup({ org, token: token ?? "" }), () => router.refresh(), "unsure")} />}
    {stopping ? <SheetV4 title={c.askStop} close={c.close} back={{ cancel: () => { if (!busy) setStopping(null); }, busy }}><p><b><bdi>{stopping.name}</bdi></b></p><p>{c.askStopWhy}</p>{trouble}
      <div className="b4-acts"><button type="button" className="b4-btn del wide" disabled={busy} aria-busy={busy || undefined} data-testid="owner-group-stop-yes"
        onClick={() => void press(() => stopGroup({ org, group: stopping.id }), () => { setStopping(null); /* With the switch off the page is only there for the groups that are left. */ if (page?.on || (page?.groups.length ?? 0) > 1) router.refresh(); else router.push("/m/more"); }, "unsureStop")}>{c.stop}</button>
        <button type="button" className="b4-lk" disabled={busy} onClick={() => setStopping(null)}>{c.cancel}</button></div></SheetV4> : null}
    {adding ? <AddOwner {...{ c, busy, trouble }} group={adding} owners={page?.owners ?? []} close={() => { if (!busy) setAdding(null); }}
      add={owner => void press(() => addOwner({ org, group: adding.id, owner, told: true }), () => { setAdding(null); router.refresh(); }, "unsureStop")} /> : null}
  </section></div></div>;
}

/** Whoever stands in the group's list already isn't offered. */
const toAdd = (owners: readonly OwnerToAdd[] | undefined, group: OwnerGroup) => (owners ?? []).filter(one => ![...group.hand, ...group.owners].some(there => there.id === one.id));
/** 「新增屋主」. The homes stand there before the press, because the whole group will hear about them. */
function AddOwner({ c, group, owners, busy, trouble, close, add }: { c: OwnerGroupSetupCopy; group: OwnerGroup; owners: readonly OwnerToAdd[]; busy: boolean; trouble: ReactNode; close: () => void; add: (owner: string) => void }) {
  const [owner, setOwner] = useState(""), [told, setTold] = useState(false), left = toAdd(owners, group), chosen = left.find(one => one.id === owner);
  return <SheetV4 title={c.add} close={c.close} back={{ cancel: close, busy }}><p><b><bdi>{group.name}</bdi></b></p><p>{c.addWhy}</p>
    <label className="b4-f">{c.pick}<select className="b4-inp" value={owner} disabled={busy} data-testid="owner-group-pick" onChange={event => { setOwner(event.target.value); setTold(false); }}><option value="" disabled>{c.choose}</option>{left.map(one => <option key={one.id} value={one.id}>{one.name}</option>)}</select></label>
    {chosen ? <p data-testid="owner-group-homes">{c.addHomes.replace("{homes}", () => chosen.homes.join("、"))}</p> : null}
    <label className="b4-ck"><input type="checkbox" checked={told} disabled={busy || !chosen} onChange={event => setTold(event.target.checked)} /><span>{c.told}</span></label><p className="b4-m">{c.addNext}</p>{trouble}
    <div className="b4-acts"><button type="button" className="b4-btn pri wide" disabled={busy || !chosen || !told} aria-busy={busy || undefined} data-testid="owner-group-add-yes" onClick={() => add(owner)}>{c.addYes}</button>
      <button type="button" className="b4-lk" disabled={busy} onClick={close}>{c.cancel}</button></div></SheetV4>;
}

const byHand = (c: OwnerGroupSetupCopy, owner: OwnerByHand) => (owner.off === "paused" ? c.handPaused : owner.off === "asked" ? c.handAsked : owner.off === "stopped" ? c.handStopped : owner.off === "gone" ? c.handGone : c.byHand).replace("{date}", owner.informedAt ? dayOf(owner.informedAt) : "").replace("{name}", () => owner.name);
/** Without an entry the press only takes back the request: they aren't added again by it. Homes they share, or their own once LINE shows them in the group, are answered again at once. */
const lift = (c: OwnerGroupSetupCopy, owner: OwnerByHand) => owner.off !== "asked" ? c.stillHere : owner.informedAt ? c.resumeHand : c.dropAsked;
function List({ c, locale, page, busy, linkLine, stop, add, keep, settle, trouble }: { settle: (group: OwnerGroup, seen: string) => void; add: (group: OwnerGroup) => void; keep: (group: OwnerGroup, owner: OwnerByHand, keep: boolean) => void; linkLine?: boolean; c: OwnerGroupSetupCopy; locale: Locale; page: OwnerGroupPage; busy: boolean; stop: (group: OwnerGroup) => void; trouble: ReactNode }) {
  return <><Link className="b4-back b4-phone" href="/m/more"><Back />{brandV3NavigationCopy(locale).more}</Link>
    <h1 className="b4-h1">{c.title}</h1>{trouble}<p>{c.about}</p>
    {page.groups.length ? <ul className="b4-list" data-testid="owner-groups">{page.groups.map(group => <li key={group.id}><div><b><bdi>{group.name}</bdi></b>
      <span className={`b4-st b4-line ${group.silent ? "warn" : "ok"}`}>{group.silent ? c.paused : c.inUse}</span>{group.silent ? <span className="b4-m b4-line">{group.silent === "channel" ? c.channel : c.off}</span> : null}
      {group.unclear ? <span className="b4-m b4-line b4-by"><span className="b4-unclear">{c.unclear.replace("{time}", timeOf(group.unclear.at))}</span><span className="b4-by-acts"><button type="button" className="b4-lk" disabled={busy} aria-label={`${c.unclearDone} ${group.name}`} onClick={() => settle(group, group.unclear!.seen)}>{c.unclearDone}</button></span></span> : null}
      <span className="b4-m b4-line">{group.owners.length || group.hand.length ? !group.owners.length ? null : c.owners.replace("{owners}", () => group.owners.map(owner => c.owner.replace("{name}", () => owner.name).replace("{n}", String(owner.homes))).join(locale === "en" ? ", " : "、")) : c.noOwner}</span>
      {group.hand.map(owner => <span className="b4-m b4-line b4-by" key={owner.id}><span>{byHand(c, owner)}</span><span className="b4-by-acts">{owner.off === "paused" || owner.off === "asked" ? <><button type="button" className="b4-lk" disabled={busy} aria-label={`${lift(c, owner)} ${owner.name}`} onClick={() => keep(group, owner, true)}>{lift(c, owner)}</button></> : null}{owner.informedAt ? <button type="button" className="b4-lk" disabled={busy} aria-label={`${c.remove} ${owner.name}`} onClick={() => keep(group, owner, false)}>{c.remove}</button> : null}</span></span>)}
      {page.on && toAdd(page.owners, group).length ? <button type="button" className="b4-lk" disabled={busy} aria-label={`${c.add} ${group.name}`} onClick={() => add(group)}>{c.add}</button> : null}
      {group.others ? <span className="b4-m b4-line">{c.others}</span> : null}{group.joinedAt ? <span className="b4-m b4-line">{c.joined.replace("{date}", dayOf(group.joinedAt))}</span> : null}<span className="b4-m b4-line">{c.since.replace("{date}", dayOf(group.startedAt))}</span></div>
      <button type="button" className="b4-lk" disabled={busy} aria-label={`${c.stop} ${group.name}`} onClick={() => stop(group)}>{c.stop}</button></li>)}</ul> : <p className="b4-m">{c.none}</p>}
    {page.on ? <><h2 className="b4-h2">{c.howTitle}</h2><ol className="b4-set-steps">{c.how.map(line => <li key={line}>{line}</li>)}</ol><p className="b4-m">{c.howNote}</p>
      {linkLine ? <p className="b4-m" data-testid="owner-groups-line">{staffLineCopy[locale].hint} <Link className="b4-lk" href="/m/account?panel=line">{staffLineCopy[locale].connect}</Link></p> : null}</> : null}</>;
}

function Start({ c, page, busy, press, trouble }: { c: OwnerGroupSetupCopy; page: OwnerGroupPage | null; busy: boolean; press: () => void; trouble: ReactNode }) {
  const router = useRouter(), start = page?.start, title = useRef<HTMLHeadingElement>(null), before = useRef(start?.started);
  // The press changed the screen without a new address, so the focus goes to its title.
  useEffect(() => { if (before.current === false && start?.started !== false) title.current?.focus(); before.current = start?.started; }, [start?.started]);
  const facts = start?.name ? <dl className="b4-facts"><div><dt>{c.company}</dt><dd><bdi>{page?.company}</bdi></dd></div><div><dt>{c.group}</dt><dd><bdi>{start.name}</bdi></dd></div></dl> : null;
  const heading = (text: string) => <h1 className="b4-h1" ref={title} tabIndex={-1}>{text}</h1>, list = <Link className="b4-btn" href={HOME}>{c.list}</Link>;
  // One sentence for every reason. It doesn't say whether there is such a group, or whose it is.
  if (!start) return <>{heading(c.bad)}<p>{c.badNext}</p></>;
  if (start.started) return <>{heading(c.done)}<p>{c.doneNext}</p>{facts}{list}</>;
  if (!start.name) return <>{heading(c.ask)}<p className="b4-note warn">{c.noName}</p>{trouble}<button type="button" className="b4-btn pri wide" onClick={() => router.refresh()}>{c.reload}</button></>;
  return <>{heading(c.ask)}{facts}<p>{c.check}</p>{trouble}<button type="button" className="b4-btn pri wide" disabled={busy} aria-busy={busy || undefined} onClick={press} data-testid="owner-group-start">{c.yes}</button><p className="b4-m">{c.next}</p></>;
}
