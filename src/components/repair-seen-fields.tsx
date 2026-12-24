"use client";

import { useLayoutEffect, useRef, useState } from "react";

const own = (name: string) => name[4].toLowerCase() + name.slice(5);

/** The hidden fields of RepairSeen. When the repair changes while its page is open (派工 on the same page, a photo, another
 *  person), a field that staff left alone follows, and so does its hidden one. What they typed stays, beside the value they
 *  saw when they typed it: the save then knows whether somebody else changed the same field. */
export function RepairSeenFields({ shown }: { shown: Record<string, string> }) {
  const mark = useRef<HTMLInputElement>(null), last = useRef(shown), [seen, setSeen] = useState(shown), stamp = JSON.stringify(shown);
  useLayoutEffect(() => {
    const now = JSON.parse(stamp) as Record<string, string>, form = mark.current?.form;
    if (!form) return;
    const fields = form.elements;
    const post = fields.namedItem("postExpense"), posting = post instanceof HTMLInputElement && post.checked;
    const next = { ...now };
    for (const [name, value] of Object.entries(now)) {
      const field = fields.namedItem(own(name)), was = last.current[name] ?? value;
      if (was === value || !(field instanceof HTMLInputElement || field instanceof HTMLSelectElement)) continue;
      // An input's own starting value comes with the page. A select keeps its first one, and goes back to it after a save.
      if (field instanceof HTMLSelectElement) {
        const typed = field.value;
        for (const option of field.options) option.defaultSelected = option.value === value;
        field.value = typed;
      }
      // An expense is made from the cost and the payer that stood there when the box was ticked.
      const held = posting && (field.name === "finalCost" || field.name === "costBearer");
      if (field.value === was && !held) field.value = value;
      else if (field.value !== value || held) next[name] = was;
    }
    last.current = next;
    setSeen(next);
    // After a save, stored or refused, the form goes back to what the page shows.
    const reset = () => {
      last.current = now;
      setSeen(now);
    };
    form.addEventListener("reset", reset);
    return () => form.removeEventListener("reset", reset);
  }, [stamp]);
  return <>{Object.entries(shown).map(([name, value], index) => <input key={name} ref={index ? undefined : mark} type="hidden" name={name} value={seen[name] ?? value} />)}</>;
}
