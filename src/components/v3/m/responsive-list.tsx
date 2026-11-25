"use client";

import React, { useEffect, useRef, useState } from "react";

/** MGT-166-AC1 / hub PR 135: CSS and ResizeObserver both measure 960px of content.
 * Server/first render carries both projections and the container query picks one, so the first paint is already
 * right (no narrow-to-wide jump). Once measured, only the active projection stays mounted (no duplicate ids), without a DOM wrapper.
 * Slots are server-rendered nodes, so server readers/actions never enter this bundle. */
export function ResponsiveList({ as: Tag = "div", className, enabled, panelOpen, before, narrowBefore, wide, children, after }: {
  as?: "div" | "section"; className: string; enabled: boolean; panelOpen?: boolean;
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
  const eligible = enabled && !panelOpen;
  const showWide = eligible && fits === true;
  const showNarrow = !eligible || fits !== true;
  return <Tag ref={ref} className={`${className}${enabled ? " v3-wide-container" : ""}`} data-panel-open={enabled && panelOpen ? "true" : undefined}>
    {before}{eligible && fits === null ? wide : showWide ? wide : null}{showNarrow ? <>{narrowBefore}{children}</> : null}{after}
  </Tag>;
}
