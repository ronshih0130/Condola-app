-- MGT-202-AC5b: a room or unit can be let again from the day after the tenant has moved out, also when the lease would run on.
--
-- Until now a lease that is active or waiting for signatures kept its room up to its end date, whatever move-out day was recorded. Now the
-- recorded day (leases.moved_out_on) counts when it comes before the end date. Two leases still never have one day together: for one room or
-- unit the two rules on leases see to it, for a whole unit and its rooms fn_lease_target_guard, and app.mgt202_space_guard keeps the days
-- after an end date and those of a lease that has ended. leases.term keeps the days that were agreed.
--
-- A day before the start counts as the start, so the range is always valid. A lease without an end and without a day stays open. The new
-- ranges are never longer than the old ones, so no stored lease can break the new rules. No row is written; the two rules are built again
-- while the table is locked.
--
-- A new lease now takes its unit's key before it is stored, no longer after. A move-out day does the same. Otherwise one session could hold
-- the key and wait for the other's row while the other waits for the key.
--
-- An app from before this change goes on refusing such a lease by itself. Run this before the app.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $check$
DECLARE p record;
BEGIN
  FOR p IN SELECT * FROM (VALUES
    ('public.fn_lease_target_guard()', '9b8075c131a5c32788c627a15c422b5f'),
    ('app.mgt202_overlap(uuid,uuid,date)', '3404262a4bef8d52395df1d805a8ab05'),
    ('app.mgt202_space_guard()', '08021df00d4a2dc4efbdef04c2261fa7')) AS x(sig, hash) LOOP
    IF (SELECT md5(prosrc) FROM pg_catalog.pg_proc WHERE oid = to_regprocedure(p.sig)) IS DISTINCT FROM p.hash THEN
      RAISE EXCEPTION 'room free after move-out: % is not as expected', p.sig USING ERRCODE='23514'; END IF;
  END LOOP;
END $check$;

-- Lease target guard: as before, with the unit's key and the move-out day on both sides.
CREATE OR REPLACE FUNCTION public.fn_lease_target_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE u units; p properties; conflict uuid;
BEGIN
  IF num_nonnulls(NEW.target_unit_id, NEW.target_room_id) <> 1 THEN
    RAISE EXCEPTION 'lease must target exactly one of a whole unit or a room' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.target_room_id IS NOT NULL THEN
    SELECT unit_id INTO NEW.unit_id FROM rooms WHERE id = NEW.target_room_id AND org_id = NEW.org_id;
    IF NEW.unit_id IS NULL THEN RAISE EXCEPTION 'room % not found in org', NEW.target_room_id; END IF;
  ELSE
    NEW.unit_id := NEW.target_unit_id;
  END IF;
  -- One at a time per unit, before the row reaches the rules on leases (the key of app.mgt202_space_lock).
  PERFORM pg_advisory_xact_lock(hashtextextended('mgt185a:'||NEW.unit_id::text, 0));
  SELECT * INTO u FROM units WHERE id = NEW.unit_id;
  NEW.property_id := u.property_id;
  SELECT * INTO p FROM properties WHERE id = u.property_id;
  IF NEW.currency IS DISTINCT FROM p.currency THEN
    RAISE EXCEPTION 'lease currency % must equal property currency %', NEW.currency, p.currency;
  END IF;
  IF NEW.target_room_id IS NOT NULL AND u.rental_mode <> 'by_room' THEN
    RAISE EXCEPTION 'unit % is rented as whole_unit; switch it to by_room before leasing a room', u.label;
  END IF;
  IF NEW.target_unit_id IS NOT NULL AND u.rental_mode <> 'whole_unit' THEN
    RAISE EXCEPTION 'unit % is rented by_room; switch it to whole_unit before leasing the whole unit', u.label;
  END IF;
  -- whole-unit lease must not overlap any room lease in that unit, and vice versa
  IF NEW.status IN ('pending_signature','active') THEN
    SELECT l.id INTO conflict FROM leases l
     WHERE l.unit_id = NEW.unit_id AND l.id <> NEW.id
       AND l.status IN ('pending_signature','active')
       AND daterange(l.start_date, CASE WHEN l.moved_out_on IS NULL THEN l.end_date ELSE greatest(l.start_date, least(l.end_date, l.moved_out_on)) END, '[]')
         && daterange(NEW.start_date, CASE WHEN NEW.moved_out_on IS NULL THEN NEW.end_date ELSE greatest(NEW.start_date, least(NEW.end_date, NEW.moved_out_on)) END, '[]')
       AND ((NEW.target_unit_id IS NOT NULL AND l.target_room_id IS NOT NULL)
         OR (NEW.target_room_id IS NOT NULL AND l.target_unit_id IS NOT NULL))
     LIMIT 1;
    IF conflict IS NOT NULL THEN
      RAISE EXCEPTION 'lease overlaps lease % at the other level (whole unit vs room)', conflict USING ERRCODE = 'exclusion_violation';
    END IF;
  END IF;
  RETURN NEW;
END $$;

