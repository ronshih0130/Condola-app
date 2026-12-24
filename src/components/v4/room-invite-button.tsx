"use client";

import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import type { Locale } from "@/i18n";
import { mgt172Copy } from "@/i18n/lanes/brand-v3-mgt172";
import { ToastRegion, type ToastMessage } from "../v3/kit/toast";
import { RoomInvitePanel } from "../v3/m/properties/room-invite-panel";

/** The room's invitation, unchanged. Its toast sits on the page itself, because a 4.0 region keeps fixed boxes inside it. */
export function RoomInviteButtonV4({ locale, ...invite }: { targetId: string; place: string; callingCode?: string; locale: Locale }) {
  const [toast, setToast] = useState<ToastMessage | null>(null), [ready, setReady] = useState(false);
  useEffect(() => setReady(true), []);
  return <><RoomInvitePanel {...invite} locale={locale} onQueued={email => setToast({ id: Date.now(), text: mgt172Copy(locale).inviteSent.replace("{email}", email) })} />
    {ready ? createPortal(<ToastRegion toast={toast} onDone={() => setToast(null)} />, document.body) : null}</>;
}
