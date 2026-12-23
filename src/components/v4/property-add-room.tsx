"use client";

import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import type { Locale } from "@/i18n";
import { mgt179Copy } from "@/i18n/lanes/brand-v3-mgt179";
import type { Mgt179AddRoom } from "@/server/mgt179-room-new-rules";
import { ToastRegion, type ToastMessage } from "../v3/kit/toast";
import { Mgt179AddRoomEntry } from "../v3/m/properties/room-new";

/** MGT-179 「新增房間」, unchanged. Its toast sits on the page itself, because a 4.0 region keeps fixed boxes inside it. */
export function PropertyAddRoomV4({ data, locale }: { data: Mgt179AddRoom; locale: Locale }) {
  const [toast, setToast] = useState<ToastMessage | null>(null), [ready, setReady] = useState(false);
  useEffect(() => setReady(true), []);
  return <><Mgt179AddRoomEntry data={data} locale={locale} onCreated={label => setToast({ id: Date.now(), text: mgt179Copy.created.replace("{房間}", () => label) })} />
    {ready ? createPortal(<ToastRegion toast={toast} onDone={() => setToast(null)} />, document.body) : null}</>;
}
