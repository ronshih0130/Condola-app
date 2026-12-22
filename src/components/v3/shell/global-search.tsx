"use client";

import { useEffect, useRef, useState } from "react";
import Link from "@/components/link";
import { makeT, type Locale } from "../../../i18n";
import { globalSearchCopy } from "../../../i18n/lanes/brand-v3-global-search";
import { propertyCopy } from "../../../i18n/lanes/brand-v3-property";
import { SEARCH_PAGE_LIMIT, SEARCH_QUERY_LIMIT, searchTerms, type SearchGroup, type SearchResult } from "../../../lib/global-search";
import { ShellIcon } from "./icon";
import { displaySampleName } from "../../../sample-name";

type Selection = { group: SearchGroup; page: number };
type State = { key: string; phase: "error" | "ready"; result?: SearchResult };

export function useGlobalSearch(options: { phone: boolean; scope: string } | undefined, locale: Locale, path: string) {
  const [opened, setOpened] = useState<string | null>(null);
  const [q, setQ] = useState("");
  const [selection, setSelection] = useState<Selection>();
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<State>();
  const input = useRef<HTMLInputElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const scope = options ? JSON.stringify([options.scope, options.phone, path]) : null;
  const [previousScope, setPreviousScope] = useState(scope);
  if (previousScope !== scope) {
    setPreviousScope(scope); setOpened(null); setQ(""); setSelection(undefined); setState(undefined);
  }
  const active = scope !== null && opened === scope && previousScope === scope;
  const terms = active ? searchTerms(q, options?.phone === true) : null;
  const query = terms?.q;
  const group = selection?.group;
  const page = selection?.page;
  const key = JSON.stringify([scope, query, group, page, attempt]);
  const close = () => {
    setOpened(null); setQ(""); setSelection(undefined); setState(undefined);
    // The desktop field stays mounted; mobile returns focus to the magnifier.
    trigger.current?.focus();
  };
  const open = () => {
    if (!active) { setQ(""); setSelection(undefined); setState(undefined); setOpened(scope); }
  };
  useEffect(() => {
    if (active) input.current?.focus();
  }, [active]);
  useEffect(() => {
    if (!active || !query) return;
    const controller = new AbortController();
    // A request is never allowed to commit after its query, group, scope or retry changed.
    const timer = window.setTimeout(async () => {
      try {
        const response = await fetch("/api/m/global-search", {
          method: "POST", credentials: "same-origin", cache: "no-store", signal: controller.signal,
          headers: { "Content-Type": "application/json" }, body: JSON.stringify({ q: query, group, page }),
        });
        if (!response.ok) throw new Error("Search unavailable");
        const result = await response.json() as SearchResult;
        if (!controller.signal.aborted) setState({ key, phase: "ready", result });
      } catch {
        if (!controller.signal.aborted) setState({ key, phase: "error" });
      }
    }, 250);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [active, key, query, group, page]);

  if (!options) return undefined;
  const t = makeT(locale), copy = globalSearchCopy(locale);
  const label = options.phone ? copy.managerPlaceholder : copy.privatePlaceholder;
  const labels: Record<SearchGroup, string> = {
    tenants: t("i_nav_tenants"), properties: copy.properties,
    owners: t("i_owner"), archived: copy.archived,
  };
  const current = query && state?.key === key ? state : undefined;
  const loading = Boolean(query && !current);
  const sections = current?.result?.sections ?? [];
  const searchInput = <input ref={input} type="search" autoComplete="off" enterKeyHint="search"
    aria-label={label} placeholder={label} maxLength={SEARCH_QUERY_LIMIT} data-testid="global-search-input"
    value={active ? q : ""} onFocus={open} onChange={event => { open(); setQ(event.target.value); setSelection(undefined); setState(undefined); }}
    onKeyDown={event => { if (event.key === "Escape") { event.preventDefault(); close(); input.current?.blur(); } }} />;
  return {
    active,
    mobileTrigger: <button type="button" ref={trigger} className="shell-search-trigger" aria-label={t("i_search")}
      data-testid="global-search-open" aria-expanded={active} onClick={open}><ShellIcon name="search" /></button>,
    field: <div className="shell-search-field">{active && <span className="shell-search-label">{label}</span>}{searchInput}</div>,
    close: active ? <button type="button" className="shell-search-text" data-testid="global-search-close" onClick={close}>{copy.close}</button> : null,
    results: active ? <section className="shell-search-results" data-testid="global-search-results" aria-busy={loading} aria-label={t("i_search")}>
      {loading ? <div aria-label={copy.loading} role="status">{[0,1,2,3].map(i => <span className="shell-search-skeleton" key={i} />)}</div>
        : current?.phase === "error" ? <div role="alert"><p>{copy.error}</p><button className="shell-search-text" type="button" onClick={() => setAttempt(n => n + 1)}>{copy.retry}</button></div>
        : current?.phase === "ready" && !sections.some(section => section.rows.length) && !selection ? <div role="status">
          <h2>{copy.noResult}</h2><p>{copy.noResultHint}</p><button className="shell-search-text" type="button" onClick={close}>{copy.clearSearch}</button>
        </div> : <>
          {sections.map(section => <div key={section.group} data-testid={`global-search-${section.group}`}>
            <h2>{labels[section.group]}</h2>
            <ul>{section.rows.map(row => <li key={row.href}><Link href={row.href} prefetch={false} onClick={close}>
              <span><b>{displaySampleName(row.name)}</b>{row.detail && <span className="shell-search-detail">{displaySampleName(row.detail)}</span>}
                {row.rooms !== undefined && <span className="shell-search-detail">{copy.rooms(row.rooms)}</span>}</span>
              <span className="shell-search-status">{section.group === "archived" ? copy.archived
                : row.endDate ? copy.endDate(row.endDate)
                : row.rooms !== undefined ? propertyCopy(locale).list.rowOccupancy.replace("{occupied}", String(row.occupied)).replace("{rooms}", String(row.rooms))
                : row.propertyCount !== undefined ? copy.propertyCount(row.propertyCount) : null}</span>
            </Link></li>)}</ul>
            {!selection && section.total > section.rows.length && <button className="shell-search-text" type="button"
              onClick={() => setSelection({ group: section.group, page: 1 })}>{copy.more(section.total, labels[section.group])}</button>}
            {selection && <div className="shell-search-pager">
              {selection.page > 1 && <button className="shell-search-text" type="button" onClick={() => setSelection({ ...selection, page: selection.page - 1 })}>{t("i_search_prev")}</button>}
              <span>{t("i_search_total", {total: section.total})}</span>
              {selection.page * SEARCH_PAGE_LIMIT < section.total && <button className="shell-search-text" type="button" onClick={() => setSelection({ ...selection, page: selection.page + 1 })}>{t("i_search_next")}</button>}
            </div>}
          </div>)}
          {selection && <button className="shell-search-text" type="button" onClick={() => setSelection(undefined)}>{copy.back}</button>}
        </>}
    </section> : null,
  };
}
