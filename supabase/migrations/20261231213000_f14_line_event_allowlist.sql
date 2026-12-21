-- F14 / Round 53 AC14: the sole LINE event/persona allowlist is in first-release-events.ts.
-- Service-only terminal transitions for the existing private outboxes. In-app source
-- and bell records are independent. No producer, activation flag or transport changes.
BEGIN;
SET LOCAL lock_timeout='2s';

-- Last definitions through 20261231207000. GAP1 supersedes the NS2 legacy
-- Email gate. Hash prosrc verbatim, including newlines and the S3 lock rewrite.
DO $f14_preflight$
BEGIN
 IF (SELECT md5(prosrc) FROM pg_catalog.pg_proc WHERE oid='app.b033_push_expire(uuid)'::regprocedure) IS DISTINCT FROM 'a09a281a95625a6c1dab47243edfd51d' THEN
  RAISE EXCEPTION 'F14 preflight: b033_push_expire changed' USING ERRCODE='23514'; END IF;
 IF (SELECT md5(prosrc) FROM pg_catalog.pg_proc WHERE oid='app.b038_repair_claim(uuid,integer,integer,uuid[])'::regprocedure) IS DISTINCT FROM '0c2f692ddb88ed2f2323554bb43479be' THEN
  RAISE EXCEPTION 'F14 preflight: b038_repair_claim changed' USING ERRCODE='23514'; END IF;
 IF (SELECT md5(prosrc) FROM pg_catalog.pg_proc WHERE oid='app.b038_repair_claim_line(uuid,integer,integer,uuid[])'::regprocedure) IS DISTINCT FROM 'fbd7f66227bca324b0df76901b2c0d89' THEN
  RAISE EXCEPTION 'F14 preflight: b038_repair_claim_line changed' USING ERRCODE='23514'; END IF;
 IF (SELECT md5(prosrc) FROM pg_catalog.pg_proc WHERE oid='app.b120_expire(uuid,boolean)'::regprocedure) IS DISTINCT FROM '0be4f871a6d631c1ab5d8f9f5cf155c8' THEN
  RAISE EXCEPTION 'F14 preflight: b120_expire changed' USING ERRCODE='23514'; END IF;
 IF (SELECT md5(prosrc) FROM pg_catalog.pg_proc WHERE oid='app.b120_legacy_email_allowed(uuid,uuid,boolean)'::regprocedure) IS DISTINCT FROM '2da7d64084130322776fcfbdd3079d7e' THEN
  RAISE EXCEPTION 'F14 preflight: b120_legacy_email_allowed changed' USING ERRCODE='23514'; END IF;
 IF (SELECT md5(prosrc) FROM pg_catalog.pg_proc WHERE oid='app.b028_claim_manual(uuid,uuid,text,uuid,uuid,uuid,uuid[])'::regprocedure) IS DISTINCT FROM '67ec3d21982bbf587d2d5bb923114de2' THEN
  RAISE EXCEPTION 'F14 preflight: b028_claim_manual changed' USING ERRCODE='23514'; END IF;
END $f14_preflight$;

-- B-028's private ledgers previously had no skipped outcome. Extend their
-- existing state and reason columns so a personal opt-out is durable and terminal.
ALTER TABLE app.b028_delivery_attempts
 DROP CONSTRAINT b028_delivery_attempts_status_check,
 ADD CONSTRAINT b028_delivery_attempts_status_check CHECK (status IN ('queued','claimed','captured','accepted','failed','unknown','skipped'));
ALTER TABLE app.b028_delivery_attempt_events
 DROP CONSTRAINT b028_delivery_attempt_events_status_check,
 ADD CONSTRAINT b028_delivery_attempt_events_status_check CHECK (status IN ('queued','claimed','captured','accepted','failed','unknown','skipped'));
ALTER TABLE app.b028_recipient_claims
 DROP CONSTRAINT b028_recipient_claims_state_check,
 ADD CONSTRAINT b028_recipient_claims_state_check CHECK (state IN ('queued','claimed','captured','failed','skipped')),
 DROP CONSTRAINT b028_recipient_claims_failure_code_check,
 ADD CONSTRAINT b028_recipient_claims_failure_code_check CHECK (failure_code IS NULL OR failure_code IN ('capture_failed','claim_expired','preference'));
COMMENT ON COLUMN app.b028_delivery_attempts.status IS 'queued|claimed|captured|accepted|failed|unknown|skipped; unknown and skipped are never auto-retried';

