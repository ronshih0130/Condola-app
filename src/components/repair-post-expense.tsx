"use client";

import { useEffect, useRef } from "react";

/** 「記入支出」 on a repair. Without a payer the browser stops the save and says why, so nothing typed is lost. The server checks again. */
export function RepairPostExpense({ label, hint, payerMessage }: { label: string; hint: string; payerMessage: string }) {
  const box = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const form = box.current?.form;
    const payer = form?.elements.namedItem("costBearer");
    if (!form || !(payer instanceof HTMLSelectElement)) return;
    const check = () => payer.setCustomValidity(box.current?.checked && payer.value === "undecided" ? payerMessage : "");
    check();
    form.addEventListener("change", check);
    return () => {
      form.removeEventListener("change", check);
      payer.setCustomValidity("");
    };
  }, [payerMessage]);
  return (
    <label className="small">
      <input ref={box} type="checkbox" name="postExpense" data-testid="repair-post-expense" /> {label}
      <div className="tiny muted">{hint}</div>
    </label>
  );
}
