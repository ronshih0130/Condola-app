-- CALC-1 / #523: restrict prior consumption to the selected invoices.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
CREATE INDEX payment_allocations_org_invoice_idx ON public.payment_allocations (org_id, invoice_id);
COMMIT;
