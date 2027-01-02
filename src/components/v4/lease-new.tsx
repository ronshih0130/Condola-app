"use client";

import React, { useEffect, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { LeaseWizard, type LeaseWizardView } from "@/components/lease-wizard";
import Link from "@/components/link";
import { useLocale, useT } from "@/components/locale";
import { PhoneField } from "@/components/phone-field";
import { firstPeriodCopy } from "@/i18n/first-period";
import { brandV4LeaseNewCopy } from "@/i18n/lanes/brand-v4-lease-new";
import { mgt172Copy } from "@/i18n/lanes/brand-v3-mgt172";
import { leasesCopy } from "@/i18n/lanes/brand-v3-leases";
import { confirmDeposit, formatMajor } from "@/lease-confirm";

/** Brand 4.0 建立租約 (hub wave5 `n-*`): today's wizard, its rules and its one submit, on four pages instead of eight. */
export function LeaseNewV4({ notice, ...props }: Omit<ComponentProps<typeof LeaseWizard>, "draw" | "renewal"> & { notice: ReactNode }) {
  const locale = useLocale(), t = useT();
  return <div className="b4"><div className="b4-region"><section className="b4-lease-page b4-ln" data-testid="lease-new-v4">
    <div className="b4-ln-top"><Link className="b4-back" href="/m/leases"><svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M15 6l-6 6 6 6" /></svg>{t("s_fba85ae")}</Link>
      <span className="b4-m">{t("s_f426ede")}</span></div>
    {notice}
    <LeaseWizard {...props} draw={view => <LeaseNewViewV4 view={view} locale={locale} />} />
  </section></div></div>;
}

type Part = { view: LeaseWizardView; locale: ReturnType<typeof useLocale> };
const roomName = (room: { unitLabel: string; label: string }) => `${room.unitLabel}${room.label ? ` ${room.label}` : ""}`;
const Bad = ({ id, testid, children }: { id: string; testid: string; children: ReactNode }) => <p className="b4-err" role="alert" id={id} data-testid={testid}>{children}</p>;

export function LeaseNewViewV4({ view: v, locale }: Part) {
  const t = useT(), c = brandV4LeaseNewCopy(locale), top = useRef<HTMLDivElement>(null), shown = useRef(v.page);
  useEffect(() => {
    if (shown.current === v.page) return;
    shown.current = v.page;
    window.scrollTo({ top: 0 });
    top.current?.querySelector<HTMLElement>("h1")?.focus({ preventScroll: true });
  }, [v.page]);
  // The first field that isn't right gets the focus, once its message is on the page.
  const next = () => { v.next(); window.setTimeout(() => top.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus(), 0); };
  return <div className="b4-ln-body" ref={top}>
    <ol className="b4-imp-steps" aria-label={t("s_f426ede")}>{c.steps.map((name, n) => <li key={name} aria-current={v.page === n + 1 ? "step" : undefined}>{n + 1} {name}</li>)}</ol>
    {v.error ? <p className="b4-note danger" role="alert" data-testid="lease-error" tabIndex={-1}>{v.error}</p> : null}
    {v.network ? <p className="b4-note danger" role="alert" data-testid="lease-error" tabIndex={-1}>{t("i_lease_network")}</p> : null}
    {v.slow ? <p className="b4-note warn" role="status" data-testid="lease-submit-slow">{t("i_lease_slow")}{" "}<Link className="b4-lk" href="/m/leases" data-testid="lease-slow-link">{t("s_fba85ae")}</Link></p> : null}
    {v.tenant.mode === "new" ? <>
      <input type="hidden" name="tenantEmail" value={v.tenant.email} />
      {/* The country select is only on its own page; the number is read with it. */}
      {v.page === 2 ? null : <input type="hidden" name="phoneCountry" value={v.tenant.code} />}</> : null}
    {v.page === 1 ? <RoomPage view={v} locale={locale} /> : v.page === 2 ? <TenantPage view={v} locale={locale} /> : v.page === 3 ? <TermsPage view={v} locale={locale} /> : <ReviewPage view={v} locale={locale} />}
    <div className="b4-acts b4-ln-acts">
      {/* A new node on the last page: changing this button in place would turn the click into a submit. */}
      {v.page < 4 ? <button key="wizard-next" className="b4-btn pri wide" type="button" data-testid="wizard-next" disabled={v.nextBlocked} onClick={next}>{t("s_9cff86c")}</button> : <>
        {v.created ? <p className="b4-note" role="status" data-testid="lease-created-toast">{v.created}</p> : null}
        <button key="submit-lease" className="b4-btn pri wide" type="submit" data-testid="submit-lease" disabled={v.submitBlocked} aria-busy={v.creating || undefined}>{v.creating ? t("i_lease_creating") : t("s_f426ede")}</button>
        {v.signing.problem ? <p className="b4-m" role="status">{v.signing.problem}</p> : null}
        {v.signing.refusal ? <p className="b4-err" role="alert" data-testid="lease-error">{v.signing.refusal}</p> : null}</>}
      {v.first ? null : <button className="b4-lk" type="button" disabled={v.creating} onClick={v.back}>{t("s_5bf6faa")}</button>}
    </div>
  </div>;
}

/** The vacant rooms first; a room with a lease can be chosen for the next tenant, and says until when it is let. */
function RoomPage({ view: v, locale }: Part) {
  const c = brandV4LeaseNewCopy(locale), [query, setQuery] = useState(""), [all, setAll] = useState({ free: false, let: false }), chosen = v.rooms.find(room => room.id === v.roomId), [open, setOpen] = useState(Boolean(chosen?.isLet));
  const wanted = query.trim().toLowerCase(), free = v.rooms.filter(room => !room.isLet), taken = v.rooms.filter(room => room.isLet);
  const found = (rooms: typeof free) => rooms.filter(room => !wanted || `${room.propertyName} ${roomName(room)}`.toLowerCase().includes(wanted));
  const group = (rooms: typeof free, key: "free" | "let", limit: number) => {
    const cut = all[key] ? rooms : rooms.filter((room, n) => n < limit || room.id === v.roomId), names = [...new Set(cut.map(room => room.propertyName))];
    return <>{names.map(name => <fieldset key={name}><legend className="b4-h2">{name}</legend>{cut.filter(room => room.propertyName === name).map(room => <label key={room.id} className="b4-ln-room" data-testid="lease-room-option">
      <input type="radio" name="b4-room" value={room.id} checked={room.id === v.roomId} onChange={() => v.chooseRoom(room.id)} /><span><b>{roomName(room)}</b>{room.note ? <span className="b4-m b4-line">{room.note}</span> : null}</span>
      {room.baseRentMinor > 0 ? <span className="num">{formatMajor(room.baseRentMinor / 100, room.currency, locale)}</span> : null}</label>)}</fieldset>)}
      {rooms.length > cut.length ? <button type="button" className="b4-lk" onClick={() => setAll({ ...all, [key]: true })}>{c.more.replace("{n}", String(rooms.length - cut.length))}</button> : null}</>;
  };
  const foundFree = found(free), foundLet = found(taken), letOpen = open || Boolean(wanted && foundLet.length) || (!free.length && taken.length > 0);
  return <div className="b4-ln-page" data-testid="lease-room">
    <header><h1 className="b4-h1" tabIndex={-1}>{!v.rooms.length ? c.noRooms : free.length ? c.vacant.replace("{n}", String(free.length)) : c.noVacant}</h1>{v.rooms.length ? <p className="b4-m">{c.side}</p> : null}</header>
    {v.rooms.length > 5 ? <label className="b4-f">{c.search}<input className="b4-inp" type="search" value={query} autoComplete="off" onChange={event => setQuery(event.target.value)} /></label> : null}
    {wanted && !foundFree.length && !foundLet.length ? <p role="status">{c.noMatch}</p> : null}
    {foundFree.length ? group(foundFree, "free", 20) : null}
    {foundLet.length ? <div className="b4-ln-let"><button type="button" className="b4-ln-open" aria-expanded={letOpen} onClick={() => setOpen(!letOpen)}><span><b>{c.let}</b> <span className="b4-m">{c.count.replace("{n}", String(foundLet.length))}</span></span>
      <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={letOpen ? "M6 9l6 6 6-6" : "M9 6l6 6-6 6"} /></svg></button>
      {letOpen ? <><p className="b4-m" role="status" data-testid="lease-room-let">{v.letNote ?? c.letSay}</p>{group(foundLet, "let", 5)}</> : null}</div> : null}
  </div>;
}

function TenantPage({ view: v, locale }: Part) {
  const t = useT(), c = brandV4LeaseNewCopy(locale), n = v.tenant, showLine = n.line, room = v.room;
  const [everyone, setEveryone] = useState(false), people = everyone ? n.matches : n.matches.slice(0, 8);
  const reference = room && room.baseRentMinor > 0 ? c.reference.replace("{amount}", formatMajor(room.baseRentMinor / 100, room.currency, locale)) : null;
  const missing = (field: string) => t("i_step_incomplete", { field: t(field) });
  return <div className="b4-ln-page">
    <header><h1 className="b4-h1" tabIndex={-1}>{room ? c.who.replace("{room}", () => roomName(room)) : t("s_74f19b0")}</h1>
      {room ? <p className="b4-m" data-testid={v.first ? "lease-room-fixed" : undefined}>{[`${room.propertyName} ${roomName(room)}`, reference].filter(Boolean).join(c.comma)}</p> : null}</header>
    <fieldset className="b4-ln-mode"><legend className="sr-only">{t("s_74f19b0")}</legend>
      <label className="b4-ra"><input type="radio" name="b4-tenant-mode" data-testid="tenant-mode-new" checked={n.mode === "new"} onChange={n.chooseNew} />{t("i_new_tenant")}</label>
      <label className="b4-ra"><input type="radio" name="b4-tenant-mode" data-testid="tenant-mode-existing" checked={n.mode === "existing"} onChange={n.chooseExisting} />{t("i_existing_tenant")}</label></fieldset>
    {n.mode === "existing" ? <div className="b4-ln-pick">
      <label className="b4-f">{t("i_tenant_pick")}<input className="b4-inp" type="search" data-testid="tenant-search" placeholder={t("i_tenant_search")} value={n.query} autoComplete="off" aria-invalid={n.pickBad || undefined} aria-describedby={n.pickBad ? "b4-pick-bad" : undefined} onChange={event => n.search(event.target.value)} /></label>
      {n.pickBad ? <Bad id="b4-pick-bad" testid="tenant-pick-error">{missing("i_existing_tenant")}</Bad> : null}
      {n.matches.length ? <fieldset><legend className="sr-only">{t("i_tenant_pick")}</legend>{people.map(item => <label key={item.id} className="b4-ln-room" data-testid="tenant-option"><input type="radio" name="b4-tenant" checked={item.id === n.pickedId} onChange={() => n.pick(item)} />
        <span><b>{item.name}</b>{item.phone ? <span className="b4-m b4-line num">{item.phone}</span> : null}{item.email ? <span className="b4-m b4-line">{item.email}</span> : null}</span></label>)}
        {n.matches.length > people.length ? <button type="button" className="b4-lk" onClick={() => setEveryone(true)}>{c.morePeople.replace("{n}", String(n.matches.length - people.length))}</button> : null}</fieldset> : <p role="status" data-testid="tenant-none">{t("i_tenant_none")}</p>}
    </div> : <div className="b4-form">
      <div><label className="b4-f">{t("s_0c5acea")}<input className="b4-inp" data-testid="tenant-name" value={n.name} autoComplete="off" aria-invalid={n.nameBad || undefined} aria-describedby={n.nameBad ? "b4-name-bad" : undefined} onChange={event => n.setName(event.target.value)} /></label>
        {n.nameBad ? <Bad id="b4-name-bad" testid="tenant-name-error">{missing("s_0c5acea")}</Bad> : null}</div>
      <div role="group" aria-labelledby="b4-phone-label"><span className="b4-f" id="b4-phone-label">{t("s_522cf12")}</span><PhoneField testId="tenant-phone" callingCode={n.code} onCallingCode={n.setCode} value={n.phone} onChange={n.setPhone} invalid={Boolean(n.phoneBad)} label={t("s_522cf12")} />
        {n.phoneBad ? <Bad id="b4-phone-bad" testid="tenant-phone-error">{n.phoneBad === "format" ? t("i_phone") : missing("s_522cf12")}</Bad> : null}</div>
      {showLine ? <label className="b4-f" data-demo-line="true">{t("lease_line_id")}<input className="b4-inp" data-testid="tenant-line" value={showLine.value} onChange={event => showLine.set(event.target.value)} /></label> : null}
      <label className="b4-f">{c.optional}<input className="b4-inp" type="text" inputMode="email" data-testid="tenant-email" placeholder={t("i_ph_email")} value={n.email} autoComplete="off" onChange={event => n.setEmail(event.target.value)} /></label>
      {n.duplicate ? <div className="b4-note" role="alert" data-testid="tenant-email-exists"><p>{t("i_tenant_exists")}</p><button className="b4-btn" type="button" data-testid="tenant-use-existing" onClick={() => n.adopt(n.duplicate!)}>{t("i_tenant_use_existing")}</button></div> : null}
    </div>}
  </div>;
}

function Bill({ view: v, locale, big }: Part & { big?: boolean }) {
  const t = useT(), c = brandV4LeaseNewCopy(locale), bill = v.bill;
  if (!bill) return null;
  const money = (minor: number) => formatMajor(minor / 100, bill.currency, locale), title = <h2 className="b4-h2" id="b4-first-bill">{c.bill}</h2>;
  return <section aria-labelledby="b4-first-bill" data-testid="lease-first-bill">
    {big ? <header><h1 className="b4-ln-sum" tabIndex={-1}><span className="b4-h2" id="b4-first-bill">{c.bill}</span> <span className="num">{money(bill.rentMinor + bill.depositMinor)}</span></h1></header> : title}
    <dl className="b4-ln-bill"><div><dt>{bill.period ? firstPeriodCopy(locale).summary : c.rent}{bill.period ? <><span className="b4-m b4-line num">{c.range.replace("{a}", bill.period.start).replace("{b}", bill.period.end)}</span>
      {bill.period.prorated ? <span className="b4-m b4-line num">{c.days.replace("{rent}", () => formatMajor(Number(v.terms.rent), bill.currency, locale)).replace("{n}", String(bill.period.days))}</span> : null}</> : null}</dt><dd className="num" data-testid="lease-confirm-first-rent">{money(bill.rentMinor)}</dd></div>
      <div><dt>{t("i_deposit_label")}<span className="b4-m b4-line">{c.months.replace("{n}", v.terms.deposit.trim())}</span></dt><dd className="num">{money(bill.depositMinor)}</dd></div>
      {big ? null : <div><dt><b>{c.total}</b></dt><dd className="num"><b>{money(bill.rentMinor + bill.depositMinor)}</b></dd></div>}</dl>
    <p className="b4-m">{big ? c.billSay : c.others}</p>
  </section>;
}
const Fold = ({ title, sub, children, testid }: { title: string; sub: string; children: ReactNode; testid: string }) => <details className="b4-ln-fold" data-testid={testid}><summary><span><b>{title}</b><span className="b4-m b4-line">{sub}</span></span>
  <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M9 6l6 6-6 6" /></svg></summary><div>{children}</div></details>;
const languages = [["zh-TW", "i_template_zh", "template-lang-zh"], ["en", "i_template_en", "template-lang-en"], ["both", "s_ba81c1a", "template-bilingual"]] as const;

function TermsPage({ view: v, locale }: Part) {
  const t = useT(), c = brandV4LeaseNewCopy(locale), x = v.terms, currency = v.room?.currency ?? "TWD", home = v.room ? `${v.room.propertyName} ${roomName(v.room)}` : "";
  const missing = (field: string) => t("i_step_incomplete", { field: t(field) }), deposit = confirmDeposit(x.deposit, x.rent, currency, locale).match(/[（(](.+)[）)]$/)?.[1], cap = v.policy.cap ?? 0;
  return <div className="b4-ln-page">
    <header><h1 className="b4-h1" tabIndex={-1}>{c.terms}</h1><p className="b4-m">{[home, v.tenant.name].filter(Boolean).join(c.comma)}</p></header>
    <section className="b4-form" aria-labelledby="b4-term-rent"><h2 className="b4-h2" id="b4-term-rent">{c.termRent}</h2>
      <div><div className="b4-ln-two">
        <div><label className="b4-f">{t("s_28aabc4")}<input className="b4-inp" type="date" data-testid="start-date" value={x.start} aria-invalid={x.startBad || Boolean(x.overlap) || undefined} aria-describedby={x.startBad ? "b4-start-bad" : x.overlap ? "b4-overlap" : undefined} onChange={event => x.setStart(event.target.value)} /></label>
          {x.startBad ? <Bad id="b4-start-bad" testid="start-date-error">{t("i_lease_start_required")}</Bad> : null}</div>
        <div><label className="b4-f">{t("s_02229b6")}<input className="b4-inp" data-testid="term-months" inputMode="numeric" value={x.months} aria-invalid={x.monthsBad || undefined} aria-describedby={x.monthsBad ? "b4-months-bad" : undefined} onChange={event => x.setMonths(event.target.value)} /></label>
          {x.monthsBad ? <Bad id="b4-months-bad" testid="term-months-error">{t("i_lease_months_required")}</Bad> : null}</div></div>
        {x.overlap ? <Bad id="b4-overlap" testid="room-lease-overlap">{c.overlap.replace("{a}", x.overlap.start).replace("{b}", x.overlap.end)}</Bad> : x.end ? <p className="b4-m num">{c.until.replace("{d}", x.end)}</p> : null}</div>
      <div><label className="b4-f">{t("i_base_rent")}<input className="b4-inp" data-testid="rent" inputMode="decimal" value={x.rent} aria-invalid={x.rentBad || undefined} aria-describedby={x.rentBad ? "b4-rent-bad" : undefined} onChange={event => x.setRent(event.target.value)} /></label>
        {x.rentBad ? <Bad id="b4-rent-bad" testid="rent-error">{missing("i_base_rent")}</Bad> : null}
        {v.room && v.room.baseRentMinor > 0 ? <p className="b4-help">{t("i_base_hint", { amount: formatMajor(v.room.baseRentMinor / 100, currency, locale) })}</p> : null}</div>
      {x.prorate ? <label className="b4-ra"><input type="checkbox" checked={x.prorate.on} onChange={event => x.prorate!.set(event.target.checked)} />{firstPeriodCopy(locale).choice}</label> : null}</section>
    <section className="b4-form" aria-labelledby="b4-deposit-due"><h2 className="b4-h2" id="b4-deposit-due">{c.depositDue}</h2>
      <div><div className="b4-ln-two">
        <div><label className="b4-f">{c.deposit}<input className="b4-inp" data-testid="deposit-months" inputMode="decimal" value={x.deposit} aria-invalid={Boolean(x.depositBad) || undefined} aria-describedby={x.depositBad ? "b4-deposit-bad" : undefined} onChange={event => x.setDeposit(event.target.value)} /></label>
          {deposit && x.rent.trim() ? <p className="b4-help num">{deposit}</p> : null}</div>
        <div><label className="b4-f">{t("s_aa47e23")}<input className="b4-inp" data-testid="due-day" inputMode="numeric" value={x.dueDay} aria-invalid={x.dueBad || undefined} aria-describedby={x.dueBad ? "b4-due-bad" : undefined} onChange={event => x.setDueDay(event.target.value)} /></label>
          {x.dueDay.trim() && !x.dueBad ? <p className="b4-help">{t("i_due_day", { day: x.dueDay })}</p> : null}</div></div>
        {x.depositBad ? <Bad id="b4-deposit-bad" testid="deposit-error">{x.depositBad === "step" ? t("i_deposit_half_step") : missing("i_deposit_label")}</Bad> : null}{x.dueBad ? <Bad id="b4-due-bad" testid="due-error">{missing("s_aa47e23")}</Bad> : null}</div>
      {v.policy.checking ? <p className="b4-m" role="status">{t("deposit_policy_checking")}</p> : v.policy.failed ? <p className="b4-err" role="alert">{leasesCopy(locale).failed}</p> : null}
      {v.policy.missing ? <p className="b4-m">{t("deposit_policy_missing")}</p> : null}
      {v.policy.state === "warn" || v.policy.state === "block" ? <p className={v.policy.state === "block" ? "b4-note danger" : "b4-note warn"} role="status">{t(v.policy.state === "warn" ? "deposit_policy_warn" : "deposit_policy_block", { cap })}</p> : null}
      {v.policy.state === "reason" ? <div className="b4-note warn" data-testid="deposit-alert"><p role="status">{t("lease_deposit_over", { months: x.deposit, cap })}</p><label className="b4-f">{t("deposit_policy_reason")}
        <textarea className="b4-inp" data-testid="deposit-reason" placeholder={t("lease_ph_deposit_reason")} value={x.reason} onChange={event => x.setReason(event.target.value)} /></label></div> : null}
      <p className="b4-m">{t("s_c6a6031")}</p></section>
    <div className="b4-ln-folds">
      <Fold title={t("s_0343f73")} sub={c.noNeed} testid="utility-monthly-note"><p>{t("i_utility_monthly")}</p><p className="b4-m">{v.priceNote}</p></Fold>
      <Fold title={t("s_a611841")} sub={t(languages.find(([key]) => key === v.template.choice)![1])} testid="lease-template"><fieldset><legend className="b4-f">{t("i_template_lang")}</legend>{languages.map(([key, label, testid]) => <label key={key} className="b4-ra">
        <input type="radio" name="b4-template" data-testid={testid} checked={v.template.choice === key} onChange={() => v.template.set(key)} />{t(label)}</label>)}</fieldset><p className="b4-m">{t("i_template_note")}</p></Fold></div>
    <Bill view={v} locale={locale} />
  </div>;
}

function ReviewPage({ view: v, locale }: Part) {
  const t = useT(), c = brandV4LeaseNewCopy(locale), x = v.terms, currency = v.room?.currency ?? "TWD";
  return <div className="b4-ln-page">
    {v.bill ? <Bill view={v} locale={locale} big /> : <header><h1 className="b4-h1" tabIndex={-1}>{c.check}</h1></header>}
    <section aria-labelledby="b4-conditions"><h2 className="b4-h2" id="b4-conditions">{c.conditions}</h2><dl className="b4-facts">
      <div><dt>{t("i_space")}</dt><dd data-testid="lease-confirm-space">{v.room ? `${v.room.propertyName} ${roomName(v.room)}` : ""}</dd></div>
      <div><dt>{t("s_74f19b0")}</dt><dd data-testid="lease-confirm-tenant">{v.tenant.name}</dd></div>
      <div><dt>{t("i_term")}</dt><dd className="num">{c.range.replace("{a}", x.from).replace("{b}", x.end)}<span className="b4-line">{x.months} {t("s_ce4a62c")}</span></dd></div>
      <div><dt>{t("i_rent_label")}</dt><dd className="num" data-testid="lease-confirm-rent">{formatMajor(Number(x.rent), currency, locale)}{!v.bill && x.prorate?.on && !x.start.endsWith("-01") ? <span className="b4-line">{firstPeriodCopy(locale).choice}</span> : null}</dd></div>
      <div><dt>{t("i_deposit_label")}</dt><dd className="num" data-testid="lease-confirm-deposit">{confirmDeposit(x.deposit, x.rent, currency, locale)}</dd></div>
      <div><dt>{t("s_aa47e23")}</dt><dd>{t("i_due_day", { day: x.dueDay })}</dd></div>
      <div><dt>{t("i_template_lang")}</dt><dd>{t(languages.find(([key]) => key === v.template.choice)![1])}</dd></div></dl>
      {v.leavingNote ? <p className="b4-m" data-testid="lease-leaving">{v.leavingNote}</p> : null}</section>
    <section className="b4-ln-sign" aria-labelledby="b4-sign"><h2 className="b4-h2" id="b4-sign">{c.sign}</h2>
      {v.signing.fields}<p>{!v.signing.on ? mgt172Copy(locale).noSigningReview : v.signing.hasFile ? v.signing.lead : c.noFile}</p></section>
  </div>;
}
