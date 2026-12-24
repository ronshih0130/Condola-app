"use client";

import { useEffect } from "react";

function isField(value: EventTarget | null): value is HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement {
  return value instanceof HTMLInputElement || value instanceof HTMLTextAreaElement || value instanceof HTMLSelectElement;
}

/**
 * One answer completes a radio group, but the browser reports every radio in it as missing, so each one gets the
 * message. A message left on a radio that isn't chosen would keep the form from ever being sent.
 */
function clearMessage(field: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement) {
  field.setCustomValidity("");
  if (!(field instanceof HTMLInputElement) || field.type !== "radio" || !field.name) return;
  for (const other of document.getElementsByName(field.name)) {
    if (other instanceof HTMLInputElement && other.type === "radio" && other.form === field.form) other.setCustomValidity("");
  }
}

/** Browser locale owns the native required tooltip. Set the product message before it is shown: the field's own `data-required-message`, or the general one. */
export function RequiredValidity({ message }: { message: string }) {
  useEffect(() => {
    const onInvalid = (event: Event) => {
      if (!isField(event.target) || !event.target.validity.valueMissing) return;
      event.target.setCustomValidity(event.target.dataset.requiredMessage || message);
    };
    const onInput = (event: Event) => {
      if (isField(event.target)) clearMessage(event.target);
    };
    document.addEventListener("invalid", onInvalid, true);
    document.addEventListener("input", onInput, true);
    return () => {
      document.removeEventListener("invalid", onInvalid, true);
      document.removeEventListener("input", onInput, true);
    };
  }, [message]);
  return null;
}
