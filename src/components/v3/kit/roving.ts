"use client";

import { useRef } from "react";
import type React from "react";

/** WAI-ARIA radio group keyboard model with a roving tabindex (components-basic-spec §2.2, §4 選項):
 * Arrow keys move and select (wrapping), Home/End jump, Space selects; only the checked radio (or the first one
 * when none is checked) is in the Tab order. */
export function nextRadioIndex(key: string, index: number, count: number): number | null {
  if (count <= 0) return null;
  switch (key) {
    case "ArrowRight": case "ArrowDown": return (index + 1) % count;
    case "ArrowLeft": case "ArrowUp": return (index - 1 + count) % count;
    case "Home": return 0;
    case "End": return count - 1;
    default: return null;
  }
}

export function tabStopIndex(values: readonly string[], selected: string | null | undefined) {
  const index = selected == null ? -1 : values.indexOf(selected);
  return index >= 0 ? index : 0;
}

export function useRovingRadio(values: readonly string[], selected: string | null | undefined, select: (value: string) => void) {
  const refs = useRef<(HTMLElement | null)[]>([]);
  const stop = tabStopIndex(values, selected);
  return (index: number) => ({
    ref: (node: HTMLElement | null) => { refs.current[index] = node; },
    role: "radio" as const,
    "aria-checked": values[index] === selected,
    tabIndex: index === stop ? 0 : -1,
    onClick: () => select(values[index]),
    onKeyDown: (event: React.KeyboardEvent<HTMLElement>) => {
      if (event.key === " ") { event.preventDefault(); select(values[index]); return; }
      const next = nextRadioIndex(event.key, index, values.length);
      if (next === null) return;
      event.preventDefault();
      select(values[next]);
      refs.current[next]?.focus();
    },
  });
}
