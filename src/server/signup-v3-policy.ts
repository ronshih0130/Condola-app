/** MGT-159 AC1/AC2: acquisition is global, strict boolean, fail closed. */
export function signupFlagValue(value: unknown): boolean {
  return typeof value === "object" && value !== null && "enabled" in value && value.enabled === true;
}
export function maskSignupEmail(email: string): string {
  const at = email.lastIndexOf("@");
  return at > 0 ? `${email[0]}***${email.slice(at)}` : "***";
}
export function firmContinuation(cohort: boolean, enabled: boolean): "v3" | "legacy" | "start" | "unavailable" {
  return cohort ? enabled ? "v3" : "unavailable" : enabled ? "start" : "legacy";
}
