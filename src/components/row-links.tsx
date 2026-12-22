"use client";

import React from "react";

// Keep Next's routing, scroll options and drawer focus capture on the real link.
// A forwarded click bubbles here too, so always leave interactive targets alone.
export function followRowLink(event: React.MouseEvent<HTMLTableSectionElement>) {
  if (event.defaultPrevented || event.button !== 0 ||
      event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;

  const target = event.target as Element;
  const row = target.closest("tr");
  if (!row || row.parentNode !== event.currentTarget) return;
  const control = target.closest("a,button,input,select,textarea,label,summary,menu,dialog,[contenteditable],[tabindex],[role=menu],[role=button],[role=dialog]");
  if (control?.closest("tr") === row) return;
  const selection = row.ownerDocument.getSelection();
  if (selection && !selection.isCollapsed) return;

  const link = row.querySelector<HTMLAnchorElement>("a[data-row-link][href], a.hit[href]");
  if (link?.closest("tr") !== row) return;
  // A drawer returns focus to whatever opened it, so the link must hold focus first.
  link.focus({ preventScroll: true });
  link.click();
}

export function LinkedRows({ children }: { children: React.ReactNode }) {
  return <tbody onClick={followRowLink}>{children}</tbody>;
}
