"use client";

import React, { useLayoutEffect, useState } from "react";
import Link, { useLinkStatus } from "@/components/link";

// Next exposes this status only below the Link. Reflect it on the anchor before paint.
function RowStatus({ onChange }: { onChange: (busy: boolean) => void }) {
  const { pending } = useLinkStatus();
  useLayoutEffect(() => { onChange(pending); }, [onChange, pending]);
  return null;
}

export function TodayRowLink({ href, children }: { href: string; children: React.ReactNode }) {
  const [busy, setBusy] = useState(false);
  return <Link className="v3-today-row" href={href} aria-busy={busy || undefined}
    onClick={event => { if (busy) event.preventDefault(); }}>
    <RowStatus onChange={setBusy} />
    {children}
  </Link>;
}
