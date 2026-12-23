-- PLT-77-AC11: when a wrong join is cancelled, no vendor may enter on that person's word. In the same
-- transaction as the cut, on every open repair this account reported or answered: the permission to enter
-- and the times at home end, a visit that has not happened goes back to no time agreed (also one agreed by
-- phone), and what the vendor was given (the shared text and photos, the contact hours) is withdrawn until
-- staff share it again, because that text can repeat the permission or a time.
-- The mechanism is one more row in the tenant's own visit history, reason 'join_cancelled', written by the
-- administrator's action: at home, no times. Every reader of the latest choice follows it unchanged, and
-- app.b088_time_state (20261231235408) stops every proposal and agreement made before it. Finished repairs and
-- visits stay.
-- Replaced function and origin:
--   app.b026_work_guard: 20261106190000_b026_vendor_estimates.sql:245 (clearing a planned day starts no work,
--     so an estimate that waits for approval cannot refuse the cancellation)
BEGIN;
SET LOCAL lock_timeout = '5s';

DO $preflight$
BEGIN
  IF (SELECT md5(p.prosrc) FROM pg_catalog.pg_proc p WHERE p.oid = 'app.b026_work_guard()'::regprocedure)
    IS DISTINCT FROM 'c93e3937173ccaaa3eb58633a7ebcee9' THEN
    RAISE EXCEPTION 'PLT-77 preflight: app.b026_work_guard changed' USING ERRCODE = '23514';
  END IF;
END $preflight$;

-- Only this reason may have no time and no lease (a repair can be on the building, not on a lease).
ALTER TABLE app.b088_visit_events DROP CONSTRAINT b088_visit_events_reason_check;
ALTER TABLE app.b088_visit_events ADD CONSTRAINT b088_visit_events_reason_check
  CHECK (reason IN ('reported','authorisation_withdrawn','join_cancelled'));
ALTER TABLE app.b088_visit_events DROP CONSTRAINT b088_visit_events_check;
ALTER TABLE app.b088_visit_events ADD CONSTRAINT b088_visit_events_check
  CHECK (choice = 'authorised_entry' OR cardinality(slots) >= 1 OR reason = 'join_cancelled');
ALTER TABLE app.b088_visit_events ALTER COLUMN lease_id DROP NOT NULL;
ALTER TABLE app.b088_visit_events ADD CONSTRAINT plt77_visit_events_shape
  CHECK (CASE WHEN reason = 'join_cancelled' THEN choice = 'home' AND cardinality(slots) = 0 ELSE lease_id IS NOT NULL END);

CREATE OR REPLACE FUNCTION app.b026_work_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,app AS $$
DECLARE ticket uuid; org uuid; head uuid; must_check boolean;
BEGIN
 IF TG_TABLE_NAME='b013_repair_appointments' THEN
  ticket:=NEW.ticket_id; org:=NEW.org_id;
  must_check:=NEW.event_kind IN ('vendor_proposed','company_confirmed','vendor_completion_submitted');
 ELSIF TG_TABLE_NAME='repair_vendor_jobs' THEN
  ticket:=NEW.ticket_id; org:=NEW.org_id;
  must_check:=NEW.reported_at IS DISTINCT FROM OLD.reported_at OR NEW.reported_cost_minor IS DISTINCT FROM OLD.reported_cost_minor;
 ELSE
  ticket:=NEW.id; org:=NEW.org_id;
  must_check:=(NEW.scheduled_on IS NOT NULL AND NEW.scheduled_on IS DISTINCT FROM OLD.scheduled_on) OR NEW.completed_on IS DISTINCT FROM OLD.completed_on
   OR (NEW.status IS DISTINCT FROM OLD.status AND NEW.status::text IN ('in_progress','resolved','closed'));
 END IF;
 IF must_check AND EXISTS(SELECT 1 FROM app.b026_vendor_estimates WHERE org_id=org AND ticket_id=ticket) THEN
  SELECT current_version_id INTO head FROM app.b013_estimate_heads WHERE org_id=org AND ticket_id=ticket;
  IF NOT coalesce(app.b013_dispatch_allowed(org,head),false) THEN
   RAISE EXCEPTION 'Estimate approval required' USING ERRCODE='40001';
  END IF;
 END IF;
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION app.b026_work_guard() FROM PUBLIC,anon,authenticated,service_role;