-- The first other lease that has days this lease would have with p_day; NULL is the day being removed, and an active lease then runs on
-- without an end. end_date is the last day the other lease is known to have, NULL when it has none.
CREATE OR REPLACE FUNCTION app.mgt202_overlap(p_org uuid, p_lease uuid, p_day date) RETURNS TABLE(lease_id uuid, start_date date, end_date date)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT o.id, o.start_date, nullif(h.until, 'infinity'::date)
    FROM (SELECT x.*, x.status::text IN ('ended','terminated') AS over,
        coalesce(p_day, CASE WHEN x.status::text IN ('ended','terminated') THEN coalesce(x.terminated_on, x.end_date) ELSE 'infinity'::date END) AS to_day
      FROM public.leases x WHERE x.org_id=p_org AND x.id=p_lease AND x.status::text IN ('pending_signature','active','ended','terminated')) l
    JOIN public.leases o ON o.org_id=l.org_id AND o.unit_id=l.unit_id AND o.id<>l.id
      AND (o.target_room_id=l.target_room_id OR o.target_unit_id IS NOT NULL OR l.target_unit_id IS NOT NULL)
      -- A lease that began before this one gave way when this one was made; a day changes only how long this one runs.
      AND (l.over OR o.start_date>=l.start_date)
    CROSS JOIN LATERAL (SELECT CASE
      WHEN o.status::text IN ('pending_signature','active') THEN coalesce(o.moved_out_on, o.end_date, 'infinity'::date)
      WHEN o.status::text IN ('ended','terminated') THEN coalesce(o.moved_out_on,
        -- An older lease that ended without a day already gave way when this one was made.
        CASE WHEN o.start_date > l.start_date THEN coalesce(o.terminated_on, o.end_date) END) END AS until) h
   WHERE l.start_date <= l.to_day AND o.start_date <= l.to_day AND h.until >= greatest(l.start_date, o.start_date)
   ORDER BY o.start_date, o.id LIMIT 1
$$;

CREATE OR REPLACE FUNCTION app.mgt202_space_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE entered boolean; moved boolean; new_day boolean; new_term boolean; other uuid;
BEGIN
  IF NEW.status::text NOT IN ('pending_signature','active','ended','terminated') THEN RETURN NULL; END IF;
  entered := TG_OP='INSERT' OR OLD.status::text NOT IN ('pending_signature','active','ended','terminated');
  moved := entered OR (NEW.start_date, NEW.target_unit_id, NEW.target_room_id) IS DISTINCT FROM (OLD.start_date, OLD.target_unit_id, OLD.target_room_id);
  new_day := CASE WHEN NEW.moved_out_on IS NULL THEN NOT entered AND OLD.moved_out_on IS NOT NULL
    ELSE moved OR NEW.moved_out_on IS DISTINCT FROM OLD.moved_out_on END;
  new_term := NEW.status::text IN ('pending_signature','active') AND (moved OR NEW.end_date IS DISTINCT FROM OLD.end_date
    OR OLD.status::text NOT IN ('pending_signature','active'));
  IF NOT new_day AND NOT new_term THEN RETURN NULL; END IF;
  PERFORM app.mgt202_space_lock(NEW.unit_id);
  IF new_day THEN SELECT o.lease_id INTO other FROM app.mgt202_overlap(NEW.org_id, NEW.id, NEW.moved_out_on) o; END IF;
  IF other IS NULL AND new_term THEN
    SELECT l.id INTO other FROM public.leases l
      WHERE l.org_id=NEW.org_id AND l.unit_id=NEW.unit_id AND l.id<>NEW.id AND l.status::text IN ('pending_signature','active','ended','terminated')
        AND (l.target_room_id=NEW.target_room_id OR l.target_unit_id IS NOT NULL OR NEW.target_unit_id IS NOT NULL)
        AND l.start_date <= l.moved_out_on AND NEW.start_date <= l.moved_out_on
        AND coalesce(NEW.moved_out_on, NEW.end_date, 'infinity'::date) >= l.start_date LIMIT 1;
  END IF;
  IF other IS NOT NULL THEN
    RAISE EXCEPTION 'lease overlaps lease % by its move-out date', other USING ERRCODE='exclusion_violation'; END IF;
  RETURN NULL;
END $$;

-- The key first, for the writes that fn_lease_target_guard doesn't see. The lease row is locked before, as in the save of the form.
CREATE FUNCTION app.mgt202_space_first() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM app.mgt202_space_lock(NEW.unit_id);
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION app.mgt202_space_first() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER trg_mgt202_space_first BEFORE UPDATE OF moved_out_on, terminated_on, signed_at, esign_status
  ON public.leases FOR EACH ROW EXECUTE FUNCTION app.mgt202_space_first();

ALTER TABLE public.leases
  DROP CONSTRAINT leases_target_unit_id_term_excl,
  DROP CONSTRAINT leases_target_room_id_term_excl,
  ADD CONSTRAINT leases_target_unit_id_days_excl EXCLUDE USING gist (target_unit_id WITH =, (daterange(start_date, CASE WHEN moved_out_on IS NULL THEN end_date ELSE greatest(start_date, least(end_date, moved_out_on)) END, '[]')) WITH &&)
    WHERE (target_unit_id IS NOT NULL AND status IN ('pending_signature','active')),
  ADD CONSTRAINT leases_target_room_id_days_excl EXCLUDE USING gist (target_room_id WITH =, (daterange(start_date, CASE WHEN moved_out_on IS NULL THEN end_date ELSE greatest(start_date, least(end_date, moved_out_on)) END, '[]')) WITH &&)
    WHERE (target_room_id IS NOT NULL AND status IN ('pending_signature','active'));

COMMIT;
