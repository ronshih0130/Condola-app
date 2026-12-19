-- F20 / Ron 2026-12-19: lease membership permits shared lease balance and
-- repair reads. It does not authorize another party's payment or signature rows.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- Used by the policies below, including lease_parties itself. The definer
-- avoids recursive RLS and requires the exact organization, lease and contact.
CREATE FUNCTION app.f20_owns_lease_party(p_org uuid, p_lease uuid, p_contact uuid)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT app.esign_context_matches(p_org) AND EXISTS (
    SELECT 1
      FROM public.lease_parties lp
      JOIN public.contacts c ON c.org_id = lp.org_id AND c.id = lp.contact_id
     WHERE lp.org_id = p_org AND lp.lease_id = p_lease AND lp.contact_id = p_contact
       AND c.user_id = auth.uid() AND c.archived_at IS NULL
  )
$$;
REVOKE ALL ON FUNCTION app.f20_owns_lease_party(uuid, uuid, uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION app.f20_owns_lease_party(uuid, uuid, uuid) TO authenticated;

ALTER POLICY tenant_parties_read ON public.lease_parties USING (
  app.f20_owns_lease_party(org_id, lease_id, contact_id)
);

ALTER POLICY tenant_sig_read ON public.lease_signatures USING (
  app.f20_owns_lease_party(org_id, lease_id, contact_id)
);

-- A legacy tenant report can lack a payer contact. In that case the submitting
-- user is its only identifiable subject, and must still belong to this lease.
-- A non-null payer takes precedence over submitted_by.
ALTER POLICY tenant_payments_read ON public.payments USING (
  app.f20_owns_lease_party(org_id, lease_id, payer_contact_id)
  OR (
    payer_contact_id IS NULL AND source = 'tenant_portal' AND submitted_by = auth.uid()
    AND app.esign_context_matches(org_id) AND app.is_lease_tenant(lease_id)
  )
);
-- tenant_pay_alloc_read already selects through payments with RLS applied.

-- An addressed invoice also carries a party reference. Unaddressed lease bills
-- without party-specific electronic invoice identifiers remain readable.
ALTER POLICY tenant_invoice_read ON public.invoices USING (
  status <> 'draft' AND app.esign_context_matches(org_id) AND app.is_lease_tenant(lease_id)
  AND (
    app.f20_owns_lease_party(org_id, lease_id, bill_to_contact_id)
    OR (
      bill_to_contact_id IS NULL AND einvoice_number IS NULL AND einvoice_random_code IS NULL
      AND einvoice_carrier_id IS NULL AND einvoice_buyer_ubn IS NULL
    )
  )
);
-- tenant_invoice_lines_read already selects through invoices with RLS applied.

-- One lease-wide projection, independent of the row policies. Pending is an
-- aggregate used to compute the B-087 reportable remainder. The rejection
-- predicate describes only the caller's own eligibility to re-report (TEN-51).
-- No party IDs, payment IDs, invoice IDs, references, or signature data escape.
-- All three facts come from a single statement/snapshot. No row for an
-- unauthorized lease (or incompatible invoice currencies).
CREATE FUNCTION app.f20_lease_due(p_org uuid, p_lease uuid)
RETURNS TABLE (balance_minor numeric, pending_minor numeric, can_re_report boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT bills.balance_minor, waiting.pending_minor,
    l.status IN ('active', 'pending_signature') AND bills.balance_minor > 0
    AND waiting.pending_minor = 0 AND coalesce((
      SELECT p.submitted_by = auth.uid() AND (
        p.payer_contact_id IS NULL OR EXISTS (
          SELECT 1
            FROM public.lease_parties lp
            JOIN public.contacts c ON c.org_id = lp.org_id AND c.id = lp.contact_id
           WHERE lp.org_id = p.org_id AND lp.lease_id = p.lease_id
             AND lp.contact_id = p.payer_contact_id
             AND lp.role IN ('primary', 'co_tenant', 'occupant')
             AND c.user_id = auth.uid() AND c.is_tenant AND c.archived_at IS NULL
        )
      )
      FROM public.payments p
      WHERE p.org_id = l.org_id AND p.lease_id = l.id
        AND p.source = 'tenant_portal' AND p.status = 'rejected'
      ORDER BY p.submitted_at DESC, p.id DESC
      LIMIT 1
    ), false)
  FROM public.leases l
  CROSS JOIN LATERAL (
    SELECT coalesce(sum(i.balance_minor), 0) AS balance_minor
      FROM public.invoices i
     WHERE i.org_id = l.org_id AND i.lease_id = l.id
       AND i.status IN ('open', 'partially_paid')
  ) bills
  CROSS JOIN LATERAL (
    SELECT coalesce(sum(p.amount_minor), 0) AS pending_minor
      FROM public.payments p
     WHERE p.org_id = l.org_id AND p.lease_id = l.id
       AND p.source = 'tenant_portal' AND p.status = 'submitted'
  ) waiting
  WHERE l.org_id = p_org AND l.id = p_lease AND l.status <> 'draft'
    AND app.esign_context_matches(l.org_id) AND app.is_lease_tenant(l.id)
    AND NOT EXISTS (
      SELECT 1 FROM public.invoices i
      WHERE i.org_id = l.org_id AND i.lease_id = l.id
        AND i.status <> 'draft' AND i.currency <> l.currency
    )
$$;
REVOKE ALL ON FUNCTION app.f20_lease_due(uuid, uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION app.f20_lease_due(uuid, uuid) TO authenticated;

COMMIT;
