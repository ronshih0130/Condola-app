"use client";

import { useEffect, useRef, useState } from "react";
import type { Locale } from "@/i18n";
import { moneyLabel } from "@/server/format";
import { parseOptionalMoney } from "@/server/repair-rules";

/** What stands in the cost field, in minor units; 0 while it is empty or not an amount. Read as the save reads it. */
function typedCost(form: HTMLFormElement) {
  const cost = form.elements.namedItem("finalCost");
  try {
    return (cost instanceof HTMLInputElement && parseOptionalMoney(cost.value)) || 0;
  } catch {
    return 0;
  }
}

/** 「記入支出草稿」 on a repair without an expense. MGT-215-AC4: a cost with a payer isn't saved without a word, so the box
 *  ticks itself when staff enter or change one of them, never when the page opens. It takes back only its own tick, when
 *  the amount or the payer is gone. Staff who untick it keep it unticked until the page is loaded again.
 *  `waitingCost` is what the vendor reported, while 「核對費用」 on the vendor card still waits. For just that amount and 屋主 the
 *  box doesn't tick itself, because a draft takes the place of that button. Another amount or payer is staff's own entry, so it ticks.
 *  `hint` has "{amount}" where the amount goes. */
export function RepairPostExpense({ label, hint, currency, locale, waitingCost }: {
  label: string; hint: string; currency: string; locale: Locale; waitingCost: number;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [amount, setAmount] = useState(0);
  useEffect(() => {
    const box = input.current, form = box?.closest("form");
    if (!box || !form) return;
    let own = false, declined = false, timer = 0;
    const show = () => setAmount(box.checked ? typedCost(form) : 0);
    const entered = ({ target }: Event) => {
      const payer = form.elements.namedItem("costBearer");
      if (target === box) {
        own = false;
        if (!box.checked) declined = true;
      } else if (target === payer || target === form.elements.namedItem("finalCost")) {
        const cost = typedCost(form), by = payer instanceof HTMLSelectElement ? payer.value : "undecided";
        const ready = cost > 0 && by !== "undecided" && !(cost === waitingCost && by === "owner");
        if (ready && !box.checked && !declined) own = box.checked = true;
        else if (!ready && own) own = box.checked = false;
      } else return;
      show();
    };
    // After a save the form goes back to what is stored, without a tick.
    const reset = () => {
      timer = window.setTimeout(() => {
        own = false;
        show();
      });
    };
    show();
    form.addEventListener("input", entered);
    form.addEventListener("reset", reset);
    return () => {
      window.clearTimeout(timer);
      form.removeEventListener("input", entered);
      form.removeEventListener("reset", reset);
    };
  }, [waitingCost]);
  return (
    <label className="small">
      <input ref={input} type="checkbox" name="postExpense" data-testid="repair-post-expense" /> {label}
      <div className="tiny muted" role="status" data-testid="repair-expense-hint">
        {amount ? hint.replace("NT${amount}", () => moneyLabel(amount, currency, locale)) : null}
      </div>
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
