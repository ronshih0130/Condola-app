"use client";

import React, { useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import type { AgainCopy } from "../../../../i18n/lanes/brand-v3-electricity-again";
import type { Locale } from "../../../../i18n";
import { PrevReading, type LastFigure } from "./prev-reading";
import { RoomRate, type RoomRateOf } from "./room-rate";

export type AgainAnswer = "correct" | "second";
/** whole: one meter for the unit, by readings. rooms: a reading per room. even: 平均分攤, no readings. */
export type SplitKind = "whole" | "rooms" | "even";
/** bill, total and per space prev:<id>, curr:<id> and rate:<id>. */
export type FieldValues = Record<string, string>;
export type Space = { id: string; name: string; label: string; /** Used when a registration has no readings. */ kwh: string; last: LastFigure | null; rate: RoomRateOf };
type Props = {
  locale: Locale;
  copy: AgainCopy; labels: { bill: string; total: string; rooms: string; evenHelp: string; prev: string; curr: string };
  kind: SplitKind; spaces: Space[];
  /** The registration of this month in one sentence, or null when there is none. */ registered: string | null;
  /** For a month that no correction here puts right. */ support?: ReactNode;
  /** MGT-198-AC4c: the bill's first and last day. A registration keeps its days, so a correction has no fields for them. `wrong`: why they were refused. */
  days?: { from: string; to: string; fromLabel: string; toLabel: string; help: string; wrong: string | null } | null;
  /** AC6: this month's registration, or the last one before it, was one of two meters. */ sums: string | null; one: boolean;
  again: AgainAnswer | null; refused: boolean;
  /** What the registration has, or the figures to continue from. */ values: FieldValues; /** What was typed before. */ typed: FieldValues;
  /** The reading that was left empty when the form was refused, and what the page asks for there. */ empty?: string | null; asks?: { prev: string; curr: string };
  children?: ReactNode; /** Between the question and the fields. */ head: ReactNode;
  /** 4.0 only: draws the same fields from what this component knows. Without it the markup below stands. */ look?: (parts: FieldParts) => ReactNode;
};
/** What the fields know and do, for another look. The refs belong to the parts that take the focus after a refusal. */
export type FieldParts = {
  again: AgainAnswer | null; choose: (answer: AgainAnswer) => void; missing: boolean; miss: () => void; twoMeters: boolean;
  /** 「…登記的是兩個電表的合計」 has to be said. */ remind: boolean; single: () => void; /** The value of the hidden `kwh`. */ kwh: (space: Space) => string;
  value: (field: string) => string; type: (field: string) => (value: string) => void; /** The price in a room's row. */ rate: (space: Space, look: "v3" | "v4") => ReactNode; asked: RefObject<HTMLDivElement | null>; dates: RefObject<HTMLDivElement | null>;
};

/** The fields of 電費登記 in 3.0. MGT-220: for a registered month, first whether this corrects it or adds the unit's other meter. */
export function ElectricityFields({ locale, copy, labels, kind, spaces, registered, sums, values, head, children, support, empty = null, asks, days = null, look, ...start }: Props) {
  const [again, setAgain] = useState(start.again), [one, setOne] = useState(start.one), [missing, setMissing] = useState(start.refused);
  const alert = useRef<HTMLParagraphElement>(null), asked = useRef<HTMLDivElement>(null), dates = useRef<HTMLDivElement>(null), wrongDays = !!days?.wrong;
  // The page starts at its top after a refusal; the field can be far below.
  useEffect(() => { if (empty) asked.current?.querySelector<HTMLInputElement>(`input[name="${empty.startsWith("prev:") ? "prevKwh" : "currKwh"}"]`)?.focus(); }, [empty]);
  useEffect(() => { if (wrongDays) dates.current?.querySelector<HTMLInputElement>("input")?.focus(); }, [wrongDays]);
  /** The registration's figures, or the last ones. The second meter's sums and a meter that is alone again start empty: those figures belong to something else. */
  const filled = (field: string, answer: AgainAnswer | null, alone: boolean) => {
    // The price belongs to the room, whichever meter is read.
    if (field.startsWith("rate:")) return values[field] ?? "";
    const reading = field !== "bill" && field !== "total", prev = field.startsWith("prev:");
    return (answer === "second" && (!reading || kind === "whole")) || (alone && kind === "whole" && prev) ? "" : values[field] ?? "";
  };
  // What a person typed stays with the answer it was typed under; typed before the question was answered, it stays under either.
  const [typed, setTyped] = useState<Record<string, FieldValues>>(() => ({ [start.again ?? ""]: Object.fromEntries(Object.entries(start.typed).filter(([field, value]) => value !== filled(field, start.again, start.one))) }));
  const value = (field: string) => typed[again ?? ""]?.[field] ?? typed[""]?.[field] ?? filled(field, again, one);
  const ask = (which: "prev" | "curr", id: string) => asks && empty === `${which}:${id}` && !value(empty).trim()
    ? <p role="alert" className="v3-taipower-missing" data-testid="utility-empty">{asks[which]}</p> : null;
  const type = (field: string) => (value: string) => setTyped(all => ({ ...all, [again ?? ""]: { ...all[again ?? ""], [field]: value } }));
  const remind = sums !== null && !one && again !== "second" && !(registered && !again);
  const single = () => {
    setOne(true);
    if (kind === "whole") setTyped(all => Object.fromEntries(Object.entries(all).map(([answer, fields]) => [answer, Object.fromEntries(Object.entries(fields).filter(([field]) => !field.startsWith("prev:")))])));
  };
  const reminder = remind ? <div className="v3-electricity-sums" data-testid="electricity-sums">
    <p>{sums}</p>
    <button type="button" className="btn txt" data-testid="electricity-one-meter" onClick={single}>{copy.one}</button>
  </div> : null;
  const twoMeters = again === "second" || (sums !== null && !one), kwh = (space: Space) => kind === "whole" && (again === "second" || one) ? "" : space.kwh;
  const choose = (answer: AgainAnswer) => { setMissing(false); setAgain(answer); };
  const unpriced = empty ? undefined : spaces.find(space => space.rate.missing)?.id;
  const rate = (space: Space, look: "v3" | "v4") => <RoomRate name={space.name} rate={space.rate} given={values[`rate:${space.id}`] ?? ""} value={value(`rate:${space.id}`)} onChange={type(`rate:${space.id}`)} locale={locale} look={look} focus={unpriced === space.id} />;
  if (look) return look({ again, choose, missing, miss: () => setMissing(true), twoMeters, remind, single, kwh, value, type, rate, asked, dates });
  return <>
    {registered !== null && <p data-testid="electricity-registered"><b>{registered}</b></p>}
    {registered !== null && <fieldset className="v3-taipower-choice" data-testid="electricity-again" aria-describedby={missing ? "electricity-again-missing" : undefined}>
      <legend>{copy.question}</legend>
      {(["correct", "second"] as const).map(answer => <label key={answer}>
        <input type="radio" name="again" value={answer} required checked={again === answer}
          onInvalid={event => { event.preventDefault(); setMissing(true); alert.current?.scrollIntoView({ block: "center" }); }} onChange={() => choose(answer)} />
        <span><b>{copy[answer]}</b></span>
      </label>)}
      <p className="muted">{copy.replaces}</p>
      <p ref={alert} id="electricity-again-missing" role="alert" className="v3-taipower-missing">{missing ? copy.missing : ""}</p>
      <p role="status" className="v3-electricity-guide" data-testid="electricity-second">{again === "second" ? copy[kind === "whole" ? "sumWhole" : kind === "rooms" ? "sumRooms" : "sumEven"] : ""}</p>
      {support && <p>{support}</p>}
    </fieldset>}
    <input type="hidden" name="meters" value={twoMeters ? "2" : "1"} />
    {head}
    {kind !== "whole" && reminder}
    {days && <div ref={dates} data-testid="bill-days">
      <div className="grid2">
        {([["from", "periodStart", days.fromLabel], ["to", "periodEnd", days.toLabel]] as const).map(([end, name, label]) => <div className="fg" key={end}>
          <label className="f" htmlFor={`bill-${end}`}>{label}</label>
          <input id={`bill-${end}`} className="inp" type="date" name={name} data-testid={`bill-${end}`} required defaultValue={days[end]} aria-invalid={days.wrong ? true : undefined} aria-describedby={days.wrong ? "bill-days-wrong bill-days-help" : "bill-days-help"} />
        </div>)}
      </div>
      {days.wrong && <p id="bill-days-wrong" role="alert" className="v3-taipower-missing" data-testid="bill-days-wrong">{days.wrong}</p>}
      <p id="bill-days-help" className="small">{days.help}</p>
    </div>}
    <div className="grid2">
      {([["bill", "billTotal", "utility-bill"], ["total", "totalKwh", "utility-total-kwh"]] as const).map(([field, name, testId]) => <div className="fg" key={field}>
        <label className="f" htmlFor={testId}>{labels[field]}</label>
        <input id={testId} className="inp" name={name} data-testid={testId} inputMode="decimal" value={value(field)} onChange={event => type(field)(event.target.value)} />
      </div>)}
    </div>
    {kind === "even" ? <p className="small">{labels.evenHelp}</p> : <>
      <h3>{labels.rooms}</h3>
      {reminder && kind === "whole" ? reminder : null}
      {spaces.map(space => <div className="fg" key={space.id} ref={empty?.endsWith(`:${space.id}`) ? asked : undefined}>
        <label className="f">{space.label}</label>
        <input type="hidden" name="spaceId" value={space.id} />
        <input type="hidden" name="kwh" value={kwh(space)} />
        <div className="v3-room-readings">
          {/* The whole unit's last registered figure says nothing about sums, nor the last sum about one meter. A room's is its own. */}
          <PrevReading testId={`kwh-prev-${space.name}`} label={`${space.name} ${labels.prev}`} placeholder={labels.prev} value={value(`prev:${space.id}`)} onChange={type(`prev:${space.id}`)}
            last={kind !== "whole" || space.last?.sums === twoMeters ? space.last : null}>{ask("prev", space.id)}</PrevReading>
          <div><input className="inp" name="currKwh" data-testid={`kwh-curr-${space.name}`} inputMode="decimal" value={value(`curr:${space.id}`)} onChange={event => type(`curr:${space.id}`)(event.target.value)}
            placeholder={labels.curr} aria-label={`${space.name} ${labels.curr}`} />{ask("curr", space.id)}</div>
          {rate(space, "v3")}
        </div>
      </div>)}
    </>}
    {children}
  </>;
}
