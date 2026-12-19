-- F12 / Ron 2026-12-19: retain partner consent evidence after organization
-- deletion, then minimize it only after five years and explicit activation.
-- No historical data rewrite. General consents have no partnership attribution.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $preflight$
BEGIN
  -- 20261030151300_partner_agreement_consents.sql, exact current trigger body.
  IF (SELECT md5(p.prosrc) FROM pg_catalog.pg_proc p
      WHERE p.oid = 'public.partner_agreement_consents_append_only()'::regprocedure)
     IS DISTINCT FROM 'de58391d876cdecd1190fa7740224d2f' THEN
    RAISE EXCEPTION 'F12 preflight: partner consent guard changed' USING ERRCODE = '23514';
  END IF;
END
$preflight$;

-- The live FK is used by the existing partner consent gates and RLS. Keep it
-- nullable after deletion, with the original company UUID stored separately.
-- Nothing is detached during migration; the prior FK guaranteed all live links.
ALTER TABLE public.partner_agreement_consents
  DROP CONSTRAINT partner_agreement_consents_company_id_fkey,
  ALTER COLUMN company_id DROP NOT NULL,
  ALTER COLUMN user_id DROP NOT NULL,
  ADD COLUMN retained_company_id uuid,
  ADD COLUMN subject_hash text,
  ADD CONSTRAINT partner_agreement_consents_company_id_fkey
    FOREIGN KEY (company_id) REFERENCES public.organizations(id) ON DELETE SET NULL,
  ADD CONSTRAINT partner_consents_retention_shape_check CHECK (
    (company_id IS NOT NULL AND retained_company_id IS NULL
      AND user_id IS NOT NULL AND subject_hash IS NULL)
    OR
    (company_id IS NULL AND retained_company_id IS NOT NULL AND (
      (user_id IS NOT NULL AND subject_hash IS NULL)
      OR
      (user_id IS NULL AND subject_hash IS NOT NULL AND subject_hash ~ '^[0-9a-f]{64}$'
        AND consenter_name IS NULL AND ip_address IS NULL AND user_agent IS NULL)
    ))
  ),
  DROP CONSTRAINT partner_consents_authority_attested_check,
  DROP CONSTRAINT partner_consents_actor_role_check,
  DROP CONSTRAINT partner_consents_consenter_name_check,
  ADD CONSTRAINT partner_consents_authority_attested_check
    CHECK (company_id IS NULL OR authority_attested IS TRUE) NOT VALID,
  ADD CONSTRAINT partner_consents_actor_role_check
    CHECK (company_id IS NULL OR (actor_role IS NOT NULL AND actor_role IN ('owner', 'admin'))) NOT VALID,
  ADD CONSTRAINT partner_consents_consenter_name_check
    CHECK (company_id IS NULL OR (consenter_name IS NOT NULL
      AND pg_catalog.btrim(consenter_name) <> ''
      AND pg_catalog.char_length(consenter_name) <= 200)) NOT VALID;

-- Match the real organization DELETE audit event, not the mock subscription
-- lifecycle or consent age. The latest event must be after both event times.
-- An absent organization without reliable end evidence is ineligible.
CREATE FUNCTION app.f12_partner_consent_due(
  p_company uuid, p_consented_at timestamptz, p_recorded_at timestamptz
) RETURNS boolean
LANGUAGE sql STABLE SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $function$
  SELECT p_company IS NOT NULL
    AND isfinite(p_consented_at) AND isfinite(p_recorded_at)
    AND NOT EXISTS (SELECT 1 FROM public.organizations o WHERE o.id = p_company)
    AND coalesce((
      SELECT isfinite(max(a.occurred_at))
        AND max(a.occurred_at) >= greatest(p_consented_at, p_recorded_at)
        AND max(a.occurred_at) < (((statement_timestamp() AT TIME ZONE 'UTC') - interval '5 years') AT TIME ZONE 'UTC')
      FROM public.audit_log a
      WHERE a.table_name = 'organizations' AND a.row_id = p_company::text
        AND a.action = 'delete' AND a.org_id IS NULL AND a.event_type IS NULL
        AND a.old_row ->> 'id' = p_company::text AND a.new_row IS NULL
    ), false);
$function$;
REVOKE ALL ON FUNCTION app.f12_partner_consent_due(uuid,timestamptz,timestamptz)
  FROM PUBLIC, anon, authenticated, service_role;

-- Scope the deterministic hash to one company, using the original subject UUID.
CREATE FUNCTION app.f12_partner_subject_hash(p_company uuid, p_user uuid) RETURNS text
LANGUAGE sql IMMUTABLE STRICT SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $function$
  SELECT encode(sha256(convert_to('f12-partner-consent:' || p_company::text || ':' || p_user::text, 'UTF8')), 'hex');
$function$;
REVOKE ALL ON FUNCTION app.f12_partner_subject_hash(uuid,uuid)
  FROM PUBLIC, anon, authenticated, service_role;

INSERT INTO public.platform_settings(key,value,description)
VALUES ('CONSENT_RETENTION_ENABLED','"off"'::jsonb,'F12 partner consent retention: exact on enables minimization; count-only is independent.')
ON CONFLICT (key) DO NOTHING;

CREATE FUNCTION public.purge_due_consent_records(p_count_only boolean DEFAULT true)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
SET lock_timeout = '5s'
AS $function$
DECLARE
  v_enabled jsonb;
  v_count bigint;
