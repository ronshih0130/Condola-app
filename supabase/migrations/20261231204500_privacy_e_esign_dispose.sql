BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- Privacy E, Ron 2026-12-18: 「5 年」 after actual tenancy end (Civil Code §126).
-- Active or unconfirmed ends have no clock. Historical evidence snapshots
-- remain immutable; normalize only case retention metadata, deleting nothing.
LOCK TABLE public.esign_cases IN ACCESS EXCLUSIVE MODE;
DROP TRIGGER esign_case_readonly ON public.esign_cases;
UPDATE public.esign_cases c
SET retention_until = CASE WHEN l.status IN ('ended', 'terminated')
  AND greatest(l.terminated_on, l.moved_out_on) IS NOT NULL
  THEN (greatest(l.terminated_on, l.moved_out_on)::timestamp + interval '5 years') AT TIME ZONE 'UTC'
  ELSE 'infinity'::timestamptz END
FROM public.leases l
WHERE l.id=c.lease_id AND l.org_id=c.org_id
  AND c.retention_until IS DISTINCT FROM CASE WHEN l.status IN ('ended', 'terminated')
    AND greatest(l.terminated_on, l.moved_out_on) IS NOT NULL
    THEN (greatest(l.terminated_on, l.moved_out_on)::timestamp + interval '5 years') AT TIME ZONE 'UTC'
    ELSE 'infinity'::timestamptz END;

-- Only the nested, owner-executed lease trigger may change case retention.
-- All other case fields and ordinary updates remain immutable.
CREATE FUNCTION public.esign_case_retention_update_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF pg_trigger_depth() > 1 AND current_user = (
    SELECT pg_get_userbyid(proowner) FROM pg_proc
    WHERE oid = 'public.esign_lease_retention_guard()'::regprocedure
  ) AND (to_jsonb(NEW) - 'retention_until') = (to_jsonb(OLD) - 'retention_until') THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'E-sign evidence is read-only' USING ERRCODE = '23514';
END;
$$;
REVOKE ALL ON FUNCTION public.esign_case_retention_update_guard()
  FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER esign_case_retention_update BEFORE UPDATE ON public.esign_cases
  FOR EACH ROW EXECUTE FUNCTION public.esign_case_retention_update_guard();
CREATE TRIGGER esign_case_readonly BEFORE DELETE ON public.esign_cases
  FOR EACH ROW EXECUTE FUNCTION public.esign_reject_change();

-- Existing receipts have unknown historical counts. New receipts record
-- counts without retaining any extra signer data.
ALTER TABLE public.esign_disposals ADD COLUMN evidence_counts jsonb;
COMMENT ON COLUMN public.esign_disposals.evidence_counts IS
  'Counts of disposed evidence by table; NULL for historical receipts.';

CREATE OR REPLACE FUNCTION public.esign_case_insert() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  lease_end date;
BEGIN
  SELECT CASE WHEN status IN ('ended', 'terminated')
    THEN greatest(terminated_on, moved_out_on) END INTO STRICT lease_end
    FROM public.leases WHERE org_id = NEW.org_id AND id = NEW.lease_id
    FOR SHARE;
  NEW.retention_until := CASE WHEN lease_end IS NULL THEN 'infinity'::timestamptz
    ELSE (lease_end::timestamp + interval '5 years') AT TIME ZONE 'UTC' END;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.esign_lease_retention_guard()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  actual_end date;
  previous_end date;
  horizon timestamptz;
  retained_case record;
BEGIN
  actual_end := CASE WHEN NEW.status IN ('ended', 'terminated')
    THEN greatest(NEW.terminated_on, NEW.moved_out_on) END;
  previous_end := CASE WHEN OLD.status IN ('ended', 'terminated')
    THEN greatest(OLD.terminated_on, OLD.moved_out_on) END;
  IF actual_end IS DISTINCT FROM previous_end THEN
    horizon := CASE WHEN actual_end IS NULL THEN 'infinity'::timestamptz
      ELSE (actual_end::timestamp + interval '5 years') AT TIME ZONE 'UTC' END;

    FOR retained_case IN
      SELECT c.id, c.org_id FROM public.esign_cases c
      WHERE c.lease_id = OLD.id AND c.org_id = OLD.org_id
      ORDER BY c.id FOR UPDATE OF c
    LOOP
      IF actual_end IS NULL OR previous_end IS NULL THEN
        UPDATE public.esign_cases SET retention_until = horizon
        WHERE id = retained_case.id AND org_id = retained_case.org_id;
      ELSIF horizon > public.esign_effective_retention(retained_case.id) THEN
        INSERT INTO public.esign_retention_extensions(
          org_id, case_id, retention_until, lease_end_date
        ) VALUES (retained_case.org_id, retained_case.id, horizon, actual_end);
      END IF;
    END LOOP;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER esign_lease_retention ON public.leases;
