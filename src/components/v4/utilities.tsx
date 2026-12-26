import React, { type ComponentProps, type ReactNode } from "react";
import Link from "@/components/link";
import { makeT, type Locale } from "@/i18n";
import { againCopy } from "@/i18n/lanes/brand-v3-electricity-again";
import { j32Copy } from "@/i18n/lanes/brand-v3-j32";
import { fill, readingCopy, readingMonth } from "@/i18n/lanes/brand-v3-reading";
import { roomRateCopy } from "@/i18n/lanes/brand-v3-room-rate";
import { taipowerCopy } from "@/i18n/lanes/brand-v3-taipower";
import { brandV4UtilitiesCopy } from "@/i18n/lanes/brand-v4-utilities";
import { periodKey, periodName } from "@/lib/bill-period";
import { displaySampleName } from "@/sample-name";
import type { TaipowerEffect } from "@/server/taipower-bill";
import type { ElectricityReview } from "@/server/utility-correction";
import type { UtilityRunDetail } from "@/server/utility-posting";
import { PendingSubmit, UtilityConfirmForm } from "../utility-confirm";
import { UtilityUnitSelect } from "../utility-unit-select";
import { TaipowerPanel } from "../v3/m/utilities/taipower-panel";
import { ElectricityFieldsV4 } from "./electricity-fields";
import { SheetV4 } from "./sheet";
import { ShownV4 } from "./shown";

type Send = (form: FormData) => Promise<void>;
type Period = { start: string; end: string };
type Run = { id: string; status: string; period_start: string; period_end: string; unit_id: string; unit_label: string; property_name: string };
type Panel = ComponentProps<typeof TaipowerPanel>;
export type UtilitiesV4Props = {
  locale: Locale; money: (minor: number, currency: string) => string;
  units: { id: string; label: string }[]; /** The unit that the address names. Without one the page asks which. */ chosen: { id: string; property: string; unit: string } | null;
  month: string; period: Period; /** More units than one page lists. */ pages: { back: string | null; next: string | null };
  runs: { rows: Run[]; href: (run: Run) => string; back: string | null; next: string | null }; /** No unit has a way to split electricity. */ empty: ReactNode;
  /** What was refused, in 3.0's words. */ notices: ReactNode; saved: string | null; /** Another one with every answer of the server. */ answer: string; canPost: boolean; /** This registration can't be corrected here. */ archived: string | null; /** It is on a bill: only the next month puts it right. */ billed: boolean;
  form: { key: string; action: Send; hidden: Record<string, string>; /** Where the split and the price are set. */ settings: string; fields: Omit<ComponentProps<typeof ElectricityFieldsV4>, "locale" | "title" | "payer" | "price" | "filled" | "children">;
    payer: ReactNode; method: string; rate: string; noRate: boolean } | null;
  result: { detail: UtilityRunDetail; review: ElectricityReview | null; status: string; effect: TaipowerEffect | null; correct: Panel["correct"]; typed: Panel["typed"]; record: Send; discard: Send;
    /** Readings to look at before 確認登記電費. */ checks: ReactNode; sent: string | undefined; month: string } | null;
  /** The form of a 試算 is open on the phone. */ editing: boolean; /** 作廢這次分攤 is open. */ voiding: boolean; /** This page, and with another part open. */ here: (open?: "edit" | "void") => string;
};

const Arrow = ({ d }: { d: string }) => <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={d} /></svg>;
/** 「3　分攤結果」 without its number: these headings don't stand in one row. */
export const unnumbered = (title: string) => title.replace(/^\d\s+/, "");
const tone = (status: string) => status === "posted" ? "ok" : status === "void" ? "mute" : "warn";
const LIST = "/m/rent/utilities";
const place = (property: string, unit: string, locale: Locale) => [property, unit].map(displaySampleName).join(locale === "zh-TW" ? "，" : ", ");

