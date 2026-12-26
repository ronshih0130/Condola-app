"use client";

import React, { useEffect, useId, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { brandV4UtilitiesCopy } from "../../i18n/lanes/brand-v4-utilities";
import type { Locale } from "../../i18n";
import { displaySampleName } from "../../sample-name";
import { ElectricityFields, type FieldParts } from "../v3/m/utilities/electricity-fields";

type Fields = Omit<ComponentProps<typeof ElectricityFields>, "look" | "head" | "children" | "locale">;
type Extra = {
  locale: Locale; /** 台電帳單. */ title: string; /** 台電帳單由誰繳, or its question. */ payer: ReactNode; /** 分攤方式 and the way to it; for 平均分攤 the price as well when it has none. */ price: ReactNode;
  /** 「已帶入上次登記的本期度數…」 stands once above the rooms, not in every room. */ filled: string;
  /** Why a reading was refused, under the room it is about. */ refusal: { id: string; says: ReactNode } | null; /** 試算. */ children: ReactNode;
};
const Bad = ({ id, testId, children }: { id: string; testId: string; children: ReactNode }) => <p id={id} role="alert" className="b4-err" data-testid={testId}>{children}</p>;

function Drawn({ copy, labels, kind, spaces, registered, sums, typed, values, empty = null, asks, days = null, support, locale, title, payer, price, filled, refusal, children,
  again, choose, missing, miss, twoMeters, remind, single, kwh, value, type, rate, asked, dates }: Fields & Extra & FieldParts) {
  const c = brandV4UtilitiesCopy(locale), id = useId(), question = useRef<HTMLFieldSetElement>(null), alert = useRef<HTMLParagraphElement>(null), refused = useRef<HTMLDivElement>(null), comma = locale === "zh-TW" ? "，" : ", ";
  // MGT-220-AC1: a registered month asks first. The fields are there from the start, so what was typed or filled in is always sent, and a refusal shows them again.
  const [open] = useState(registered === null || Object.keys(typed).length > 0 || refusal !== null || empty !== null), shown = open || again !== null;
  useEffect(() => {
    // Answered before the page was ready.
    const answer = question.current?.querySelector<HTMLInputElement>("input[name=again]:checked")?.value;
    if ((answer === "correct" || answer === "second") && answer !== again) choose(answer);
    if (missing) question.current?.querySelector<HTMLInputElement>("input")?.focus();
    refused.current?.querySelector<HTMLInputElement>("input[name=currKwh]")?.focus();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only when the form is drawn
  }, []);
  // 平均分攤 only uses the bill. A total registered with it goes along, and the result can warn about it, so it is on the page too.
  const [withTotal] = useState(() => kind !== "even" || !!value("total") || !!values.total);
  const sum = again === "second" ? copy[kind === "whole" ? "sumWhole" : kind === "rooms" ? "sumRooms" : "sumEven"] : "";
  const bill = <label className="b4-f" htmlFor="utility-bill">{labels.bill}<input id="utility-bill" className="b4-inp" name="billTotal" data-testid="utility-bill" inputMode="decimal" autoComplete="off" value={value("bill")} onChange={event => type("bill")(event.target.value)} /></label>;
  /** A room's last registered figure. The whole unit's says nothing about sums, nor the last sum about one meter. */
  const lastOf = (space: Fields["spaces"][number]) => kind !== "whole" || space.last?.sums === twoMeters ? space.last : null;
  const same = (space: Fields["spaces"][number]) => { const last = lastOf(space), typed = value(`prev:${space.id}`); return last && typed.trim() !== "" && Number(typed) === last.kwh; };
  const reading = (which: "prev" | "curr", space: Fields["spaces"][number], hint?: string) => {
    const field = `${which}:${space.id}`, bad = asks && empty === field && !value(field).trim(), wrong = bad || which === "curr" && refusal?.id === space.id;
    return <div className="b4-power-reading"><label className="b4-f"><span>{labels[which]}</span><input className="b4-inp" name={`${which}Kwh`} data-testid={`kwh-${which}-${space.name}`} inputMode="decimal" autoComplete="off" aria-label={`${space.name} ${labels[which]}`}
      value={value(field)} onChange={event => type(field)(event.target.value)} aria-invalid={wrong || undefined} aria-describedby={[bad && `${id}-${field}`, hint].filter(Boolean).join(" ") || undefined} /></label>
      {bad ? <Bad id={`${id}-${field}`} testId="utility-empty">{asks[which]}</Bad> : null}</div>;
  };
  return <>
    {registered !== null ? <>
      <p data-testid="electricity-registered">{registered}</p>
      <fieldset ref={question} className="b4-power-ask" data-testid="electricity-again" aria-describedby={missing ? "electricity-again-missing" : undefined}>
        <legend>{copy.question}</legend>
        {(["correct", "second"] as const).map(answer => <label key={answer} className="b4-ck"><input type="radio" name="again" value={answer} required checked={again === answer}
          onInvalid={event => { event.preventDefault(); miss(); alert.current?.scrollIntoView({ block: "center" }); }} onChange={() => choose(answer)} /><b>{copy[answer]}</b></label>)}
        <p ref={alert} id="electricity-again-missing" role="alert" className="b4-err">{missing ? copy.missing : ""}</p>
        <p className="b4-help">{copy.replaces}</p>
      </fieldset></> : null}
    <input type="hidden" name="meters" value={twoMeters ? "2" : "1"} />
    {kind === "even" ? <div hidden={!shown}>{price}</div> : null}
    <h2 className="b4-h2" hidden={!shown}>{title}</h2>
    {/* Outside the hidden part, so that it is read out when the answer opens the fields. */}
    <p role="status" className="b4-power-sum" data-testid="electricity-second">{sum}</p>
    {/* No class here: one with its own display would show it again. */}
    <div hidden={!shown} data-testid="electricity-fields"><div className="b4-power-form">
      {payer}
      {days ? <div ref={dates} className="b4-power-part" data-testid="bill-days"><div className="b4-cols">
        {([["from", "periodStart", days.fromLabel], ["to", "periodEnd", days.toLabel]] as const).map(([end, name, label]) => <label key={end} className="b4-f" htmlFor={`bill-${end}`}>{label}
          <input id={`bill-${end}`} className="b4-inp" type="date" name={name} data-testid={`bill-${end}`} required defaultValue={days[end]} aria-invalid={days.wrong ? true : undefined} aria-describedby={days.wrong ? "bill-days-wrong bill-days-help" : "bill-days-help"} /></label>)}</div>
        {days.wrong ? <Bad id="bill-days-wrong" testId="bill-days-wrong">{days.wrong}</Bad> : null}
        <p id="bill-days-help" className="b4-help">{days.help}</p></div> : null}
      {remind ? <div className="b4-note" data-testid="electricity-sums"><p>{sums}</p><button type="button" className="b4-lk" data-testid="electricity-one-meter" onClick={single}>{copy.one}</button></div> : null}
      {!withTotal ? <div className="b4-power-part">{bill}<input type="hidden" name="totalKwh" value={value("total")} /><p className="b4-help">{c.even}</p></div>
        : <div className="b4-power-part"><div className="b4-cols">{bill}
          <label className="b4-f" htmlFor="utility-total-kwh">{c.total}<input id="utility-total-kwh" className="b4-inp" name="totalKwh" data-testid="utility-total-kwh" inputMode="decimal" autoComplete="off" aria-describedby={`${id}-total`} value={value("total")} onChange={event => type("total")(event.target.value)} /></label></div>
          <p id={`${id}-total`} className="b4-help">{kind === "even" ? c.even : c.totalHelp}</p></div>}
      {kind === "even" ? null : <section>
        <h2 className="b4-h2">{labels.rooms}</h2>
        <p className="b4-help" role="status" data-testid="reading-filled">{spaces.some(space => same(space) && lastOf(space)?.filled === filled) ? filled : ""}</p>
        <div className="b4-power-rooms"><div className="b4-power-head b4-m" aria-hidden="true"><span>{c.room}</span><span>{labels.prev}</span><span>{labels.curr}</span><span>{c.price}</span></div>
          {spaces.map(space => { const last = lastOf(space), hint = last ? `${id}-${space.id}` : undefined, own = same(space) ? last?.filled === filled ? null : last?.filled : last && value(`prev:${space.id}`).trim() ? last.differs : null;
            return <div key={space.id} className="b4-power-room" data-testid="electricity-room" ref={empty?.endsWith(`:${space.id}`) ? asked : refusal?.id === space.id ? refused : undefined}>
              <p className="b4-power-who"><b>{displaySampleName(space.name)}</b><span><i>{comma}</i>{displaySampleName(space.label)}</span></p>
              <input type="hidden" name="spaceId" value={space.id} /><input type="hidden" name="kwh" value={kwh(space)} />
              {reading("prev", space, hint)}{reading("curr", space)}{rate(space, "v4")}
              {last ? <div id={hint} className="b4-power-last b4-help"><p data-testid="reading-source">{last.source}</p><p role="status" data-testid="reading-hint">{own}</p></div> : null}
              {refusal?.id === space.id ? <div className="b4-power-why">{refusal.says}</div> : null}
            </div>; })}</div></section>}
      {kind === "even" ? null : price}
    </div></div>
    {children}
    {registered !== null && support ? <p className="b4-power-support">{support}</p> : null}
  </>;
}

/** The fields of 電費登記 in 4.0 (hub wave6 `po-read`, `po-again`, `po-second`): 3.0's component keeps every figure, answer and rule; only the markup is new. */
export function ElectricityFieldsV4({ locale, title, payer, price, filled, refusal, children, ...fields }: Fields & Extra) {
  return <ElectricityFields {...fields} locale={locale} head={null} look={parts => <Drawn {...fields} {...{ locale, title, payer, price, filled, refusal, children }} {...parts} />} />;
}
