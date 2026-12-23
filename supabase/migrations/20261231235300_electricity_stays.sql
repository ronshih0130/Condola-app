-- Who lived in a room during an electricity bill: the same days the full bill charges rent for (app.j32_full_bill_plans).
-- A lease past its end date goes on until a departure is recorded; a lease that is over counts up to the day the tenant left.
-- A planned move-out that passed without being confirmed stops the bill, as it stops the rent.
BEGIN;
SET LOCAL lock_timeout = '5s';

-- One row per lease that overlaps the period. last_day is null while nobody recorded a departure. ask: the days can't be
-- known yet, so the caller must stop and ask instead of charging the owner (end_unknown, move_out_unconfirmed).
CREATE FUNCTION app.electricity_stays(p_org uuid, p_units uuid[], p_from date, p_to date)
RETURNS TABLE(unit_id uuid, room_id uuid, lease_id uuid, first_day date, last_day date, ask text)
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
  WITH dated AS MATERIALIZED (
    SELECT l.id, l.unit_id, l.target_room_id AS room_id, l.start_date, l.status::text AS status,
           coalesce(l.moved_out_on, l.terminated_on) AS recorded,
           coalesce(l.moved_out_on, l.terminated_on,
             CASE WHEN h.lease_id IS NULL THEN NULL WHEN v.status = 'active' THEN v.planned_move_out_on END,
             CASE WHEN l.status = 'ended' THEN l.end_date END) AS left_on
      FROM public.leases l
      LEFT JOIN app.lease_move_out_notices h ON h.org_id = l.org_id AND h.lease_id = l.id
      LEFT JOIN app.lease_move_out_notice_versions v
        ON v.org_id = h.org_id AND v.lease_id = h.lease_id AND v.revision = h.current_revision
     WHERE l.org_id = p_org AND l.unit_id = ANY(p_units) AND l.status IN ('active','ended','terminated') AND l.start_date <= p_to
  ), began AS (
    -- A lease that was over before its first day never had anyone living there.
    SELECT * FROM dated d WHERE d.left_on IS NULL OR d.left_on >= d.start_date
  ), stays AS (
    -- Whatever the old lease says, its stay stops the day before the next one on the same space: no day is charged twice.
    -- Two leases from the same day: the one still running counts.
    SELECT l.*, (SELECT min(n.start_date) - 1 FROM began n
             WHERE n.unit_id = l.unit_id AND n.id <> l.id
               AND (n.start_date, n.status = 'active', n.id) > (l.start_date, l.status = 'active', l.id)
               AND (n.room_id IS NULL OR l.room_id IS NULL OR n.room_id = l.room_id)) AS before_next
      FROM began l
  ), asked AS (
    SELECT s.*, CASE WHEN s.left_on IS NULL AND s.status <> 'active' THEN 'end_unknown'
                     WHEN s.recorded IS NULL AND s.status = 'active' AND s.left_on < p_from THEN 'move_out_unconfirmed' END AS question
      FROM stays s
  )
  SELECT a.unit_id, a.room_id, a.id, a.start_date, least(a.left_on, a.before_next), a.question
    FROM asked a
   WHERE coalesce(a.before_next, 'infinity'::date) >= greatest(p_from, a.start_date)
     AND (a.question IS NOT NULL OR coalesce(a.left_on, 'infinity'::date) >= p_from);
END $$;
REVOKE ALL ON FUNCTION app.electricity_stays(uuid, uuid[], date, date) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION app.electricity_stays(uuid, uuid[], date, date) TO authenticated, service_role;
COMMIT;
