import type { Locale } from "..";

/** R10-SIGNIN-LINE (hub screens.md, MGT-155): the divider between the two ways to sign in. */
export function brandV4LoginCopy(locale: Locale) {
  return { or: locale === "en" ? "or" : "或" };
}
