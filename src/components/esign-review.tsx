"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { actionEsignStep } from "@/server/esign/actions";
import { esignCopy } from "@/server/esign/copy";
import { esignUi } from "@/i18n/lanes/esign";
import { browserCannotDraw, fetchFile, openPageDrawer, release, startWait, type PageDrawer } from "@/lib/contract-pages";

const SIZES = [1, 1.5, 2, 3], A4 = 297 / 210;

type Contract = {
  caseId: string; versionId: string; pages: number; locale: "zh-TW" | "en";
  /** Said instead of the error when this browser cannot draw any contract: trying again would not help. */
  tooOld: string;
  presentation?: { label: string; read: string; next: string; buttonClassName: string; toolClassName: string; page: (n: number) => string; loadError: string; retry: string; download: ReactNode;
    /** What to do stands above the pages, the file below the button. */ below?: boolean };
  onReview?: (form: FormData) => Promise<void>;
};

/** Each attempt is a new component: nothing left over from an earlier one can say that pages were drawn or the end was reached. */
export function EsignReview(props: Contract) {
  const [attempt, setAttempt] = useState(0);
  return <Reading key={[props.caseId, props.versionId, props.pages, attempt].join("/")} {...props} again={attempt > 0} onRetry={() => setAttempt(n => n + 1)} />;
}

/** We draw each page ourselves: a browser without a PDF viewer shows nothing in a frame, and may still say it has loaded.
 * A page counts once all of it has been drawn. Pictures of pages far from view are dropped and drawn again on the way back.
 * Whatever does not answer, a file or the drawing, ends in the message after a minute without progress.
 */
