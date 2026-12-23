"use client";

import React, { useId, useState } from "react";

type Props = { name: string; testId: string; label: string; placeholder: string; value: string; last: number; source: string; filled: string | null; differs: string };

/** 上期度數 with the last registered 本期度數 beside it. That figure is a proposal: staff may type another one, and are told what it does. */
export function PrevReading({ name, testId, label, placeholder, value, last, source, filled, differs }: Props) {
  const [typed, setTyped] = useState(value);
  const id = useId();
  const same = typed.trim() !== "" && Number(typed) === last;
  return <div>
    <input className="inp" name={name} data-testid={testId} inputMode="decimal" value={typed} onChange={event => setTyped(event.target.value)}
      placeholder={placeholder} aria-label={label} aria-describedby={id} />
    <div id={id} className="small">
      <p className="v3-reading-hint" data-testid="reading-source">{source}</p>
      {/* An empty field is not a different reading yet. */}
      <p className="v3-reading-hint" role="status" data-testid="reading-hint">{same ? filled : typed.trim() ? differs : null}</p>
    </div>
  </div>;
}
