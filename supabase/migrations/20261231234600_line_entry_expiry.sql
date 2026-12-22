-- The shared LINE entry ends when its own setting says so. The first version also carried a fixed end date
-- (2027-01-01) that no setting could move. Everything else in the function is unchanged; grants stay as they are.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

CREATE OR REPLACE FUNCTION app.b033_unified_enabled(p_org uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app AS $$
DECLARE v_setting jsonb; v_org jsonb;
BEGIN
 SELECT ps.value INTO v_setting FROM public.platform_settings ps WHERE ps.key='line_unified_entry';
 IF v_setting->'enabled' IS DISTINCT FROM 'true'::jsonb
  OR jsonb_typeof(v_setting->'allowed_org_ids') IS DISTINCT FROM 'array'
  OR NOT (v_setting->'allowed_org_ids' @> jsonb_build_array(p_org::text))
  OR jsonb_typeof(v_setting->'expires_at') IS DISTINCT FROM 'string'
  OR (v_setting->>'expires_at') !~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(Z|[+-]\d{2}:\d{2})$' THEN RETURN false; END IF;
 IF EXISTS(SELECT 1 FROM jsonb_array_elements(v_setting->'allowed_org_ids') item
  WHERE jsonb_typeof(item)<>'string' OR (item #>> '{}') !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$') THEN RETURN false; END IF;
 IF (v_setting->>'expires_at')::timestamptz<=clock_timestamp() THEN RETURN false; END IF;
 SELECT o.feature_flags INTO v_org FROM public.organizations o WHERE o.id=p_org;
 RETURN coalesce(v_org->'line_unified_entry'='true'::jsonb,false);
EXCEPTION WHEN invalid_datetime_format OR datetime_field_overflow THEN RETURN false;
END $$;

COMMIT;