CREATE TRIGGER esign_lease_retention AFTER UPDATE OF status, terminated_on, moved_out_on ON public.leases
  FOR EACH ROW EXECUTE FUNCTION public.esign_lease_retention_guard();

REVOKE ALL ON FUNCTION public.esign_case_insert() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.esign_lease_retention_guard() FROM PUBLIC, anon, authenticated, service_role;

-- Historical infinity extensions represented unknown ends. Once actual end is
-- known, retain finite extensions but let the new case horizon start the clock.
CREATE OR REPLACE FUNCTION public.esign_effective_retention(p_case uuid)
RETURNS timestamptz LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp AS $$
  SELECT greatest(c.retention_until,
    (SELECT max(e.retention_until) FROM public.esign_retention_extensions e
     WHERE e.case_id=c.id AND isfinite(e.retention_until)))
  FROM public.esign_cases c WHERE c.id=p_case;
$$;
REVOKE ALL ON FUNCTION public.esign_effective_retention(uuid)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.esign_effective_retention(uuid) TO service_role;

-- Preserve the protected invitation FK. Exclude linked cases before LIMIT
-- so permanent blockers cannot starve unrelated expired cases.
CREATE FUNCTION public.esign_invitation_blocks_disposal(p_case uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.invitations i
    JOIN public.esign_versions v ON v.id=i.signing_version_id
    WHERE v.case_id=p_case
  );
$$;
REVOKE ALL ON FUNCTION public.esign_invitation_blocks_disposal(uuid)
  FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.esign_dispose_expired(
  p_dry_run boolean DEFAULT true,
  p_limit integer DEFAULT 100
)
RETURNS TABLE(
  case_id uuid,
  org_id uuid,
  effective_retention timestamptz,
  disposed boolean
)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  candidate record;
  horizon timestamptz;
  final_hashes text[];