/** 電費登記 (hub wave6 `po-*`): which home and month, the figures, then who pays how much. Every figure, rule and sentence is 3.0's. */
export function UtilitiesV4(props: UtilitiesV4Props) {
  const { locale, units, chosen, month, period, pages, empty, notices, saved, answer, canPost, archived, billed, form, result, editing, voiding, here } = props;
  const t = makeT(locale), c = brandV4UtilitiesCopy(locale), named = readingMonth(periodKey(period), locale);
  const status = result?.detail.run.status, waiting = !!result && (!!result.review || status === "draft"), months = [pages.back, pages.next];
  const pick = <form method="get" action={LIST} className={`b4-power-pick${chosen ? " b4-power-wide" : ""}`} data-testid="utility-month-form">
    <div className="b4-f"><label htmlFor="utility-unit">{t("i_property_name")}</label><UtilityUnitSelect units={units.map(unit => ({ ...unit, label: displaySampleName(unit.label) }))} selectedId={chosen?.id ?? units[0]?.id ?? ""} /></div>
    <div className="b4-f"><label htmlFor="utility-month">{t("i_utility_month")}</label><input id="utility-month" className="inp" type="month" name="month" data-testid="utility-month" key={month} defaultValue={month} /></div>
    <button className={`b4-btn${chosen ? "" : " pri"}`} type="submit">{t("i_utility_month_apply")}</button></form>;
  const edit = form ? <section className={waiting && !editing && !billed ? "b4-power-wide" : undefined} id="utility-edit" data-testid="utility-edit">
    {status === "posted" || status === "pending_repost" ? result?.review ? null : <h2 className="b4-h2">{c.again}</h2> : null}
    <FormV4 {...{ locale, form }} first={!waiting} /></section> : null;
  // What was typed stays in the folded form.
  const fields = edit && billed ? <details className="b4-power-fold" data-testid="utility-fold"><summary className="b4-lk">{c.change}</summary>{edit}</details> : edit;
  const shares = result ? <ResultV4 {...props} result={result} waiting={waiting} saved={saved} /> : null;
  return <div className="b4"><div className="b4-region"><section className="b4-power" data-testid="utilities-v4">
    <Link className="b4-back" href={chosen ? LIST : "/m/rent"}><Arrow d="M15 6l-6 6 6 6" />{chosen ? t("i_utility_title") : t("i_rentroll_title")}</Link>
    <h1 className="b4-h1">{t("i_utility_title")}</h1>
    {chosen ? <dl className="b4-facts b4-phone"><div><dt>{t("i_property_name")}</dt><dd>{place(chosen.property, chosen.unit, locale)}</dd></div><div><dt>{t("i_utility_month")}</dt><dd data-testid="utility-period">{named}</dd></div></dl> : null}
    {units.length ? pick : null}
    {months.some(Boolean) && !chosen ? <div className="b4-row">{pages.back ? <Link className="b4-lk" href={pages.back}>{t("i_utility_prev")}</Link> : null}{pages.next ? <Link className="b4-lk" href={pages.next}>{t("i_utility_next")}</Link> : null}</div> : null}
    {notices || saved ? <ShownV4 key={answer} className="b4-power-part">{notices}
      {saved ? <p className="b4-note b4-power-saved" role="status" data-testid="utility-saved">{saved}</p> : null}</ShownV4> : null}
    {units.length ? null : empty}
    {!chosen ? <RunsV4 {...props} /> : <>
      {archived ? <p className="b4-note" role="status">{archived}</p> : null}
      {!result && !canPost ? <p data-testid="utility-none">{fill(c.none, { month: named })}</p> : null}
      {/* A 試算 follows its fields; what is registered stands before the question about changing it. */}
      <div className={fields && shares ? "b4-power-cols" : "b4-power-one"}>{waiting && !billed ? <>{fields}{shares}</> : <>{shares}{fields}</>}</div></>}
    {voiding && result && !result.review ? <SheetV4 title={t("i_utility_void")} close={taipowerCopy(locale).cancel} back={here()}>
      <form className="b4-form" action={result.discard}><input type="hidden" name="runId" value={result.detail.run.id} />
        <label className="b4-f">{t("i_utility_void_reason")}<input className="b4-inp" name="reason" required data-testid="utility-void-reason" /></label>
        <div className="b4-acts"><PendingSubmit label={t("i_utility_void")} pendingLabel={t("i_utility_working")} testId="utility-void" className="b4-btn del wide" />
          <Link className="b4-lk" href={here()} scroll={false}>{taipowerCopy(locale).cancel}</Link></div></form></SheetV4> : null}
  </section></div></div>;
}

