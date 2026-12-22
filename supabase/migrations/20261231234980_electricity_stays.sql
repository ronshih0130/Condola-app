-- Who lived in a room during an electricity bill: the same days the full bill charges rent for (app.j32_full_bill_plans).
-- A lease past its end date goes on until a departure is recorded; a lease that is over counts up to the day the tenant left.
BEGIN;
SET LOCAL lock_timeout = '5s';

-- One row per lease that overlaps the period. last_day is null while nobody recorded a departure. end_unknown: the lease is
-- over but no date says when, so the caller must ask instead of charging the owner.
CREATE FUNCTION app.electricity_stays(p_org uuid, p_units uuid[], p_from date, p_to date)
RETURNS TABLE(unit_id uuid, room_id uuid, lease_id uuid, first_day date, last_day date, end_unknown boolean)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NOT (coalesce(app.has_role(p_org, ARRAY['admin','manager','accountant','maintenance']::public.org_role[]), false)
      OR coalesce(auth.role(), '') = 'service_role') THEN
    RAISE EXCEPTION 'Electricity stays unavailable' USING ERRCODE = '42501';
  END IF;
  IF p_from IS NULL OR p_to IS NULL OR p_to < p_from THEN
    RAISE EXCEPTION 'Electricity stays input' USING ERRCODE = '22023';
  END IF;
  RETURN QUERY
  WITH leases AS MATERIALIZED (
    SELECT l.id, l.unit_id, l.target_room_id AS room_id, l.start_date, l.end_date, l.status::text AS status,
           coalesce(l.moved_out_on, l.terminated_on,
             CASE WHEN h.lease_id IS NULL THEN NULL WHEN v.status = 'active' THEN v.planned_move_out_on END,
             CASE WHEN l.status = 'ended' THEN l.end_date END) AS left_on
      FROM public.leases l
      LEFT JOIN app.lease_move_out_notices h ON h.org_id = l.org_id AND h.lease_id = l.id
      LEFT JOIN app.lease_move_out_notice_versions v
        ON v.org_id = h.org_id AND v.lease_id = h.lease_id AND v.revision = h.current_revision
     WHERE l.org_id = p_org AND l.unit_id = ANY(p_units) AND l.status IN ('active','ended','terminated') AND l.start_date <= p_to
  ), stays AS (
    SELECT l.id, l.unit_id, l.room_id, l.start_date, l.status, l.left_on,
           -- Nobody recorded the old tenant's departure, but someone else's lease has started: the stay past the end date
           -- stops the day before, so the same day is never charged twice. The contract's own days always count.
           coalesce(l.left_on, greatest(l.end_date, (
             SELECT min(n.start_date) - 1 FROM leases n
              WHERE n.unit_id = l.unit_id AND n.id <> l.id AND (n.start_date, n.id) > (l.start_date, l.id)
                AND (n.room_id IS NULL OR l.room_id IS NULL OR n.room_id = l.room_id)))) AS until,
           EXISTS (SELECT 1 FROM leases n
              WHERE n.unit_id = l.unit_id AND n.id <> l.id AND (n.start_date, n.id) > (l.start_date, l.id)
                AND (n.room_id IS NULL OR l.room_id IS NULL OR n.room_id = l.room_id)) AS followed
      FROM leases l
  )
  SELECT s.unit_id, s.room_id, s.id, s.start_date,
         CASE WHEN s.left_on IS NOT NULL OR s.followed THEN s.until END,
         s.left_on IS NULL AND s.status <> 'active'
    FROM stays s
   WHERE CASE WHEN s.left_on IS NOT NULL OR s.followed THEN s.until ELSE 'infinity'::date END >= greatest(p_from, s.start_date);
END $$;
REVOKE ALL ON FUNCTION app.electricity_stays(uuid, uuid[], date, date) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION app.electricity_stays(uuid, uuid[], date, date) TO authenticated, service_role;
COMMIT;