-- One repair. False when it is finished or holds nothing that rests on the join.
CREATE FUNCTION app.plt77_end_visit(p_org uuid, p_ticket uuid, p_contact uuid, p_by uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET lock_timeout = '3s' AS $$
DECLARE t public.maintenance_tickets; v_today date; v_day date; v_windows jsonb; v_last text; v_state text; v_shares boolean;
BEGIN
  SELECT * INTO t FROM public.maintenance_tickets x WHERE x.org_id = p_org AND x.id = p_ticket FOR UPDATE;
  IF t.id IS NULL OR t.status::text IN ('resolved','closed','cancelled') THEN RETURN false; END IF;
  PERFORM 1 FROM public.repair_vendor_jobs j WHERE j.org_id = p_org AND j.ticket_id = p_ticket ORDER BY j.id FOR UPDATE;
  SELECT (clock_timestamp() AT TIME ZONE p.timezone)::date INTO v_today
    FROM public.properties p WHERE p.org_id = p_org AND p.id = t.property_id;
  IF t.scheduled_on >= v_today THEN v_day := t.scheduled_on; END IF;
  SELECT e.reason INTO v_last FROM app.b088_visit_events e WHERE e.org_id = p_org AND e.ticket_id = p_ticket
   ORDER BY e.occurred_at DESC, e.id DESC LIMIT 1;
  SELECT s.state INTO v_state FROM app.b088_time_state(p_org, p_ticket) s;
  SELECT jsonb_object_agg(j.id, j.contact_window) INTO v_windows FROM public.repair_vendor_jobs j
   WHERE j.org_id = p_org AND j.ticket_id = p_ticket AND j.active AND j.revoked_at IS NULL AND j.confirmed_at IS NULL;
  IF v_day IS NULL AND v_windows IS NULL AND v_state = 'none' AND coalesce(v_last, 'join_cancelled') = 'join_cancelled' THEN
    RETURN false;
  END IF;

  INSERT INTO app.b088_visit_events(org_id, ticket_id, lease_id, choice, slots, reason, actor_user_id, actor_contact_id, request_id)
  VALUES (p_org, p_ticket, t.lease_id, 'home', '{}', 'join_cancelled', p_by, p_contact, gen_random_uuid());
  -- The planned day of the staff form is shown to the vendor too.
  IF v_day IS NOT NULL THEN
    UPDATE public.maintenance_tickets SET scheduled_on = NULL WHERE org_id = p_org AND id = p_ticket;
  END IF;
  SELECT coalesce((SELECT o.feature_flags->>'vendor_link' = 'true' AND f.value->'enabled' = 'true'::jsonb
      AND jsonb_typeof(f.value->'allowed_org_ids') = 'array' AND f.value->'allowed_org_ids' @> jsonb_build_array(o.id::text)
    FROM public.organizations o JOIN public.platform_settings f ON f.key = 'vendor_link' WHERE o.id = p_org), false) INTO v_shares;
  IF v_shares THEN
    -- app.record_vendor_sharing_history clears the text and the photos and keeps what was approved. The page then
    -- shows nothing and accepts nothing until staff share the case again.
    UPDATE public.repair_vendor_jobs SET sharing_approved_at = NULL, sharing_approved_by = NULL, shared_description = NULL,
        contact_window = '—'
     WHERE org_id = p_org AND ticket_id = p_ticket AND active AND revoked_at IS NULL AND confirmed_at IS NULL;
  ELSE
    -- Without vendor_link the page has no sharing step and shows the repair's own text: the link ends, and
    -- staff dispatch again.
    UPDATE public.repair_vendor_jobs SET active = false, revoked_at = clock_timestamp()
     WHERE org_id = p_org AND ticket_id = p_ticket AND active AND revoked_at IS NULL AND confirmed_at IS NULL;
  END IF;
  INSERT INTO public.audit_log(org_id, actor_user_id, actor_role, table_name, row_id, action, event_type, old_row, new_row, reason)
  VALUES (p_org, p_by, 'staff', 'maintenance_tickets', p_ticket::text, 'update', 'repair_visit_ended',
    jsonb_build_object('scheduledOn', v_day, 'contactWindows', v_windows), NULL, 'join_cancelled');
  RETURN true;
END;
$$;
REVOKE ALL ON FUNCTION app.plt77_end_visit(uuid,uuid,uuid,uuid) FROM PUBLIC, anon, authenticated, service_role;

-- Reported by this account for this contact, or answered by it (permission, times at home, a proposed time).
CREATE FUNCTION app.plt77_end_visits(p_org uuid, p_contact uuid, p_user uuid, p_cancellation uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET lock_timeout = '3s' AS $$
DECLARE v_by uuid; v_ticket uuid;
BEGIN
  SELECT x.cancelled_by INTO STRICT v_by FROM app.plt77_join_cancellations x
   WHERE x.org_id = p_org AND x.id = p_cancellation AND x.contact_id = p_contact AND x.user_id = p_user;
  FOR v_ticket IN
    SELECT t.id FROM public.maintenance_tickets t
     WHERE t.org_id = p_org AND t.status::text NOT IN ('resolved','closed','cancelled')
       AND ((t.reported_by_user = p_user AND (t.reported_by_contact_id = p_contact OR (t.reported_by_contact_id IS NULL
             AND t.lease_id IN (SELECT h.lease_id FROM app.plt77_contact_leases(p_org, p_contact) h))))
         OR EXISTS (SELECT 1 FROM app.b088_visit_events e WHERE e.org_id = p_org AND e.ticket_id = t.id
             AND e.actor_user_id = p_user AND e.actor_contact_id = p_contact)
         OR EXISTS (SELECT 1 FROM app.b088_time_responses r WHERE r.org_id = p_org AND r.ticket_id = t.id
             AND r.actor_user_id = p_user AND r.actor_contact_id = p_contact))
     ORDER BY t.id
  LOOP
    PERFORM app.plt77_end_visit(p_org, v_ticket, p_contact, v_by);
  END LOOP;
END;
$$;
REVOKE ALL ON FUNCTION app.plt77_end_visits(uuid,uuid,uuid,uuid) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION app.plt77_detach_effects(p_org uuid, p_contact uuid, p_user uuid, p_cancellation uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM app.plt77_end_visits(p_org, p_contact, p_user, p_cancellation);
  PERFORM app.plt77_drop_notices(p_org, p_contact, p_user, p_cancellation);
END;
$$;
REVOKE ALL ON FUNCTION app.plt77_detach_effects(uuid,uuid,uuid,uuid) FROM PUBLIC, anon, authenticated, service_role;

-- A repair that was finished when the join was cancelled is left alone. If it is opened again, the old
-- permission must not come back with it.
CREATE FUNCTION app.plt77_reopened_visit() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE r record;
BEGIN
  FOR r IN SELECT DISTINCT ON (x.contact_id) x.contact_id, x.cancelled_by FROM app.plt77_join_cancellations x
    WHERE x.org_id = NEW.org_id AND app.plt77_detached(x.org_id, x.contact_id, x.user_id)
      AND ((NEW.reported_by_user = x.user_id AND (NEW.reported_by_contact_id = x.contact_id
            OR (NEW.reported_by_contact_id IS NULL AND NEW.lease_id = ANY(x.tenant_lease_ids || x.owner_lease_ids))))
        OR EXISTS (SELECT 1 FROM app.b088_visit_events e WHERE e.org_id = NEW.org_id AND e.ticket_id = NEW.id
            AND e.actor_user_id = x.user_id AND e.actor_contact_id = x.contact_id)
        OR EXISTS (SELECT 1 FROM app.b088_time_responses a WHERE a.org_id = NEW.org_id AND a.ticket_id = NEW.id
            AND a.actor_user_id = x.user_id AND a.actor_contact_id = x.contact_id))
    ORDER BY x.contact_id, x.cancelled_at DESC
  LOOP
    PERFORM app.plt77_end_visit(NEW.org_id, NEW.id, r.contact_id, r.cancelled_by);
  END LOOP;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION app.plt77_reopened_visit() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER plt77_reopened_visit AFTER UPDATE OF status ON public.maintenance_tickets
  FOR EACH ROW WHEN (OLD.status::text IN ('resolved','closed','cancelled') AND NEW.status::text NOT IN ('resolved','closed','cancelled'))
  EXECUTE FUNCTION app.plt77_reopened_visit();

-- True from the cancellation until a new time is agreed or the repair is finished.
CREATE FUNCTION app.plt77_visit_pending(p_org uuid, p_ticket uuid) RETURNS boolean
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM public.maintenance_tickets t
    WHERE t.org_id = p_org AND t.id = p_ticket AND t.status::text NOT IN ('resolved','closed','cancelled')
      AND t.scheduled_on IS NULL
      AND EXISTS (SELECT 1 FROM app.b088_visit_events e WHERE e.org_id = p_org AND e.ticket_id = t.id AND e.reason = 'join_cancelled')
      AND (SELECT s.state FROM app.b088_time_state(p_org, t.id) s) NOT IN ('agreed','informed'))
$$;
REVOKE ALL ON FUNCTION app.plt77_visit_pending(uuid,uuid) FROM PUBLIC, anon, authenticated, service_role;

-- Staff's repair page: 'vendor' when a vendor holds the job, 'none' when nobody does, NULL when nothing is pending.
CREATE FUNCTION app.plt77_visit_notice(p_org uuid, p_session uuid, p_ticket uuid) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  -- Everyone who may work on repairs reads it, also a maintenance role.
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE = '42501'; END IF;
  PERFORM public.b017_authorize(p_org, auth.uid(), p_session, 'tickets.update', false);
  IF app.plt77_visit_pending(p_org, p_ticket) IS NOT TRUE THEN RETURN NULL; END IF;
  RETURN (SELECT CASE WHEN t.assigned_vendor_contact_id IS NOT NULL OR EXISTS (SELECT 1 FROM public.repair_vendor_jobs j
      WHERE j.org_id = t.org_id AND j.ticket_id = t.id AND j.active AND j.revoked_at IS NULL) THEN 'vendor' ELSE 'none' END
    FROM public.maintenance_tickets t WHERE t.org_id = p_org AND t.id = p_ticket);
END;
$$;
REVOKE ALL ON FUNCTION app.plt77_visit_notice(uuid,uuid,uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION app.plt77_visit_notice(uuid,uuid,uuid) TO service_role;

-- 「需要重新約定時間的報修」 on the person's page.
CREATE FUNCTION app.plt77_visits_to_arrange(p_org uuid, p_live uuid, p_env text, p_session uuid, p_contact uuid) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM app.b026_account_staff(p_org, p_live, p_env, p_session);
  RETURN (SELECT coalesce(jsonb_agg(jsonb_build_object('ticketId', t.id, 'title', t.title) ORDER BY t.created_at, t.id), '[]'::jsonb)
    FROM public.maintenance_tickets t
    WHERE t.org_id = p_org
      AND t.id IN (SELECT e.ticket_id FROM app.b088_visit_events e
        WHERE e.org_id = p_org AND e.actor_contact_id = p_contact AND e.reason = 'join_cancelled')
      AND app.plt77_visit_pending(p_org, t.id));
END;
$$;
REVOKE ALL ON FUNCTION app.plt77_visits_to_arrange(uuid,uuid,text,uuid,uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION app.plt77_visits_to_arrange(uuid,uuid,text,uuid,uuid) TO service_role;
COMMIT;
