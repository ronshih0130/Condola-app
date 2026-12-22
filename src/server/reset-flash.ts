import { cookieName, RESET_FLASH_COOKIE } from "@/lib/cookie-names";
import { appCookieOptions } from "./public-origin";

export { RESET_FLASH_COOKIE };

/** Long enough to render the confirmation, then the page clears it. */
const MAX_AGE_SECONDS = 60;

/** The address is not part of the URL, so it stays out of history and access logs. */
export function forgotSentLocation() {
  return "/forgot";
}

/** The confirmation does not include the address, so the cookie is only a flag. `withheld`: a test environment sent nothing. */
export function resetFlashCookie(withheld = false) {
  return {
    name: cookieName(RESET_FLASH_COOKIE),
    value: withheld ? "withheld" : "1",
    options: appCookieOptions({ path: "/forgot", maxAge: MAX_AGE_SECONDS }),
  };
}

/** Any other non-empty value shows the same sentence. The cookie is cleared immediately after. */
export function resetFlashDisplay(value: string | undefined) {
  return { sent: (value ?? "").trim().length > 0, withheld: value === "withheld", clearCookie: true as const };
}
