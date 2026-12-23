-- MGT-204-AC7 (hub 04-journeys/user-stories.md; CoS, 2026-12-23): a running lease has one bill, and everybody who signed the
-- lease reads the same state of it. The bill is addressed to one of them, and tenant_invoice_read shows it to that person only.
--
-- For another signer this returns one row about the lease's bills together: the state, the month and the due date. The amount
-- and what waits come from app.f20_lease_due, as before. No invoice, number, line, addressed person, payment or report is
-- returned, and nothing at all to an occupant, a guarantor, or somebody who can read every bill of the lease anyway. Only while
-- the lease is active: one that waits for signatures, was cancelled, or has ended gives nothing.
--   state   due | partial (part of it is confirmed as paid) | paid (nothing is open and the last bill was paid)
--   month   the bill's month; NULL while bills of several months are open
--   due_on  the earliest due date still open; NULL when paid
-- It writes nothing and changes no policy.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

CREATE FUNCTION app.signer_lease_bill(p_org uuid, p_lease uuid)
RETURNS TABLE (state text, month text, due_on date)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT CASE WHEN b.balance <= 0 THEN 'paid' WHEN b.paid > 0 THEN 'partial' ELSE 'due' END,
    CASE WHEN b.balance <= 0 THEN b.paid_month WHEN b.months = 1 THEN b.open_month END,
    CASE WHEN b.balance > 0 THEN b.due_on END
  FROM public.leases l
  CROSS JOIN LATERAL (
    SELECT coalesce(sum(i.balance_minor) FILTER (WHERE i.is_open), 0) AS balance,
      coalesce(sum(i.paid_minor) FILTER (WHERE i.is_open), 0) AS paid,
      count(*) FILTER (WHERE i.is_open) AS open_bills,
      count(DISTINCT i.ym) FILTER (WHERE i.is_open) AS months,
      min(i.ym) FILTER (WHERE i.is_open) AS open_month,
      min(i.due_date) FILTER (WHERE i.is_open AND i.balance_minor > 0) AS due_on,
      max(i.ym) FILTER (WHERE i.status = 'paid') AS paid_month,
      coalesce(bool_or(i.bill_to_contact_id IS NOT NULL
        AND NOT app.f20_owns_lease_party(l.org_id, l.id, i.bill_to_contact_id)), false) AS addressed_to_another
    FROM (
      SELECT x.*, x.status IN ('open', 'partially_paid') AS is_open, to_char(coalesce(x.period_start, x.due_date), 'YYYY-MM') AS ym
        FROM public.invoices x
       WHERE x.org_id = l.org_id AND x.lease_id = l.id AND x.status IN ('open', 'partially_paid', 'paid')
    ) i
  ) b
  WHERE l.org_id = p_org AND l.id = p_lease AND l.status = 'active'
    AND app.esign_context_matches(l.org_id) AND app.is_lease_tenant(l.id)
    AND app.ended_lease_signer(l.org_id, l.id, auth.uid())
    AND b.addressed_to_another
    AND (b.balance > 0 OR (b.open_bills = 0 AND b.paid_month IS NOT NULL))
$$;
REVOKE ALL ON FUNCTION app.signer_lease_bill(uuid, uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION app.signer_lease_bill(uuid, uuid) TO authenticated;

COMMIT;
