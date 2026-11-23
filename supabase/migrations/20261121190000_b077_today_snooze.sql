-- B-077 (BR3-DEP) + MGT-142-AC1…AC9: per-viewer snooze state for 今天「稍後再說」. Design note r3.1 (Codex r4 PASS).
-- Additive, forward-only. Nothing existing is replaced; no policy, grant, flag or data change on an existing object.
-- NEW: app.b077_today_snoozes (the viewer's snoozes) and app.b077_owner_link_events (append-only owner-link events),
-- both RLS on with no application grants; internal helpers app.b077_actor (admission) and app.b077_source_token
-- (per-row source revision token), granted to no one; three service-only gateways app.b077_snooze_list / _save / _clear
-- (VOLATILE: b013_actor takes FOR SHARE; EXECUTE to service_role only); and ONE add-only AFTER row trigger on
-- public.property_owners that only INSERTs into app.b077_owner_link_events (no UPDATE, no unique key besides a fresh
-- identity id, no FK), so it adds no lock another owner-link writer can wait on.
-- Never stored: payment:* (MGT-142-AC5), reply (AC8), overdue:* (not 輪到你). A row collapses only while its turn-fact
-- digest (app, from a server re-read), its source token (SQL) and, for count rows, its count still match; any mismatch
-- is written durably as invalidated_at (AC9 Q52: an early return stays until snoozed again).
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';

CREATE TABLE app.b077_today_snoozes (
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  row_key text NOT NULL CHECK (row_key ~ '^(repair:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|rental:(vacant|renewal_ask|early_vacancy):(unit|room):[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|bank|month-close:[0-9]{4}-(0[1-9]|1[0-2]))$'),
  ref_id uuid,
  fact_digest text NOT NULL CHECK (fact_digest ~ '^[0-9a-f]{64}$'),
  source_token text NOT NULL CHECK (source_token ~ '^[0-9a-f]{32}$'),
  fact_count integer CHECK (fact_count >= 0),
  until_date date NOT NULL,
  saved_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  invalidated_at timestamptz,
  PRIMARY KEY (org_id, user_id, row_key),
  CHECK ((row_key = 'bank' OR row_key LIKE 'month-close:%') = (fact_count IS NOT NULL)),
  CHECK ((row_key ~ '^rental:(renewal_ask|early_vacancy):') = (ref_id IS NOT NULL))
);
ALTER TABLE app.b077_today_snoozes ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON app.b077_today_snoozes FROM PUBLIC, anon, authenticated, service_role;

-- Append-only owner-link events. No FK on org_id on purpose: deleting an organization cascades into property_owners
-- and the trigger then appends an event for that org; an FK would make the org delete fail. No prune in this build
-- (a later prune deletes only rows older than 130 days and accepts one early return of an active 月結 snooze).
CREATE TABLE app.b077_owner_link_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  org_id uuid NOT NULL,
  at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX b077_owner_link_events_org_idx ON app.b077_owner_link_events (org_id, id);
ALTER TABLE app.b077_owner_link_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON app.b077_owner_link_events FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION app.b077_owner_link_event() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 -- Plain INSERTs only: no UPDATE, no ON CONFLICT, no unique key besides the fresh identity id.
 IF TG_OP IN ('UPDATE','DELETE') THEN INSERT INTO app.b077_owner_link_events (org_id) VALUES (OLD.org_id); END IF;
 IF TG_OP = 'INSERT' OR (TG_OP = 'UPDATE' AND NEW.org_id IS DISTINCT FROM OLD.org_id) THEN
  INSERT INTO app.b077_owner_link_events (org_id) VALUES (NEW.org_id); END IF;
 RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION app.b077_owner_link_event() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER b077_owner_link_event
 AFTER INSERT OR DELETE OR UPDATE OF org_id, property_id, owner_contact_id, effective_from, effective_to
 ON public.property_owners FOR EACH ROW EXECUTE FUNCTION app.b077_owner_link_event();

-- Admission, copied from app.b3_staff_repair_turns (20261115170100_b3_staff_repair_turns.sql:14–27) with the
-- 今天 roles and key: env/live tuple, live session (app.b013_actor), native admin/manager/accountant on both the
-- selected org and the live ceiling (public.b017_resolve) with dash.view, and not paused. Returns the actor.
CREATE FUNCTION app.b077_actor(p_org uuid, p_live uuid, p_env text, p_session uuid) RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE actor record; authority jsonb;
BEGIN
 IF current_setting('app.active_org_id',true) IS DISTINCT FROM p_org::text
   OR current_setting('app.env',true) IS DISTINCT FROM p_env
   OR NOT EXISTS(SELECT 1 FROM public.organizations o
     JOIN public.organizations live ON live.id=p_live AND live.environment='live' AND live.live_org_id IS NULL
     WHERE o.id=p_org AND o.environment::text=p_env AND
       ((p_env='live' AND o.id=p_live AND o.live_org_id IS NULL) OR (p_env='sandbox' AND o.live_org_id=p_live)))
 THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 SELECT * INTO actor FROM app.b013_actor(p_org,p_session);
 IF actor.actor IS NULL OR actor.member_role IS NULL OR actor.member_role NOT IN ('admin','manager','accountant') THEN
   RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 authority:=public.b017_resolve(p_live,actor.actor,p_session);
 IF coalesce(authority->>'nativeRole','') NOT IN ('admin','manager','accountant')
   OR NOT coalesce(authority->'keys' ? 'dash.view',false)
   OR app.b056_member_paused(p_org,actor.actor) OR app.b056_member_paused(p_live,actor.actor)
 THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 RETURN actor.actor;
END $$;
REVOKE ALL ON FUNCTION app.b077_actor(uuid,uuid,text,uuid) FROM PUBLIC, anon, authenticated, service_role;

-- The per-row source revision token (design note r3.1 §3.2). Reads only rows of p_org. Repair and rental parts hash
-- whole rows (any insert, update or delete changes them); the count parts depend only on what raises the count and
-- are monotonic (bank lines are only inserted; owner-link events are only appended; audit ids only grow), with
-- count(*) next to max(id) so a late commit with a lower id is still seen. Token contents never leave the database.
CREATE FUNCTION app.b077_source_token(p_org uuid, p_key text, p_ref uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE target uuid; target_kind text; result jsonb;
BEGIN
 IF p_key ~ '^repair:' THEN
  target:=substr(p_key,8)::uuid;
  SELECT jsonb_build_object(
   'ticket',(SELECT md5(to_jsonb(t)::text) FROM public.maintenance_tickets t WHERE t.org_id=p_org AND t.id=target),
   'comments',(SELECT jsonb_build_array(count(*),md5(coalesce(jsonb_agg(to_jsonb(x) ORDER BY x.id)::text,'')))
     FROM public.ticket_comments x WHERE x.org_id=p_org AND x.ticket_id=target),
   'attachments',(SELECT jsonb_build_array(count(*),md5(coalesce(jsonb_agg(to_jsonb(x) ORDER BY x.id)::text,'')))
     FROM public.ticket_attachments x WHERE x.org_id=p_org AND x.ticket_id=target),
   'jobs',(SELECT jsonb_build_array(count(*),md5(coalesce(jsonb_agg(to_jsonb(x) ORDER BY x.id)::text,'')))
     FROM public.repair_vendor_jobs x WHERE x.org_id=p_org AND x.ticket_id=target),
   'expenses',(SELECT jsonb_build_array(count(*),md5(coalesce(jsonb_agg(to_jsonb(x) ORDER BY x.id)::text,'')))
     FROM public.expenses x WHERE x.org_id=p_org AND x.ticket_id=target),
   'head',(SELECT md5(to_jsonb(h)::text) FROM app.b013_estimate_heads h WHERE h.org_id=p_org AND h.ticket_id=target),
   'versions',(SELECT jsonb_build_array(count(*),md5(coalesce(jsonb_agg(to_jsonb(x) ORDER BY x.id)::text,'')))
     FROM app.b013_estimate_versions x WHERE x.org_id=p_org AND x.ticket_id=target),
   'decisions',(SELECT jsonb_build_array(count(*),md5(coalesce(jsonb_agg(to_jsonb(x) ORDER BY x.id)::text,'')))
     FROM app.b013_estimate_decisions x WHERE x.org_id=p_org AND x.ticket_id=target),
   'appointments',(SELECT jsonb_build_array(count(*),md5(coalesce(jsonb_agg(to_jsonb(x) ORDER BY x.id)::text,'')))
     FROM app.b013_repair_appointments x WHERE x.org_id=p_org AND x.ticket_id=target),
   'emergencies',(SELECT jsonb_build_array(count(*),md5(coalesce(jsonb_agg(to_jsonb(x) ORDER BY x.id)::text,'')))
     FROM app.b013_repair_emergencies x WHERE x.org_id=p_org AND x.ticket_id=target),
   'estimates',(SELECT jsonb_build_array(count(*),md5(coalesce(jsonb_agg(to_jsonb(x) ORDER BY x.version_id)::text,'')))
     FROM app.b026_vendor_estimates x WHERE x.org_id=p_org AND x.ticket_id=target)) INTO result;
  RETURN result;
 ELSIF p_key ~ '^rental:(renewal_ask|early_vacancy):' THEN
  SELECT jsonb_build_object(
   'lease',(SELECT md5(to_jsonb(l)::text) FROM public.leases l WHERE l.org_id=p_org AND l.id=p_ref),
   'messages',(SELECT jsonb_build_array(count(*),md5(coalesce(string_agg(m.id::text||'/'||coalesce(m.edited_at::text,'')||'/'
       ||coalesce(m.deleted_at::text,''),',' ORDER BY m.id),'')))
     FROM public.messages m JOIN public.message_threads th ON th.org_id=m.org_id AND th.id=m.thread_id
     WHERE th.org_id=p_org AND th.lease_id=p_ref),
   'payments',(SELECT jsonb_build_array(count(*),md5(coalesce(jsonb_agg(to_jsonb(p) ORDER BY p.id)::text,'')))
     FROM public.payments p WHERE p.org_id=p_org AND p.lease_id=p_ref)) INTO result;
  RETURN result;
 ELSIF p_key ~ '^rental:vacant:' THEN
  target_kind:=split_part(p_key,':',3); target:=split_part(p_key,':',4)::uuid;
  SELECT jsonb_build_object(
   'space',CASE WHEN target_kind='room' THEN (SELECT md5(to_jsonb(r)::text) FROM public.rooms r WHERE r.org_id=p_org AND r.id=target)
     ELSE (SELECT md5(to_jsonb(u)::text) FROM public.units u WHERE u.org_id=p_org AND u.id=target) END,
   'leases',(SELECT jsonb_build_array(count(*),md5(coalesce(jsonb_agg(to_jsonb(l) ORDER BY l.id)::text,'')))
     FROM public.leases l WHERE l.org_id=p_org AND CASE WHEN target_kind='room' THEN l.target_room_id=target
       ELSE l.target_unit_id=target AND l.target_room_id IS NULL END)) INTO result;
  RETURN result;
 ELSIF p_key='bank' THEN
  SELECT jsonb_build_object('lines',jsonb_build_array(count(*),max(b.created_at))) INTO result
    FROM public.bank_transactions b WHERE b.org_id=p_org;
  RETURN result;
 ELSIF p_key LIKE 'month-close:%' THEN
  SELECT jsonb_build_object(
   'links',(SELECT jsonb_build_array(count(*),max(e.id)) FROM app.b077_owner_link_events e WHERE e.org_id=p_org),
   'contacts',(SELECT jsonb_build_array(count(*),max(a.id)) FROM public.audit_log a
     WHERE a.org_id=p_org AND a.table_name='contacts'
       AND (a.action::text<>'update' OR a.changed_cols && ARRAY['is_owner','archived_at']::text[]))) INTO result;
  RETURN result;
 END IF;
 RAISE EXCEPTION 'Invalid snooze key' USING ERRCODE='22023';
END $$;
REVOKE ALL ON FUNCTION app.b077_source_token(uuid,text,uuid) FROM PUBLIC, anon, authenticated, service_role;

-- MGT-142-AC2/AC3/AC4/AC7/AC9: the viewer's matches among the current candidate rows (at most 200; never truncated).
-- A candidate with an active stored row that no longer matches is invalidated durably (AC9 Q52). Rows that are not
-- candidates are neither read back nor touched.
CREATE FUNCTION app.b077_snooze_list(p_org uuid,p_live uuid,p_env text,p_session uuid,p_candidates jsonb)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE actor uuid; today date; c jsonb; s record; ckey text; cdigest text; ccount integer; cref uuid; matched jsonb:='[]'::jsonb;
 keys text[]:='{}';
BEGIN
 actor:=app.b077_actor(p_org,p_live,p_env,p_session);
 IF jsonb_typeof(p_candidates) IS DISTINCT FROM 'array' OR jsonb_array_length(p_candidates)>200 THEN
   RAISE EXCEPTION 'Invalid snooze candidates' USING ERRCODE='22023'; END IF;
 SELECT (clock_timestamp() AT TIME ZONE o.timezone)::date INTO today FROM public.organizations o WHERE o.id=p_org;
 FOR c IN SELECT value FROM jsonb_array_elements(p_candidates) LOOP
  IF jsonb_typeof(c) IS DISTINCT FROM 'object' OR NOT c ?& ARRAY['key','digest','count','ref']
    OR c - ARRAY['key','digest','count','ref'] <> '{}'::jsonb
    OR jsonb_typeof(c->'key') IS DISTINCT FROM 'string' OR jsonb_typeof(c->'digest') IS DISTINCT FROM 'string'
    OR jsonb_typeof(c->'count') NOT IN ('number','null') OR jsonb_typeof(c->'ref') NOT IN ('string','null') THEN
    RAISE EXCEPTION 'Invalid snooze candidate' USING ERRCODE='22023'; END IF;
  ckey:=c->>'key'; cdigest:=c->>'digest';
  IF ckey !~ '^(repair:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|rental:(vacant|renewal_ask|early_vacancy):(unit|room):[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|bank|month-close:[0-9]{4}-(0[1-9]|1[0-2]))$'
    OR cdigest !~ '^[0-9a-f]{64}$' OR ckey = ANY(keys)
    OR (jsonb_typeof(c->'count')='number') IS DISTINCT FROM (ckey='bank' OR ckey LIKE 'month-close:%')
    OR (jsonb_typeof(c->'ref')='string') IS DISTINCT FROM (ckey ~ '^rental:(renewal_ask|early_vacancy):')
    OR (jsonb_typeof(c->'count')='number' AND ((c->>'count') !~ '^[0-9]{1,9}$'))
    OR (jsonb_typeof(c->'ref')='string' AND (c->>'ref') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$') THEN
    RAISE EXCEPTION 'Invalid snooze candidate' USING ERRCODE='22023'; END IF;
  keys:=keys||ckey;
  ccount:=CASE WHEN jsonb_typeof(c->'count')='number' THEN (c->>'count')::integer END;
  cref:=CASE WHEN jsonb_typeof(c->'ref')='string' THEN (c->>'ref')::uuid END;
  SELECT * INTO s FROM app.b077_today_snoozes x WHERE x.org_id=p_org AND x.user_id=actor AND x.row_key=ckey
    AND x.until_date>today AND x.invalidated_at IS NULL FOR UPDATE;
  CONTINUE WHEN NOT FOUND;
  IF s.fact_digest=cdigest AND s.ref_id IS NOT DISTINCT FROM cref
    AND (s.fact_count IS NULL OR ccount<=s.fact_count)
    AND s.source_token=md5(app.b077_source_token(p_org,ckey,cref)::text) THEN
   matched:=matched||jsonb_build_object('key',ckey,'until',s.until_date::text);
  ELSE
   UPDATE app.b077_today_snoozes SET invalidated_at=clock_timestamp()
    WHERE org_id=p_org AND user_id=actor AND row_key=ckey;
  END IF;
 END LOOP;
 RETURN jsonb_build_object('today',today::text,'matched',matched);
END $$;
REVOKE ALL ON FUNCTION app.b077_snooze_list(uuid,uuid,text,uuid,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION app.b077_snooze_list(uuid,uuid,text,uuid,jsonb) TO service_role;

-- MGT-142-AC1/AC5/AC6/AC8/AC9 writer. Statuses: saved | refused | invalid. Denials raise 42501. No audit row
-- (personal view state).
CREATE FUNCTION app.b077_snooze_save(p_org uuid,p_live uuid,p_env text,p_session uuid,p_key text,p_ref uuid,
 p_digest text,p_count integer,p_choice text,p_due date)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE actor uuid; today date; until date; counted boolean; leased boolean; tkind text; target uuid;
BEGIN
 actor:=app.b077_actor(p_org,p_live,p_env,p_session);
 -- AC5 / AC8: a payment report waiting for the company, 待你回覆, and 等別人 rows are never snoozed.
 IF p_key LIKE 'payment:%' OR p_key='reply' OR p_key LIKE 'overdue:%' THEN RETURN jsonb_build_object('status','refused'); END IF;
 IF p_key IS NULL OR p_key !~ '^(repair:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|rental:(vacant|renewal_ask|early_vacancy):(unit|room):[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|bank|month-close:[0-9]{4}-(0[1-9]|1[0-2]))$' THEN
  RETURN jsonb_build_object('status','invalid'); END IF;
 counted:=p_key='bank' OR p_key LIKE 'month-close:%';
 leased:=p_key ~ '^rental:(renewal_ask|early_vacancy):';
 IF p_digest IS NULL OR p_digest !~ '^[0-9a-f]{64}$' OR (p_count IS NOT NULL) IS DISTINCT FROM counted OR coalesce(p_count,0)<0
   OR (p_ref IS NOT NULL) IS DISTINCT FROM leased OR p_choice IS NULL OR p_choice NOT IN ('tomorrow','monday','before_due')
   OR (p_due IS NOT NULL AND NOT leased) THEN
  RETURN jsonb_build_object('status','invalid'); END IF;
 IF leased THEN
  tkind:=split_part(p_key,':',3); target:=split_part(p_key,':',4)::uuid;
  IF NOT EXISTS (SELECT 1 FROM public.leases l WHERE l.org_id=p_org AND l.id=p_ref AND CASE WHEN tkind='room'
      THEN l.target_room_id=target ELSE l.target_unit_id=target AND l.target_room_id IS NULL END) THEN
   RETURN jsonb_build_object('status','invalid'); END IF;
 END IF;
 SELECT (clock_timestamp() AT TIME ZONE o.timezone)::date INTO today FROM public.organizations o WHERE o.id=p_org;
 IF p_choice='tomorrow' THEN until:=today+1;
 ELSIF p_choice='monday' THEN until:=today+(8-extract(isodow FROM today)::integer);
 ELSE
  -- AC6 + AC9 Q51: only when the due date is 8 or more days away; never for 月結 (AC9 Q50) or undated rows.
  IF NOT leased OR p_due IS NULL OR p_due<today+8 THEN RETURN jsonb_build_object('status','invalid'); END IF;
  until:=p_due-7;
 END IF;
 IF until<=today OR until>today+120 THEN RETURN jsonb_build_object('status','invalid'); END IF;
 DELETE FROM app.b077_today_snoozes x WHERE x.org_id=p_org AND x.user_id=actor AND x.row_key<>p_key
   AND (x.until_date<=today OR x.invalidated_at IS NOT NULL);
 INSERT INTO app.b077_today_snoozes AS x (org_id,user_id,row_key,ref_id,fact_digest,source_token,fact_count,until_date)
 VALUES (p_org,actor,p_key,p_ref,p_digest,md5(app.b077_source_token(p_org,p_key,p_ref)::text),p_count,until)
 ON CONFLICT (org_id,user_id,row_key) DO UPDATE SET ref_id=excluded.ref_id,fact_digest=excluded.fact_digest,
   source_token=excluded.source_token,fact_count=excluded.fact_count,until_date=excluded.until_date,
   saved_at=clock_timestamp(),invalidated_at=NULL;
 RETURN jsonb_build_object('status','saved','until',until::text);
END $$;
REVOKE ALL ON FUNCTION app.b077_snooze_save(uuid,uuid,text,uuid,text,uuid,text,integer,text,date) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION app.b077_snooze_save(uuid,uuid,text,uuid,text,uuid,text,integer,text,date) TO service_role;

-- MGT-142-AC4 「現在放回來」: delete the viewer's row for the key (idempotent) and the viewer's expired/invalidated rows.
CREATE FUNCTION app.b077_snooze_clear(p_org uuid,p_live uuid,p_env text,p_session uuid,p_key text)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE actor uuid; today date;
BEGIN
 actor:=app.b077_actor(p_org,p_live,p_env,p_session);
 IF p_key IS NULL OR p_key !~ '^(repair:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|rental:(vacant|renewal_ask|early_vacancy):(unit|room):[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|bank|month-close:[0-9]{4}-(0[1-9]|1[0-2]))$' THEN
  RETURN jsonb_build_object('status','invalid'); END IF;
 SELECT (clock_timestamp() AT TIME ZONE o.timezone)::date INTO today FROM public.organizations o WHERE o.id=p_org;
 DELETE FROM app.b077_today_snoozes x WHERE x.org_id=p_org AND x.user_id=actor
   AND (x.row_key=p_key OR x.until_date<=today OR x.invalidated_at IS NOT NULL);
 RETURN jsonb_build_object('status','cleared');
END $$;
REVOKE ALL ON FUNCTION app.b077_snooze_clear(uuid,uuid,text,uuid,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION app.b077_snooze_clear(uuid,uuid,text,uuid,text) TO service_role;
COMMIT;
