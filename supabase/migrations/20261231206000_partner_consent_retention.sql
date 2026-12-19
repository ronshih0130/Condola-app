-- F12 / F24: retain immutable partner evidence after organization deletion.
-- Apply during low traffic with lock_timeout = '5s'. ALTER TABLE and the backfill hold an ACCESS EXCLUSIVE lock on partner_agreement_consents.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- Existing company IDs are known evidence; historical company names are unknown.
-- The original NOT VALID attestation checks may have legacy violations.
ALTER TABLE public.partner_agreement_consents
  ADD COLUMN company_id_snapshot uuid,
  ADD COLUMN company_name_snapshot text,
  DROP CONSTRAINT partner_consents_authority_attested_check,
  DROP CONSTRAINT partner_consents_actor_role_check,
  DROP CONSTRAINT partner_consents_consenter_name_check,
  DISABLE TRIGGER partner_agreement_consents_append_only;

UPDATE public.partner_agreement_consents SET company_id_snapshot = company_id;

ALTER TABLE public.partner_agreement_consents
  ENABLE TRIGGER partner_agreement_consents_append_only,
  ALTER COLUMN company_id_snapshot SET NOT NULL,
  DROP CONSTRAINT partner_agreement_consents_company_id_fkey,
  ALTER COLUMN company_id DROP NOT NULL,
  ADD CONSTRAINT partner_agreement_consents_company_id_fkey
    FOREIGN KEY (company_id) REFERENCES public.organizations(id) ON DELETE SET NULL NOT VALID,
  ADD CONSTRAINT partner_consents_authority_attested_check
    CHECK (company_id IS NULL OR authority_attested IS TRUE) NOT VALID,
  ADD CONSTRAINT partner_consents_actor_role_check
    CHECK (company_id IS NULL OR (actor_role IS NOT NULL AND actor_role IN ('owner', 'admin'))) NOT VALID,
  ADD CONSTRAINT partner_consents_consenter_name_check
    CHECK (company_id IS NULL OR (consenter_name IS NOT NULL
      AND consenter_name ~ '[^[:space:]]'
      AND pg_catalog.char_length(consenter_name) <= 200)) NOT VALID;

COMMENT ON COLUMN public.partner_agreement_consents.company_name_snapshot IS
  'Organization name at acceptance; NULL for historical rows whose original name is unknown.';

CREATE OR REPLACE FUNCTION public.partner_agreement_consents_append_only()
RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $function$
BEGIN
  IF TG_OP = 'UPDATE' AND pg_trigger_depth() > 1 THEN
    IF OLD.company_id IS NOT NULL AND NEW.company_id IS NULL
       AND NOT EXISTS (SELECT 1 FROM public.organizations WHERE id = OLD.company_id) THEN
      NEW.company_id := OLD.company_id;
      IF NEW IS NOT DISTINCT FROM OLD THEN
        NEW.company_id := NULL;
        RETURN NEW;
      END IF;
    END IF;
  END IF;
  RAISE EXCEPTION 'partner agreement consents are append-only' USING ERRCODE = '42501';
END
$function$;
REVOKE ALL ON FUNCTION public.partner_agreement_consents_append_only()
  FROM PUBLIC, anon, authenticated, service_role;

-- Capture the linked company's identity at insert, including during rollout
-- when an older Worker is still writing the original set of columns.
CREATE FUNCTION public.partner_agreement_consents_snapshot()
RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $function$
BEGIN
  IF NEW.company_id IS NULL THEN
    RAISE EXCEPTION 'partner consent requires a company' USING ERRCODE = '23514';
  END IF;
  NEW.company_id_snapshot := NEW.company_id;
  SELECT name INTO STRICT NEW.company_name_snapshot
    FROM public.organizations WHERE id = NEW.company_id FOR SHARE;
  RETURN NEW;
END
$function$;
REVOKE ALL ON FUNCTION public.partner_agreement_consents_snapshot()
  FROM PUBLIC, anon, authenticated, service_role;

CREATE TRIGGER partner_agreement_consents_snapshot
  BEFORE INSERT ON public.partner_agreement_consents
  FOR EACH ROW EXECUTE FUNCTION public.partner_agreement_consents_snapshot();

COMMIT;
