-- F12 / Ron 2026-12-19, decisions-1219 §7A: preserve consent evidence during
-- partnership, reduce at recorded organization deletion, delete after 5 years.
-- No historical rewrite or activation. Account consents have no partnership link.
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

-- Preserve the live company FK for RLS and product readers. The original ID
-- survives detachment separately. The subject's absence marks a reduced row;
-- all other nonessential payload fields must then be NULL too.
ALTER TABLE public.partner_agreement_consents
  DROP CONSTRAINT partner_agreement_consents_company_id_fkey,
  ALTER COLUMN company_id DROP NOT NULL,
  ALTER COLUMN user_id DROP NOT NULL,
  ALTER COLUMN doc_type DROP NOT NULL,
  ALTER COLUMN locale DROP NOT NULL,
  ALTER COLUMN recorded_at DROP NOT NULL,
  ADD COLUMN retained_company_id uuid,
  ADD CONSTRAINT partner_agreement_consents_company_id_fkey
    FOREIGN KEY (company_id) REFERENCES public.organizations(id) ON DELETE SET NULL NOT VALID,
  ADD CONSTRAINT partner_consents_retention_shape_check CHECK (
    ((company_id IS NOT NULL AND retained_company_id IS NULL AND user_id IS NOT NULL)
      OR (company_id IS NULL AND retained_company_id IS NOT NULL))
    AND (
      (user_id IS NOT NULL AND doc_type IS NOT NULL AND locale IS NOT NULL AND recorded_at IS NOT NULL)
      OR (user_id IS NULL AND doc_type IS NULL AND locale IS NULL AND recorded_at IS NULL
        AND actor_role IS NULL AND ip_address IS NULL AND user_agent IS NULL)
    )
  ) NOT VALID,
  DROP CONSTRAINT partner_consents_authority_attested_check,
  DROP CONSTRAINT partner_consents_actor_role_check,
  DROP CONSTRAINT partner_consents_consenter_name_check,
  -- F12 relies on F24 for the representative name on new live acceptances.
  -- Legacy events may predate attestation/name capture and must still detach.
  ADD CONSTRAINT partner_consents_authority_attested_check
    CHECK (company_id IS NULL OR authority_attested IS TRUE) NOT VALID,
  ADD CONSTRAINT partner_consents_actor_role_check
    CHECK (company_id IS NULL OR (actor_role IS NOT NULL AND actor_role IN ('owner', 'admin'))) NOT VALID,
  ADD CONSTRAINT partner_consents_consenter_name_check
    CHECK (company_id IS NULL OR (consenter_name IS NOT NULL
      AND consenter_name ~ '[^[:space:]]'
      AND pg_catalog.char_length(consenter_name) <= 200)) NOT VALID;

-- Return one row only for a provable end as of the evaluation timestamp.
-- Count every matching lifecycle event before validating the deletion shape.
-- Reuse or ambiguity (even a malformed extra deletion) cannot reset the clock.
CREATE FUNCTION app.f12_partner_consent_status(
  p_company uuid, p_consented_at timestamptz, p_recorded_at timestamptz, p_as_of timestamptz
) RETURNS TABLE (ended_at timestamptz, expired boolean)
LANGUAGE sql STABLE SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $function$
  WITH lifecycle AS (
    SELECT min(a.occurred_at) FILTER (WHERE a.action = 'delete') AS deletion_at
    FROM public.audit_log a
    WHERE a.table_name = 'organizations' AND a.row_id = p_company::text
      AND a.action IN ('insert', 'delete')
    HAVING count(*) FILTER (WHERE a.action = 'delete') = 1
      AND count(*) FILTER (WHERE a.action = 'insert') <= 1
      AND coalesce(max(a.id) FILTER (WHERE a.action = 'insert')
        < min(a.id) FILTER (WHERE a.action = 'delete'), true)
      AND bool_and((a.org_id IS NULL AND a.event_type IS NULL
        AND a.old_row ->> 'id' = p_company::text AND a.new_row IS NULL) IS TRUE)
        FILTER (WHERE a.action = 'delete')
  )
  SELECT deletion_at,
    (((deletion_at AT TIME ZONE 'UTC') + interval '5 years') AT TIME ZONE 'UTC') < p_as_of
  FROM lifecycle
  WHERE isfinite(deletion_at) AND isfinite(p_consented_at)
    AND (p_recorded_at IS NULL OR isfinite(p_recorded_at))
    AND deletion_at >= greatest(p_consented_at, coalesce(p_recorded_at, p_consented_at))
    AND deletion_at <= p_as_of
    AND NOT EXISTS (SELECT 1 FROM public.organizations o WHERE o.id = p_company);
$function$;
REVOKE ALL ON FUNCTION app.f12_partner_consent_status(uuid,timestamptz,timestamptz,timestamptz)
  FROM PUBLIC, anon, authenticated, service_role;