CREATE FUNCTION app.f14_suppress_line_claim(p_org uuid,p_claim uuid,p_notification uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='2s' AS $$
DECLARE v_notification uuid; v_owner_org uuid; v_owned int; v_contact uuid; r app.b033_push_reservations%ROWTYPE;
BEGIN
 IF p_org IS NULL OR p_claim IS NULL OR (nullif(current_setting('app.active_org_id',true),'') IS NOT NULL
  AND current_setting('app.active_org_id',true) IS DISTINCT FROM p_org::text) THEN
  RAISE EXCEPTION 'F14 claim scope' USING ERRCODE='42501';
 END IF;
 -- Same serialization as the B-033 dispatcher. Match the owning claim before writing.
 PERFORM pg_advisory_xact_lock(hashtextextended(p_claim::text,33));
 SELECT count(*)::int,(array_agg(x.notification_id))[1],(array_agg(x.org_id))[1]
 INTO v_owned,v_notification,v_owner_org FROM (
  SELECT n.notification_id,n.org_id FROM app.b037_rent_push_claims n WHERE n.claim_id=p_claim
  UNION ALL SELECT n.notification_id,n.org_id FROM app.b038_repair_pushes n WHERE n.claim_id=p_claim
  UNION ALL SELECT n.notification_id,n.org_id FROM app.b039_dispatch_events n WHERE n.claim_id=p_claim
  UNION ALL SELECT n.notification_id,n.org_id FROM app.b120_handoff_deliveries n WHERE n.claim_id=p_claim
 ) x;
 IF v_owned>1 OR (v_owned=1 AND (v_owner_org IS DISTINCT FROM p_org OR
   (p_notification IS NOT NULL AND v_notification IS DISTINCT FROM p_notification))) THEN
  RAISE EXCEPTION 'F14 claim scope' USING ERRCODE='42501';
 END IF;
 IF v_owned=0 THEN v_notification:=p_notification; END IF;
 IF v_notification IS NULL AND v_owned=0 THEN RAISE EXCEPTION 'F14 claim unavailable' USING ERRCODE='42501'; END IF;
 IF v_notification IS NOT NULL THEN
  SELECT n.recipient_contact_id INTO v_contact FROM public.notifications n WHERE n.org_id=p_org AND n.id=v_notification;
  IF NOT FOUND THEN RAISE EXCEPTION 'F14 notification unavailable' USING ERRCODE='42501'; END IF;
 END IF;
 SELECT * INTO r FROM app.b033_push_reservations WHERE claim_id=p_claim FOR UPDATE;
 IF FOUND AND (r.org_id IS DISTINCT FROM p_org OR r.notification_id IS DISTINCT FROM v_notification) THEN
  RAISE EXCEPTION 'F14 reservation scope' USING ERRCODE='42501';
 END IF;
 IF EXISTS(SELECT 1 FROM app.b033_push_fallbacks f WHERE f.claim_id=p_claim
  AND (f.org_id IS DISTINCT FROM p_org OR f.notification_id IS DISTINCT FROM v_notification))
 OR EXISTS(SELECT 1 FROM public.deliveries d WHERE d.b033_claim_id=p_claim AND d.channel='line'
  AND (d.org_id IS DISTINCT FROM p_org OR d.notification_id IS DISTINCT FROM v_notification)) THEN
  RAISE EXCEPTION 'F14 delivery scope' USING ERRCODE='42501';
 END IF;
 -- Preserve already accepted provider evidence even if the business worker crashed
 -- before recording completion. Close remaining outstanding rows with one reason.
 UPDATE app.b037_rent_push_claims SET state=CASE WHEN r.status='settled' THEN 'sent' ELSE 'suppressed' END,
  reason=CASE WHEN r.status='settled' THEN NULL ELSE 'first_release_event_denied' END,updated_at=clock_timestamp()
  WHERE org_id=p_org AND claim_id=p_claim AND state='claimed';
 UPDATE app.b038_repair_pushes SET state='done',outcome=CASE WHEN r.status='settled' THEN 'accepted' ELSE 'withheld' END,
  reason=CASE WHEN r.status='settled' THEN NULL ELSE 'first_release_event_denied' END,
  completed_at=clock_timestamp(),claim_token_hash=NULL,claim_expires_at=NULL,retry_after=NULL
  WHERE org_id=p_org AND claim_id=p_claim AND state IN ('queued','claimed');
 UPDATE app.b039_dispatch_events SET status=CASE WHEN r.status='settled' THEN 'sent' ELSE 'superseded' END,
  reason=CASE WHEN r.status='settled' THEN NULL ELSE 'first_release_event_denied' END,completed_at=clock_timestamp()
  WHERE org_id=p_org AND claim_id=p_claim AND status='pending';
 -- A denied LINE reservation must not close a valid, independently admitted
 -- handover Email occurrence. A previously accepted push still closes it.
 UPDATE app.b120_handoff_deliveries d SET status=CASE WHEN r.status='settled' THEN 'sent' ELSE 'suppressed' END,
  reason=CASE WHEN r.status='settled' THEN NULL ELSE 'first_release_event_denied' END,attempted_at=clock_timestamp()
  WHERE d.org_id=p_org AND d.claim_id=p_claim AND d.status='pending'
   AND (r.status='settled' OR NOT EXISTS(SELECT 1 FROM app.b120_handoff_recipients h
    JOIN app.b120_handoff_events e ON e.org_id=h.org_id AND e.id=h.event_id
    WHERE h.org_id=d.org_id AND h.id=d.recipient_id AND h.persona='tenant' AND e.kind='handover_published'
     AND (d.notification_id IS NULL OR app.f14_reservation_allowed(p_org,d.claim_id,d.notification_id,'{"handover_published":"tenant"}'::jsonb))));
 IF r.status='settled' THEN RETURN; END IF;
 -- A reserved but never attempted push can release its quota. Preserve the quota
 -- hold of an uncertain provider attempt, as B-033 expiry does, but never fall back.
 IF r.status='reserved' AND r.attempt_count=0 AND NOT r.has_unknown THEN
  UPDATE app.b033_org_push_budgets SET reserved=reserved-1
   WHERE org_id=p_org AND line_channel_id=r.line_channel_id AND period_month=r.period_month;
  UPDATE public.line_push_usage SET reserved_count=reserved_count-1,updated_at=now()
   WHERE line_channel_id=r.line_channel_id AND period_month=r.period_month;
  UPDATE app.b033_push_reservations SET status='released',owner_token=NULL,completed_at=now() WHERE claim_id=p_claim AND org_id=p_org;
 ELSIF r.status IN ('reserved','dispatching','unknown') THEN
  UPDATE app.b033_push_reservations SET status='expired',has_unknown=true,owner_token=NULL,completed_at=now()
   WHERE claim_id=p_claim AND org_id=p_org;
 END IF;
 IF v_notification IS NOT NULL THEN
  INSERT INTO public.deliveries(org_id,notification_id,recipient_contact_id,line_channel_id,channel,provider,status,error,counts_toward_quota,b033_claim_id)
   VALUES(p_org,v_notification,v_contact,r.line_channel_id,'line','line_captured',
    (CASE WHEN r.has_unknown OR r.attempt_count>0 THEN 'failed' ELSE 'skipped' END)::public.delivery_status,
    'first_release_event_denied',false,p_claim)
   ON CONFLICT(b033_claim_id,channel) WHERE b033_claim_id IS NOT NULL DO UPDATE
    SET status=excluded.status,error=excluded.error,counts_toward_quota=false
    WHERE deliveries.org_id=p_org AND deliveries.notification_id=v_notification AND deliveries.status='queued';
  UPDATE public.notifications SET status='cancelled' WHERE org_id=p_org AND id=v_notification AND status='queued';
 END IF;
END $$;

-- The policy is supplied by the trusted worker, never by a notification payload.
-- This private predicate is also used by legacy expiry, so a denied reservation
-- beyond the suppression batch (or locked by another worker) cannot fall back.
CREATE FUNCTION app.f14_reservation_allowed(p_org uuid,p_claim uuid,p_notification uuid,p_allowed jsonb) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT coalesce((
  SELECT (num_nonnulls(rent.claim_id,repair.claim_id,dispatch.claim_id,handoff.claim_id)<=1 AND CASE
    WHEN rent.claim_id IS NOT NULL THEN rent.org_id=n.org_id AND rent.notification_id=n.id
      AND rent.recipient_contact_id=n.recipient_contact_id AND rent.kind=policy.kind AND policy.persona='tenant'
    WHEN repair.claim_id IS NOT NULL THEN repair.org_id=n.org_id AND repair.notification_id=n.id
      AND repair.recipient_contact_id=n.recipient_contact_id AND repair.source_kind=policy.kind AND policy.persona=repair.persona
    WHEN dispatch.claim_id IS NOT NULL THEN dispatch.org_id=n.org_id AND dispatch.notification_id=n.id
      AND dispatch.vendor_contact_id=n.recipient_contact_id AND 'dispatch_'||dispatch.kind=policy.kind AND policy.persona='vendor'
    WHEN handoff.claim_id IS NOT NULL THEN handoff.org_id=n.org_id AND handoff.notification_id=n.id
      AND hr.contact_id=n.recipient_contact_id AND he.kind=policy.kind AND policy.persona=hr.persona
    ELSE CASE policy.persona WHEN 'tenant' THEN ct.is_tenant
      WHEN 'owner' THEN ct.is_owner WHEN 'vendor' THEN ct.is_vendor ELSE false END END) IS TRUE
  FROM public.notifications n
  LEFT JOIN public.contacts ct ON ct.org_id=n.org_id AND ct.id=n.recipient_contact_id
  LEFT JOIN app.b037_rent_push_claims rent ON rent.claim_id=p_claim
  LEFT JOIN app.b038_repair_pushes repair ON repair.claim_id=p_claim
  LEFT JOIN app.b039_dispatch_events dispatch ON dispatch.claim_id=p_claim
  LEFT JOIN app.b120_handoff_deliveries handoff ON handoff.claim_id=p_claim
  LEFT JOIN app.b120_handoff_recipients hr ON hr.org_id=handoff.org_id AND hr.id=handoff.recipient_id
  LEFT JOIN app.b120_handoff_events he ON he.org_id=hr.org_id AND he.id=hr.event_id
  CROSS JOIN LATERAL (SELECT CASE WHEN n.event_type='b038_repair' THEN n.payload->>'kind' ELSE n.event_type END AS kind) event
  CROSS JOIN LATERAL (SELECT event.kind,p_allowed->>event.kind AS persona) policy
  WHERE n.org_id=p_org AND n.id=p_notification
 ),false)
$$;
REVOKE ALL ON FUNCTION app.f14_reservation_allowed(uuid,uuid,uuid,jsonb) FROM PUBLIC,anon,authenticated,service_role;

-- Older reservations can reach B-033 expiry from an Email maintenance pass.
-- Suppress a bounded page; the legacy expiry predicate excludes all remaining
-- denials. The same B-033/B-120/B-136 enablement rules apply to bookkeeping.
CREATE FUNCTION app.f14_suppress_expiring_pushes(p_org uuid,p_allowed jsonb) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='2s' AS $$
DECLARE r record; v_line boolean; v_handoff boolean;
BEGIN
 IF p_org IS NULL OR (nullif(current_setting('app.active_org_id',true),'') IS NOT NULL
  AND current_setting('app.active_org_id',true) IS DISTINCT FROM p_org::text) THEN RETURN; END IF;
 v_line:=app.b033_push_enabled(p_org) IS TRUE;
 v_handoff:=app.b120_enabled(p_org,current_setting('app.b120_env_v2',true)='true') IS TRUE;
 IF NOT v_line AND NOT v_handoff
  AND NOT EXISTS(SELECT 1 FROM app.b033_push_reservations x WHERE x.org_id=p_org
   AND x.status IN ('reserved','dispatching','unknown') AND (x.notification_deadline<=now() OR x.retry_until<=now())
   AND app.b136_owned_claim(p_org,x.claim_id) IS TRUE) THEN RETURN; END IF;
 FOR r IN SELECT z.claim_id,z.notification_id FROM app.b033_push_reservations z
  WHERE z.org_id=p_org AND z.status IN ('reserved','dispatching','unknown')
   AND (z.notification_deadline<=now() OR z.retry_until<=now())
   AND (v_line
    OR (v_handoff AND EXISTS(
     SELECT 1 FROM app.b120_handoff_deliveries d WHERE d.org_id=p_org AND d.claim_id=z.claim_id))
    OR app.b136_owned_claim(p_org,z.claim_id) IS TRUE)
   AND NOT app.f14_reservation_allowed(p_org,z.claim_id,z.notification_id,p_allowed)
  ORDER BY z.notification_deadline,z.claim_id LIMIT 25 FOR UPDATE OF z SKIP LOCKED LOOP
  -- The shared dispatcher takes the advisory lock first. Never wait for it
  -- while holding a queue row; a later bounded pass can retry the denial.
  IF pg_try_advisory_xact_lock(hashtextextended(r.claim_id::text,33)) THEN
   BEGIN
    PERFORM app.f14_suppress_line_claim(p_org,r.claim_id,r.notification_id);
   EXCEPTION WHEN insufficient_privilege THEN
    RAISE WARNING 'F14 suppression scope error';
    -- Only this locked reservation is safe to close. Retain its quota hold;
    -- the owning outbox and delivery scope could not be established.
    UPDATE app.b033_push_reservations SET status='expired',has_unknown=true,owner_token=NULL,completed_at=now()
     WHERE org_id=p_org AND claim_id=r.claim_id AND notification_id=r.notification_id;
    CONTINUE;
   WHEN lock_not_available OR deadlock_detected THEN
    CONTINUE;
   END;
  END IF;
 END LOOP;
END $$;

-- B-038's claim gateway may expire a pending row to Email without returning it.
-- Close disallowed queue rows before the claim pass, using the caller's central
-- JSON event/persona mapping. No independent SQL list of approved event kinds.
CREATE FUNCTION app.f14_suppress_repair_queue(p_org uuid,p_allowed jsonb)
RETURNS TABLE(notification_id uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='2s' AS $$
DECLARE r record;
BEGIN
 IF app.b038_repair_enabled(p_org) IS NOT TRUE THEN RETURN; END IF;
 FOR r IN SELECT p.claim_id,p.notification_id FROM app.b038_repair_pushes p
  WHERE p.org_id=p_org AND p.state IN ('queued','claimed')
   AND NOT app.f14_reservation_allowed(p_org,p.claim_id,p.notification_id,p_allowed)
  ORDER BY p.created_at,p.notification_id LIMIT 25 FOR UPDATE OF p SKIP LOCKED LOOP
  IF pg_try_advisory_xact_lock(hashtextextended(r.claim_id::text,33)) THEN
   BEGIN
    PERFORM app.f14_suppress_line_claim(p_org,r.claim_id,r.notification_id);
    RETURN QUERY SELECT r.notification_id;
   EXCEPTION WHEN insufficient_privilege THEN
    RAISE WARNING 'F14 suppression scope error';
    UPDATE app.b038_repair_pushes p SET state='done',outcome='withheld',reason='first_release_scope_error',
     completed_at=clock_timestamp(),claim_token_hash=NULL,claim_expires_at=NULL,retry_after=NULL
     WHERE p.org_id=p_org AND p.claim_id=r.claim_id AND p.notification_id=r.notification_id;
    CONTINUE;
   WHEN lock_not_available OR deadlock_detected THEN
    CONTINUE;
   END;
  END IF;
 END LOOP;
END $$;

-- GAP3: the read-only org probe cannot settle stale repairs like b120_pending.
-- Both gated workers close their own stale rows, with NS2 preference precedence.
-- The LINE-only runner must never settle a kind outside its requested lane.
CREATE FUNCTION app.b120_close_stale_repairs(p_org uuid,p_kinds text[],p_allowed jsonb) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='2s' AS $$
 UPDATE app.b120_handoff_deliveries d SET status='suppressed',reason=stale.reason,
  attempted_at=CASE WHEN stale.reason='repair_handoff_stale' THEN clock_timestamp() ELSE d.attempted_at END
 FROM (
  SELECT x.claim_id,CASE WHEN NOT app.b120_category_allowed(p_org,h.persona,h.contact_id,h.preference_key)
   THEN 'suppressed_by_preference' ELSE 'repair_handoff_stale' END AS reason
  FROM app.b120_handoff_deliveries x
  JOIN app.b120_handoff_recipients h ON h.org_id=x.org_id AND h.id=x.recipient_id
  JOIN app.b120_handoff_events e ON e.org_id=h.org_id AND e.id=h.event_id
  WHERE x.org_id=p_org AND x.status='pending' AND e.kind=ANY(p_kinds) AND p_allowed->>e.kind=h.persona
   AND app.b120_repair_fresh(e) IS NOT TRUE
   AND (x.notification_id IS NULL OR app.f14_reservation_allowed(p_org,x.claim_id,x.notification_id,p_allowed))
  ORDER BY e.admitted_at,x.claim_id LIMIT 25 FOR UPDATE OF x SKIP LOCKED
 ) stale
 WHERE d.org_id=p_org AND d.claim_id=stale.claim_id AND d.status='pending'
$$;
REVOKE ALL ON FUNCTION app.b120_close_stale_repairs(uuid,text[],jsonb) FROM PUBLIC,anon,authenticated,service_role;

-- B-120 expiry can pick a row beyond the worker's pending page. Close one
-- bounded page of denied pending nonstaff claims; expiry filters separately.
CREATE FUNCTION app.f14_suppress_handoff_queue(p_org uuid,p_env_v2 boolean,p_allowed jsonb)
RETURNS TABLE(claim_id uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='2s' AS $$
DECLARE r record;
BEGIN
 IF app.b120_enabled(p_org,p_env_v2) IS NOT TRUE THEN RETURN; END IF;
 -- PLT-55: close opted-out pending deliveries before the authorized page.
 -- Only the regular worker runs this sweep. B-137 P0.1 uses the MED2
 -- cursor without touching unrelated deliveries. Leave denied scope to the bounded loop.
 UPDATE app.b120_handoff_deliveries d SET status='suppressed',reason='suppressed_by_preference'
 WHERE d.org_id=p_org AND d.claim_id IN (
  SELECT x.claim_id FROM app.b120_handoff_deliveries x
  JOIN app.b120_handoff_recipients h ON h.org_id=x.org_id AND h.id=x.recipient_id
  JOIN app.b120_handoff_events e ON e.org_id=h.org_id AND e.id=h.event_id
  WHERE x.org_id=p_org AND x.status='pending' AND h.persona<>'staff'
   AND NOT app.b120_category_allowed(p_org,h.persona,h.contact_id,h.preference_key)
   AND ((e.kind='handover_published' AND h.persona='tenant') OR p_allowed->>e.kind=h.persona)
   AND (x.notification_id IS NULL OR app.f14_reservation_allowed(p_org,x.claim_id,x.notification_id,
    CASE WHEN e.kind='handover_published' THEN '{"handover_published":"tenant"}'::jsonb ELSE p_allowed END))
  FOR UPDATE OF x SKIP LOCKED);
 PERFORM app.b120_close_stale_repairs(p_org,ARRAY(SELECT jsonb_object_keys(p_allowed)),p_allowed);
 FOR r IN SELECT d.claim_id,d.notification_id FROM app.b120_handoff_deliveries d
  JOIN app.b120_handoff_recipients h ON h.org_id=d.org_id AND h.id=d.recipient_id
  JOIN app.b120_handoff_events e ON e.org_id=h.org_id AND e.id=h.event_id
  WHERE d.org_id=p_org AND d.status='pending' AND h.persona<>'staff'
   AND NOT (e.kind='handover_published' AND h.persona='tenant' AND (d.notification_id IS NULL
    OR app.f14_reservation_allowed(p_org,d.claim_id,d.notification_id,'{"handover_published":"tenant"}'::jsonb)))
   AND ((p_allowed->>e.kind) IS DISTINCT FROM h.persona
    OR (d.notification_id IS NOT NULL AND NOT app.f14_reservation_allowed(p_org,d.claim_id,d.notification_id,p_allowed)))
  ORDER BY e.admitted_at,d.claim_id LIMIT 25 FOR UPDATE OF d SKIP LOCKED LOOP
  IF pg_try_advisory_xact_lock(hashtextextended(r.claim_id::text,33)) THEN
   BEGIN
    PERFORM app.f14_suppress_line_claim(p_org,r.claim_id,r.notification_id);
    RETURN QUERY SELECT r.claim_id;
   EXCEPTION WHEN insufficient_privilege THEN
    RAISE WARNING 'F14 suppression scope error';
    UPDATE app.b120_handoff_deliveries d SET status='suppressed',reason='first_release_scope_error',attempted_at=clock_timestamp()
     WHERE d.org_id=p_org AND d.claim_id=r.claim_id AND d.notification_id IS NOT DISTINCT FROM r.notification_id;
    CONTINUE;
   WHEN lock_not_available OR deadlock_detected THEN
    CONTINUE;
   END;
  END IF;
 END LOOP;
END $$;

-- Load the persisted event and recipient before B-120's context gateway renders
-- content, mints a notification, or picks a channel. The read-only org probe
-- also sees stale work. Sort it last so locked stale rows cannot displace sends.
CREATE FUNCTION app.f14_b120_pending(p_org uuid,p_env_v2 boolean,p_limit integer)
RETURNS TABLE(claim_id uuid,recipient_id uuid,kind text,persona text,stale boolean)
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='2s' AS $$
 -- Stale work is only an EXISTS signal. No unauthorized claim or recipient leaves the probe.
 SELECT CASE WHEN NOT f.stale THEN d.claim_id END, CASE WHEN NOT f.stale THEN d.recipient_id END,
  CASE WHEN NOT f.stale THEN e.kind END, CASE WHEN NOT f.stale THEN r.persona END, f.stale
 FROM app.b120_handoff_deliveries d
 JOIN app.b120_handoff_recipients r ON r.org_id=d.org_id AND r.id=d.recipient_id
 JOIN app.b120_handoff_events e ON e.org_id=r.org_id AND e.id=r.event_id
 CROSS JOIN LATERAL (SELECT app.b120_repair_fresh(e) IS NOT TRUE AS stale) f
 WHERE d.org_id=p_org AND d.status='pending' AND app.b120_enabled(p_org,p_env_v2)
  AND (r.persona='staff' OR (e.kind='handover_published' AND r.persona='tenant' AND (d.notification_id IS NULL
   OR app.f14_reservation_allowed(p_org,d.claim_id,d.notification_id,'{"handover_published":"tenant"}'::jsonb)))
   OR ((nullif(current_setting('app.f14_line_events',true),'')::jsonb->>e.kind)=r.persona
   AND (d.notification_id IS NULL OR app.f14_reservation_allowed(p_org,d.claim_id,d.notification_id,
    nullif(current_setting('app.f14_line_events',true),'')::jsonb))))
  AND (app.b120_authorized(p_org,r.id,p_env_v2) OR f.stale)
 ORDER BY f.stale,d.attempted_at NULLS FIRST,e.admitted_at,d.claim_id LIMIT greatest(1,least(p_limit,100))
$$;

-- B-137 LINE-only discovery. Keep the four-argument MED2 cursor as the sole
-- page allocator. Return the persisted kind and persona in that order, before
-- b120_context can write, without granting the worker access to private tables.
CREATE FUNCTION app.b120_pending_line(p_org uuid,p_env_v2 boolean,p_allowed_kinds text[],p_limit integer,p_allowed jsonb)
RETURNS TABLE(claim_id uuid,recipient_id uuid,kind text,persona text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='2s' AS $$
BEGIN
 IF p_env_v2 IS NULL OR app.b120_enabled(p_org,p_env_v2) IS NOT TRUE THEN RETURN; END IF;
 PERFORM app.b120_close_stale_repairs(p_org,p_allowed_kinds,p_allowed);
 RETURN QUERY SELECT d.claim_id,d.recipient_id,e.kind,r.persona
 FROM app.b120_pending_line(p_org,p_env_v2,p_allowed_kinds,p_limit) WITH ORDINALITY AS page
 JOIN app.b120_handoff_deliveries d ON d.org_id=p_org AND d.claim_id=page.claim_id AND d.recipient_id=page.recipient_id
 JOIN app.b120_handoff_recipients r ON r.org_id=d.org_id AND r.id=d.recipient_id
 JOIN app.b120_handoff_events e ON e.org_id=r.org_id AND e.id=r.event_id
 WHERE d.status='pending' AND p_allowed->>e.kind=r.persona
  AND (d.notification_id IS NULL OR app.f14_reservation_allowed(p_org,d.claim_id,d.notification_id,p_allowed))
 ORDER BY page.ordinality;
END $$;
REVOKE ALL ON FUNCTION app.b120_pending_line(uuid,boolean,text[],integer,jsonb) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b120_pending_line(uuid,boolean,text[],integer,jsonb) TO service_role;

-- Resolve the exact persisted event/recipient of a claimed Email before any provider
-- start or rendering, including independently produced legacy B-028 events. A
-- mismatched recipient key or cross-org source returns no scope and fails closed.
CREATE FUNCTION app.f14_email_fallback_scope(p_org uuid,p_attempt uuid,p_token text)
RETURNS TABLE(kind text,personas text[],preference_suppressed boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 WITH claim AS (
  SELECT a.source_kind,a.source_id,a.recipient_key FROM app.b028_delivery_attempts a
   WHERE a.org_id=p_org AND a.id=p_attempt AND a.channel='email' AND a.status='claimed'
    AND current_setting('app.active_org_id',true)=p_org::text
    AND a.claim_expires_at>clock_timestamp() AND a.claim_token_hash=encode(sha256(convert_to(p_token,'UTF8')),'hex')
 ), line_scope AS (
  -- Count every owning row before checking its kind/persona. A second owner
  -- is ambiguous even if only one of the owners would otherwise match.
  SELECT event.kind,policy.persona,count(*) OVER () AS candidates,
   CASE WHEN owned.claim_id IS NOT NULL THEN
    owned.kind=event.kind AND owned.contact_id=n.recipient_contact_id AND owned.persona=policy.persona
   ELSE CASE policy.persona WHEN 'tenant' THEN ct.is_tenant
    WHEN 'owner' THEN ct.is_owner WHEN 'vendor' THEN ct.is_vendor ELSE false END END AS eligible
  FROM claim a JOIN public.notifications n ON n.org_id=p_org AND n.id=a.source_id
  LEFT JOIN public.contacts ct ON ct.org_id=n.org_id AND ct.id=n.recipient_contact_id
  CROSS JOIN LATERAL (SELECT CASE WHEN n.event_type='b038_repair' THEN n.payload->>'kind' ELSE n.event_type END AS kind) event
  CROSS JOIN LATERAL (SELECT nullif(current_setting('app.f14_line_events',true),'')::jsonb->>event.kind AS persona) policy
  LEFT JOIN LATERAL (
   SELECT rent.claim_id,rent.kind,rent.recipient_contact_id AS contact_id,'tenant'::text AS persona
    FROM app.b037_rent_push_claims rent WHERE rent.org_id=n.org_id AND rent.notification_id=n.id
   UNION ALL SELECT repair.claim_id,repair.source_kind,repair.recipient_contact_id,repair.persona
    FROM app.b038_repair_pushes repair WHERE repair.org_id=n.org_id AND repair.notification_id=n.id
   UNION ALL SELECT dispatch.claim_id,'dispatch_'||dispatch.kind,dispatch.vendor_contact_id,'vendor'
    FROM app.b039_dispatch_events dispatch WHERE dispatch.org_id=n.org_id AND dispatch.notification_id=n.id
   UNION ALL SELECT handoff.claim_id,he.kind,hr.contact_id,hr.persona
    FROM app.b120_handoff_deliveries handoff
    LEFT JOIN app.b120_handoff_recipients hr ON hr.org_id=handoff.org_id AND hr.id=handoff.recipient_id
    LEFT JOIN app.b120_handoff_events he ON he.org_id=hr.org_id AND he.id=hr.event_id
    WHERE handoff.org_id=n.org_id AND handoff.notification_id=n.id
  ) owned ON true
  WHERE a.source_kind='line_notification' AND a.recipient_key='contact:'||n.recipient_contact_id::text
 )
 SELECT e.kind,ARRAY[h.persona],false FROM claim a
 JOIN app.b120_handoff_recipients h ON h.org_id=p_org AND h.id=a.source_id
 JOIN app.b120_handoff_events e ON e.org_id=h.org_id AND e.id=h.event_id
 JOIN app.b120_handoff_deliveries d ON d.org_id=h.org_id AND d.recipient_id=h.id AND d.email_attempt_id=p_attempt
 WHERE a.source_kind='b120_handoff' AND a.recipient_key='handoff:'||h.id::text
 UNION ALL
 -- Return the persisted scope even when the personal switch is off. Only
 -- independently admitted tenant handover and owner statement-version Email
 -- honour these switches here; reversal and emergency Email are mandatory.
 -- PLT-55 preferences belong to the exact org/persona/contact, including manual rent below.
 SELECT e.kind,ARRAY[r.persona],CASE
  WHEN (e.kind='handover_published' AND r.persona='tenant') OR (e.kind='report_version_recorded' AND r.persona='owner') THEN EXISTS(
   SELECT 1 FROM app.b120_handoff_preferences pref
    WHERE pref.org_id=r.org_id AND pref.persona=r.persona
     AND pref.contact_id=r.contact_id
     AND NOT CASE e.kind WHEN 'handover_published' THEN pref.handoff_action ELSE pref.handoff_result END)
  ELSE false END
 FROM claim a
 JOIN app.b028_notification_events e ON e.org_id=p_org AND e.id=a.source_id
 JOIN app.b028_notification_event_recipients r ON r.org_id=e.org_id AND r.event_id=e.id AND r.recipient_key=a.recipient_key
 WHERE a.source_kind='b028_event'
  -- PLT-55 S8: the producer never queues bill attempts. An independently
  -- queued scheduled Email needs the original B-010 recipient claim, not
  -- just an event label. Never reopen a closed claim or duplicate B-136.
  AND (e.kind NOT IN ('rent_due','rent_overdue') OR EXISTS(
   SELECT 1 FROM app.b028_recipient_claims rc
   JOIN app.b010_source_events s ON s.org_id=rc.org_id AND s.id=rc.event_id
   WHERE rc.org_id=r.org_id AND rc.id=r.claim_id AND rc.channel='email' AND rc.state IN ('queued','failed')
    AND e.family='bill' AND e.source_table='b010_source_events' AND e.source_row_table=e.source_table
    AND s.id=e.source_id AND s.id=e.source_row_id AND s.kind=e.kind AND s.actor_id IS NULL
    AND s.occurrence_key=e.source_version AND r.source_id=s.id AND r.source_version=e.source_version
    AND rc.contact_id IS NOT DISTINCT FROM r.contact_id AND rc.member_id IS NOT DISTINCT FROM r.member_id
    AND rc.principal_user_id IS NOT DISTINCT FROM r.principal_user_id
    AND CASE r.persona
     WHEN 'staff' THEN s.kind='rent_overdue' AND EXISTS(
      SELECT 1 FROM public.org_members m WHERE m.org_id=rc.org_id AND m.id=rc.member_id
       AND m.user_id=rc.principal_user_id AND m.status='active' AND m.role IN ('admin','manager')
       AND coalesce(m.email_prefs->>'rent_overdue','true')<>'false')
     WHEN 'tenant' THEN EXISTS(
      SELECT 1 FROM public.contacts ct JOIN public.lease_parties lp ON lp.org_id=ct.org_id AND lp.contact_id=ct.id
      WHERE ct.org_id=rc.org_id AND ct.id=rc.contact_id AND ct.user_id IS NOT DISTINCT FROM rc.principal_user_id
       AND ct.archived_at IS NULL AND lp.lease_id=s.lease_id AND lp.role IN ('primary','co_tenant'))
      AND NOT EXISTS(SELECT 1 FROM app.b136_rent_admissions b
       WHERE b.org_id=s.org_id AND b.invoice_id=s.invoice_id AND b.kind=s.kind
        AND (b.contact_id=rc.contact_id OR b.principal_id=rc.principal_user_id))
     ELSE false END))
 UNION ALL
 SELECT s.kind,ARRAY[s.persona],false FROM line_scope s WHERE s.candidates=1 AND s.eligible IS TRUE
$$;

-- Only independently admitted B-028 tenant reversal Email bypasses the
-- PLT-55 result switch. The owner emergency notice is already uncategorized.
-- Keep LINE fallback, confirmation/rejection preferences, B-120 ownership
-- and staff checks intact: this exception never grants delivery by itself.
CREATE OR REPLACE FUNCTION app.b120_legacy_email_allowed(p_org uuid,p_attempt uuid,p_env_v2 boolean) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT CASE WHEN a.source_kind='line_notification' AND NOT app.b120_notification_allowed(p_org,a.source_id) THEN false
 WHEN a.source_kind='b028_event' AND EXISTS(
 SELECT 1 FROM app.b028_notification_events e JOIN app.b028_notification_event_recipients r ON r.org_id=e.org_id AND r.event_id=e.id
 WHERE e.org_id=p_org AND e.id=a.source_id AND r.recipient_key=a.recipient_key AND r.persona<>'staff'
 AND e.kind<>'invite_issued'
 AND NOT (a.channel='email' AND e.kind='payment_reversed' AND r.persona='tenant')
 AND NOT app.b120_category_allowed(p_org,r.persona,r.contact_id,
 CASE WHEN e.kind IN ('rent_due','rent_overdue','rent_manual','handover_published','repair_approval_requested') THEN 'handoff_action'
 WHEN e.kind IN ('payment_confirmed','payment_rejected','payment_reversed','report_version_recorded') THEN 'handoff_result' END))
 THEN false
 WHEN a.source_kind='line_notification' AND app.b120_legacy_notification(p_org,a.source_id)
  THEN app.b120_brand(p_org,p_env_v2) IS FALSE
 WHEN a.source_kind='b028_event' AND a.channel='email' AND app.b120_enabled(p_org,p_env_v2) AND EXISTS(
   SELECT 1 FROM app.b028_notification_events ne JOIN app.b028_notification_event_recipients nr
    ON nr.org_id=ne.org_id AND nr.event_id=ne.id AND nr.recipient_key=a.recipient_key
   LEFT JOIN public.contacts ct ON ct.org_id=nr.org_id AND ct.id=nr.contact_id
   LEFT JOIN public.profiles pr ON pr.id=nr.principal_user_id
   WHERE ne.org_id=p_org AND ne.id=a.source_id AND coalesce(nr.locale,ct.locale,pr.locale,'zh-TW')='en'
    AND EXISTS(SELECT 1 FROM app.b120_handoff_events he JOIN app.b120_handoff_recipients hr
     ON hr.org_id=he.org_id AND hr.event_id=he.id
     WHERE he.org_id=ne.org_id AND he.kind=ne.kind AND he.source_id=ne.source_row_id
      AND he.source_table=ne.source_row_table AND hr.persona=nr.persona
      AND (hr.contact_id=nr.contact_id OR hr.member_id=nr.member_id)))
  THEN false
 WHEN a.source_kind='b028_event' AND app.b120_brand(p_org,p_env_v2) IS NOT FALSE THEN
  app.b120_brand(p_org,p_env_v2) IS TRUE AND NOT EXISTS(
   SELECT 1 FROM app.b028_notification_events ne JOIN app.b028_notification_event_recipients nr
    ON nr.org_id=ne.org_id AND nr.event_id=ne.id AND nr.recipient_key=a.recipient_key
   WHERE ne.org_id=p_org AND ne.id=a.source_id AND app.b120_enabled(p_org,p_env_v2)
    AND EXISTS(SELECT 1 FROM app.b120_handoff_events he JOIN app.b120_handoff_recipients hr
     ON hr.org_id=he.org_id AND hr.event_id=he.id
     WHERE he.org_id=ne.org_id AND he.kind=ne.kind AND he.source_id=ne.source_row_id
      AND he.source_table=ne.source_row_table AND hr.persona=nr.persona
      AND (hr.contact_id=nr.contact_id OR hr.member_id=nr.member_id)
      AND app.b120_deliverable(p_org,hr.id,p_env_v2)))
  -- B-059 scope tightening belongs only to the enabled B-120 rollout.
  AND NOT EXISTS(SELECT 1 FROM app.b028_notification_events ne JOIN app.b028_notification_event_recipients nr
    ON nr.org_id=ne.org_id AND nr.event_id=ne.id AND nr.recipient_key=a.recipient_key
   WHERE ne.org_id=p_org AND ne.id=a.source_id AND app.b120_enabled(p_org,p_env_v2)
    AND ne.kind='repair_decision_recorded' AND nr.persona='staff'
    AND NOT EXISTS(SELECT 1 FROM app.b120_staff(p_org,'tickets.update',ne.source_id) st
     WHERE st.member_id=nr.member_id AND st.user_id=nr.principal_user_id))
 ELSE true END
 FROM app.b028_delivery_attempts a WHERE a.org_id=p_org AND a.id=p_attempt
$$;

-- Manual rent retains B-010's sole Email claim owner. Apply the personal
-- action switch at claim time, including already queued reminders. Carry
-- forward the S3 bounded table lock and all legacy authority checks.
CREATE OR REPLACE FUNCTION app.b028_claim_manual(p_org uuid,p_live_org uuid,p_environment text,p_session uuid,p_lease uuid,p_event uuid,p_exclude uuid[])
RETURNS TABLE(claim_id uuid,claim_token uuid,email text,recipient_name text,locale text,due_date text,balance_minor text,currency text,firm_name text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app AS $$
DECLARE v_actor uuid:=auth.uid(); v_invoice uuid; v_claim uuid; v_token uuid;
BEGIN
  PERFORM app.lock_tables_bounded(ARRAY['public.platform_settings']::regclass[], 'SHARE');
  PERFORM 1 FROM public.organizations o JOIN public.org_members m ON m.org_id=CASE WHEN o.environment='sandbox' THEN o.live_org_id ELSE o.id END
    JOIN public.auth_sessions s ON s.id=p_session AND s.user_id=v_actor
    WHERE o.id=p_org AND o.environment::text=p_environment
      AND ((o.environment='live' AND o.id=p_live_org AND o.live_org_id IS NULL) OR (o.environment='sandbox' AND o.live_org_id=p_live_org))
      AND m.user_id=v_actor AND m.status='active' AND m.role IN ('admin','manager') AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp()
    FOR SHARE OF o,m,s NOWAIT;
  IF NOT FOUND THEN RAISE EXCEPTION 'Reminder unavailable' USING ERRCODE='42501'; END IF;
  PERFORM 1 FROM public.reminder_rules r WHERE r.org_id=p_org AND r.event_type='rent_overdue' AND r.is_enabled AND 'email'=ANY(r.channels) FOR SHARE NOWAIT;
  IF NOT FOUND THEN RAISE EXCEPTION 'Reminder unavailable' USING ERRCODE='42501'; END IF;
  SELECT e.invoice_id INTO v_invoice FROM app.b010_source_events e WHERE e.id=p_event AND e.org_id=p_org AND e.lease_id=p_lease AND e.actor_id=v_actor AND e.kind='rent_manual';
  IF v_invoice IS NULL THEN RAISE EXCEPTION 'Reminder unavailable' USING ERRCODE='42501'; END IF;
  PERFORM 1 FROM public.leases l WHERE l.id=p_lease AND l.org_id=p_org FOR SHARE;
  PERFORM 1 FROM public.invoices i WHERE i.id=v_invoice AND i.org_id=p_org AND i.lease_id=p_lease FOR UPDATE;
  IF NOT FOUND OR NOT EXISTS (SELECT 1 FROM app.b010_manual_status(p_org,p_live_org,p_environment,p_session,p_lease,p_event)) THEN
    RAISE EXCEPTION 'Reminder unavailable' USING ERRCODE='42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.leases l JOIN public.invoices i ON i.lease_id=l.id AND i.org_id=l.org_id
      JOIN public.organizations o ON o.id=l.org_id WHERE l.id=p_lease AND l.org_id=p_org AND l.status='active' AND l.terminated_on IS NULL
      AND i.id=v_invoice AND i.status IN ('open','partially_paid') AND i.balance_minor>0
      AND coalesce(o.settings->>'email_tenant_rent_overdue','true') <> 'false'
      AND EXISTS (SELECT 1 FROM public.invoice_lines il WHERE il.org_id=i.org_id AND il.invoice_id=i.id AND il.charge_type='rent' AND il.amount_minor>0))
    OR EXISTS (SELECT 1 FROM public.email_log x WHERE x.org_id=p_org AND x.target_id=v_invoice AND x.kind IN ('rent_overdue_admin','rent_overdue_tenant')) THEN
    RAISE EXCEPTION 'Reminder unavailable' USING ERRCODE='42501';
  END IF;
  LOOP
    SELECT c.id INTO v_claim FROM app.b028_recipient_claims c JOIN public.contacts ct ON ct.id=c.contact_id AND ct.org_id=c.org_id
      JOIN public.lease_parties lp ON lp.contact_id=ct.id AND lp.org_id=ct.org_id AND lp.lease_id=p_lease AND lp.role IN ('primary','co_tenant')
      WHERE c.org_id=p_org AND c.event_id=p_event AND NOT (c.id=ANY(coalesce(p_exclude,'{}'::uuid[]))) AND (c.state IN ('queued','failed') OR (c.state='claimed' AND c.claimed_until<=clock_timestamp())) AND ct.archived_at IS NULL
        AND ct.user_id IS NOT DISTINCT FROM c.principal_user_id AND ct.email IS NOT NULL AND btrim(ct.email::text)<>''
      ORDER BY c.id LIMIT 1 FOR UPDATE OF c SKIP LOCKED;
    IF v_claim IS NULL THEN RETURN; END IF;
    PERFORM 1 FROM public.contacts ct JOIN app.b028_recipient_claims c ON c.contact_id=ct.id AND c.org_id=ct.org_id
      JOIN public.lease_parties lp ON lp.contact_id=ct.id AND lp.org_id=ct.org_id AND lp.lease_id=p_lease AND lp.role IN ('primary','co_tenant')
      WHERE c.org_id=p_org AND c.id=v_claim AND ct.user_id IS NOT DISTINCT FROM c.principal_user_id AND ct.archived_at IS NULL
        AND ct.email IS NOT NULL AND btrim(ct.email::text)<>''
      FOR SHARE OF ct,lp NOWAIT;
    IF NOT FOUND THEN RAISE EXCEPTION 'Reminder unavailable' USING ERRCODE='42501'; END IF;
    IF EXISTS(SELECT 1 FROM app.b028_recipient_claims c
      JOIN app.b120_handoff_preferences pref ON pref.org_id=c.org_id AND pref.persona='tenant'
       AND pref.contact_id=c.contact_id
      WHERE c.org_id=p_org AND c.id=v_claim AND NOT pref.handoff_action) THEN
      UPDATE app.b028_recipient_claims SET state='skipped',failure_code='preference',
        claim_token=NULL,claimed_until=NULL,completed_at=clock_timestamp()
        WHERE org_id=p_org AND id=v_claim;
      CONTINUE;
    END IF;
    EXIT;
  END LOOP;
  v_token:=gen_random_uuid();
  UPDATE app.b028_recipient_claims SET state='claimed',claim_token=v_token,claimed_until=clock_timestamp()+interval '2 minutes',attempt=attempt+1,failure_code=NULL WHERE id=v_claim;
  RETURN QUERY SELECT c.id,v_token,ct.email::text,ct.display_name,ct.locale,i.due_date::text,i.balance_minor::text,i.currency::text,o.name
    FROM app.b028_recipient_claims c JOIN public.contacts ct ON ct.id=c.contact_id AND ct.org_id=c.org_id
    JOIN public.invoices i ON i.id=v_invoice AND i.org_id=c.org_id JOIN public.organizations o ON o.id=c.org_id WHERE c.id=v_claim;
END $$;

-- Generic B-028 adapter claims have no approved LINE event/recipient contract.
-- F14 denials close as failed; a personal preference suppression closes as
-- skipped. Both bypass the normal failed-provider completion (which requeues).
CREATE FUNCTION app.f14_suppress_delivery_attempt(p_org uuid,p_attempt uuid,p_token text,p_reason text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='2s' AS $$
BEGIN
 IF current_setting('app.active_org_id',true) IS DISTINCT FROM p_org::text
  OR app.b028_delivery_enabled(p_org) IS NOT TRUE
  OR p_reason IS NULL OR p_reason NOT IN ('first_release_event_denied','preference') THEN
  RAISE EXCEPTION 'F14 delivery scope' USING ERRCODE='42501'; END IF;
 UPDATE app.b028_delivery_attempts a SET status=CASE WHEN p_reason='preference' THEN 'skipped' ELSE 'failed' END,failure_code=p_reason,
  claim_token_hash=NULL,claim_expires_at=NULL,updated_at=clock_timestamp()
  WHERE a.org_id=p_org AND a.id=p_attempt AND a.status='claimed'
   AND (a.channel='line' OR (a.channel='email' AND a.source_kind IN ('line_notification','b120_handoff','b028_event') AND a.b120_provider_started_at IS NULL))
   AND (p_reason='first_release_event_denied' OR (a.channel='email' AND a.source_kind='b028_event'
    AND EXISTS(SELECT 1 FROM app.b028_notification_events e
     JOIN app.b028_notification_event_recipients r ON r.org_id=e.org_id AND r.event_id=e.id AND r.recipient_key=a.recipient_key
     WHERE e.org_id=a.org_id AND e.id=a.source_id
      AND ((e.kind='handover_published' AND r.persona='tenant') OR (e.kind='report_version_recorded' AND r.persona='owner')))))
   AND a.claim_expires_at>clock_timestamp() AND a.claim_token_hash=encode(sha256(convert_to(p_token,'UTF8')),'hex');
 IF NOT FOUND THEN RAISE EXCEPTION 'F14 delivery unavailable' USING ERRCODE='42501'; END IF;
 UPDATE app.b120_handoff_deliveries d SET status='suppressed',reason='first_release_event_denied',attempted_at=clock_timestamp()
  FROM app.b028_delivery_attempts a WHERE p_reason='first_release_event_denied' AND d.org_id=p_org AND d.email_attempt_id=p_attempt AND d.status='email'
   AND a.org_id=d.org_id AND a.id=p_attempt AND a.source_kind='b120_handoff'
   AND a.source_id=d.recipient_id AND a.recipient_key='handoff:'||d.recipient_id::text;
END $$;

-- Keep legacy expiry and repair-claim eligibility guarded at selection time.
-- A missing transaction-local central policy admits no candidate. These are
-- the existing B-136/B-038/B-120 bodies with the F14 predicate before LIMIT.
-- Retain the original gateway search-path pins and ownership on replacement.
CREATE OR REPLACE FUNCTION app.b033_push_expire(p_org uuid) RETURNS int
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app SET lock_timeout='2s' AS $$
DECLARE r app.b033_push_reservations%ROWTYPE; v_contact uuid; v_email uuid; v_count int:=0; v_state text; v_existing uuid; v_kind text;
BEGIN
 IF p_org IS NULL OR (nullif(current_setting('app.active_org_id',true),'') IS NOT NULL
  AND current_setting('app.active_org_id',true)<>p_org::text) THEN RETURN 0; END IF;
 IF app.b033_push_enabled(p_org) IS NOT TRUE AND NOT app.b120_enabled(p_org,current_setting('app.b120_env_v2',true)='true')
  AND NOT EXISTS(SELECT 1 FROM app.b033_push_reservations x WHERE x.org_id=p_org
   AND x.status IN ('reserved','dispatching','unknown') AND (x.notification_deadline<=now() OR x.retry_until<=now())
   AND app.b136_owned_claim(p_org,x.claim_id) IS TRUE) THEN RETURN 0; END IF;
 FOR r IN SELECT x.* FROM app.b033_push_reservations x WHERE x.org_id=p_org
  AND x.status IN ('reserved','dispatching','unknown') AND (x.notification_deadline<=now() OR x.retry_until<=now())
  AND app.f14_reservation_allowed(p_org,x.claim_id,x.notification_id,nullif(current_setting('app.f14_line_events',true),'')::jsonb)
  ORDER BY x.notification_deadline,x.claim_id LIMIT 25 FOR UPDATE OF x SKIP LOCKED LOOP
  IF NOT app.b120_notification_allowed(p_org,r.notification_id) THEN
   BEGIN
    PERFORM 1 FROM app.b037_rent_push_claims x WHERE x.org_id=p_org AND x.claim_id=r.claim_id FOR UPDATE NOWAIT;
    PERFORM app.b120_release_suppressed(p_org,r.notification_id,r.claim_id,r.line_channel_id,NULL);
    UPDATE app.b033_push_reservations SET status='expired',has_unknown=true,owner_token=NULL,completed_at=now()
     WHERE claim_id=r.claim_id AND status IN ('dispatching','unknown');
    UPDATE app.b037_rent_push_claims SET state='suppressed',reason='suppressed_by_preference',suppression_reason='suppressed_by_preference'
     WHERE org_id=p_org AND claim_id=r.claim_id AND state='claimed';
   EXCEPTION WHEN lock_not_available THEN CONTINUE;
   END;
   v_count:=v_count+1; CONTINUE;
  END IF;
  -- B-120 owns expiry even when LINE is now disabled; no legacy fallback or new retry key.
  IF EXISTS(SELECT 1 FROM app.b120_handoff_deliveries d WHERE d.org_id=p_org AND d.claim_id=r.claim_id) THEN
   IF NOT EXISTS(SELECT 1 FROM app.b120_handoff_deliveries d WHERE d.claim_id=r.claim_id
    AND app.b120_authorized(p_org,d.recipient_id,current_setting('app.b120_env_v2',true)='true')) THEN CONTINUE; END IF;
   UPDATE app.b033_push_reservations SET status='expired',has_unknown=true,owner_token=NULL,completed_at=now() WHERE claim_id=r.claim_id;
   PERFORM app.b120_push_fallback(r.line_channel_id,r.claim_id,p_org,r.notification_id,'line_unknown_possible_duplicate');
   v_count:=v_count+1; CONTINUE;
  END IF;
  -- B136 expiry is terminal bookkeeping only. Retain uncertain quota, never
  -- consult current outbound gates to enable a send, and never enqueue Email.
  IF app.b136_owned_claim(p_org,r.claim_id) IS TRUE THEN
   SELECT c.state,c.kind INTO v_state,v_kind FROM app.b037_rent_push_claims c WHERE c.claim_id=r.claim_id AND c.org_id=r.org_id;
   SELECT recipient_contact_id INTO v_contact FROM public.notifications WHERE id=r.notification_id AND org_id=r.org_id;
   INSERT INTO public.deliveries(org_id,notification_id,recipient_contact_id,line_channel_id,channel,provider,status,error,counts_toward_quota,b033_claim_id)
   VALUES(r.org_id,r.notification_id,v_contact,r.line_channel_id,'line','line_captured','failed',
    CASE WHEN v_state='suppressed' THEN 'line_unknown_suppressed' ELSE 'line_unknown_possible_duplicate' END,false,r.claim_id)
   ON CONFLICT(b033_claim_id,channel) WHERE b033_claim_id IS NOT NULL DO UPDATE SET status='failed',error=excluded.error;
   IF v_state<>'suppressed' THEN
    INSERT INTO app.b033_push_fallbacks(claim_id,org_id,notification_id,line_channel_id,reason,email_claim_id,rent_independent)
    VALUES(r.claim_id,p_org,r.notification_id,r.line_channel_id,'line_unknown_possible_duplicate',NULL,true)
    ON CONFLICT(claim_id) DO NOTHING;
   END IF;
   UPDATE app.b033_push_reservations SET status='expired',has_unknown=true,owner_token=NULL,completed_at=now(),fallback_claim_id=NULL WHERE claim_id=r.claim_id;
   v_count:=v_count+1; CONTINUE;
  END IF;
  IF app.b120_legacy_allowed(p_org) IS NOT TRUE AND app.b120_legacy_notification(p_org,r.notification_id) THEN CONTINUE; END IF;
  IF app.b033_push_enabled(p_org) IS NOT TRUE THEN CONTINUE; END IF;
  SELECT c.state,c.kind INTO v_state,v_kind FROM app.b037_rent_push_claims c WHERE c.claim_id=r.claim_id AND c.org_id=r.org_id;
  SELECT recipient_contact_id INTO v_contact FROM public.notifications WHERE id=r.notification_id AND org_id=r.org_id;
  IF v_state='suppressed' THEN
   INSERT INTO public.deliveries(org_id,notification_id,recipient_contact_id,line_channel_id,channel,provider,status,error,counts_toward_quota,b033_claim_id)
   VALUES(r.org_id,r.notification_id,v_contact,r.line_channel_id,'line','line_captured','failed','line_unknown_suppressed',false,r.claim_id)
   ON CONFLICT(b033_claim_id,channel) WHERE b033_claim_id IS NOT NULL DO UPDATE SET status='failed',error=excluded.error;
   UPDATE app.b033_push_reservations SET status='expired',has_unknown=true,owner_token=NULL,completed_at=now() WHERE claim_id=r.claim_id;
   v_count:=v_count+1; CONTINUE;
  END IF;
  v_existing:=CASE WHEN v_state IS NOT NULL THEN app.b037_email_owner(r.claim_id) END;
  IF v_existing IS NULL AND (v_kind IS NULL OR v_kind NOT IN ('rent_due','rent_overdue')) THEN
   v_email:=app.b028_delivery_enqueue(r.org_id,'line_notification',r.notification_id,'contact:'||v_contact::text,'email');
  ELSE v_email:=v_existing; END IF;
  INSERT INTO public.deliveries(org_id,notification_id,recipient_contact_id,line_channel_id,channel,provider,status,error,counts_toward_quota,b033_claim_id)
  VALUES(r.org_id,r.notification_id,v_contact,r.line_channel_id,'line','line_captured','failed','line_unknown_possible_duplicate',false,r.claim_id)
  ON CONFLICT(b033_claim_id,channel) WHERE b033_claim_id IS NOT NULL DO UPDATE SET status='failed',error=excluded.error;
  IF v_existing IS NULL AND v_email IS NOT NULL THEN
   INSERT INTO public.deliveries(org_id,notification_id,recipient_contact_id,channel,provider,status,error,counts_toward_quota,b033_claim_id)
   VALUES(r.org_id,r.notification_id,v_contact,'email','b028_email','queued','line_unknown_possible_duplicate',false,v_email)
   ON CONFLICT(b033_claim_id,channel) WHERE b033_claim_id IS NOT NULL DO NOTHING;
  END IF;
  -- Preserve terminal evidence even if no Email belongs to this rent occurrence.
  IF v_kind IN ('rent_due','rent_overdue') THEN
   INSERT INTO app.b033_push_fallbacks(claim_id,org_id,notification_id,line_channel_id,reason,email_claim_id,rent_independent)
   VALUES(r.claim_id,p_org,r.notification_id,r.line_channel_id,'line_unknown_possible_duplicate',v_email,true)
   ON CONFLICT(claim_id) DO NOTHING;
  END IF;
  UPDATE app.b033_push_reservations SET status='expired',has_unknown=true,owner_token=NULL,
   completed_at=now(),fallback_claim_id=v_email WHERE claim_id=r.claim_id;
  v_count:=v_count+1;
 END LOOP;
 RETURN v_count;
END $$;

CREATE OR REPLACE FUNCTION app.b038_repair_claim(p_org uuid, p_limit int, p_ttl_seconds int, p_exclude uuid[] DEFAULT '{}')
RETURNS TABLE(notification_id uuid, claim_id uuid, token text, persona text, recipient_contact_id uuid,
 source_kind text, channel_id uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET lock_timeout='2s' AS $$
DECLARE r app.b038_repair_pushes%ROWTYPE; v_token text; v_n int:=0; v_state text; v_email uuid; v_reason text;
BEGIN
 IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100 OR p_ttl_seconds IS NULL OR p_ttl_seconds NOT BETWEEN 1 AND 600 THEN
  RAISE EXCEPTION 'Invalid repair push claim' USING ERRCODE='22023';
 END IF;
 IF app.b038_repair_enabled(p_org) IS NOT TRUE THEN RETURN; END IF;
 PERFORM app.b033_push_expire(p_org);
 FOR r IN SELECT p.* FROM app.b038_repair_pushes p WHERE p.org_id=p_org
   AND app.f14_reservation_allowed(p_org,p.claim_id,p.notification_id,nullif(current_setting('app.f14_line_events',true),'')::jsonb)
   AND (p.state='queued' OR (p.state='claimed' AND p.claim_expires_at<=clock_timestamp()))
   AND NOT (p.notification_id = ANY(coalesce(p_exclude,'{}'::uuid[])))
   AND (p.retry_after IS NULL OR p.retry_after<=clock_timestamp())
   ORDER BY p.created_at, p.notification_id LIMIT 100 FOR UPDATE OF p SKIP LOCKED LOOP
  IF r.attempts>=8 OR clock_timestamp()>=r.created_at+interval '5 minutes' THEN
   -- Past the SLA: recheck before any Email. Superseded approvals close silently, revoked
   -- authority uses its own reason, and only still-authorized current rows expire to Email.
   -- A failing row is isolated (its partial writes roll back) and backed off; others continue.
   BEGIN
    IF r.source_kind IN ('approval_requested','approval_reminder_24h')
     AND app.b038_approval_current(p_org,r.version_id) IS NOT TRUE THEN
     v_state:='superseded'; v_reason:='repair_superseded';
    ELSE
     v_reason:=CASE WHEN (CASE r.persona WHEN 'tenant' THEN app.b038_tenant_authorized(p_org,r.ticket_id,r.recipient_contact_id)
       ELSE app.b038_owner_authorized(p_org,r.version_id,r.recipient_contact_id) END) IS TRUE
      THEN 'repair_push_expired' ELSE 'repair_authority_revoked' END;
     SELECT x.state,x.email_claim,x.reason INTO v_state,v_email,v_reason
      FROM app.b038_fallback(p_org,r.notification_id,v_reason) x;
    END IF;
    UPDATE app.b038_repair_pushes p SET
     state=CASE WHEN v_state IN ('skipped','accepted','superseded') THEN 'done' ELSE 'queued' END,
     outcome=CASE v_state WHEN 'skipped' THEN (CASE WHEN v_reason='repair_authority_revoked' THEN 'withheld' ELSE 'fallback' END)
      WHEN 'accepted' THEN 'accepted' WHEN 'superseded' THEN 'superseded' END,
     reason=CASE WHEN v_state IN ('skipped','superseded') THEN v_reason END,
     completed_at=CASE WHEN v_state IN ('skipped','accepted','superseded') THEN now() END,
     retry_after=CASE WHEN v_state IN ('skipped','accepted','superseded') THEN NULL ELSE clock_timestamp()+interval '30 seconds' END,
     claim_token_hash=NULL,claim_expires_at=NULL
     WHERE p.notification_id=r.notification_id;
   EXCEPTION WHEN OTHERS THEN
    UPDATE app.b038_repair_pushes p SET state='queued',claim_token_hash=NULL,claim_expires_at=NULL,
     retry_after=clock_timestamp()+interval '60 seconds',reason='repair_fallback_error'
     WHERE p.notification_id=r.notification_id;
   END;
   CONTINUE;
  END IF;
  v_token:=replace(gen_random_uuid()::text||gen_random_uuid()::text,'-','');
  UPDATE app.b038_repair_pushes p SET state='claimed',attempts=p.attempts+1,retry_after=NULL,reason=NULL,
   claim_token_hash=encode(sha256(convert_to(v_token,'UTF8')),'hex'),
   claim_expires_at=clock_timestamp()+make_interval(secs=>p_ttl_seconds)
   WHERE p.notification_id=r.notification_id;
  RETURN QUERY SELECT r.notification_id, r.claim_id, v_token, r.persona, r.recipient_contact_id, r.source_kind,
   app.b033_selected_channel(p_org);
  v_n:=v_n+1;
  EXIT WHEN v_n>=p_limit;
 END LOOP;
END $$;

-- B-038 4A: filter even aged/exhausted rows before the claim window.
-- Return the expiry bit for eligible rows. Only the restricted worker can
-- decide their outcome after resolution; never run org-wide expiry here.
CREATE OR REPLACE FUNCTION app.b038_repair_claim_line(p_org uuid, p_limit int, p_ttl_seconds int, p_exclude uuid[] DEFAULT '{}')
RETURNS TABLE(notification_id uuid, claim_id uuid, token text, persona text, recipient_contact_id uuid,
 source_kind text, channel_id uuid, expired boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='2s' AS $$
DECLARE r app.b038_repair_pushes%ROWTYPE; v_token text; v_n int:=0; v_expired boolean;
BEGIN
 IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100 OR p_ttl_seconds IS NULL OR p_ttl_seconds NOT BETWEEN 1 AND 600 THEN
  RAISE EXCEPTION 'Invalid repair push claim' USING ERRCODE='22023';
 END IF;
 IF app.b038_repair_enabled(p_org) IS NOT TRUE THEN RETURN; END IF;
 FOR r IN SELECT p.* FROM app.b038_repair_pushes p WHERE p.org_id=p_org
   AND app.f14_reservation_allowed(p_org,p.claim_id,p.notification_id,nullif(current_setting('app.f14_line_events',true),'')::jsonb)
   AND (p.state='queued' OR (p.state='claimed' AND p.claim_expires_at<=clock_timestamp()))
   AND NOT (p.notification_id = ANY(coalesce(p_exclude,'{}'::uuid[])))
   AND (p.retry_after IS NULL OR p.retry_after<=clock_timestamp())
   ORDER BY p.created_at, p.notification_id LIMIT 100 FOR UPDATE OF p SKIP LOCKED LOOP
  v_expired:=r.attempts>=8 OR clock_timestamp()>=r.created_at+interval '5 minutes';
  v_token:=replace(gen_random_uuid()::text||gen_random_uuid()::text,'-','');
  UPDATE app.b038_repair_pushes p SET state='claimed',attempts=p.attempts+CASE WHEN v_expired THEN 0 ELSE 1 END,retry_after=NULL,reason=NULL,
   claim_token_hash=encode(sha256(convert_to(v_token,'UTF8')),'hex'),
   claim_expires_at=clock_timestamp()+make_interval(secs=>p_ttl_seconds)
   WHERE p.notification_id=r.notification_id;
  RETURN QUERY SELECT r.notification_id, r.claim_id, v_token, r.persona, r.recipient_contact_id, r.source_kind,
   app.b033_selected_channel(p_org), v_expired;
  v_n:=v_n+1;
  EXIT WHEN v_n>=p_limit;
 END LOOP;
END $$;

CREATE OR REPLACE FUNCTION app.b120_expire(p_org uuid,p_env_v2 boolean) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app SET lock_timeout='2s' AS $$
DECLARE r app.b033_push_reservations;n integer:=0;
BEGIN
 IF NOT app.b120_enabled(p_org,p_env_v2) THEN RETURN 0; END IF;
 PERFORM set_config('app.b120_env_v2',p_env_v2::text,true);
 FOR r IN SELECT x.* FROM app.b033_push_reservations x JOIN app.b120_handoff_deliveries d ON d.org_id=x.org_id AND d.claim_id=x.claim_id
  WHERE x.org_id=p_org AND x.status IN ('reserved','dispatching','unknown') AND (x.notification_deadline<=now() OR x.retry_until<=now())
  AND app.f14_reservation_allowed(p_org,x.claim_id,x.notification_id,nullif(current_setting('app.f14_line_events',true),'')::jsonb)
  AND app.b120_authorized(p_org,d.recipient_id,p_env_v2) ORDER BY x.notification_deadline,x.claim_id LIMIT 25 FOR UPDATE OF x SKIP LOCKED LOOP
  UPDATE app.b033_push_reservations SET status='expired',has_unknown=true,owner_token=NULL,completed_at=now() WHERE claim_id=r.claim_id;
  PERFORM app.b120_push_fallback(r.line_channel_id,r.claim_id,p_org,r.notification_id,'line_unknown_possible_duplicate');
  n:=n+1;
 END LOOP;
 RETURN n;
END $$;

REVOKE ALL ON FUNCTION app.b033_push_expire(uuid),app.b038_repair_claim(uuid,integer,integer,uuid[]),
 app.b038_repair_claim_line(uuid,integer,integer,uuid[]),app.b120_expire(uuid,boolean),
 app.b120_legacy_email_allowed(uuid,uuid,boolean) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b033_push_expire(uuid),app.b038_repair_claim(uuid,integer,integer,uuid[]),
 app.b038_repair_claim_line(uuid,integer,integer,uuid[]),app.b120_expire(uuid,boolean),
 app.b120_legacy_email_allowed(uuid,uuid,boolean) TO service_role;

REVOKE ALL ON FUNCTION app.f14_suppress_line_claim(uuid,uuid,uuid),app.f14_suppress_repair_queue(uuid,jsonb),
 app.f14_suppress_handoff_queue(uuid,boolean,jsonb),app.f14_suppress_expiring_pushes(uuid,jsonb),
 app.f14_b120_pending(uuid,boolean,integer),app.f14_email_fallback_scope(uuid,uuid,text),app.f14_suppress_delivery_attempt(uuid,uuid,text,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.f14_suppress_line_claim(uuid,uuid,uuid),app.f14_suppress_repair_queue(uuid,jsonb),
 app.f14_suppress_handoff_queue(uuid,boolean,jsonb),app.f14_suppress_expiring_pushes(uuid,jsonb),
 app.f14_b120_pending(uuid,boolean,integer),app.f14_email_fallback_scope(uuid,uuid,text),app.f14_suppress_delivery_attempt(uuid,uuid,text,text) TO service_role;
COMMIT;
