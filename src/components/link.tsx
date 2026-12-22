"use client";

import React, { useLayoutEffect } from "react";
import NextLink, { useLinkStatus } from "next/link";

export { useLinkStatus };

let pendingLinks = 0;

/** Nothing is loaded before a click, so the click itself must show at once that it was taken. */
function LinkPending() {
  const { pending } = useLinkStatus();
  useLayoutEffect(() => {
    if (!pending) return;
    const root = document.documentElement;
    pendingLinks += 1;
    root.setAttribute("data-nav-pending", "");
    return () => {
      pendingLinks -= 1;
      if (!pendingLinks) root.removeAttribute("data-nav-pending");
    };
  }, [pending]);
  // Renders nothing until then, so an idle link keeps its exact markup.
  return pending ? <span className="link-pending" aria-hidden="true" /> : null;
}

// App Router prefetches can run layouts and even set cookies. Wait for activation.
// React 19 passes the anchor ref through props along with the navigation handlers.
export default function Link({ children, ...props }: React.ComponentProps<typeof NextLink>) {
  return <NextLink {...props} prefetch={false}>{children}<LinkPending /></NextLink>;
}
