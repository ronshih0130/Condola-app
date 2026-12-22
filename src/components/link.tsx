"use client";

import React from "react";
import NextLink from "next/link";

export { useLinkStatus } from "next/link";

// App Router prefetches can run layouts and even set cookies. Wait for activation.
// React 19 passes the anchor ref through props along with the navigation handlers.
export default function Link(props: React.ComponentProps<typeof NextLink>) {
  return <NextLink {...props} prefetch={false} />;
}
