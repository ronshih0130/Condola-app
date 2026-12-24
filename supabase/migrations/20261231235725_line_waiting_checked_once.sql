-- Each waiting message is checked once.
-- The three functions below first take the waiting rows in their order, using plain columns only, and then ask the
-- permission and freshness functions for one row after the other. Inside the query, the planner chooses how often such
-- a function runs, and that choice depends on the statistics of the tables. In a loop it is once per row, always.
-- Rows, order, cursor, locks and grants stay as they are.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';

DO $preflight$
DECLARE p record; body text;
BEGIN
 FOR p IN SELECT * FROM (VALUES
  ('app.b120_pending_line(uuid,boolean,text[],integer)','ba0ca948fcb4c46f5e9415384d42f73d'),
  ('app.f14_b120_pending(uuid,boolean,integer)','273511a2559a32d0dfdb0cbf5bd1af2e'),
  ('app.b120_close_stale_repairs(uuid,text[],jsonb)','7e9cb0a2763a20800b3fa8192a4d5e64')) v(sig,known) LOOP
  SELECT f.prosrc INTO STRICT body FROM pg_catalog.pg_proc f WHERE f.oid=p.sig::regprocedure;
  IF md5(body)<>p.known THEN RAISE EXCEPTION 'waiting messages: % changed',p.sig USING ERRCODE='23514'; END IF;
 END LOOP;
END $preflight$;