function FormV4({ locale, form, first }: { locale: Locale; form: NonNullable<UtilitiesV4Props["form"]>; /** Nothing on the page is more important than 試算. */ first: boolean }) {
  const t = makeT(locale), c = brandV4UtilitiesCopy(locale), even = form.fields.kind === "even";
  // Each room that is read has its price in its own row. 平均分攤 has none, but the form is refused without one: then the field is there.
  const asksRate = form.noRate || !(Number(form.rate) > 0);
  const price = <section key="price" className="b4-power-part">{even ? null : <h2 className="b4-h2">{c.price}</h2>}
    <dl className="b4-facts" data-testid="utility-method"><div><dt>{t("i_split")}</dt><dd>{form.method}</dd></div></dl>
    {!even ? null : asksRate ? <label className="b4-f" htmlFor="utility-rate">{c.rate}<input id="utility-rate" className="b4-inp" name="rate" data-testid="utility-rate" inputMode="decimal" autoComplete="off" defaultValue={form.rate} autoFocus={form.noRate} aria-invalid={form.noRate || undefined}
      aria-describedby={form.noRate ? "utility-incomplete" : undefined} /></label> : <input type="hidden" name="rate" value={form.rate} />}
    {form.noRate ? <p id="utility-incomplete" className="b4-err" role="alert" data-testid="utility-incomplete">{t("i_field_incomplete", { field: t("i_rate") })}</p> : null}
    <Link className="b4-lk" href={form.settings}>{t("i_utility_settings")}</Link></section>;
  return <form key={form.key} className="b4-power-form" action={form.action} data-testid="utility-form">
    {Object.entries(form.hidden).map(([name, value]) => <input key={name} type="hidden" name={name} value={value} />)}
    <ElectricityFieldsV4 {...form.fields} locale={locale} title={unnumbered(t("i_utility_section_bill"))} payer={form.payer} price={price} filled={readingCopy(locale).filled}>
      <div key="try" className="b4-power-try"><PendingSubmit label={t("i_utility_preview")} pendingLabel={t("i_utility_working")} testId="utility-preview" className={`b4-btn${first ? " pri" : ""}`} />
        {even ? null : <p className="b4-help">{c.notCharged}</p>}</div>
    </ElectricityFieldsV4></form>;
}

