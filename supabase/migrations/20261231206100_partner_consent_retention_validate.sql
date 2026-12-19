-- Validate separately after the replacement FK's DDL locks are released.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

ALTER TABLE public.partner_agreement_consents
  VALIDATE CONSTRAINT partner_agreement_consents_company_id_fkey;

COMMIT;
