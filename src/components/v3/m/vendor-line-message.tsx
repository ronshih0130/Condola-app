import React from "react";
import type { Locale } from "../../../i18n";
import { vendorLineConnectCopy } from "../../../i18n/lanes/brand-v3-vendor-line-connect";
import type { VendorLineMessage } from "../../../server/line/vendor-staff";

/** VEN-33-AC5: what the company reads about the LINE message of a job, instead of the sentence that nothing is sent. */
export function VendorLineMessageLines({ locale, message, vendor }: { locale: Locale; message: VendorLineMessage; vendor: string }) {
  const copy = vendorLineConnectCopy(locale), sent = message === "sent" || message === "sentFirst";
  return <div role="status" data-testid="vendor-line-message" data-state={message}>
    <p>{(sent ? copy.sent : message === "refused" ? copy.notSent : copy.unknown).replace("{vendor}", () => vendor)}</p>
    {message === "sentFirst" ? <p>{copy.check}</p> : null}
  </div>;
}
