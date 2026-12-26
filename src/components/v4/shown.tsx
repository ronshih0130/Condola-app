"use client";

import React, { useEffect, useRef, type ReactNode } from "react";

/** The answer to a form that leads back to its own page. The page stays where the button was pressed, so an answer that is out of sight is brought into view and read out.
 *  One answer, one `key`: the same answer drawn again moves nothing. */
export function ShownV4({ className, children }: { className?: string; children: ReactNode }) {
  const answer = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const node = answer.current, at = node?.getBoundingClientRect();
    if (!node || !at || at.top >= parseFloat(getComputedStyle(node).scrollMarginTop || "0") && at.top <= innerHeight * 0.7) return;
    node.scrollIntoView({ block: "start" });
    node.focus({ preventScroll: true });
  }, []);
  return <div ref={answer} tabIndex={-1} className={`b4-shown${className ? ` ${className}` : ""}`}>{children}</div>;
}