function Reading({ caseId, versionId, pages, locale, tooOld, presentation, onReview, again, onRetry }: Contract & { again: boolean; onRetry: () => void }) {
  const [fetched, setFetched] = useState(0);
  const [error, setError] = useState<"" | "failed" | "too-old">("");
  /** Height over width of each page that has been drawn in full. */
  const [drawn, setDrawn] = useState<Record<number, number>>({});
  const [end, setEnd] = useState(false);
  const [size, setSize] = useState(0);
  const alert = useRef<HTMLParagraphElement>(null);
  useEffect(() => { if (error && presentation) alert.current?.focus(); }, [error, presentation]);
  const region = useRef<HTMLDivElement>(null), sheets = useRef<(HTMLDivElement | null)[]>([]);
  /** Looks again at which pages are in view and draws what is missing. */
  const look = useRef(() => {});
  /** The point halfway down the left edge of the box, as a page and a part of it: it stays there when the size changes, so lines keep their beginning. */
  const hold = useRef<{ sheet: HTMLElement; x: number; y: number } | null>(null);
  const c = esignUi[locale], copy = { ...esignCopy[locale]["ES-04"], ...presentation };
  const allDrawn = Object.keys(drawn).length === pages;
  useEffect(() => {
    let active = true, busy = false, failed = false, drawer: PageDrawer | undefined;
    const files: Uint8Array[] = [], done = new Set<number>(), shown = new Map<number, { canvas: HTMLCanvasElement; width: number }>();
    const say = (what: "failed" | "too-old") => { failed = true; if (active) setError(what); };
    const reading = startWait(() => say("failed")), drawing = startWait(() => say("failed"));
    /** Opening or drawing failed, not the way to our server. Once a page has been drawn, it is not the browser. */
    const cannotDraw = async () => {
      if (drawing.signal.aborted) return;
      failed = true;
      const tooOld = !done.size && await browserCannotDraw(drawing.signal);
      if (drawing.signal.aborted) return;
      drawing.end(); say(tooOld ? "too-old" : "failed");
    };
    const widthOf = (page: number) => Math.max(sheets.current[page]?.clientWidth ?? 0, 280);
    const next = () => {
      const box = region.current?.getBoundingClientRect();
      if (!box) return -1;
      let inView = -1, near = -1;
      files.forEach((_, page) => {
        const at = sheets.current[page]?.getBoundingClientRect(), picture = shown.get(page);
        if (!at || !done.has(page)) return;
        if (at.bottom < box.top - box.height || at.top > box.bottom + box.height) {
          if (picture) { release(picture.canvas); shown.delete(page); }
        } else if (picture?.width !== widthOf(page)) {
          if (at.bottom > box.top && at.top < box.bottom) { if (inView < 0) inView = page; } else if (near < 0) near = page;
        }
      });
      if (inView >= 0) return inView;
      if (near >= 0) return near;
      return failed ? -1 : files.findIndex((_, page) => !done.has(page) && sheets.current[page]);
    };
    look.current = async () => {
      if (busy || !drawer) return;
      busy = true;
      try {
        for (let page = next(); active && page >= 0; page = next()) {
          drawing.begin();
          const width = widthOf(page), canvas = await drawer.draw(files[page], width), sheet = sheets.current[page];
          if (!active || !sheet) { release(canvas); return; }
          const ratio = canvas.height / canvas.width, before = shown.get(page);
          Object.assign(canvas.style, { display: "block", width: "100%", height: "100%" });
          sheet.append(canvas); shown.set(page, { canvas, width });
          if (before) release(before.canvas);
          if (!done.has(page)) { done.add(page); setDrawn(old => ({ ...old, [page]: ratio })); }
        }
        drawing.rest();
      } catch { drawer?.close(); drawer = undefined; void cannotDraw(); }
      finally { busy = false; }
    };
    openPageDrawer(again ? "reload" : "default", drawing.signal, drawing.alive).then(opened => { drawing.rest(); drawer = opened; look.current(); }).catch(cannotDraw);
    (async () => {
      // One request at a time, and no part of a contract: the first failure stops it.
      for (let page = 1; page <= pages && !failed; page++) {
        files.push(await fetchFile("/api/esign/" + caseId + "/" + versionId + "?page=" + page, "application/pdf", reading.signal, reading.alive));
        if (active) setFetched(page);
      }
      reading.end();
    })().catch(() => { if (!reading.signal.aborted) { reading.end(); say("failed"); } });
    return () => {
      active = false; look.current = () => {}; reading.end(); drawing.end();
      shown.forEach(({ canvas }) => release(canvas));
    };
  }, [caseId, versionId, pages, again]);
  useEffect(() => { look.current(); }, [fetched, size]);
  useLayoutEffect(() => {
    const el = region.current, point = hold.current;
    hold.current = null;
    if (!el || !point) return;
    const at = point.sheet.getBoundingClientRect(), box = el.getBoundingClientRect();
    el.scrollTop += at.top + point.y * at.height - (box.top + box.height / 2);
    el.scrollLeft += at.left + point.x * at.width - box.left;
  }, [size]);
  const resize = (to: number) => {
    const box = region.current?.getBoundingClientRect();
    if (!box || !SIZES[to]) return;
    const y = box.top + box.height / 2;
    const sheet = sheets.current.find(el => el && el.getBoundingClientRect().bottom > y);
    if (sheet) { const at = sheet.getBoundingClientRect(); hold.current = { sheet, x: (box.left - at.left) / at.width, y: (y - at.top) / at.height }; }
    setSize(to);
  };

  const scroll = useCallback(() => {
    const el = region.current;
    look.current();
    if (el?.clientHeight && allDrawn && el.scrollHeight - el.scrollTop - el.clientHeight <= 4) setEnd(true);
  }, [allDrawn]);
  // A contract of one page may fit the box and never scroll: once it is shown, or the phone is turned, its last page is reached.
  useEffect(() => {
    scroll();
    if (!region.current || typeof ResizeObserver === "undefined") return;
    const resized = new ResizeObserver(scroll);
    for (const el of [region.current, region.current.firstElementChild!]) resized.observe(el);
    return () => resized.disconnect();
  }, [scroll]);
  const tool = (label: string, to: number) => <button type="button" className={presentation?.toolClassName} aria-disabled={!SIZES[to]}
    style={{ minWidth: 44, minHeight: 44, marginBlock: 0, opacity: SIZES[to] ? undefined : 0.5 }} onClick={() => resize(to)}>{label}</button>;
  /** After an error without any page there is nothing to read or enlarge. */
  const bare = !!error && !Object.keys(drawn).length;
  /** It takes the focus so that it is read out; a frame would make it look like a field to type in. */
  const message = { tabIndex: -1, role: "alert", style: { marginBlock: 16, outline: "none" } };
  return <div>
    {presentation ? null : <><h4>{copy.label}</h4><p>{c.read}</p></>}
    {presentation?.below && !bare ? <p>{presentation.read}</p> : null}
    <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8, marginBlock: 8 }}>
      {presentation?.below ? null : presentation?.download}
      {bare ? null : <div style={{ display: "flex", alignItems: "center", gap: 8, marginInlineStart: "auto" }}>
        {tool(c.smaller, size - 1)}<span aria-live="polite">{SIZES[size] * 100}%</span>{tool(c.larger, size + 1)}
      </div>}
    </div>
    {error === "too-old" ? <p ref={alert} {...message}>{tooOld}</p> : <>
    {error ? <><p ref={alert} {...message}>{copy.loadError}{c.orDownload}</p>
      <div style={{ marginBlock: 16 }}><button type="button" className={presentation?.toolClassName} style={{ minHeight: 44, marginBlock: 0 }} onClick={onRetry}>{presentation?.retry ?? c.retry}</button></div></> : null}
    <div ref={region} hidden={bare} className="esign-pages" onScroll={scroll} tabIndex={0} aria-label={copy.label} aria-busy={!allDrawn && !error}
      style={{ height: 480, overflow: "auto", border: "1px solid #aaa" }}>
      <div style={{ width: `${SIZES[size] * 100}%` }}>
        {Array.from({ length: fetched }, (_, i) => { const label = presentation ? presentation.page(i + 1) : `${c.page} ${i + 1} / ${pages}`;
          return <div key={i}>
            <div style={{ position: "sticky", left: 0, width: "fit-content", paddingInline: 8 }}><p>{label}</p></div>
            <div ref={el => { sheets.current[i] = el; }} role="img" aria-label={label} style={{ aspectRatio: 1 / (drawn[i] ?? A4) }} />
          </div>; })}
      </div>
      {presentation ? <div aria-hidden="true" /> : <p aria-hidden="true">—</p>}
    </div>
    {presentation && !presentation.below && !bare ? <p>{presentation.read}</p> : null}
    </>}
    <form action={onReview ?? actionEsignStep}>
      <input type="hidden" name="caseId" value={caseId} />
      <input type="hidden" name="versionId" value={versionId} />
      <input type="hidden" name="step" value="review" />
      <button className={presentation?.buttonClassName} type="submit" disabled={!end || !allDrawn || !!error}>{copy.next}</button>
    </form>
    {presentation?.below ? presentation.download : null}
  </div>;
}