BEGIN
  IF p_dry_run IS NULL THEN
    RAISE EXCEPTION 'p_dry_run must not be null' USING ERRCODE = '22023';
  END IF;
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 10000 THEN
    RAISE EXCEPTION 'p_limit must be between 1 and 10000'
      USING ERRCODE = '22023';
  END IF;

  IF p_dry_run THEN
    RETURN QUERY
      SELECT c.id, c.org_id, public.esign_effective_retention(c.id), false
      FROM public.esign_cases c
      WHERE public.esign_effective_retention(c.id) < now()
        AND NOT public.esign_invitation_blocks_disposal(c.id)
      ORDER BY public.esign_effective_retention(c.id), c.id
      LIMIT p_limit;
    RETURN;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.platform_settings s
    WHERE s.key = 'esign_disposal_enabled' AND s.value = 'true'::jsonb
  ) THEN
    RAISE EXCEPTION 'esign disposal disabled' USING ERRCODE = '55000';
  END IF;

  -- Keep the capability off except during the guarded deletion sequence.
  PERFORM set_config('esign.disposal', 'off', true);

  FOR candidate IN
    SELECT c.id, c.org_id, c.lease_id
    FROM public.esign_cases c
    WHERE public.esign_effective_retention(c.id) < now()
        AND NOT public.esign_invitation_blocks_disposal(c.id)
    ORDER BY c.org_id, c.lease_id, c.id
    LIMIT p_limit
  LOOP
    -- Serialize against lease edits and new case/version evidence.
    PERFORM 1 FROM public.leases l
    WHERE l.org_id = candidate.org_id AND l.id = candidate.lease_id
    FOR UPDATE;

    PERFORM 1 FROM public.esign_cases c
    WHERE c.id = candidate.id
    FOR UPDATE;
    IF NOT FOUND THEN
      CONTINUE;
    END IF;

    -- Recompute after locking: a concurrent extension may have committed
    -- after candidate selection. Never dispose based on a stale horizon.
    horizon := public.esign_effective_retention(candidate.id);
    IF horizon IS NULL OR horizon >= now() THEN
      CONTINUE;
    END IF;

    -- Lock versions before rechecking invitation references. The FK and
    -- invitation guard acquire locks on those versions before linking.
    PERFORM 1 FROM public.esign_versions v WHERE v.case_id = candidate.id
      ORDER BY v.id FOR UPDATE;
    IF public.esign_invitation_blocks_disposal(candidate.id) THEN
      CONTINUE;
    END IF;

    SELECT coalesce(
      array_agg(DISTINCT v.final_digest ORDER BY v.final_digest)
        FILTER (WHERE v.final_digest IS NOT NULL),
      ARRAY[]::text[]
    ) INTO final_hashes
    FROM public.esign_versions v WHERE v.case_id = candidate.id;

    INSERT INTO public.esign_disposals(
      case_id, org_id, lease_id, effective_retention, final_digests, line_evidence_count, evidence_counts
    ) VALUES (
      candidate.id, candidate.org_id, candidate.lease_id, horizon, final_hashes,
      (SELECT count(*) FROM app.b033_line_flows WHERE esign_case_id=candidate.id),
      jsonb_build_object(
        'cases', 1,
        'versions', (SELECT count(*) FROM public.esign_versions v WHERE v.case_id=candidate.id),
        'signers', (SELECT count(*) FROM public.esign_signers s JOIN public.esign_versions v ON v.id=s.version_id WHERE v.case_id=candidate.id),
        'signature_images', (SELECT count(*) FROM public.esign_signature_images i JOIN public.esign_versions v ON v.id=i.version_id WHERE v.case_id=candidate.id),
        'audit_events', (SELECT count(*) FROM public.esign_audit_events a WHERE a.case_id=candidate.id),
        'retention_extensions', (SELECT count(*) FROM public.esign_retention_extensions e WHERE e.case_id=candidate.id)
      )
    );

    PERFORM set_config('esign.disposal', 'on', true);

    -- Delete in foreign-key order. Deleting all versions in one statement
    -- also satisfies their immediate self-referencing foreign keys.
    DELETE FROM public.esign_signature_images i
    USING public.esign_versions v
    WHERE i.version_id = v.id AND v.case_id = candidate.id;

    PERFORM app.b001s3line_purge(candidate.id);
    DELETE FROM public.esign_signers s
    USING public.esign_versions v
    WHERE s.version_id = v.id AND v.case_id = candidate.id;

    DELETE FROM public.esign_audit_events a WHERE a.case_id = candidate.id;
    DELETE FROM public.esign_versions v WHERE v.case_id = candidate.id;
    DELETE FROM public.esign_retention_extensions e
      WHERE e.case_id = candidate.id;
    DELETE FROM public.esign_cases c WHERE c.id = candidate.id;

    PERFORM set_config('esign.disposal', 'off', true);

    case_id := candidate.id;
    org_id := candidate.org_id;
    effective_retention := horizon;
    disposed := true;
    RETURN NEXT;
  END LOOP;

  PERFORM set_config('esign.disposal', 'off', true);
  RETURN;
EXCEPTION WHEN OTHERS THEN
  -- The exception rolls back this block's writes; do not leave its capability
  -- enabled if an enclosing caller catches the error.
  PERFORM set_config('esign.disposal', 'off', true);
  RAISE;
END;
$$;

REVOKE ALL ON FUNCTION public.esign_dispose_expired(boolean, integer)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.esign_dispose_expired(boolean, integer)
  TO service_role;


-- Only aggregate counts cross the scheduler boundary. No identifiers are
-- returned by this service-only wrapper, including on preview.
CREATE FUNCTION public.esign_disposal_batch(p_dry_run boolean DEFAULT true)
RETURNS TABLE(eligible integer, blocked integer, disposed integer)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  SELECT count(*)::integer INTO blocked
  FROM public.esign_cases c
  WHERE public.esign_effective_retention(c.id) < now()
    AND public.esign_invitation_blocks_disposal(c.id);
  SELECT count(*)::integer, count(*) FILTER (WHERE r.disposed)::integer
    INTO eligible, disposed
  FROM public.esign_dispose_expired(p_dry_run, 100) r;
  RETURN NEXT;
END;
$$;
REVOKE ALL ON FUNCTION public.esign_disposal_batch(boolean)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.esign_disposal_batch(boolean) TO service_role;
COMMENT ON FUNCTION public.esign_disposal_batch(boolean) IS
  'Daily bounded disposal preview or separately authorized execution; aggregate counts only.';

COMMIT;
