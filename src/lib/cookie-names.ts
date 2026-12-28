// These are stable keys, including for header parsers and local fixtures.
// Resolve the wire name at the request boundary, never at module evaluation.
export const SESSION_COOKIE = "condola_session";
export const CHALLENGE_COOKIE = "condola_challenge";
export const ENV_COOKIE = "condola_env";
export const ORG_COOKIE = "condola_org";
export const TENANT_FOCUS_COOKIE = "condola_tenant_focus";
export const BACKUP_COOKIE = "condola_backup";
export const PORTAL_ROLE_COOKIE = "condola_portal_role";
export const LEASE_COOKIE = "condola_lease";
export const PERSONA_COOKIE = "condola_persona";
export const RESET_FLASH_COOKIE = "condola_reset_flash";
export const NOTICE_COOKIE = "condola_notice";
export const UNIT_QR_COOKIE = "condola_unit_qr";
export const LINE_BROWSER_COOKIE = "condola_line_browser";
export const LINE_CSRF_COOKIE = "condola_line_csrf";
export const LINE_FLOW_COOKIE = "condola_line_flow";
export const LINE_JOIN_RECOVERY_COOKIE = "condola_line_join_recovery";
export const LINE_PKCE_COOKIE = "condola_line_pkce";
export const LINE_TICKS_COOKIE = "condola_line_ticks";
export const LINE_SUBJECT_COOKIE = "condola_line_subject";
export const LINE_JOB_COOKIE = "condola_line_job";
export const LINE_EXTERNAL_COOKIE = "condola_line_external";
export const LINE_JOINED_COOKIE = "condola_line_joined";
export const STAFF_LINE_COOKIE = "condola_staff_line";
export const JOIN_CODE_COOKIE = "condola_join_code";
export const SIGNUP_PROOF_COOKIE = "condola_signup_proof";
export const SIGNUP_PASSWORD_COOKIE = "condola_signup_password";
export const ESIGN_LINE_COOKIES = {
  handle: "condola_esign_line_flow", browser: "condola_esign_line_browser",
  csrf: "condola_esign_line_csrf", verifier: "condola_esign_line_pkce",
} as const;

const scoped = new Set<string>([
  SESSION_COOKIE, CHALLENGE_COOKIE, ENV_COOKIE, ORG_COOKIE, TENANT_FOCUS_COOKIE, BACKUP_COOKIE,
  PORTAL_ROLE_COOKIE, LEASE_COOKIE, PERSONA_COOKIE, RESET_FLASH_COOKIE, NOTICE_COOKIE, UNIT_QR_COOKIE,
  LINE_BROWSER_COOKIE, LINE_CSRF_COOKIE, LINE_FLOW_COOKIE, LINE_JOIN_RECOVERY_COOKIE, LINE_PKCE_COOKIE, LINE_TICKS_COOKIE,
  LINE_SUBJECT_COOKIE,
  LINE_JOB_COOKIE, LINE_EXTERNAL_COOKIE, LINE_JOINED_COOKIE, STAFF_LINE_COOKIE, JOIN_CODE_COOKIE, SIGNUP_PROOF_COOKIE, SIGNUP_PASSWORD_COOKIE, ...Object.values(ESIGN_LINE_COOKIES),
]);

// OpenNext can load the module before the Worker has populated process.env.
export function isStaging() {
  return process.env.CONDOLA_ENV === "staging";
}

export function cookieName(key: string) {
  return isStaging() && scoped.has(key) ? `staging_${key}` : key;
}

/** Vendor header reads preserve first-match, undecoded values. LINE separately rejects duplicates. */
export function cookieFrom(request: Request, key: string) {
  const name = cookieName(key);
  return request.headers.get("cookie")?.split(";").map(part => part.trim()).find(part => part.startsWith(`${name}=`))?.slice(name.length + 1);
}

/** For page code: the names the browser needs, chosen on the server. */
export const joinedNoticeCookieName = () => cookieName(LINE_JOINED_COOKIE);
/** Undefined outside staging, so production markup stays as it was and the browser uses the default. */
export const stagingCsrfCookieName = () => isStaging() ? cookieName(LINE_CSRF_COOKIE) : undefined;
export const defaultCsrfCookieName = LINE_CSRF_COOKIE;
