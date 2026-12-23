/**
 * CoS, 2026-12-23: after a lease has ended, its bill, amounts, payment page and account are for the people who signed it, the
 * main tenant and the co-tenants. SQL for "the user signed this lease"; `lease` is the alias of public.leases.
 */
export const endedLeaseSigner = (lease: string, user: string) => `EXISTS (SELECT 1 FROM public.lease_parties sp JOIN public.contacts sc ON sc.org_id=sp.org_id AND sc.id=sp.contact_id
  WHERE sp.org_id=${lease}.org_id AND sp.lease_id=${lease}.id AND sp.role IN ('primary','co_tenant') AND sc.user_id=${user}::uuid AND sc.is_tenant AND sc.archived_at IS NULL)`;
