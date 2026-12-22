"use client";

import React, { useLayoutEffect } from "react";
import NextLink, { useLinkStatus } from "next/link";

export { useLinkStatus };

const STATUS_ID = "nav-status";
let pendingLinks = 0, announce: number | undefined, giveUp: number | undefined;

function clearPending() {
  window.clearTimeout(announce); window.clearTimeout(giveUp);
  document.documentElement.removeAttribute("data-nav-pending");
  const status = document.getElementById(STATUS_ID);
  if (status) status.textContent = "";
}

function showPending() {
  clearPending();
  document.documentElement.setAttribute("data-nav-pending", "");
  // Quick pages stay silent: Next already announces the new page's title.
  announce = window.setTimeout(() => {
    const status = document.getElementById(STATUS_ID);
    if (status) status.textContent = status.dataset.label ?? "";
  }, 400);
  // A navigation that never finishes must not leave the page looking busy.
  giveUp = window.setTimeout(clearPending, 20_000);
  // Browsers can bring this page back as it was after a full page load.
  window.addEventListener("pagehide", clearPending, { once: true });
}

/** The screen-reader line that LinkPending fills. The root layout renders it once. */
export function NavStatus({ label }: { label: string }) {
  return <div id={STATUS_ID} className="nav-status" role="status" data-label={label} />;
}

/** Nothing is loaded before a click, so the click itself must show at once that it was taken. */
function LinkPending() {
  const { pending } = useLinkStatus();
  useLayoutEffect(() => {
    if (!pending) return;
    pendingLinks += 1;
    showPending();
    // Runs when the page arrives, fails, or another link takes over.
    return () => { pendingLinks -= 1; if (!pendingLinks) clearPending(); };
  }, [pending]);
  // Renders nothing until then, so an idle link keeps its exact markup.
  return pending ? <span className="link-pending" aria-hidden="true" /> : null;
}

// App Router prefetches can run layouts and even set cookies. Wait for activation.
// React 19 passes the anchor ref through props along with the navigation handlers.
export default function Link({ children, ...props }: React.ComponentProps<typeof NextLink>) {
  return <NextLink {...props} prefetch={false}>{children}<LinkPending /></NextLink>;
}