-- The earlier writer can fall back to email or the subject UUID as a name.
-- Preserve the representative's literal name, but discard recognizable
-- contact/subject fallback values. Historical missing names stay missing.
CREATE FUNCTION app.f12_retained_representative_name(p_name text, p_user uuid) RETURNS text
LANGUAGE sql IMMUTABLE SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $function$
  SELECT CASE WHEN btrim(p_name) = '' OR lower(btrim(p_name)) = p_user::text
    OR strpos(p_name, '@') > 0 OR p_name ~ '[[:digit:]]([(). +-]*[[:digit:]]){6,}'
    THEN NULL ELSE p_name END;
$function$;
REVOKE ALL ON FUNCTION app.f12_retained_representative_name(text,uuid)
  FROM PUBLIC, anon, authenticated, service_role;

INSERT INTO public.platform_settings(key,value,description)
VALUES ('CONSENT_RETENTION_ENABLED','"off"'::jsonb,'F12 partner consent retention: exact on enables reduction and deletion; count-only is independent.')
ON CONFLICT (key) DO NOTHING;

CREATE FUNCTION public.purge_due_consent_records(
  p_count_only boolean DEFAULT true, p_as_of timestamptz DEFAULT now()
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
SET lock_timeout = '5s'
AS $function$
DECLARE
  v_enabled jsonb;
  v_ids uuid[];
  v_reduced bigint := 0;
  v_deleted bigint := 0;
BEGIN
  -- A function-level SET of this custom parameter needs superuser on hosted
  -- Postgres (42501). Clear it explicitly instead: no caller-set or earlier
  -- value is visible to the guard, and none outlives this call.
  PERFORM set_config('app.f12_retention_as_of', '', true);
  IF p_count_only IS NULL OR p_as_of IS NULL OR NOT isfinite(p_as_of) THEN
    RAISE EXCEPTION 'F12 requires boolean count-only and finite as-of arguments' USING ERRCODE = '22023';
  END IF;
  IF p_count_only THEN
    SELECT count(*) FILTER (WHERE c.user_id IS NOT NULL), count(*) FILTER (WHERE s.expired)
      INTO v_reduced, v_deleted
    FROM public.partner_agreement_consents c
    CROSS JOIN LATERAL app.f12_partner_consent_status(c.retained_company_id, c.consented_at, c.recorded_at, p_as_of) s
    WHERE c.company_id IS NULL;
  ELSE
    -- Fresh snapshots after locks are essential to recheck organization reuse.
    IF current_setting('transaction_isolation') <> 'read committed' THEN
      RAISE EXCEPTION 'F12 retention requires read committed' USING ERRCODE = '25001';
    END IF;
    -- A function-local statement_timeout cannot arm the timer for an already
    -- running SELECT. Require caller-set limits before acquiring write locks.
    IF NOT coalesce((SELECT setting FROM pg_catalog.pg_settings WHERE name = 'statement_timeout')::integer
          BETWEEN 1 AND 30000, false)
       OR NOT coalesce((SELECT setting FROM pg_catalog.pg_settings WHERE name = 'idle_in_transaction_session_timeout')::integer
          BETWEEN 1 AND 5000, false) THEN
      RAISE EXCEPTION 'F12 retention requires statement and idle transaction timeouts' USING ERRCODE = '22023';
    END IF;
    -- Serialize actual runs before checking the kill switch, so a waiting run
    -- observes any intervening disable rather than pinning an old flag value.
    PERFORM pg_advisory_xact_lock(hashtextextended('f12-consent-retention', 0));
    SELECT value INTO v_enabled FROM public.platform_settings
      WHERE key = 'CONSENT_RETENTION_ENABLED' FOR SHARE;
    IF v_enabled IS DISTINCT FROM '"on"'::jsonb THEN
      RAISE EXCEPTION 'F12 consent retention is disabled' USING ERRCODE = '42501';
    END IF;

    -- Select bounded candidates before taking the organization lock. Missing
    -- or ambiguous evidence cannot occupy a batch and starve eligible rows.
    SELECT array_agg(candidate.id) INTO v_ids
    FROM (
      SELECT c.id FROM public.partner_agreement_consents c
      CROSS JOIN LATERAL app.f12_partner_consent_status(c.retained_company_id, c.consented_at, c.recorded_at, p_as_of) s
      WHERE c.company_id IS NULL AND (c.user_id IS NOT NULL OR s.expired)
      ORDER BY c.id LIMIT 100
    ) candidate;

    IF v_ids IS NOT NULL THEN
      -- Prevent recreation through commit. Only the at-most-100 candidate IDs
      -- are processed with this lock held, checking eligibility again.
      LOCK TABLE public.organizations IN SHARE MODE;
      -- Set the as-of for this batch only (cleared again below). The guard
      -- also checks the definer owner, exact flag and real lifecycle evidence.
      PERFORM set_config('app.f12_retention_as_of', p_as_of::text, true);
      UPDATE public.partner_agreement_consents c
         SET consenter_name = app.f12_retained_representative_name(c.consenter_name, c.user_id),
             user_id = NULL, doc_type = NULL, locale = NULL, recorded_at = NULL,
             actor_role = NULL, ip_address = NULL, user_agent = NULL
       WHERE c.id = ANY(v_ids) AND c.company_id IS NULL AND c.user_id IS NOT NULL
         AND EXISTS (SELECT 1 FROM app.f12_partner_consent_status(c.retained_company_id, c.consented_at, c.recorded_at, p_as_of));
      GET DIAGNOSTICS v_reduced = ROW_COUNT;

      DELETE FROM public.partner_agreement_consents c
       WHERE c.id = ANY(v_ids) AND c.company_id IS NULL AND c.user_id IS NULL
         AND EXISTS (SELECT 1 FROM app.f12_partner_consent_status(c.retained_company_id, c.consented_at, c.recorded_at, p_as_of) s
           WHERE s.expired);
      GET DIAGNOSTICS v_deleted = ROW_COUNT;
      PERFORM set_config('app.f12_retention_as_of', '', true);
    END IF;
  END IF;
  RETURN jsonb_build_object('reduced', v_reduced, 'deleted', v_deleted, 'consents', 0);
END
$function$;
REVOKE ALL ON FUNCTION public.purge_due_consent_records(boolean,timestamptz)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.purge_due_consent_records(boolean,timestamptz) TO service_role;

CREATE OR REPLACE FUNCTION public.partner_agreement_consents_append_only()
RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  expected public.partner_agreement_consents%ROWTYPE;
  v_as_of timestamptz;
  v_status record;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    -- Like Privacy F, only the actual FK action after the parent is gone may
    -- detach the live reference. Compare the whole event before retaining ID.
    IF pg_trigger_depth() > 1 AND OLD.company_id IS NOT NULL AND NEW.company_id IS NULL
       AND NOT EXISTS (SELECT 1 FROM public.organizations WHERE id = OLD.company_id) THEN
      NEW.company_id := OLD.company_id;
      IF NEW IS NOT DISTINCT FROM OLD THEN
        NEW.company_id := NULL;
        NEW.retained_company_id := OLD.company_id;
        RETURN NEW;
      END IF;
    END IF;
  END IF;

  -- API roles have no UPDATE/DELETE privileges. Only the definer owner with
  -- the gateway's scoped evaluation time and the enabled flag may change a
  -- detached row, and the lifecycle/field checks still apply to every row.
  IF TG_OP NOT IN ('UPDATE', 'DELETE') THEN
    RAISE EXCEPTION 'partner agreement consents are append-only' USING ERRCODE = '42501';
  END IF;
  IF OLD.company_id IS NULL
     AND current_user = pg_get_userbyid((SELECT p.proowner FROM pg_catalog.pg_proc p
       WHERE p.oid = 'public.purge_due_consent_records(boolean,timestamptz)'::regprocedure))
     AND EXISTS (SELECT 1 FROM public.platform_settings
       WHERE key = 'CONSENT_RETENTION_ENABLED' AND value = '"on"'::jsonb) THEN
    v_as_of := nullif(current_setting('app.f12_retention_as_of', true), '')::timestamptz;
    IF v_as_of IS NOT NULL AND isfinite(v_as_of) THEN
      SELECT * INTO v_status FROM app.f12_partner_consent_status(
        OLD.retained_company_id, OLD.consented_at, OLD.recorded_at, v_as_of);
      IF FOUND THEN
        IF TG_OP = 'UPDATE' AND OLD.user_id IS NOT NULL THEN
          expected := OLD;
          expected.consenter_name := app.f12_retained_representative_name(OLD.consenter_name, OLD.user_id);
          expected.user_id := NULL;
          expected.doc_type := NULL;
          expected.locale := NULL;
          expected.recorded_at := NULL;
          expected.actor_role := NULL;
          expected.ip_address := NULL;
          expected.user_agent := NULL;
          IF NEW IS NOT DISTINCT FROM expected THEN
            RETURN NEW;
          END IF;
        ELSIF TG_OP = 'DELETE' AND OLD.user_id IS NULL AND v_status.expired THEN
          RETURN OLD;
        END IF;
      END IF;
    END IF;
  END IF;
  RAISE EXCEPTION 'partner agreement consents are append-only' USING ERRCODE = '42501';
END
$function$;
REVOKE ALL ON FUNCTION public.partner_agreement_consents_append_only()
  FROM PUBLIC, anon, authenticated, service_role;

-- A new acceptance must have a live company and the raw event shape. Only
-- the FK action can produce a detached row.
CREATE TRIGGER partner_consents_require_company
  BEFORE INSERT ON public.partner_agreement_consents
  FOR EACH ROW WHEN (NEW.company_id IS NULL)
  EXECUTE FUNCTION public.partner_agreement_consents_append_only();

COMMIT;
