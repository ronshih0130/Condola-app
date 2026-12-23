-- MGT-202 (CoS, 2026-12-22): staff record, correct or remove the day a tenant moves out (leases.moved_out_on, which already stops the
-- bills and the reminders). This adds what the form and the save must know, and the in-app notice for tenants who have joined (AC6: no
-- Email, no LINE, nothing for the owner). app.mgt202_changes holds the old and the new day, never the reason; that stays in the lease's
-- audit row. No room or unit gets two leases on one day through a recorded day, whoever writes it. The bill planners (app.j32_*) are not
-- touched.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

CREATE TABLE app.mgt202_changes (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  org_id uuid NOT NULL, lease_id uuid NOT NULL,
  actor_id uuid NOT NULL REFERENCES auth.users(id),
  changed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  old_day date, new_day date,
  -- The last rent bill runs up to new_day. false when that month was billed before, or is not billed here.
  runs_to_day boolean NOT NULL,
  -- The day was removed while the tenant's own move-out notice stood.
  notice_stands boolean NOT NULL,
  created_tx_id bigint NOT NULL DEFAULT txid_current(),
  UNIQUE (org_id, id),
  FOREIGN KEY (org_id, lease_id) REFERENCES public.leases(org_id, id),
  CHECK (old_day IS DISTINCT FROM new_day), CHECK (new_day IS NOT NULL OR NOT runs_to_day), CHECK (new_day IS NULL OR NOT notice_stands)
);
CREATE INDEX mgt202_changes_lease ON app.mgt202_changes(org_id, lease_id);
ALTER TABLE app.mgt202_changes ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON app.mgt202_changes FROM PUBLIC, anon, authenticated, service_role;

