"use client";

import { useEffect, useState } from "react";
import { useFormStatus } from "react-dom";

/** A submit button that sends one id per press: disabled while sending, and a repeat of the same press carries the same id. */
export function OnceSubmit({ label, className, testId }: { label: string; className: string; testId?: string }) {
  const { pending } = useFormStatus();
  const [requestId, setRequestId] = useState("");
  // Made in the browser, so a page kept in the back button never offers an id that was already used.
  useEffect(() => {
    if (!pending) setRequestId(crypto.randomUUID());
  }, [pending]);
  return (
    <>
      <input type="hidden" name="requestId" value={requestId} readOnly />
      <button className={className} type="submit" disabled={pending} aria-busy={pending ? true : undefined} data-testid={testId}>
        {label}
      </button>
    </>
  );
}
