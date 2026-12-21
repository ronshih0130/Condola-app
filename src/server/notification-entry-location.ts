import { resolveEntryLocation } from "./consent-gate";
import { sameAppPath } from "./public-origin";

const NOTIFICATIONS_PATH = "/vendor-account/notifications";

/** PLT-55-AC13: a vendor account has no portal session. Reuse its established
 * identity/consent admission with the canonical notifications destination.
 */
export async function resolveEntryLocationForNotifications(
  next: string | null, session: { userId: string; kind: string } | null,
  resolve = resolveEntryLocation,
) {
  const safe = sameAppPath(next);
  if (session || safe.split(/[?#]/, 1)[0] !== NOTIFICATIONS_PATH) {
    return resolve(next, session);
  }
  const location = await resolve("/vendor-account", session);
  if (location === "/vendor-account") return NOTIFICATIONS_PATH;

  // Only rewrite the canonical vendor admission redirects, with a fixed destination.
  try {
    const url = new URL(location, "https://internal.invalid");
    if ((url.pathname === "/login" || url.pathname === "/consent") &&
        url.searchParams.get("next") === "/vendor-account") {
      url.searchParams.set("next", NOTIFICATIONS_PATH);
      return url.pathname + url.search;
    }
  } catch {
    // Preserve any unrecognized delegate location.
  }
  return location;
}