-- What the form and the save need and staff can't read themselves. dead_months: the planner never makes a bill for them again.
-- planned: the day in a move-out notice that still stands. A notice the date itself stands for (not managed) is not one. tenant_notice:
-- the tenant gave it, not the owner.
CREATE FUNCTION app.mgt202_facts(p_org uuid, p_lease uuid)
RETURNS TABLE(settlement_sent boolean, planned date, tenant_notice boolean, dead_months date[], full_bill boolean, reminders boolean, stop_bills boolean, tenant_told boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT EXISTS(SELECT FROM app.deposit_settlement_versions d WHERE d.org_id=p_org AND d.lease_id=p_lease),
    (SELECT n.planned_on FROM app.read_effective_move_out_notice(p_org,p_lease,(statement_timestamp() AT TIME ZONE 'UTC')::date) n WHERE n.managed),
    EXISTS(SELECT FROM app.read_effective_move_out_notice(p_org,p_lease,(statement_timestamp() AT TIME ZONE 'UTC')::date) n WHERE n.managed AND n.declined),
    ARRAY(SELECT s.bill_month FROM app.b124_invoice_stops s WHERE s.org_id=p_org AND s.lease_id=p_lease
      UNION SELECT o.month_start FROM app.b008_monthly_rent_occurrences o WHERE o.org_id=p_org AND o.lease_id=p_lease ORDER BY 1),
    app.j32_flag_on(p_org,'full_bill_v1'),
    app.j32_flag_on(p_org,'rent_reminders_v2') AND EXISTS(SELECT FROM public.reminder_rules r
      WHERE r.org_id=p_org AND r.is_enabled AND r.event_type::text IN ('rent_due','rent_overdue')),
    app.b124_flag_on(p_org),
    app.j32_flag_on(p_org,'notification_center_v2') AND EXISTS(SELECT FROM public.lease_parties lp JOIN public.contacts c ON c.org_id=lp.org_id AND c.id=lp.contact_id
      WHERE lp.org_id=p_org AND lp.lease_id=p_lease AND lp.role IN ('primary','co_tenant') AND c.user_id IS NOT NULL AND c.is_tenant AND c.archived_at IS NULL)
$$;
REVOKE ALL ON FUNCTION app.mgt202_facts(uuid,uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION app.mgt202_facts(uuid,uuid) TO service_role;

-- Which days of a room or unit a lease has. leases.term and its exclusion rule know only leases that are pending or active, and only up to
-- the end date. The bill planners go by the move-out day: also after the end date, and for a lease that has ended. So on top of the term:
--   pending or active: the days after its end date up to its move-out day;
--   ended or terminated: from its start to its move-out day. After an early move-out the days that follow are free again.
-- A lease without a recorded day keeps the rules from before. A draft or cancelled lease has no days.
--
-- The first other lease that already has days this lease would get with p_day; NULL is the day being removed, and an active lease then
-- runs on without an end. end_date is the last day the other lease is known to have, NULL when it has none.
CREATE FUNCTION app.mgt202_overlap(p_org uuid, p_lease uuid, p_day date) RETURNS TABLE(lease_id uuid, start_date date, end_date date)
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
REVOKE ALL ON FUNCTION app.mgt202_overlap(uuid,uuid,date) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION app.mgt202_overlap(uuid,uuid,date) TO service_role;

-- One at a time per unit, until the end of the transaction. The key is the one MGT-185A's triggers already take for the unit on every
-- write of a lease, its parties or its papers. A second key could be taken in the other order and stop both sessions.
CREATE FUNCTION app.mgt202_space_lock(p_unit uuid) RETURNS void
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT pg_advisory_xact_lock(hashtextextended('mgt185a:'||p_unit::text, 0))
$$;
REVOKE ALL ON FUNCTION app.mgt202_space_lock(uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION app.mgt202_space_lock(uuid) TO service_role;

-- The same rule for every writer, from both sides: a day that is recorded, changed or removed, and a lease that is made or moved later.
-- Ending or signing a lease gives it no days and is left alone, so the nightly run never stops here.
CREATE FUNCTION app.mgt202_space_guard() RETURNS trigger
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
REVOKE ALL ON FUNCTION app.mgt202_space_guard() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER trg_mgt202_space_guard AFTER INSERT OR UPDATE OF start_date, end_date, status, target_unit_id, target_room_id, moved_out_on
  ON public.leases FOR EACH ROW EXECUTE FUNCTION app.mgt202_space_guard();

ALTER TABLE app.b028_center_events ADD COLUMN mgt202_change_id bigint,
  ADD CONSTRAINT mgt202_center_source_fk FOREIGN KEY (org_id, mgt202_change_id) REFERENCES app.mgt202_changes(org_id, id),
  ADD CONSTRAINT mgt202_center_source_unique UNIQUE (org_id, mgt202_change_id);

-- Who may see the notice, judged again on every read: a tenant still on the lease.
CREATE FUNCTION app.mgt202_notice_current(p_org uuid, p_change bigint, p_contact uuid, p_actor uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM app.mgt202_changes h
    JOIN public.contacts c ON c.org_id=h.org_id AND c.id=p_contact AND c.user_id=p_actor AND c.is_tenant AND c.archived_at IS NULL
    JOIN public.lease_parties lp ON lp.org_id=h.org_id AND lp.lease_id=h.lease_id AND lp.contact_id=c.id AND lp.role IN ('primary','co_tenant')
    WHERE h.org_id=p_org AND h.id=p_change)
$$;
REVOKE ALL ON FUNCTION app.mgt202_notice_current(uuid,bigint,uuid,uuid) FROM PUBLIC, anon, authenticated, service_role;

-- The kind list and the exact-source rule each gain this one source, on top of whatever they say in this database.
DO $checks$
DECLARE kinds text; source text; others text;
BEGIN
  SELECT pg_get_constraintdef(oid) INTO STRICT kinds FROM pg_constraint
    WHERE conrelid='app.b028_center_events'::regclass AND conname='b028_center_events_kind_check';
  SELECT pg_get_constraintdef(oid) INTO STRICT source FROM pg_constraint
    WHERE conrelid='app.b028_center_events'::regclass AND conname='b017_center_exact_source';
  IF kinds !~ '^CHECK \(.*\)$' OR source !~ '^CHECK \(.*\)$' THEN RAISE EXCEPTION 'MGT-202 preflight: a check of b028_center_events changed'; END IF;
  -- Every other source column, also one that a later or parallel migration added.
  SELECT string_agg(quote_ident(attname), ', ' ORDER BY attnum) INTO STRICT others FROM pg_attribute
    WHERE attrelid='app.b028_center_events'::regclass AND attnum>0 AND NOT attisdropped AND attname<>'mgt202_change_id'
      AND (attname LIKE '%\_event\_id' OR attname LIKE '%\_source\_id' OR attname LIKE '%\_selection\_id' OR attname LIKE '%\_correction\_id'
        OR attname LIKE '%\_notice\_id' OR attname IN ('ticket_id','job_id'));
  ALTER TABLE app.b028_center_events DROP CONSTRAINT b028_center_events_kind_check, DROP CONSTRAINT b017_center_exact_source;
  EXECUTE format('ALTER TABLE app.b028_center_events ADD CONSTRAINT b028_center_events_kind_check CHECK (kind=''move_out_date_changed'' OR %s)',
    substr(kinds, 7));
  EXECUTE format('ALTER TABLE app.b028_center_events ADD CONSTRAINT b017_center_exact_source CHECK (
    CASE WHEN mgt202_change_id IS NOT NULL OR kind=''move_out_date_changed''
      THEN mgt202_change_id IS NOT NULL AND kind=''move_out_date_changed'' AND num_nonnulls(%s)=0 ELSE %s END)', others, substr(source, 7));
END $checks$;

-- The five center functions each gain the branch for this source and nothing else. One exact match per anchor, or nothing is applied.
DO $patch$
DECLARE p record; body text;
BEGIN
  FOR p IN SELECT * FROM (VALUES
    (1, 'app.b028_center_source_valid()', E' IF NEW.m176_selection_id IS NOT NULL THEN\n',
     $n$ IF NEW.mgt202_change_id IS NOT NULL THEN
  IF NOT EXISTS(SELECT 1 FROM app.mgt202_changes h WHERE h.org_id=NEW.org_id AND h.id=NEW.mgt202_change_id
      AND h.changed_at=NEW.occurred_at AND h.created_tx_id=txid_current()) THEN
   RAISE EXCEPTION 'Invalid event source' USING ERRCODE='23514'; END IF;
  RETURN NULL;
 END IF;
$n$, true),
    (2, 'app.b028_center_recipient_valid()', E' IF e.m176_selection_id IS NOT NULL THEN\n',
     $n$ IF e.mgt202_change_id IS NOT NULL THEN
  PERFORM 1 FROM public.contacts c WHERE c.org_id=NEW.org_id AND c.id=NEW.contact_id FOR SHARE NOWAIT;
  IF NEW.persona<>'tenant' OR NEW.b120_recipient_id IS NOT NULL
    OR NOT app.mgt202_notice_current(NEW.org_id,e.mgt202_change_id,NEW.contact_id,NEW.principal_user_id)
    OR NOT EXISTS(SELECT 1 FROM app.mgt202_changes h WHERE h.org_id=e.org_id AND h.id=e.mgt202_change_id AND h.created_tx_id=txid_current()) THEN
    RAISE EXCEPTION 'Invalid recipient' USING ERRCODE='23514'; END IF;
  RETURN NEW;
 END IF;
$n$, true),
    (3, 'app.b028_center_session(uuid,uuid,text,uuid,text,text,uuid,uuid)', 'e.b120_event_id,e.m176_selection_id,', 'e.mgt202_change_id,', true),
    (4, 'app.b028_center_session(uuid,uuid,text,uuid,text,text,uuid,uuid)', E'  ELSIF r.b120_event_id IS NOT NULL THEN\n',
     $n$  ELSIF r.mgt202_change_id IS NOT NULL THEN
   PERFORM 1 FROM public.contacts c WHERE c.org_id=p_org AND c.id=r.contact_id FOR SHARE NOWAIT;
   IF p_persona<>'tenant' OR NOT app.mgt202_notice_current(p_org,r.mgt202_change_id,r.contact_id,v_actor) THEN CONTINUE; END IF;
   SELECT h.lease_id,l.property_id INTO v_lease,v_property FROM app.mgt202_changes h
    JOIN public.leases l ON l.org_id=h.org_id AND l.id=h.lease_id WHERE h.org_id=p_org AND h.id=r.mgt202_change_id;
$n$, true),
    (5, 'app.b028_center_mark_commit()', E' ELSIF NEW.persona=\'owner\' AND NOT EXISTS (SELECT 1 FROM public.organizations o ',
     $n$ ELSIF EXISTS(SELECT 1 FROM app.b028_center_recipients r JOIN app.b028_center_events e ON e.org_id=r.org_id AND e.id=r.event_id
     WHERE r.org_id=NEW.org_id AND r.id=NEW.recipient_id AND e.mgt202_change_id IS NOT NULL) THEN
  IF NEW.persona<>'tenant' OR NOT EXISTS(
    SELECT 1 FROM app.b028_center_recipients r JOIN app.b028_center_events e ON e.org_id=r.org_id AND e.id=r.event_id
    WHERE r.org_id=NEW.org_id AND r.id=NEW.recipient_id AND r.contact_id=NEW.contact_id AND r.principal_user_id=NEW.actor_id
      AND app.mgt202_notice_current(NEW.org_id,e.mgt202_change_id,NEW.contact_id,NEW.actor_id)) THEN
   RAISE EXCEPTION 'Notification unavailable' USING ERRCODE='42501'; END IF;
$n$, true),
    (6, 'app.b064_center_session(uuid,uuid,text,uuid,text,text,uuid,uuid)', 'e.b120_event_id,e.m176_selection_id', 'e.mgt202_change_id,', true),
    (7, 'app.b064_center_session(uuid,uuid,text,uuid,text,text,uuid,uuid)', E'   ELSIF ev.b120_event_id IS NOT NULL THEN\n',
     $n$   ELSIF ev.mgt202_change_id IS NOT NULL THEN
    SELECT h.lease_id INTO v_lease FROM app.mgt202_changes h WHERE h.org_id=p_org AND h.id=ev.mgt202_change_id;
$n$, true),
    (8, 'app.b064_center_session(uuid,uuid,text,uuid,text,text,uuid,uuid)', E'    ELSIF ev.ekind=\'report_version_recorded\' THEN\n',
     $n$    ELSIF ev.mgt202_change_id IS NOT NULL THEN
     -- The tenant's lease page.
     dest_kind:='lease'; dest_ref:=v_lease;
$n$, true)
  ) AS x(n, sig, anchor, added, before) ORDER BY n LOOP
    body := pg_get_functiondef(p.sig::regprocedure);
    IF (length(body) - length(replace(body, p.anchor, ''))) <> length(p.anchor) THEN
      RAISE EXCEPTION 'MGT-202 preflight: % changed (%)', p.sig, p.n; END IF;
    EXECUTE replace(body, p.anchor, p.added || p.anchor);
  END LOOP;
END $patch$;

-- Called once inside the save, after the lease row changed. Keeps the change and, where the center is on, tells the tenants who have joined.
CREATE FUNCTION app.mgt202_notify(p_org uuid, p_lease uuid, p_old date, p_new date, p_runs boolean) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE h app.mgt202_changes; told record; event uuid; actor uuid := auth.uid();
BEGIN
  -- Only inside the save itself: its audit row carries this transaction's request id and the same two days.
  IF p_org::text IS DISTINCT FROM current_setting('app.active_org_id',true) OR NOT EXISTS (SELECT 1 FROM public.audit_log a
      WHERE a.org_id=p_org AND a.table_name='leases' AND a.row_id::text=p_lease::text AND a.action='update' AND a.actor_user_id=actor
        AND a.request_id=current_setting('app.request_id',true) AND a.request_id LIKE 'mgt202:%' AND a.xmin=pg_current_xact_id()::xid
        AND (a.old_row->>'moved_out_on')::date IS NOT DISTINCT FROM p_old AND (a.new_row->>'moved_out_on')::date IS NOT DISTINCT FROM p_new) THEN
    RAISE EXCEPTION 'MGT-202: no move-out date to tell about' USING ERRCODE='42501';
  END IF;
  INSERT INTO app.mgt202_changes(org_id,lease_id,actor_id,old_day,new_day,runs_to_day,notice_stands) VALUES (p_org,p_lease,actor,p_old,p_new,p_runs,
    p_new IS NULL AND (SELECT f.tenant_notice FROM app.mgt202_facts(p_org,p_lease) f))
    RETURNING * INTO STRICT h;
  -- Without the center nobody could open it, and an old notice must not appear when it is turned on later.
  IF NOT app.j32_flag_on(p_org,'notification_center_v2') THEN RETURN; END IF;
  FOR told IN SELECT DISTINCT ON (c.user_id) c.id AS contact, c.user_id AS principal
      FROM public.lease_parties lp JOIN public.contacts c ON c.org_id=lp.org_id AND c.id=lp.contact_id
      WHERE lp.org_id=p_org AND lp.lease_id=p_lease AND c.user_id IS NOT NULL AND app.mgt202_notice_current(p_org,h.id,c.id,c.user_id)
      ORDER BY c.user_id,c.id LOOP
    IF event IS NULL THEN
      INSERT INTO app.b028_center_events(org_id,kind,mgt202_change_id,occurred_at) VALUES (p_org,'move_out_date_changed',h.id,h.changed_at) RETURNING id INTO event;
    END IF;
    INSERT INTO app.b028_center_recipients(org_id,event_id,persona,principal_user_id,contact_id) VALUES (p_org,event,'tenant',told.principal,told.contact);
  END LOOP;
END $$;
REVOKE ALL ON FUNCTION app.mgt202_notify(uuid,uuid,date,date,boolean) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION app.mgt202_notify(uuid,uuid,date,date,boolean) TO service_role;

-- What a listed row says. Only the signed-in recipient's own rows.
CREATE FUNCTION app.mgt202_notice_content(p_org uuid, p_recipients uuid[])
RETURNS TABLE(recipient_id uuid, company text, place text, day date, runs_to_day boolean, notice_stands boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT r.id, o.name, concat_ws(' ', p.name, u.label, rm.label), h.new_day, h.runs_to_day, h.notice_stands
  FROM app.b028_center_recipients r JOIN app.b028_center_events e ON e.org_id=r.org_id AND e.id=r.event_id
  JOIN app.mgt202_changes h ON h.org_id=e.org_id AND h.id=e.mgt202_change_id
  JOIN public.organizations o ON o.id=h.org_id JOIN public.leases l ON l.org_id=h.org_id AND l.id=h.lease_id
  JOIN public.properties p ON p.org_id=l.org_id AND p.id=l.property_id JOIN public.units u ON u.org_id=l.org_id AND u.id=l.unit_id
  LEFT JOIN public.rooms rm ON rm.org_id=l.org_id AND rm.id=l.target_room_id
  WHERE r.org_id=p_org AND r.id=ANY(p_recipients) AND r.persona='tenant' AND r.principal_user_id=auth.uid()
    AND app.mgt202_notice_current(p_org,h.id,r.contact_id,r.principal_user_id)
$$;
REVOKE ALL ON FUNCTION app.mgt202_notice_content(uuid,uuid[]) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION app.mgt202_notice_content(uuid,uuid[]) TO service_role;
COMMIT;
