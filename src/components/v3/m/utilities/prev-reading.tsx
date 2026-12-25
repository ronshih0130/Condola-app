import React, { useId, type ReactNode } from "react";

/** sums: of two meters (MGT-220). */
export type LastFigure = { kwh: number; sums: boolean; source: string; filled: string | null; differs: string };
type Props = { testId: string; label: string; placeholder: string; value: string; onChange: (value: string) => void; last: LastFigure | null; children?: ReactNode };

/** 上期度數 with the last registered 本期度數 beside it. That figure is a proposal: staff may type another one, and are told what it does. */
export function PrevReading({ testId, label, placeholder, value, onChange, last, children }: Props) {
  const id = useId();
  const same = last && value.trim() !== "" && Number(value) === last.kwh;
  return <div>
    <input className="inp" name="prevKwh" data-testid={testId} inputMode="decimal" value={value} onChange={event => onChange(event.target.value)}
      placeholder={placeholder} aria-label={label} aria-describedby={last ? id : undefined} />
    {children}
    {last && <div id={id} className="small">
      <p className="v3-reading-hint" data-testid="reading-source">{last.source}</p>
      {/* An empty field is not a different reading yet. */}
      <p className="v3-reading-hint" role="status" data-testid="reading-hint">{same ? last.filled : value.trim() ? last.differs : null}</p>
    </div>}
  </div>;
}
