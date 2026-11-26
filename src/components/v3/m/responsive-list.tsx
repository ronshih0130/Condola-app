"use client";

import { captureListFocus } from "./list-focus";
import React, { useEffect, useRef, useState } from "react";

/** MGT-166-AC1 / hub PR 135: CSS and ResizeObserver both measure 960px of content.
 * Server/first render carries both projections and the container query picks one, so the first paint is already
 * right (no narrow-to-wide jump). Once measured, only the active projection stays mounted (no duplicate ids), without a DOM wrapper.
 * Slots are server-rendered nodes, so server readers/actions never enter this bundle. */
export function ResponsiveList({ as: Tag = "div", className, enabled, before, narrowBefore, wide, children, after }: {
  as?: "div" | "section"; className: string; enabled: boolean;
  before?: React.ReactNode; narrowBefore?: React.ReactNode; wide?: React.ReactNode;
  children: React.ReactNode; after?: React.ReactNode;
}) {
  const ref = useRef<HTMLDivElement & HTMLElement>(null);
  const [fits, setFits] = useState<boolean | null>(null);
  useEffect(() => {
    const container = ref.current;
    if (!container) return;
    const observer = new ResizeObserver(([entry]) => setFits(entry.contentRect.width >= 960));
    observer.observe(container);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    const region = ref.current?.querySelector<HTMLElement>(".v3-wide-only");
    const table = region?.querySelector("table");
    if (!region || !table) return;
    const measure = () => {
      const overflowing = region.clientWidth > 0 && region.scrollWidth > region.clientWidth;
      if (overflowing) {
        region.tabIndex = 0;
        region.setAttribute("role", "region");
        region.setAttribute("aria-label", table.getAttribute("aria-label") ?? "");
      } else {
        region.removeAttribute("tabindex");
        region.removeAttribute("role");
        region.removeAttribute("aria-label");
      }
    };
    const observer = new ResizeObserver(measure);
    observer.observe(region); observer.observe(table); measure();
    return () => observer.disconnect();
  });
  const eligible = enabled;
  const showWide = eligible && fits === true;
  const showNarrow = !eligible || fits !== true;
  return <Tag ref={ref} className={`${className}${enabled ? " v3-wide-container" : ""}`} onClickCapture={event => captureListFocus(event.target)} onKeyDownCapture={event => { if (event.key === "Enter" || event.key === " ") captureListFocus(event.target); }}
    onFocusCapture={event => revealInWideScroller(event.target)}>
    {before}{eligible && fits === null ? wide : showWide ? wide : null}{showNarrow ? <>{narrowBefore}{children}</> : null}{after}
  </Tag>;
}

/** PR-092 a (S8): a keyboard-focused control inside the horizontally scrolling wide table is brought fully into view
 * along the row only; Chrome does not scroll a partly visible control on Tab. Never scrolls vertically. */
function revealInWideScroller(target: EventTarget) {
  if (!(target instanceof HTMLElement)) return;
  const region = target.closest<HTMLElement>(".v3-wide-only");
  if (!region || region === target || region.scrollWidth <= region.clientWidth) return;
  const box = target.getBoundingClientRect(), view = region.getBoundingClientRect();
  if (box.left < view.left) region.scrollLeft -= view.left - box.left;
  else if (box.right > view.right) region.scrollLeft += box.right - view.right;
}
