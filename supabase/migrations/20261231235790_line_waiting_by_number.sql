-- Two more functions behind the waiting LINE messages check each message once and find its person and event by number.
-- Both read their list one time, using plain columns only: the open messages of the company, then for each one its person and
-- its event by their own numbers (OFFSET 0 keeps the steps apart), with the company compared after every step. Then they ask
-- the functions about preferences, reservations and permission for one message after the other. Inside a query the planner
-- chooses how often such a function runs and which rows it reads for it, and that depends on the statistics of the tables.
-- Which messages are closed or come back, their order, the locks and the grants stay as they are.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';

DO $preflight$
DECLARE p record; body text;
BEGIN
 FOR p IN SELECT * FROM (VALUES
  ('app.b120_pending(uuid,boolean,integer)','b345632765f90007b1a82f73c82b6c92'),
  ('app.f14_suppress_handoff_queue(uuid,boolean,jsonb)','23a38e5f1537bafdfc2ce5a95632e9c2')) v(sig,known) LOOP
  SELECT f.prosrc INTO STRICT body FROM pg_catalog.pg_proc f WHERE f.oid=p.sig::regprocedure;
  IF md5(body)<>p.known THEN RAISE EXCEPTION 'waiting messages by number: % changed',p.sig USING ERRCODE='23514'; END IF;
 END LOOP;
END $preflight$;

CREATE OR REPLACE FUNCTION app.b120_pending(p_org uuid,p_env_v2 boolean,p_limit integer DEFAULT 25)
RETURNS TABLE(claim_id uuid,recipient_id uuid) LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='2s' AS $$
DECLARE item record; held record; v_out boolean; v_stale boolean; v_left integer:=greatest(1,least(p_limit,100));
BEGIN
 IF app.b120_enabled(p_org,p_env_v2) IS NOT TRUE THEN RETURN; END IF;
 FOR item IN SELECT d.claim_id,d.recipient_id,d.close_at,r.persona,r.contact_id,r.preference_key,e.org_id AS event_org,e.event
  FROM app.b120_handoff_deliveries d
  CROSS JOIN LATERAL (SELECT x.org_id,x.event_id,x.persona,x.contact_id,x.preference_key FROM app.b120_handoff_recipients x
   WHERE x.id=d.recipient_id OFFSET 0) r
  LEFT JOIN LATERAL (SELECT x.org_id,x.admitted_at,x AS event FROM app.b120_handoff_events x WHERE x.id=r.event_id OFFSET 0) e ON true
  WHERE d.org_id=p_org AND d.status='pending' AND r.org_id=d.org_id
  ORDER BY d.attempted_at NULLS FIRST,e.admitted_at,d.claim_id
 LOOP
  -- Whether the person said no is their own matter; everything else needs an event of this company.
  -- Preserve the switch reason if a pending repair is also stale. Both ends leave out a message that somebody else holds.
  v_out:=item.persona<>'staff' AND item.close_at>clock_timestamp()
   AND NOT app.b120_category_allowed(p_org,item.persona,item.contact_id,item.preference_key);
  v_stale:=NOT v_out AND item.event_org IS NOT DISTINCT FROM p_org AND app.b120_repair_fresh(item.event) IS NOT TRUE;
  IF v_out OR v_stale THEN
   SELECT x.org_id,x.status INTO held FROM app.b120_handoff_deliveries x WHERE x.claim_id=item.claim_id FOR UPDATE SKIP LOCKED;
   IF FOUND THEN
    IF held.org_id=p_org AND held.status='pending' THEN
     UPDATE app.b120_handoff_deliveries d SET status='suppressed',reason=CASE WHEN v_out THEN 'suppressed_by_preference' ELSE 'repair_handoff_stale' END,
      attempted_at=CASE WHEN v_out THEN d.attempted_at ELSE clock_timestamp() END WHERE d.claim_id=item.claim_id;
    END IF;
    CONTINUE;
   END IF;
  END IF;
  CONTINUE WHEN item.event_org IS DISTINCT FROM p_org;
  -- The page may be full already. The messages behind it are still closed above, but nobody asks whether they may go out.
  CONTINUE WHEN v_left=0 OR app.b120_authorized(p_org,item.recipient_id,p_env_v2) IS NOT TRUE;
  RETURN QUERY SELECT item.claim_id,item.recipient_id;
  v_left:=v_left-1;
 END LOOP;
