import { assertCustomAuthorityOn } from "../b017-custom-role-governance";
import type { Connection } from "./repo";
import type { Session } from "../types";
import type { SendInput3 } from "./v3";
import { EsignDenied, EsignUnavailable, esignEnabled, requireEsign, requireManagement, requireEsignOrganization } from "./access";
import { requireSelfManagingSigner } from "./self-signer3";
import { signingDeadline3 } from "./deadline3";

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
export const WIZARD_TENANT = "wizard:tenant";
export function validateForeignKeys(keys: readonly string[], newTenant = false) {
  if (!Array.isArray(keys) || keys.some(id => typeof id !== "string" || (!uuid.test(id) && !(newTenant && id === WIZARD_TENANT))))
    throw new EsignDenied("Unavailable");
}

/** MGT-158-AC24: read-only eligibility and deadline checks for both entry paths. */
export async function validateSigningEligibility(c: Connection, session: Session, input: Omit<SendInput3, "leaseId">, readFacts: () => Promise<{ tenants: number; owners: number }>) {
  await assertCustomAuthorityOn(c, session, "leases.edit");
  const org = await c.query<{ v3: boolean }>("SELECT app.org_brand_v3_effective($1::uuid) AS v3", [session.orgId]);
  if (org.rows[0]?.v3 !== true) throw new EsignUnavailable("3.0 signing unavailable");
  // This org-only check does not read a lease id (no lease exists on create).
  await requireSelfManagingSigner(c, session, {...input, leaseId: ""});
  await signingDeadline3(c, session.orgId, input.signBy, new Date().toISOString());
  const facts = await readFacts();
  if (facts.tenants < 1) throw new EsignDenied("Tenant required");
  if (input.pair === "owner_tenant" && facts.owners < 1) throw new EsignDenied("Owner required");
  if (input.pair === "company_tenant") {
    const signer = input.companySignerId ?? session.userId;
    const ok = await c.query<{ ok: boolean }>("SELECT app.b001s3a_company_signer_ok($1::uuid,$2::uuid) AS ok", [session.orgId, signer]);
    if (ok.rows[0]?.ok !== true) throw new EsignDenied("Signer not eligible: company");
  }
}

/** MGT-172 Rule 6: validate prospective parties before even linking the tenant. */
export async function validateWizardSigning(c: Connection, session: Session, input: Omit<SendInput3,"leaseId">,
  target: { propertyId: string; tenantContactId: string; coTenants: string[] }) {
  // Availability is not a party refusal. A create racing the e-sign kill switch or
  // org rollout keeps the lease and settles the existing post-commit "unavailable"
  // outcome (#486 AC9, round 7). Rule A covers the party/signer refusals below.
  if (!esignEnabled()) return;
  requireEsign(session);
  requireManagement(session);
  try { await requireEsignOrganization(c, session, false); }
  catch (error) { if (error instanceof EsignUnavailable) return; throw error; }
  const ids = [...new Set([...(target.tenantContactId ? [target.tenantContactId] : []), ...target.coTenants].map(id => id.toLowerCase()))];
  const tenants = await c.query<{ id: string }>(
    "SELECT id::text FROM contacts WHERE org_id=$1 AND id=ANY($2::uuid[]) AND is_tenant AND archived_at IS NULL", [session.orgId, ids]);
  if (tenants.rows.length !== ids.length) throw new EsignDenied("Tenant required");
  const owners = await c.query<{ id: string }>(
    `SELECT DISTINCT c.id::text FROM property_owners po JOIN contacts c ON c.id=po.owner_contact_id AND c.org_id=po.org_id
       JOIN organizations o ON o.id=po.org_id
      WHERE po.property_id=$1 AND po.org_id=$2 AND c.archived_at IS NULL
        AND po.effective_from <= (clock_timestamp() AT TIME ZONE o.timezone)::date
        AND (po.effective_to IS NULL OR po.effective_to > (clock_timestamp() AT TIME ZONE o.timezone)::date)`, [target.propertyId, session.orgId]);
  await validateSigningEligibility(c, session, input, async () => ({tenants: tenants.rows.length + (target.tenantContactId ? 0 : 1), owners: owners.rows.length}));
  // Phase 2 uses these same org-scoped identity facts for the company signer.
  // On a prospective create, refuse this AC24 case before the lease transaction writes.
  if (input.pair === "company_tenant") {
    const identity = await c.query<{login_email: string | null; line_linked: boolean}>(
      "SELECT login_email, line_linked FROM app.b001s3a_signer_facts($1::uuid,$2::uuid)",
      [session.orgId, input.companySignerId ?? session.userId]);
    if (!identity.rows[0]?.login_email && !identity.rows[0]?.line_linked) throw new EsignDenied("Signer not eligible: company");
  }
  validateForeignKeys(input.foreign, !target.tenantContactId);
  const allowed = new Set([...ids, ...(!target.tenantContactId ? [WIZARD_TENANT] : []),
    ...(input.pair === "owner_tenant" ? owners.rows.map(row => row.id) : [(input.companySignerId ?? session.userId).toLowerCase()])]);
  if (input.foreign.some(id => !allowed.has(id.toLowerCase()))) throw new EsignDenied("Unavailable");
}
