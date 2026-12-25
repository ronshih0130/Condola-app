"use client";

import React, { useState } from "react";

type Fetch = (input: string, init: RequestInit) => Promise<Response>;

/** One request at a time. Reloads when the photo is gone, and when a report sent it meanwhile, so the page shows what holds now. */
export function createPhotoRemover(deps: { fetch: Fetch; reload: () => void }) {
  let busy = false;
  return {
    async remove(token: string, photoId: string): Promise<"done" | "failed" | "busy"> {
      if (busy) return "busy";
      busy = true;
      try {
        const response = await deps.fetch("/api/vendor-jobs/case-photos/remove", {
          method: "POST", headers: { "content-type": "application/json" }, credentials: "same-origin", body: JSON.stringify({ token, photoId }),
        });
        const body = (await response.json().catch(() => null)) as { status?: string } | null;
        if (body?.status !== "removed" && body?.status !== "rejected_state") return "failed";
        deps.reload();
        return "done";
      } catch { return "failed"; } finally { busy = false; }
    },
  };
}

/**
 * VEN-29-AC4a 「移除」 beside a photo of the finished work that no report has sent. No question first: nobody else has it, and it can
 * be picked again. The photo's name describes the button, so a screen reader says which one.
 */
export function VendorPhotoRemove({ token, photoId, nameId, label, error, disabled = false }: {
  token: string; photoId: string; nameId: string; label: string; error: string; disabled?: boolean;
}) {
  const [state, setState] = useState<"idle" | "pending" | "failed">("idle");
  const [remover] = useState(() => createPhotoRemover({ fetch: (input, init) => fetch(input, init), reload: () => window.location.reload() }));
  async function remove() {
    setState("pending");
    const outcome = await remover.remove(token, photoId);
    // Done: the button stays off until the page has loaded again.
    if (outcome === "failed") setState("failed");
  }
  return <>
    <button type="button" className="v-case-text" aria-describedby={nameId} aria-busy={state === "pending"} disabled={disabled || state === "pending"}
      data-testid="vendor-photo-remove" onClick={() => void remove()}>{label}</button>
    {state === "failed" ? <div className="v-case-error" role="alert"><p>{error}</p></div> : null}
  </>;
}
