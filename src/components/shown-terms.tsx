"use client";

import { unstable_isUnrecognizedActionError } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { isTermsRefusal, type TermsRefusal } from "@/lib/shown-terms";

type Typed = [name: string, value: string][];
const DRAFT = "condola:shown-terms";
/** Loading the page again takes seconds. When that ends on another page, an old draft must not turn up later. */
const DRAFT_MS = 60_000;
const reload = () => window.location.reload();

/** What a person typed. Never a password, never a tick, nothing hidden. */
function typed(form: HTMLFormElement): Typed {
  return [...form.elements].flatMap((field) =>
    (field instanceof HTMLInputElement && !["password", "checkbox", "radio", "hidden", "file", "submit", "button"].includes(field.type)
      || field instanceof HTMLSelectElement || field instanceof HTMLTextAreaElement) && field.name && field.value
      ? [[field.name, field.value] as [string, string]] : []);
}

/** Returns what has no field in the form yet. */
function putBack(form: HTMLFormElement, values: Typed): Typed {
  const waiting: Typed = [];
  for (const [name, value] of values) {
    const field = form.elements.namedItem(name);
    if (!(field instanceof HTMLInputElement || field instanceof HTMLSelectElement || field instanceof HTMLTextAreaElement)) {
      waiting.push([name, value]);
      continue;
    }
    if (field.value === value || field instanceof HTMLInputElement && field.readOnly) continue;
    // React keeps its own value of a controlled field: set the element's, then tell it.
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!.call(field, value);
    field.dispatchEvent(new Event(field instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
  }
  return waiting;
}

/**
 * The sentence above the box when nothing was saved. A screen reader reads an alert when its text is put in, not when the
 * page already comes with it. `loaded`: the page came with it, so it is put in once more.
 */
export function TermsSentence({ className, loaded, children }: { className: string; loaded: boolean; children: string }) {
  const [round, setRound] = useState(0);
  useEffect(() => {
    if (!loaded) return;
    const timer = setTimeout(() => setRound(1), 100);
    return () => clearTimeout(timer);
  }, [loaded]);
  return <p className={className} role="alert" data-testid="terms-changed"><span key={round}>{children}</span></p>;
}

/**
 * For every form in which someone accepts a legal text. `served` is what the page got with the text's links; the form
 * sends `shown` back. When the server serves another text, nothing was saved: the form stays, the ticks are empty, and
 * what was typed is back, except passwords. The next click then sends the checksum of the current text.
 * After a release the server may not know this page's form any more: `reopen` then loads the page anew.
 */
export function useShownTerms<R extends TermsRefusal = TermsRefusal>(served: string, untick: () => void, reopen: (() => void) | null = reload) {
  const [current, setCurrent] = useState<R | null>(null);
  const [refused, setRefused] = useState(false);
  const [reopened, setReopened] = useState(false);
  const form = useRef<HTMLFormElement | null>(null);
  const waiting = useRef<Typed>([]);
  const fill = useCallback(() => {
    if (form.current && waiting.current.length) waiting.current = putBack(form.current, waiting.current);
  }, []);

  // A form of an earlier release: the page was loaded again, once, and what was typed waits for it here.
  const ref = useCallback((node: HTMLFormElement | null) => {
    form.current = node;
    if (!node) return;
    // A browser may bring a ticked box back when it loads a page again.
    for (const box of node.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')) box.checked = false;
    let draft: { page: string; values: Typed; ticked: boolean; at: number } | null = null;
    try {
      draft = JSON.parse(window.sessionStorage.getItem(DRAFT) ?? "null");
      window.sessionStorage.removeItem(DRAFT);
    } catch { /* no storage: the form is empty, nothing else */ }
    if (draft?.page !== window.location.pathname || !(Date.now() - draft.at < DRAFT_MS)) return;
    const { values, ticked } = draft;
    waiting.current = values;
    setTimeout(() => {
      fill();
      setReopened(ticked);
    });
  }, [fill]);

  /** For the part of a form that appears later: its fields get what was typed when they are there. */
  const later = useCallback((node: HTMLElement | null) => {
    if (node) setTimeout(fill);
  }, [fill]);

  const send = useCallback(async <T,>(action: () => Promise<T>): Promise<Exclude<T, TermsRefusal> | undefined> => {
    const values = form.current ? typed(form.current) : [];
    const ticked = Boolean(form.current?.querySelector('input[type="checkbox"]:checked'));
    setRefused(false);
    try {
      const result = await action();
      if (!isTermsRefusal(result)) return result as Exclude<T, TermsRefusal>;
      untick();
      setReopened(false);
      setCurrent(result as unknown as R);
      setRefused(true);
      const node = form.current;
      // React resets a form when its action has ended, so what was typed comes back after that.
      node?.addEventListener("reset", () => setTimeout(() => putBack(node, values)), { once: true });
      return undefined;
    } catch (error) {
      if (!reopen || !unstable_isUnrecognizedActionError(error)) throw error;
      try { window.sessionStorage.setItem(DRAFT, JSON.stringify({ page: window.location.pathname, values, ticked, at: Date.now() })); } catch { /* see above */ }
      reopen();
      // The button stays busy until the page is gone.
      return new Promise<never>(() => {});
    }
  }, [untick, reopen]);

  /** `current`: the texts of the last refusal, for the next click. `refusal`: only until that click.
   * `reopened`: the page was loaded again after a tick that wasn't saved. */
  return { ref, later, send, shown: current?.shown ?? served, current, refusal: refused ? current : null, reopened };
}
