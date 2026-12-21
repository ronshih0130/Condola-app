-- Validate after the replacement DDL has committed, as in Privacy F.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

ALTER TABLE public.partner_agreement_consents
  VALIDATE CONSTRAINT partner_agreement_consents_company_id_fkey,
  VALIDATE CONSTRAINT partner_consents_retention_shape_check;

-- Small partial candidate index for bounded retention scans. Existing live
-- consent readers keep their company/version index.
CREATE INDEX partner_consents_retention_candidates_idx
  ON public.partner_agreement_consents (id) WHERE company_id IS NULL;

COMMIT;