function ResultV4({ locale, money, canPost, billed, form, result, waiting, notices, saved, answer, editing, here }: UtilitiesV4Props & { result: NonNullable<UtilitiesV4Props["result"]>; waiting: boolean }) {
  const t = makeT(locale), c = brandV4UtilitiesCopy(locale), ec = againCopy(locale), comma = locale === "zh-TW" ? "，" : ", ";
  const { detail, review, effect } = result, { run, adjustments: extra } = detail, amount = (minor: number) => money(minor, run.currency), period = { start: run.period_start, end: run.period_end };
  const day = (iso: string) => `${Number(iso.slice(5, 7))}/${Number(iso.slice(8, 10))}`;
  /** 「11/1 至 11/15，共 15 天」: 3.0's sentence without the name before it. */
  const days = (part: { from: string; to: string; days: number }) => t("i_utility_part", { tenant: "", from: day(part.from), to: day(part.to), n: String(part.days) }).replace(/^[\s,]+/, "");
  const usage = (line: UtilityRunDetail["lines"][number]) => line.method === "even" ? t("s_ecf0e25") : line.description.replace(/^電費 /, "");
  // One home let as a whole has no room to name.
  const who = (name: string, line: UtilityRunDetail["lines"][number]) => line.room_id ? `${name}${comma}${displaySampleName(line.space_label)}` : name;
  const row = (key: string, testId: string, name: string, says: ReactNode[], minor: number | null) => <li key={key} data-testid={testId}><div><b>{name}</b>{says.filter(Boolean).map((text, index) => <span key={index} className="b4-m b4-line">{text}</span>)}</div>{minor === null ? null : <span className="num">{amount(minor)}</span>}</li>;
  const tenants = detail.lines.filter(line => line.bearer === "tenant"), others = detail.lines.filter(line => line.bearer !== "tenant");
  const share = (line: UtilityRunDetail["lines"][number]) => row(line.id, "utility-share", who(displaySampleName(line.tenant || t("i_vacant")), line), [
    line.part ? days(line.part) : null, usage(line), line.noMoveOut && line.part ? <span data-testid="utility-no-move-out">{t("i_utility_no_move_out", { day: day(line.part.to) })}</span> : null,
    line.deductedFromDeposit ? line.deductedMinor ? j32Copy(locale).deductedPart.replace("{amount}", amount(Number(line.deductedMinor))) : j32Copy(locale).reasons.deducted_from_deposit : null], Number(line.amount));
  const parts: { minor: number; at: ReactNode }[] = [
    ...others.flatMap(line => line.empty ? line.empty.map(gap => ({ minor: gap.amountMinor, at: row(`${line.id}-${gap.from}`, "utility-share-empty", who(t("i_vacant"), line), [days(gap)], gap.amountMinor) }))
      : [{ minor: Number(line.amount), at: row(line.id, "utility-share", who(t("i_vacant"), line), [line.part ? days(line.part) : null, usage(line)], Number(line.amount)) }]),
    ...([["utility-public", c.publicUse, t("i_utility_public_help", { kwh: String(extra.publicKwhMilli / 1000) }), extra.publicAmountMinor], ["utility-remainder", c.remainder, null, extra.remainderMinor]] as const)
      .filter(([, , , minor]) => minor !== 0).map(([id, name, help, minor]) => ({ minor, at: row(id, id, name, [help], minor) })),
    // MGT-241-AC5: no single price for it. With a bill its cost is in 帳單差額, without one nobody knows it yet.
    ...(extra.publicUnpriced ? [{ minor: 0, at: row("utility-public", "utility-public", c.publicUse, [t("i_utility_public_help", { kwh: String(extra.publicKwhMilli / 1000) })], null) }] : []),
  ];
  const tenantsMinor = tenants.reduce((sum, line) => sum + Number(line.amount), 0), known = parts.reduce((sum, line) => sum + line.minor, 0);
  // With a bill the owner's part is what the tenants don't pay of it, as in the report. 帳單差額 is the rest of it: the server only
  // works it out from 總表度數, and it changes with the bill's cost on 支出.
  const bill = effect?.billMinor ?? null, whole = bill !== null, gap = whole ? bill - tenantsMinor - known : extra.billGapMinor, ownerMinor = known + gap;
  // Without 總表度數, a home let by the room; not when the bill was exactly the rooms and only its cost changed later.
  const unmetered = whole && extra.billGapMinor === 0 && extra.publicKwhMilli === 0 && Number(run.bill_amount_minor) !== tenantsMinor + known && detail.lines.some(line => line.room_id) && detail.lines.every(line => line.method !== "even");
  const unpriced = whole && !!extra.publicUnpriced, owner = gap === 0 && !unpriced ? parts : [...parts, { minor: gap, at: row("utility-gap", "utility-gap", c.gap, [unpriced ? roomRateCopy(locale).gap : unmetered ? c.gapHelp : null], gap) }];
  const top = <><h2 className="b4-h2">{unnumbered(t("i_utility_section_result"))}</h2><span className={`b4-st ${review ? "warn" : tone(run.status)}`} data-testid="utility-status">{result.status}</span></>;
  const open = canPost && run.status !== "void" && run.status !== "posted";
  return <section className="b4-power-result" data-testid="utility-review" key={`${run.id}-${run.status}-${saved ?? ""}-${review?.id ?? ""}`}>
    {review && form?.fields.registered ? <div className="b4-phone b4-power-part" hidden={editing}><p>{form.fields.registered}</p>
      <dl className="b4-facts"><div><dt>{ec.question}</dt><dd>{ec[review.again]}</dd></div></dl></div> : null}
    {waiting && !notices && !saved && !editing ? <ShownV4 key={answer} className="b4-power-top">{top}</ShownV4> : <div className="b4-power-top">{top}</div>}
    {/* On a computer nothing above names the days of a bill that isn't one calendar month. */}
    {periodKey(period).includes("/") && !whole ? <p className="b4-m b4-power-wide" data-testid="utility-days">{periodName(period, locale)}</p> : null}
    {review || saved ? null : run.status === "posted" ? <p className="b4-m" data-testid="utility-posted-lock">{t("i_utility_posted_locked")}</p> : run.status === "pending_repost" ? <p className="b4-m" data-testid="utility-repost">{t("i_utility_repost")}</p> : null}
    {extra.publicKwhMilli < 0 ? <p className="b4-note warn" data-testid="utility-public-warn">{t("i_utility_public_warn")}</p> : null}
    {extra.billGapWarn ? <p className="b4-note warn" data-testid="utility-gap-warn">{t("i_utility_gap_warn")}</p> : null}
    <div data-testid="utility-tenants"><div className="b4-power-sumline"><h3>{c.tenants}</h3><b className="num" data-testid="utility-tenants-total">{amount(tenantsMinor)}</b></div>
      {tenants.length ? <ul className="b4-list">{tenants.map(share)}</ul> : null}</div>
    {owner.length ? <div data-testid="utility-owner"><div className="b4-power-sumline"><h3>{c.owner}</h3>{/* The tenants pay more than the bill: the panel below says what the owner gains. */}{whole && ownerMinor >= 0 ? <b className="num" data-testid="utility-owner-total">{amount(ownerMinor)}</b> : null}</div><ul className="b4-list">{owner.map(line => line.at)}</ul></div> : null}
    {whole ? <dl className="b4-facts" data-testid="utility-bill-total"><div><dt>{taipowerCopy(locale).bill}{periodKey(period).includes("/") ? <span className="b4-line">{periodName(period, locale)}</span> : null}</dt><dd><b className="num">{amount(bill)}</b></dd></div></dl> : null}
    {review && review.voided !== null ? <p className="b4-note warn" data-testid="electricity-voided">{fill(ec.voided, { amount: amount(review.voided) })}</p> : null}
    {effect ? <TaipowerPanel locale={locale} effect={effect} money={money} canPost={canPost && !review} unitId={run.unit_id} runId={run.id} record={result.record} typed={result.typed} correct={result.correct} inRow /> : null}
    {open ? <div className="b4-power-part">
      {result.checks}
      {review ? <p className="b4-help">{ec.replaces}</p> : null}
      <UtilityConfirmForm runId={run.id} review={result.sent} month={result.month} unitId={run.unit_id} label={t("i_utility_confirm")} pendingLabel={t("i_utility_working")} />
      <div className="b4-row b4-power-lks">{form && waiting && !editing && !billed ? <Link className="b4-lk b4-phone" href={here("edit")} data-testid="utility-change">{c.change}</Link> : null}
        {review ? null : <Link className="b4-lk" href={here("void")} scroll={false} data-testid="utility-void-open">{t("i_utility_void")}</Link>}</div></div> : null}
  </section>;
}