BEGIN
  IF p_count_only IS NULL THEN
    RAISE EXCEPTION 'F12 count-only argument must be boolean' USING ERRCODE = '22023';
  END IF;
  IF p_count_only THEN
    SELECT count(*) INTO v_count FROM public.partner_agreement_consents c
    WHERE c.company_id IS NULL AND c.subject_hash IS NULL
      AND app.f12_partner_consent_due(c.retained_company_id, c.consented_at, c.recorded_at);
  ELSE
    -- After acquiring locks, use a fresh statement snapshot for the actual
    -- eligibility check rather than an older repeatable-read snapshot.
    IF current_setting('transaction_isolation') <> 'read committed' THEN
      RAISE EXCEPTION 'F12 retention requires read committed' USING ERRCODE = '25001';
    END IF;
    -- Serialize actual runs before checking the kill switch, so a waiting run
    -- observes any intervening disable rather than pinning an old flag value.
    PERFORM pg_advisory_xact_lock(hashtextextended('f12-consent-retention', 0));
    -- Exact setting match and shared row lock, as for ID_PURGE_ENABLED.
    SELECT value INTO v_enabled FROM public.platform_settings
      WHERE key = 'CONSENT_RETENTION_ENABLED' FOR SHARE;
    IF v_enabled IS DISTINCT FROM '"on"'::jsonb THEN
      RAISE EXCEPTION 'F12 consent retention is disabled' USING ERRCODE = '42501';
    END IF;
    -- Prevent an organization with a retained ID from reappearing during the
    -- eligibility check. This is a low-traffic, explicitly activated operation.
    LOCK TABLE public.organizations IN SHARE MODE;
    UPDATE public.partner_agreement_consents c
       SET subject_hash = app.f12_partner_subject_hash(c.retained_company_id, c.user_id),
           user_id = NULL, consenter_name = NULL, ip_address = NULL, user_agent = NULL
     WHERE c.company_id IS NULL AND c.subject_hash IS NULL
       AND app.f12_partner_consent_due(c.retained_company_id, c.consented_at, c.recorded_at);
    GET DIAGNOSTICS v_count = ROW_COUNT;
  END IF;
  -- Account-level general consents do not have an attributable company ID.
  -- Return counts only, including zero eligible records for that table.
  RETURN jsonb_build_object('partner_agreement_consents', v_count, 'consents', 0);
END
$function$;
REVOKE ALL ON FUNCTION public.purge_due_consent_records(boolean)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.purge_due_consent_records(boolean) TO service_role;

CREATE OR REPLACE FUNCTION public.partner_agreement_consents_append_only()
RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  expected public.partner_agreement_consents%ROWTYPE;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    -- Like Privacy F, only the actual FK action after the parent is gone may
    -- detach the live reference. Compare the whole event before retaining the ID.
    IF pg_trigger_depth() > 1 AND OLD.company_id IS NOT NULL AND NEW.company_id IS NULL
       AND NOT EXISTS (SELECT 1 FROM public.organizations WHERE id = OLD.company_id) THEN
      NEW.company_id := OLD.company_id;
      IF NEW IS NOT DISTINCT FROM OLD THEN
        NEW.company_id := NULL;
        NEW.retained_company_id := OLD.company_id;
        RETURN NEW;
      END IF;
    END IF;

    -- The SECURITY DEFINER gateway runs as its owner. API roles have no table
    -- UPDATE privilege and cannot authorize minimization using caller GUCs.
    -- Even the definer may change only the exact permitted fields on a due row.
    IF OLD.company_id IS NULL AND OLD.subject_hash IS NULL AND OLD.user_id IS NOT NULL
       AND current_user = pg_get_userbyid((SELECT p.proowner FROM pg_catalog.pg_proc p
         WHERE p.oid = 'public.purge_due_consent_records(boolean)'::regprocedure))
       AND EXISTS (SELECT 1 FROM public.platform_settings
         WHERE key = 'CONSENT_RETENTION_ENABLED' AND value = '"on"'::jsonb)
       AND app.f12_partner_consent_due(OLD.retained_company_id, OLD.consented_at, OLD.recorded_at) THEN
      expected := OLD;
      expected.subject_hash := app.f12_partner_subject_hash(OLD.retained_company_id, OLD.user_id);
      expected.user_id := NULL;
      expected.consenter_name := NULL;
      expected.ip_address := NULL;
      expected.user_agent := NULL;
      IF NEW IS NOT DISTINCT FROM expected THEN
        RETURN NEW;
      END IF;
    END IF;
  END IF;
  RAISE EXCEPTION 'partner agreement consents are append-only' USING ERRCODE = '42501';
END
$function$;
REVOKE ALL ON FUNCTION public.partner_agreement_consents_append_only()
  FROM PUBLIC, anon, authenticated, service_role;

-- A new acceptance must have a live FK. Detached rows can arise only from an
-- actual FK action; the shape constraint still requires a raw subject on insert.
CREATE TRIGGER partner_consents_require_company
  BEFORE INSERT ON public.partner_agreement_consents
  FOR EACH ROW WHEN (NEW.company_id IS NULL)
  EXECUTE FUNCTION public.partner_agreement_consents_append_only();

COMMIT;
