"use client";

import React, { useState } from "react";
import { ToastRegion } from "../../kit/toast";
import { propertyNewCopy } from "../../../../i18n/lanes/brand-v3-property-new";

/** B-042b → R41-PROP-NEW: 「已建立 {物件}」 once, on the landing after create (package §3; §6.2 toast). */
export function PropertyCreatedToast({ name }: { name: string }) {
  const [toast, setToast] = useState<{ id: string; text: string } | null>({ id: "b042b-created", text: propertyNewCopy.created.replace("{物件}", name) });
  return <>
    {/* eslint-disable-next-line @next/next/no-css-tags */}
    <link rel="stylesheet" href="/brand/v3/components.css" />
    <div data-testid="b042b-created-toast"><ToastRegion toast={toast} onDone={() => setToast(null)} /></div>
  </>;
}
