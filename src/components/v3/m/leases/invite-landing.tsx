"use client";
import { useEffect } from "react";
import { landOnInvite } from "./invite-landing-rules";

/** The lease page streams in after a click on 「邀請租客」, so the invitation card isn't there yet when the browser looks for
 * #tenant-invite. This goes to it once, when the card appears. */
export function InviteLanding() {
  useEffect(() => { landOnInvite(document, window.location.hash); }, []);
  return null;
}
