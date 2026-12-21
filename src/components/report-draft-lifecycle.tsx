"use client";

import { useEffect } from "react";
import { reportDraftKey, sweepDrafts } from "./v3/tenant/pay-client";

type Account = { userId: string; orgId: string } | null;

/** F22: clear legacy persistent drafts, expired drafts and drafts outside the current account. */
export function clearOtherReportDrafts(account: Account) {
  try { sweepDrafts(localStorage, null); } catch { /* storage unavailable */ }
  try {
    const prefix = account ? reportDraftKey({ ...account, leaseId: "" }) : undefined;
    sweepDrafts(sessionStorage, null, prefix);
  } catch { /* storage unavailable */ }
}

export function clearReportDraftsOnLogout() {
  clearOtherReportDrafts(null);
  if (typeof BroadcastChannel !== "undefined") {
    const channel = new BroadcastChannel("condola:report-draft-logout");
    channel.postMessage("logout");
    channel.close();
  }
}

export function ReportDraftLifecycle({ userId, orgId }: { userId?: string; orgId?: string }) {
  useEffect(() => {
    clearOtherReportDrafts(userId && orgId ? { userId, orgId } : null);
    const channel = typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel("condola:report-draft-logout");
    if (channel) channel.onmessage = () => clearOtherReportDrafts(null);
    const onSubmit = (event: Event) => {
      const form = event.target;
      if (!(form instanceof HTMLFormElement)) return;
      const action = new URL(form.action, window.location.href);
      if (form.hasAttribute("data-report-draft-logout") || action.origin === window.location.origin && action.pathname === "/api/auth/sign-out") {
        clearReportDraftsOnLogout();
      }
    };
    document.addEventListener("submit", onSubmit, true);
    return () => {
      document.removeEventListener("submit", onSubmit, true);
      channel?.close();
    };
  }, [userId, orgId]);
  return null;
}
