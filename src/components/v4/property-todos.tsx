"use client";

import { useEffect, useRef, useState } from "react";
import Link from "@/components/link";

export type TodoRow = { key: string; roomId: string; text: string; tone: "danger" | "warn"; detail: string; action?: { label: string; href: string; about: string } };
/** As drawn: the first three, then the rest on request. */
const SHOWN = 3;

/** 「待你處理」 on the property page: one sentence, who it is about, one button. The most urgent has the solid button. */
export function PropertyTodosV4({ rows, title, more }: { rows: TodoRow[]; title: string; more: string }) {
  const [all, setAll] = useState(false), list = useRef<HTMLUListElement>(null);
  useEffect(() => { if (all) list.current?.children[SHOWN]?.querySelector<HTMLElement>("a")?.focus(); }, [all]);
  return <section data-testid="b4-todos"><h2 className="b4-h2">{title} <span className="num">{rows.length}</span></h2>
    <ul className="b4-list" ref={list}>{(all ? rows : rows.slice(0, SHOWN)).map((row, index) => <li key={row.key} data-testid="b4-todo">
      <span><b className={row.tone === "danger" ? "b4-st danger" : undefined}>{row.text}</b>{row.detail ? <><br /><span className="b4-m">{row.detail}</span></> : null}</span>
      {row.action ? <Link className={index ? "b4-btn" : "b4-btn pri"} href={row.action.href} aria-label={row.action.about}>{row.action.label}</Link> : null}
    </li>)}</ul>
    {!all && rows.length > SHOWN ? <button type="button" className="b4-lk b4-more" onClick={() => setAll(true)}>{more} <span className="num">{rows.length}</span></button> : null}
  </section>;
}
