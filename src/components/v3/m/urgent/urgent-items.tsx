import React from "react";
import Link from "@/components/link";
import { errorText } from "@/i18n/errors";
import { makeT, type Locale } from "@/i18n";
import { helperUrgentCopy as copy } from "@/i18n/lanes/line-helper";
import { notificationAgo } from "@/lib/notification-ago";
import { FlowError, logServerError } from "@/server/errors";
import { helperUrgentAudience, readUrgentItems, type UrgentItem } from "@/server/helper-urgent";
import { displaySampleName } from "@/server/sandbox-data";
import type { Session } from "@/server/types";
import { UrgentTakeForm } from "./take-form";

/** PLT-65: urgent items on 今天 and 通知. null = the read failed; that is said, never shown as "nothing urgent". */
export function UrgentItems({ items, locale, now }: { items: UrgentItem[] | null; locale: Locale; now: Date }) {
  if (items && !items.length) return null;
  const error = errorText(makeT(locale), "errors.generic");
  const waiting = !items || items.some(item => !item.taken);
  // eslint-disable-next-line @next/next/no-css-tags
  return <><link rel="stylesheet" href="/brand/v3/helper-urgent.css" />
    <section className="card v3-urgent" data-testid="urgent-items" aria-labelledby="urgent-items-title">
      <h2 id="urgent-items-title">{waiting ? copy.title : copy.taken}</h2>
      {items ? <ul>{items.map(item => <li key={item.id} data-taken={item.taken}>
        <div className="v3-urgent-main"><strong>{displaySampleName(item.place)}</strong>
          <span>{[item.word, notificationAgo(item.since, now, null, locale), item.taken ? copy.taken : copy.waiting].filter(Boolean).join("・")}</span></div>
        <div className="v3-urgent-actions">
          {!item.taken && <UrgentTakeForm itemId={item.id} label={copy.take} error={error} />}
          <Link className="btn o" href={`/m/leases/${item.leaseId}`}>{copy.open}</Link>
        </div>
      </li>)}</ul> : <p role="alert">{error}</p>}
    </section></>;
}

/** Nothing is read unless this is staging, a manager, and the company flag is on. `read`: 今天 has the list already. */
export async function UrgentItemsSection({ session, read = readUrgentItems }: { session: Session; read?: typeof readUrgentItems }) {
  if (!helperUrgentAudience(session)) return null;
  let items: UrgentItem[] | null;
  try {
    items = await read(session);
    if (!items) return null;
  } catch (error) {
    // A custom role without repairs sees nothing, as on the repair pages. Any other failure is said in place.
    if (error instanceof FlowError && error.key === "errors.forbidden") return null;
    logServerError("helper_urgent_list", error);
    items = null;
  }
  return <UrgentItems items={items} locale={session.locale} now={new Date()} />;
}