CREATE OR REPLACE FUNCTION app.b120_pending_line(p_org uuid, p_env_v2 boolean, p_allowed_kinds text[], p_limit integer DEFAULT 25)
RETURNS TABLE(claim_id uuid, recipient_id uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET lock_timeout = '2s' AS $$
DECLARE
  kinds text[];
  cursor_row app.b120_line_cursors%ROWTYPE;
  first_row app.b120_line_cursors%ROWTYPE;
  item record;
  page_size integer := greatest(1, least(p_limit, 100));
  found_rows integer := 0;
BEGIN
  SELECT array_agg(DISTINCT k ORDER BY k) INTO kinds
  FROM unnest(p_allowed_kinds) AS allowed(k) WHERE k IS NOT NULL;
  IF kinds IS NULL OR p_env_v2 IS NULL OR app.b120_enabled(p_org, p_env_v2) IS NOT TRUE THEN RETURN; END IF;

  INSERT INTO app.b120_line_cursors(org_id, allowed_kinds, env_v2)
  VALUES (p_org, kinds, p_env_v2) ON CONFLICT DO NOTHING;
  -- Serialize page allocation for concurrent runners of the same org/lane.
  SELECT * INTO cursor_row FROM app.b120_line_cursors c
  WHERE c.org_id=p_org AND c.allowed_kinds=kinds AND c.env_v2=p_env_v2 FOR UPDATE;
  first_row := cursor_row;

  -- Attempt timestamps change during dispatch; immutable keys let the cursor reach the end and wrap.
  FOR pass IN 1..2 LOOP
    FOR item IN
      SELECT d.claim_id, d.recipient_id, e.admitted_at
      FROM app.b120_handoff_deliveries d
      JOIN app.b120_handoff_recipients r ON r.org_id=d.org_id AND r.id=d.recipient_id
      JOIN app.b120_handoff_events e ON e.org_id=r.org_id AND e.id=r.event_id
      WHERE d.org_id=p_org AND d.status='pending' AND e.kind=ANY(kinds)
        AND (cursor_row.after_claim_id IS NULL OR
          (e.admitted_at, d.claim_id) >
          (cursor_row.after_admitted_at, cursor_row.after_claim_id))
        -- The second pass ends where the first one began: the rows behind that were checked a moment ago.
        AND (pass=1 OR (e.admitted_at, d.claim_id) <= (first_row.after_admitted_at, first_row.after_claim_id))
      ORDER BY e.admitted_at, d.claim_id
    LOOP
      CONTINUE WHEN app.b120_authorized(p_org, item.recipient_id, p_env_v2) IS NOT TRUE;
      found_rows := found_rows + 1;
      cursor_row.after_admitted_at := item.admitted_at;
      cursor_row.after_claim_id := item.claim_id;
      claim_id := item.claim_id;
      recipient_id := item.recipient_id;
      RETURN NEXT;
      EXIT WHEN found_rows = page_size;
    END LOOP;
    EXIT WHEN found_rows > 0 OR cursor_row.after_claim_id IS NULL;
    -- End of cycle: reconsider skipped rows from the start, even on a one-row queue.
    cursor_row.after_admitted_at := NULL;
    cursor_row.after_claim_id := NULL;
  END LOOP;

  UPDATE app.b120_line_cursors c SET
    after_admitted_at=cursor_row.after_admitted_at,
    after_claim_id=cursor_row.after_claim_id
  WHERE c.org_id=p_org AND c.allowed_kinds=kinds AND c.env_v2=p_env_v2;
END $$;

CREATE OR REPLACE FUNCTION app.f14_b120_pending(p_org uuid,p_env_v2 boolean,p_limit integer)
RETURNS TABLE(claim_id uuid,recipient_id uuid,kind text,persona text,stale boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='2s' AS $$
#variable_conflict use_column
DECLARE item record; v_allowed jsonb; v_left integer:=greatest(1,least(p_limit,100)); v_stale integer:=0;
BEGIN
 IF app.b120_enabled(p_org,p_env_v2) IS NOT TRUE THEN RETURN; END IF;
 v_allowed:=nullif(current_setting('app.f14_line_events',true),'')::jsonb;
 FOR item IN SELECT d.claim_id,d.recipient_id,d.notification_id,r.persona,e AS event
  FROM app.b120_handoff_deliveries d
  JOIN app.b120_handoff_recipients r ON r.org_id=d.org_id AND r.id=d.recipient_id
  JOIN app.b120_handoff_events e ON e.org_id=r.org_id AND e.id=r.event_id
  WHERE d.org_id=p_org AND d.status='pending' AND (r.persona='staff' OR (e.kind='handover_published' AND r.persona='tenant')
   OR v_allowed->>e.kind=r.persona)
  ORDER BY d.attempted_at NULLS FIRST,e.admitted_at,d.claim_id
 LOOP
  CONTINUE WHEN item.persona<>'staff' AND item.notification_id IS NOT NULL
   AND NOT ((item.event).kind='handover_published' AND item.persona='tenant'
    AND app.f14_reservation_allowed(p_org,item.claim_id,item.notification_id,'{"handover_published":"tenant"}'::jsonb) IS TRUE)
   AND NOT (v_allowed->>(item.event).kind IS NOT DISTINCT FROM item.persona
    AND app.f14_reservation_allowed(p_org,item.claim_id,item.notification_id,v_allowed) IS TRUE);
  IF app.b120_repair_fresh(item.event) IS NOT TRUE THEN v_stale:=v_stale+1; CONTINUE; END IF;
  CONTINUE WHEN app.b120_authorized(p_org,item.recipient_id,p_env_v2) IS NOT TRUE;
  RETURN QUERY SELECT item.claim_id,item.recipient_id,(item.event).kind,item.persona,false;
  v_left:=v_left-1;
  IF v_left=0 THEN RETURN; END IF;
 END LOOP;
 -- Stale work is only an EXISTS signal, after everything that can go out. No unauthorized claim or recipient leaves the probe.
 RETURN QUERY SELECT NULL::uuid,NULL::uuid,NULL::text,NULL::text,true FROM generate_series(1,least(v_left,v_stale));
END $$;

-- Closes at most 25 waiting messages about a repair that are no longer true, the oldest first.
CREATE OR REPLACE FUNCTION app.b120_close_stale_repairs(p_org uuid,p_kinds text[],p_allowed jsonb) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='2s' AS $$
DECLARE item record; v_notification uuid; v_reason text; v_left integer:=25;
BEGIN
 FOR item IN SELECT x.claim_id,x.notification_id,h.persona,h.contact_id,h.preference_key,e AS event
  FROM app.b120_handoff_deliveries x
  JOIN app.b120_handoff_recipients h ON h.org_id=x.org_id AND h.id=x.recipient_id
  JOIN app.b120_handoff_events e ON e.org_id=h.org_id AND e.id=h.event_id
  WHERE x.org_id=p_org AND x.status='pending' AND e.kind=ANY(p_kinds) AND p_allowed->>e.kind=h.persona
  ORDER BY e.admitted_at,x.claim_id
 LOOP
  CONTINUE WHEN app.b120_repair_fresh(item.event) IS TRUE;
  CONTINUE WHEN item.notification_id IS NOT NULL AND app.f14_reservation_allowed(p_org,item.claim_id,item.notification_id,p_allowed) IS NOT TRUE;
  SELECT x.notification_id INTO v_notification FROM app.b120_handoff_deliveries x WHERE x.org_id=p_org AND x.claim_id=item.claim_id AND x.status='pending' FOR UPDATE SKIP LOCKED;
  CONTINUE WHEN NOT FOUND;
  -- The locked row may name another message by now than the list did.
  CONTINUE WHEN v_notification IS DISTINCT FROM item.notification_id AND v_notification IS NOT NULL AND app.f14_reservation_allowed(p_org,item.claim_id,v_notification,p_allowed) IS NOT TRUE;
  v_reason:=CASE WHEN NOT app.b120_category_allowed(p_org,item.persona,item.contact_id,item.preference_key)
   THEN 'suppressed_by_preference' ELSE 'repair_handoff_stale' END;
  UPDATE app.b120_handoff_deliveries d SET status='suppressed',reason=v_reason,
   attempted_at=CASE WHEN v_reason='repair_handoff_stale' THEN clock_timestamp() ELSE d.attempted_at END
   WHERE d.org_id=p_org AND d.claim_id=item.claim_id;
  v_left:=v_left-1;
  EXIT WHEN v_left=0;
 END LOOP;
END $$;

COMMIT;
