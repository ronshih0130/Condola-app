import type { cookies } from "next/headers";
import { cookieName, SIGNUP_PASSWORD_COOKIE, SIGNUP_PROOF_COOKIE } from "@/lib/cookie-names";
import { appCookieOptions } from "./public-origin";
import { SIGNUP_PASSWORD_MINUTES, SIGNUP_PROOF_SECONDS } from "./signup-proof";

/** What a browser keeps between the sign-up and its confirmation (signup-proof.ts). Both are for the server only. */
type Jar = Awaited<ReturnType<typeof cookies>>;

export function keepSignupProof(jar: Jar, proof: string | undefined) {
  if (proof) jar.set(cookieName(SIGNUP_PROOF_COOKIE), proof, appCookieOptions({ maxAge: SIGNUP_PROOF_SECONDS }));
}
export const signupProofOf = (jar: Jar) => jar.get(cookieName(SIGNUP_PROOF_COOKIE))?.value;

export function keepSignupTicket(jar: Jar, ticket: string) {
  jar.set(cookieName(SIGNUP_PASSWORD_COOKIE), ticket, appCookieOptions({ maxAge: SIGNUP_PASSWORD_MINUTES * 60 }));
}
export const signupTicketOf = (jar: Jar) => jar.get(cookieName(SIGNUP_PASSWORD_COOKIE))?.value ?? "";

/** The sign-up is confirmed: neither is needed any more. */
export function clearSignupBrowser(jar: Jar) {
  for (const name of [cookieName(SIGNUP_PROOF_COOKIE), cookieName(SIGNUP_PASSWORD_COOKIE)]) {
    if (jar.get(name)) jar.set(name, "", appCookieOptions({ maxAge: 0 }));
  }
}
