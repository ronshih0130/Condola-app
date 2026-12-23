-- TEN-52-AC3 (walk findings W11, H10): 「之前的繳款」 must add up to what the bill counts as paid, under the bill's own month.
-- Row policies hide payments staff recorded, or a roommate reported, from the other tenants (F20), and that stays. This
-- returns only what the list may show:
--   own       the caller's own reports, every status, with their id;
--   company   recorded by staff;  bank: the same, matched to a bank line (a tenant's own report stays 'own' when matched).
--             Amount, month and day;
--   roommate  another tenant's report: amount and month only.
-- Never returned, for anybody: names, last five digits, references and staff notes, screenshots, who recorded it.
-- Not the caller's: only confirmed payments, the ones that reduced what is due, and only for a tenant who signs the lease
-- (primary, co_tenant). An occupant gets their own reports and nothing else (CoS, 2026-12-22).
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- One row per payment and bill month: a payment that covers two months is two rows, each with its own part.
-- `month` is the BILL's month. It is not payments.paid_on, and not payments.report_month (the owner report's month, MGT-200).
CREATE FUNCTION app.tenant_lease_payments(p_org uuid, p_lease uuid)
RETURNS TABLE (kind text, status text, payment_id uuid, month date, amount_minor numeric, currency text, paid_on date, submitted_at timestamptz, reason text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  WITH mine AS (
    SELECT l.org_id, l.id AS lease_id, lp.contact_id, lp.role IN ('primary', 'co_tenant') AS signs
      FROM public.leases l
      JOIN public.lease_parties lp ON lp.org_id = l.org_id AND lp.lease_id = l.id AND lp.role IN ('primary', 'co_tenant', 'occupant')
      JOIN public.contacts c ON c.org_id = lp.org_id AND c.id = lp.contact_id
     WHERE l.org_id = p_org AND l.id = p_lease AND l.status <> 'draft' AND app.esign_context_matches(l.org_id)
       AND c.user_id = auth.uid() AND c.is_tenant AND c.archived_at IS NULL
  ), bills AS (
    -- A written-off bill keeps the payments made on it.
    SELECT i.id, date_trunc('month', coalesce(i.period_start, i.due_date))::date AS month
      FROM public.invoices i
     WHERE i.org_id = p_org AND i.lease_id = p_lease AND i.status IN ('open', 'partially_paid', 'paid', 'written_off')
  ), listed AS (
    SELECT p.*, CASE
        WHEN p.source = 'tenant_portal' AND p.submitted_by = auth.uid()
          AND (p.payer_contact_id IS NULL OR p.payer_contact_id IN (SELECT m.contact_id FROM mine m)) THEN 'own'
        WHEN p.source = 'tenant_portal' THEN 'roommate'
        WHEN p.source = 'bank_import' OR p.bank_transaction_id IS NOT NULL THEN 'bank'
        ELSE 'company' END AS kind
      FROM public.payments p
     WHERE p.org_id = p_org AND p.lease_id = p_lease AND EXISTS (SELECT 1 FROM mine)
  ), parts AS (
    SELECT a.payment_id, b.month, sum(a.amount_minor) AS amount_minor
      FROM public.payment_allocations a JOIN bills b ON b.id = a.invoice_id
     WHERE a.org_id = p_org
     GROUP BY a.payment_id, b.month
  )
  -- What a bill counts as paid, and the caller's own payments that were taken back again (their split is kept).
  SELECT p.kind, p.status::text, CASE WHEN p.kind = 'own' THEN p.id END, s.month, s.amount_minor, p.currency::text,
         CASE WHEN p.kind <> 'roommate' THEN p.paid_on END, CASE WHEN p.kind = 'own' THEN p.submitted_at END, NULL::text
    FROM listed p JOIN parts s ON s.payment_id = p.id
   WHERE (p.kind = 'own' AND p.status IN ('confirmed', 'reversed'))
      OR (p.kind <> 'own' AND p.status = 'confirmed' AND EXISTS (SELECT 1 FROM mine m WHERE m.signs))
  UNION ALL
  -- The caller's own reports with no part of a bill. Waiting: the bill the money page lists it under (the same rule, B-117).
  -- Refused: the bill it was refused on, also when that bill was stopped later (MGT-169-AC3). Withdrawn or edited: the bill stored with it then. Only when none of these is known
  -- (sent before they were stored, or no bill at all) the day it was paid decides.
  SELECT 'own', p.status::text, p.id,
         coalesce(
           CASE WHEN p.status = 'submitted' THEN (SELECT min(r.bill_month) FROM app.b117_report_bill_rows(p_org, p.id) r) END,
           CASE WHEN p.status = 'rejected' THEN (SELECT date_trunc('month', coalesce(i.period_start, i.due_date))::date
             FROM public.invoices i WHERE i.org_id = p_org AND i.lease_id = p_lease AND i.id = p.rejected_row_invoice_id) END,
           (SELECT min(r.bill_month) FROM app.b117_report_capture_rows r WHERE r.org_id = p_org AND r.payment_id = p.id
             GROUP BY r.kind ORDER BY r.kind = 'withdrawn' DESC LIMIT 1),
           date_trunc('month', p.paid_on)::date),
         p.amount_minor, p.currency::text, p.paid_on, p.submitted_at, CASE WHEN p.status = 'rejected' THEN p.rejected_reason END
    FROM listed p
   WHERE p.kind = 'own' AND (p.status NOT IN ('confirmed', 'reversed') OR NOT EXISTS (SELECT 1 FROM parts s WHERE s.payment_id = p.id))
$$;
REVOKE ALL ON FUNCTION app.tenant_lease_payments(uuid, uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION app.tenant_lease_payments(uuid, uuid) TO authenticated;

COMMIT;
