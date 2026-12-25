-- MGT-202-AC5b undo: until its end date a lease keeps its room again, whatever move-out day is recorded. Run as migration owner, after the
-- app from before is back. The database's old rules can't come back once a room has been let again early: this then stops and changes
-- nothing, and the repair is a new migration.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $check$
DECLARE p record;
BEGIN
  FOR p IN SELECT * FROM (VALUES
    ('public.fn_lease_target_guard()', 'de4311d0c59c059d998f47d731dd25e3'),
    ('app.mgt202_overlap(uuid,uuid,date)', '1bd480c5bdf297ab0b0d282e23dc1fdb'),
    ('app.mgt202_space_guard()', '8beb28ccbb6c61c79c0a7d8c0c287ac1')) AS x(sig, hash) LOOP
    IF (SELECT md5(prosrc) FROM pg_catalog.pg_proc WHERE oid = to_regprocedure(p.sig)) IS DISTINCT FROM p.hash THEN
      RAISE EXCEPTION 'room free after move-out undo: % is not as expected', p.sig USING ERRCODE='23514'; END IF;
  END LOOP;
END $check$;

LOCK TABLE public.leases IN ACCESS EXCLUSIVE MODE;
DO $let_again$
DECLARE pairs bigint;
BEGIN
  SELECT count(*) INTO pairs FROM public.leases a JOIN public.leases b ON b.unit_id=a.unit_id AND b.id>a.id AND b.term && a.term
      AND (a.target_room_id=b.target_room_id OR a.target_unit_id IS NOT NULL OR b.target_unit_id IS NOT NULL)
    WHERE a.status IN ('pending_signature','active') AND b.status IN ('pending_signature','active');
  IF pairs > 0 THEN
    RAISE EXCEPTION 'The old rules can''t come back: % room(s) or unit(s) have been let again before the first lease''s end date. Nothing was changed.', pairs
      USING ERRCODE='23514', HINT='Repair forward with a new migration.';
  END IF;
END $let_again$;

ALTER TABLE public.leases
  DROP CONSTRAINT leases_target_unit_id_days_excl,
  DROP CONSTRAINT leases_target_room_id_days_excl,
  ADD CONSTRAINT leases_target_unit_id_term_excl EXCLUDE USING gist (target_unit_id WITH =, term WITH &&)
    WHERE (target_unit_id IS NOT NULL AND status IN ('pending_signature','active')),
  ADD CONSTRAINT leases_target_room_id_term_excl EXCLUDE USING gist (target_room_id WITH =, term WITH &&)
    WHERE (target_room_id IS NOT NULL AND status IN ('pending_signature','active'));
DROP TRIGGER trg_mgt202_space_first ON public.leases;
DROP FUNCTION app.mgt202_space_first();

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
       AND l.term && daterange(NEW.start_date, NEW.end_date, '[]')  -- NEW.term not yet generated in BEFORE trigger
       AND ((NEW.target_unit_id IS NOT NULL AND l.target_room_id IS NOT NULL)
         OR (NEW.target_room_id IS NOT NULL AND l.target_unit_id IS NOT NULL))
     LIMIT 1;
    IF conflict IS NOT NULL THEN
      RAISE EXCEPTION 'lease overlaps lease % at the other level (whole unit vs room)', conflict USING ERRCODE = 'exclusion_violation';
    END IF;
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION app.mgt202_overlap(p_org uuid, p_lease uuid, p_day date) RETURNS TABLE(lease_id uuid, start_date date, end_date date)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT o.id, o.start_date, nullif(h.until, 'infinity'::date)
    FROM (SELECT x.*, CASE WHEN x.status::text IN ('ended','terminated') THEN x.start_date ELSE x.end_date + 1 END AS from_day,
        coalesce(p_day, CASE WHEN x.status::text IN ('ended','terminated') THEN coalesce(x.terminated_on, x.end_date) ELSE 'infinity'::date END) AS to_day
      FROM public.leases x WHERE x.org_id=p_org AND x.id=p_lease AND x.status::text IN ('pending_signature','active','ended','terminated')) l
    JOIN public.leases o ON o.org_id=l.org_id AND o.unit_id=l.unit_id AND o.id<>l.id
      AND (o.target_room_id=l.target_room_id OR o.target_unit_id IS NOT NULL OR l.target_unit_id IS NOT NULL)
    CROSS JOIN LATERAL (SELECT CASE
      WHEN o.status::text IN ('pending_signature','active') THEN greatest(coalesce(o.end_date, 'infinity'::date), o.moved_out_on)
      WHEN o.status::text IN ('ended','terminated') THEN coalesce(o.moved_out_on,
        -- An older lease that ended without a day already gave way when this one was made.
        CASE WHEN o.start_date > l.start_date THEN coalesce(o.terminated_on, o.end_date) END) END AS until) h
   WHERE l.from_day <= l.to_day AND o.start_date <= l.to_day AND h.until >= greatest(l.from_day, o.start_date)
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
      CROSS JOIN LATERAL (SELECT CASE WHEN l.status::text IN ('ended','terminated') THEN l.start_date ELSE l.end_date + 1 END AS from_day) h
      WHERE l.org_id=NEW.org_id AND l.unit_id=NEW.unit_id AND l.id<>NEW.id AND l.status::text IN ('pending_signature','active','ended','terminated')
        AND (l.target_room_id=NEW.target_room_id OR l.target_unit_id IS NOT NULL OR NEW.target_unit_id IS NOT NULL)
        AND h.from_day <= l.moved_out_on AND NEW.start_date <= l.moved_out_on AND coalesce(NEW.end_date, 'infinity'::date) >= h.from_day LIMIT 1;
  END IF;
  IF other IS NOT NULL THEN
    RAISE EXCEPTION 'lease overlaps lease % by its move-out date', other USING ERRCODE='exclusion_violation'; END IF;
  RETURN NULL;
END $$;

COMMIT;
