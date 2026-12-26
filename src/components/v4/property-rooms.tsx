"use client";

import { Fragment, useState, type CSSProperties, type MouseEvent, type ReactNode } from "react";
import Link from "@/components/link";
import type { Locale } from "@/i18n";
import type { Floor, RoomCell } from "./property-rules";
import { RoomPanelV4, type RoomPanel } from "./room-panel";

type Filter = "all" | "overdue" | "reported" | "ending" | "vacant";
export type RoomWords = Record<Filter | "title" | "floor" | "list" | "view" | "filter" | "tenant" | "due" | "rent" | "status" | "close", string>;
/** A plain press opens the panel; without scripts, or into a new tab, the link still goes to the full page. */
type Open = (event: MouseEvent, id: string) => void;
/** kit.html 「樓層圖，一層 5 間以上」, and the filter row above 12 rooms, as drawn. */
const MANY = 4, FILTER_FROM = 12;

const matches = (cell: RoomCell, filter: Filter) => filter === "all" || (filter === "ending" ? cell.ending : cell.kind === filter || cell.owed === filter);
/** The rooms a filter finds. Its number is how many these are. */
export const roomsUnder = (cells: RoomCell[], filter: Filter) => cells.filter(cell => matches(cell, filter));

function Cell({ cell, no, many, dim, ending, due, rent, open }: { cell: RoomCell; no: string; many: boolean; dim: boolean; ending: boolean; due: string; rent: string; open: Open }) {
  const vacant = cell.kind === "vacant";
  const tone = many && cell.tone === "ok" ? "mute" : cell.tone;
  const className = `b4-c${cell.kind === "overdue" ? " late" : cell.kind === "reported" ? " wait" : vacant ? " vacant" : ""}${dim ? " dim" : ""}`;
  const body = <>
    <span className="n"><span className="no">{no}</span> <span className="nm">{cell.name || (vacant && !many ? cell.word : "")}</span></span>
    <span className={`s b4-st ${tone}`}>{ending && cell.ending ? cell.day ?? `${due} ${cell.end.slice(5)}` : vacant && !many && !cell.name ? "" : cell.word}</span>
    <span className="d">{cell.day ?? (cell.end ? `${due} ${cell.end}` : "")}</span>
    <span className="a">{vacant || !cell.amount ? "" : `${rent} ${cell.amount}`}</span>
  </>;
  return cell.href ? <Link className={className} href={cell.href} onClick={event => open(event, cell.id)} data-testid="b4-room">{body}</Link> : <div className={className} data-testid="b4-room">{body}</div>;
}

function Building({ cells, floors, filter, due, rent, open }: { cells: RoomCell[]; floors: Floor[]; filter: Filter; due: string; rent: string; open: Open }) {
  const most = Math.max(...floors.map(floor => floor.ids.length)), many = most > MANY;
  return <div className={many ? "b4-many" : undefined} data-testid="b4-building">{floors.map(floor => <div className="b4-fl" key={floor.n}>
    <span className="f">{floor.label}</span>
    <div className="b4-cells" style={{ "--n": many ? Math.min(most, 10) : floor.ids.length, "--p": Math.min(most, 5) } as CSSProperties}>
      {floor.ids.map(id => {
        const cell = cells.find(item => item.id === id)!;
        // A floor that is one home is already named by its floor.
        const no = !many && floor.ids.length === 1 && cell.no.toUpperCase() === floor.label ? "" : cell.no;
        return <Cell key={id} cell={cell} no={no} many={many} dim={!matches(cell, filter)} ending={filter === "ending"} due={due} rent={rent} open={open} />;
      })}
    </div>
  </div>)}</div>;
}

function Table({ cells, words, money, units, open }: { cells: RoomCell[]; words: RoomWords; money: boolean; units: boolean; open: Open }) {
  return <table className="b4-tb" data-testid="b4-room-table">
    <thead><tr><th scope="col">{words.title}</th><th scope="col">{words.tenant}</th><th scope="col" className="hm">{words.due}</th>
      {money ? <th scope="col" className="r">{words.rent}</th> : null}<th scope="col" className="r">{words.status}</th></tr></thead>
    <tbody>{cells.map((cell, index) => <Fragment key={cell.id}>
      {units && cell.unit !== cells[index - 1]?.unit ? <tr><th scope="colgroup" colSpan={money ? 5 : 4} className="b4-unit">{cell.unit}</th></tr> : null}
      <tr data-testid="b4-room-row"><td>{cell.href ? <Link className="b4-lk" href={cell.href} onClick={event => open(event, cell.id)}>{cell.no}</Link> : cell.no}</td>
        <td>{cell.name || "—"}</td><td className="hm b4-m">{cell.day || cell.end || "—"}</td>
        {money ? <td className="r">{cell.amount || "—"}</td> : null}<td className={`r b4-st ${cell.tone}`}>{cell.word}</td></tr>
    </Fragment>)}</tbody>
  </table>;
}

/** The rooms as a building when every floor is known, else as a list; the same rooms and words either way. */
export function PropertyRoomsV4({ cells, floors, words, money, units, summary, panels, locale }: {
  cells: RoomCell[]; floors: Floor[] | null; words: RoomWords; money: boolean; units: boolean; summary: ReactNode; panels: Record<string, RoomPanel>; locale: Locale;
}) {
  const [view, setView] = useState<"floor" | "list">("floor"), [picked, setPicked] = useState<Filter>("all");
  const [shown, setShown] = useState("");
  const open: Open = (event, id) => {
    if (!panels[id] || event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    setShown(id);
  };
  const count = (key: Filter) => roomsUnder(cells, key).length;
  const filter = count(picked) ? picked : "all", drawn = floors && view === "floor" ? floors : null;
  return <section className="b4-rooms" data-testid="b4-rooms">
    <div className="b4-sum"><h2 className="b4-h2">{words.title}</h2>{floors ? <div className="b4-seg" role="group" aria-label={words.view}>
      <button type="button" aria-pressed={view === "floor"} onClick={() => setView("floor")}>{words.floor}</button>
      <button type="button" aria-pressed={view === "list"} onClick={() => setView("list")}>{words.list}</button></div> : null}</div>
    {summary}
    {cells.length > FILTER_FROM ? <div className="b4-flt" role="group" aria-label={words.filter}>
      {(["all", "overdue", "reported", "ending", "vacant"] as const).filter(key => key === "all" || count(key) > 0).map(key =>
        <button type="button" key={key} aria-pressed={key === filter} onClick={() => setPicked(key)}>{words[key]} <span className="num">{count(key)}</span></button>)}
    </div> : null}
    {drawn ? <Building cells={cells} floors={drawn} filter={filter} due={words.due} rent={words.rent} open={open} />
      : <Table cells={roomsUnder(cells, filter)} words={words} money={money} units={units} open={open} />}
    <RoomPanelV4 panel={panels[shown]} close={words.close} locale={locale} onClose={() => setShown("")} />
  </section>;
}
