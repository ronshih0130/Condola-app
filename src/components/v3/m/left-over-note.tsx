import React from "react";
import Link from "@/components/link";
import type { LeftNote } from "@/server/report-left-over-rules";

/** MGT-228-AC1/AC5: what a report can't deduct, for staff. A cost and the fee open their own page for those who may open it. */
export function LeftOverNote({ note, ownerId, may }: { note: LeftNote; ownerId: string; may: (key: "exp.add" | "props.view") => boolean }) {
  // .alert puts its children side by side.
  const link = { color: "inherit", textDecoration: "underline" }, text = { margin: "4px 0", lineHeight: 1.6, overflowWrap: "anywhere" as const }, why = { ...text, marginTop: 10 };
  return <div className="alert warn" role="status" style={{ display: "block", margin: "14px 0" }} data-testid="statement-left-over">
    <p style={text}><strong>{note.sum}</strong></p>
    {note.lines.map(line => <p style={text} key={line.expenseId ?? "fee"}>{line.before}
      {line.expenseId === null ? may("props.view") ? <Link href={`/m/owners/${ownerId}/billing#management-fee`} style={link}>{line.link}</Link> : line.link
        : may("exp.add") ? <Link href={`/m/expenses/${line.expenseId}`} style={link}>{line.link}</Link> : line.link}
      {line.after}</p>)}
    <p style={why}>{note.why}</p>
    {note.unpaid && <p style={text}>{note.unpaid}</p>}
  </div>;
}