function RunsV4({ locale, runs }: UtilitiesV4Props) {
  const t = makeT(locale), label = (status: string) => t(status === "posted" ? "i_utility_posted" : status === "pending_repost" ? "i_utility_pending" : status === "void" ? "i_utility_voided" : "i_utility_draft");
  if (!runs.rows.length && !runs.back) return null;
  return <section data-testid="utility-runs"><h2 className="b4-h2">{t("i_utility_runs")}</h2>
    {runs.rows.length ? <ul className="b4-list b4-power-runs">{runs.rows.map(run => <li key={run.id}><Link href={runs.href(run)}><span><b>{place(run.property_name, run.unit_label, locale)}</b>
      <span className="b4-m b4-line">{readingMonth(periodKey({ start: run.period_start, end: run.period_end }), locale)}</span><span className={`b4-st ${tone(run.status)}`}>{label(run.status)}</span></span><Arrow d="M9 6l6 6-6 6" /></Link></li>)}</ul> : null}
    {runs.back || runs.next ? <div className="b4-row">{runs.back ? <Link className="b4-lk" href={runs.back}>{t("i_utility_prev")}</Link> : null}{runs.next ? <Link className="b4-lk" href={runs.next}>{t("i_utility_next")}</Link> : null}</div> : null}</section>;
}
