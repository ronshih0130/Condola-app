"use client";

import { useEffect, useRef, useState } from "react";

/** 「記入支出草稿」 on a repair. */
export function RepairPostExpense({ label, hint }: { label: string; hint: string }) {
  return (
    <label className="small">
      <input type="checkbox" name="postExpense" data-testid="repair-post-expense" /> {label}
      <div className="tiny muted">{hint}</div>
    </label>
  );
}

/** MGT-215-AC2, under 「費用負擔」. An expense needs a payer: the sentence stands here as soon as one is missing, and the
 *  browser holds the save, so nothing typed is lost. The server checks again. */
export function RepairPayerNote({ message }: { message: string }) {
  const note = useRef<HTMLParagraphElement>(null);
  const [missing, setMissing] = useState(false);
  useEffect(() => {
    const form = note.current?.closest("form");
    const payer = form?.elements.namedItem("costBearer");
    if (!form || !(payer instanceof HTMLSelectElement)) return;
    const check = () => {
      const post = form.elements.namedItem("postExpense");
      const none = post instanceof HTMLInputElement && post.checked && payer.value === "undecided";
      payer.setCustomValidity(none ? message : "");
      setMissing(none);
    };
    check();
    form.addEventListener("change", check);
    return () => {
      form.removeEventListener("change", check);
      payer.setCustomValidity("");
    };
  }, [message]);
  return <p ref={note} id="repair-payer-note" className="errmsg" role="status" data-testid="repair-payer-missing">{missing ? message : null}</p>;
}
