"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";

/** MGT-215-AC1: the line by 「儲存修繕紀錄」. `stamp` is new for every save. The page opens at its top after a save, so the line
 *  is brought into view, and put in again once the region exists, because only a change is read out. It goes away with the
 *  next edit: what is on the page then is not saved yet. */
export function RepairSaved({ stamp, children }: { stamp: string | null; children: ReactNode }) {
  const line = useRef<HTMLDivElement>(null);
  const [readOut, setReadOut] = useState<string | null>(null);
  const [edited, setEdited] = useState<string | null>(null);
  useEffect(() => {
    const form = line.current?.closest("form");
    if (!stamp || !form) return;
    line.current?.scrollIntoView({ block: "center" });
    const timer = window.setTimeout(() => setReadOut(stamp), 100);
    const hide = () => setEdited(stamp);
    form.addEventListener("input", hide);
    return () => {
      window.clearTimeout(timer);
      form.removeEventListener("input", hide);
    };
  }, [stamp]);
  return (
    <div ref={line} className="small" role="status" data-testid="repair-saved">
      {stamp && edited !== stamp ? <span key={readOut}>{children}</span> : null}
    </div>
  );
}
