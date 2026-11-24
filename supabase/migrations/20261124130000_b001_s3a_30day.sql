-- B001-S3a-30d: MGT-158-AC22/AC24; Ron PR-078 / Round 22 (2026-11-24).
-- New guard only: no existing function replacement and no historical row rewrite.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE FUNCTION app.b001s3a30_deadline_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_timezone text; v_sent_at timestamptz; v_max timestamptz;
BEGIN
  IF (NEW.state->>'v3') IS DISTINCT FROM 'true' OR NEW.status <> 'sent' THEN RETURN NEW; END IF;
  IF TG_OP = 'UPDATE' THEN
    IF OLD.status = 'sent' THEN RETURN NEW; END IF;
  END IF;
  SELECT o.timezone INTO STRICT v_timezone
    FROM public.esign_cases ec JOIN public.organizations o ON o.id = ec.org_id
    WHERE ec.id = NEW.case_id;
  -- No sent_at column; created_at is draft creation, not sending. sentNotice is JSON supplied
  -- by the writer, so a direct SQL caller must not enlarge the cap by forging its timestamp.
  v_sent_at := clock_timestamp();
  -- End of D0+30 is the first instant of D0+31, in the org timezone (not 31*24 hours).
  v_max := (((v_sent_at AT TIME ZONE v_timezone)::date + 31)::timestamp AT TIME ZONE v_timezone);
  IF NEW.sign_by > v_max THEN
    RAISE EXCEPTION 'Signing deadline over 30 days' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
REVOKE EXECUTE ON FUNCTION app.b001s3a30_deadline_guard() FROM PUBLIC, anon, authenticated, service_role;
-- Alphabetical order: after a_b001_parent_before_version, before esign_version_guard/v3_guard.
-- Existing guards still enforce valid state, future expiry, draft-only insertion and immutable sign_by.
CREATE TRIGGER b001s3a30_deadline_guard BEFORE INSERT OR UPDATE ON public.esign_versions
  FOR EACH ROW EXECUTE FUNCTION app.b001s3a30_deadline_guard();

COMMIT;
