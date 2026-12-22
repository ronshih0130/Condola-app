"use client";

import React from "react";
import { useLinkStatus } from "@/components/link";

/** Must be rendered inside the Link whose navigation it describes. */
export function PropertyEntryStatus({ label, working }: { label: string; working: string }) {
  const { pending } = useLinkStatus();
  return pending ? <span data-property-entry-pending aria-busy="true" role="status">{working}</span> : label;
}
