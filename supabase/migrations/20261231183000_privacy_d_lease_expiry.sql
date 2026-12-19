BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- Privacy D / B-002 / LPQ-85: contractual end is inclusive in the org's
-- timezone. Actual termination and manufactured end dates are separate facts.
-- Lock both the lease and its timezone; skip busy rows until the next batch.
CREATE FUNCTION public.expire_formed_leases(p_limit integer DEFAULT 500)
RETURNS integer
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
SET lock_timeout = '5s'
AS $$
DECLARE
  v_ids uuid[];
  v_changed integer;
  v_ambiguous bigint;
BEGIN
  SELECT array_agg(candidate.id) INTO v_ids
  FROM (
    SELECT l.id
      FROM public.leases l
      JOIN public.organizations o ON o.id = l.org_id
      JOIN pg_catalog.pg_timezone_names z ON z.name = o.timezone
     WHERE l.status = 'active'
       AND l.esign_status NOT IN ('voided', 'declined')
       AND l.terminated_on IS NULL
       AND l.id_retention_auto_end IS FALSE
       AND l.renewal_status <> 'month_to_month'
       AND (l.moved_out_on < (now() AT TIME ZONE z.name)::date
            OR (l.moved_out_on IS NULL AND l.renewal_status = 'declined'))
       AND l.end_date < (now() AT TIME ZONE z.name)::date
     ORDER BY l.end_date, l.id
     LIMIT greatest(1, least(1000, coalesce(p_limit, 500)))
     FOR UPDATE OF l SKIP LOCKED
     FOR SHARE OF o SKIP LOCKED
  ) candidate;

  -- Fresh snapshot after locking. An extension committed before the lock
  -- must win. Only status changes; the existing retention trigger refreshes
  -- cached dates without manufacturing a termination or move-out.
  UPDATE public.leases l
     SET status = 'ended'
    FROM public.organizations o
    JOIN pg_catalog.pg_timezone_names z ON z.name = o.timezone
   WHERE l.id = ANY(v_ids)
     AND o.id = l.org_id
     AND l.status = 'active'
     AND l.esign_status NOT IN ('voided', 'declined')
     AND l.terminated_on IS NULL
     AND l.id_retention_auto_end IS FALSE
     AND l.renewal_status <> 'month_to_month'
     AND (l.moved_out_on < (now() AT TIME ZONE z.name)::date
          OR (l.moved_out_on IS NULL AND l.renewal_status = 'declined'))
     AND l.end_date < (now() AT TIME ZONE z.name)::date;
  GET DIAGNOSTICS v_changed = ROW_COUNT;
  -- Count-only receipt for past-end candidates withheld for lack of evidence.
  SELECT count(*) INTO v_ambiguous
    FROM public.leases l
    JOIN public.organizations o ON o.id = l.org_id
    JOIN pg_catalog.pg_timezone_names z ON z.name = o.timezone
   WHERE l.status = 'active'
     AND l.esign_status NOT IN ('voided', 'declined')
     AND l.terminated_on IS NULL
     AND l.end_date < (now() AT TIME ZONE z.name)::date
     AND (l.id_retention_auto_end IS FALSE
          AND l.renewal_status <> 'month_to_month'
          AND (l.moved_out_on < (now() AT TIME ZONE z.name)::date
               OR (l.moved_out_on IS NULL AND l.renewal_status = 'declined'))) IS NOT TRUE;
  RAISE NOTICE 'Privacy D ambiguous or ongoing past-end lease count: %', v_ambiguous;
  RETURN v_changed;
END $$;

REVOKE ALL ON FUNCTION public.expire_formed_leases(integer)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.expire_formed_leases(integer) TO service_role;
COMMENT ON FUNCTION public.expire_formed_leases(integer) IS
  'Privacy D: bounded org-local expiry with positive departure evidence; returns changed lease count only. No purge or deletion.';

-- Backfill uses exactly the same evidence rules as scheduled maintenance.
-- Unknown historical end-date origin is preserved (including for declined renewal).
DO $$
DECLARE
  v_batch integer;
  v_expired bigint := 0;
  v_ambiguous bigint;
BEGIN
  LOOP
    v_batch := public.expire_formed_leases(500);
    v_expired := v_expired + v_batch;
    EXIT WHEN v_batch = 0;
  END LOOP;
  SELECT count(*) INTO v_ambiguous
    FROM public.leases l
   WHERE NOT app.b002_retention_origin_known(l.id, l.org_id);
  RAISE NOTICE 'Privacy D expired count: %, unresolved provenance count: %', v_expired, v_ambiguous;
END $$;
COMMIT;
