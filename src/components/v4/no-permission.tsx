import { brandV3NotificationsCopy } from "@/i18n/lanes/brand-v3-notifications";
import type { Locale } from "@/i18n";

/** wave6 `d-noti-denied`: a colleague opened a page their role may not see. Its own file, so that settings and the staff pages need no other 4.0 page. */
export function NoPermissionV4({ locale, homeHref }: { locale: Locale; homeHref: string }) {
  const copy = brandV3NotificationsCopy(locale);
  return <div className="b4"><div className="b4-region"><div className="b4-empty" data-testid="no-permission-v4"><h1 className="b4-h1">{copy.deniedTitle}</h1>
    <p>{copy.staffDenied}</p><a className="b4-btn" href={homeHref}>{copy.home}</a></div></div></div>;
}
