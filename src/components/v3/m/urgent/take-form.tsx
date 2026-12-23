"use client";

import React, { useActionState } from "react";
import { actionTakeUrgent } from "@/server/helper-urgent-actions";

/** One 「接手急件」 button. A failed save keeps the button and says so in place. */
export function UrgentTakeForm({ itemId, label, error }: { itemId: string; label: string; error: string }) {
  const [state, action, pending] = useActionState(actionTakeUrgent, { failed: false });
  return <form action={action}>
    <input type="hidden" name="itemId" value={itemId} />
    <button className="btn pri" type="submit" disabled={pending} data-testid="urgent-take">{label}</button>
    {state.failed && <p role="alert">{error}</p>}
  </form>;
}
