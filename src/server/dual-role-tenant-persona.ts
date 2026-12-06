/** DR-1: request intent only. A cookie or an arbitrary endpoint query never selects a persona. */
export function tenantPersonaRequested(path: string, portal?: string | null, mode?: string | null): boolean {
  return path === "/t" || path.startsWith("/t/")
    || portal === "tenant" && (path === "/login" || path === "/liff" && mode === "manage");
}

/** Fail closed, including an absent expiry; the seeded flag is deliberately unusable. */
export function dualRoleTenantEnabled(value: unknown, flags: unknown, orgId: string, now = Date.now()): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)
    || !flags || typeof flags !== "object" || Array.isArray(flags)) return false;
  const g = value as Record<string, unknown>;
  const expiry = g.expires_at;
  const parts = typeof expiry === "string" ? /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.exec(expiry) : null;
  if (!parts || +parts[2] < 1 || +parts[2] > 12 || +parts[3] < 1
    || +parts[3] > new Date(Date.UTC(+parts[1], +parts[2], 0)).getUTCDate()
    || +parts[4] > 23 || +parts[5] > 59 || +parts[6] > 59) return false;
  return g.enabled === true && Array.isArray(g.allowed_org_ids)
    && g.allowed_org_ids.every(id => typeof id === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id))
    && g.allowed_org_ids.includes(orgId)
    && typeof expiry === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(expiry)
    && Number.isFinite(Date.parse(expiry)) && Date.parse(expiry) > now
    && (flags as Record<string, unknown>).dual_role_tenant_persona === true;
}