END $$;

CREATE OR REPLACE FUNCTION app.f14_suppress_handoff_queue(p_org uuid,p_env_v2 boolean,p_allowed jsonb)
RETURNS TABLE(claim_id uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='2s' AS $$
DECLARE r record; held record; v_meant boolean; v_left integer:=25;
BEGIN
 IF app.b120_enabled(p_org,p_env_v2) IS NOT TRUE THEN RETURN; END IF;
 -- Only the regular worker runs this sweep. B-137 P0.1 uses the MED2 cursor without touching unrelated deliveries.
 FOR r IN SELECT d.claim_id,d.notification_id,d.close_at,h.persona,h.contact_id,h.preference_key,e.kind
  FROM app.b120_handoff_deliveries d
  CROSS JOIN LATERAL (SELECT x.org_id,x.event_id,x.persona,x.contact_id,x.preference_key FROM app.b120_handoff_recipients x
   WHERE x.id=d.recipient_id OFFSET 0) h
  CROSS JOIN LATERAL (SELECT x.org_id,x.kind,x.admitted_at FROM app.b120_handoff_events x WHERE x.id=h.event_id OFFSET 0) e
  WHERE d.org_id=p_org AND d.status='pending' AND h.org_id=d.org_id AND h.persona<>'staff' AND e.org_id=h.org_id
  ORDER BY e.admitted_at,d.claim_id
 LOOP
  -- Is this kind of message sent to this person at all, and is what was reserved for it of that kind?
  v_meant:=((r.kind='handover_published' AND r.persona='tenant') OR p_allowed->>r.kind IS NOT DISTINCT FROM r.persona)
   AND (r.notification_id IS NULL OR app.f14_reservation_allowed(p_org,r.claim_id,r.notification_id,
    CASE WHEN r.kind='handover_published' THEN '{"handover_published":"tenant"}'::jsonb ELSE p_allowed END));
  -- PLT-55: one that is, and the person said no: closed for that reason.
  -- One that isn't is closed below, at most 25 in a run. Sent right after the save, it has its own end (app.line_now_close).
  IF v_meant THEN CONTINUE WHEN r.close_at<=clock_timestamp() OR app.b120_category_allowed(p_org,r.persona,r.contact_id,r.preference_key);
  ELSE CONTINUE WHEN v_left=0 OR app.line_now_kind(r.kind)<>'inform'; END IF;
  -- Leave out a message that somebody else holds, or that has changed since the list was read. The next run looks at it again.
  SELECT x.org_id,x.status,x.notification_id INTO held FROM app.b120_handoff_deliveries x WHERE x.claim_id=r.claim_id FOR UPDATE SKIP LOCKED;
  CONTINUE WHEN NOT FOUND;
  CONTINUE WHEN held.org_id<>p_org OR held.status<>'pending' OR held.notification_id IS DISTINCT FROM r.notification_id;
  IF v_meant THEN
   UPDATE app.b120_handoff_deliveries d SET status='suppressed',reason='suppressed_by_preference' WHERE d.claim_id=r.claim_id;
   CONTINUE;
  END IF;
  v_left:=v_left-1;
  IF pg_try_advisory_xact_lock(hashtextextended(r.claim_id::text,33)) THEN
   BEGIN
    PERFORM app.f14_suppress_line_claim(p_org,r.claim_id,r.notification_id);
    RETURN QUERY SELECT r.claim_id;
   EXCEPTION WHEN insufficient_privilege THEN
    RAISE WARNING 'F14 suppression scope error';
    UPDATE app.b120_handoff_deliveries d SET status='suppressed',reason='first_release_scope_error',attempted_at=clock_timestamp()
     WHERE d.claim_id=r.claim_id AND d.notification_id IS NOT DISTINCT FROM r.notification_id;
    CONTINUE;
   WHEN lock_not_available OR deadlock_detected THEN
    CONTINUE;
   END;
  END IF;
 END LOOP;
 -- Never one of those above: it looks at the kinds that are sent to this person, after the people who said no.
 PERFORM app.b120_close_stale_repairs(p_org,ARRAY(SELECT jsonb_object_keys(p_allowed)),p_allowed);
END $$;

COMMIT;
