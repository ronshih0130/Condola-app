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

/** A live region must exist before its text changes, so it is added on the first click and kept. */
function statusLine() {
  let status = document.getElementById(STATUS_ID);
  if (!status) {
    status = document.createElement("div");
    status.id = STATUS_ID;
    status.className = "nav-status";
    status.setAttribute("role", "status");
    document.body.append(status);
  }
  return status;
}

function showPending() {
  clearPending();
  document.documentElement.setAttribute("data-nav-pending", "");
  // Quick pages stay silent: Next already announces the new page's title.
  statusLine();
  announce = window.setTimeout(() => {
    statusLine().textContent = document.documentElement.lang.startsWith("zh") ? "載入中" : "Loading";
  }, 400);
  // A navigation that never finishes must not leave the page looking busy.
  giveUp = window.setTimeout(clearPending, 20_000);
  // Browsers can bring this page back as it was after a full page load.
  window.addEventListener("pagehide", clearPending, { once: true });
}

/** Nothing is loaded before a click, so the click itself must show at once that it was taken.
 *  Memoized: a list re-render must not re-run this for every link. */
const LinkPending = React.memo(function LinkPending() {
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
});

// App Router prefetches can run layouts and even set cookies. Wait for activation.
// React 19 passes the anchor ref through props along with the navigation handlers.
export default function Link({ children, ...props }: React.ComponentProps<typeof NextLink>) {
  return <NextLink {...props} prefetch={false}>{children}<LinkPending /></NextLink>;
}
