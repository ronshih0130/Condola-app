"use client";

import { useLayoutEffect, useRef, useState } from "react";

const own = (name: string) => name[4].toLowerCase() + name.slice(5);

/** The hidden fields of RepairSeen. When the repair changes while its page stays open (a photo, another person), a field that staff left alone follows, and so does its hidden one. What they typed stays, beside the value they
 *  saw when they typed it (指派 on the same page draws the form anew, without it): the save then knows whether somebody else changed the same field. */
export function RepairSeenFields({ shown }: { shown: Record<string, string> }) {
  const mark = useRef<HTMLInputElement>(null), page = useRef(shown), last = useRef(shown), wasReset = useRef(false);
  const [seen, setSeen] = useState(shown), stamp = JSON.stringify(shown);
  // After a save, stored or refused, the form goes back to what the page shows. New values may come in the same moment.
  useLayoutEffect(() => {
    const form = mark.current?.form;
    const reset = () => {
      wasReset.current = true;
      queueMicrotask(() => { wasReset.current = false; });
      setSeen(last.current = page.current);
    };
    form?.addEventListener("reset", reset);
    return () => form?.removeEventListener("reset", reset);
  }, []);
  useLayoutEffect(() => {
    const now = JSON.parse(stamp) as Record<string, string>, fields = mark.current?.form?.elements;
    if (!fields) return;
    const post = fields.namedItem("postExpense"), posting = post instanceof HTMLInputElement && post.checked;
    const next = { ...now };
    for (const [name, value] of Object.entries(now)) {
      const field = fields.namedItem(own(name)), was = last.current[name] ?? value;
      if (!(field instanceof HTMLInputElement || field instanceof HTMLSelectElement)) continue;
      // An input's own starting value comes with the page. A select keeps its first one, and goes back to it after a save.
      if (field instanceof HTMLSelectElement) {
        const typed = field.value;
        for (const option of field.options) option.defaultSelected = option.value === value;
        field.value = typed;
      }
      if (wasReset.current) field.value = value;
      else if (was === value) continue;
      // An expense is made from the cost and the payer that stood there when the box was ticked: they stay, and the save is refused.
      else if (posting && (field.name === "finalCost" || field.name === "costBearer")) {
        if (field.value === value) field.value = was;
        next[name] = was;
      } else if (field.value === was) field.value = value;
      else if (field.value !== value) next[name] = was;
    }
    page.current = now;
    last.current = next;
    setSeen(next);
  }, [stamp]);
  return <>{Object.entries(shown).map(([name, value], index) => <input key={name} ref={index ? undefined : mark} type="hidden" name={name} value={seen[name] ?? value} />)}</>;
}
