-- F14 / Round 53 AC14: the sole event/persona allowlist is in first-release-events.ts.
-- Service-only terminal transitions for the existing private outboxes. In-app source
-- and bell records are independent. No producer, activation flag or transport changes.
BEGIN;
SET LOCAL lock_timeout='2s';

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
 UPDATE app.b120_handoff_deliveries SET status=CASE WHEN r.status='settled' THEN 'sent' ELSE 'suppressed' END,
  reason=CASE WHEN r.status='settled' THEN NULL ELSE 'first_release_event_denied' END,attempted_at=clock_timestamp()
  WHERE org_id=p_org AND claim_id=p_claim AND status='pending';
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

-- Older reservations can reach B-033 expiry from an Email maintenance pass,
-- before a source worker sees them. Apply the same mapping before expiry can
-- create a new LINE-triggered fallback. Unowned B-033 notifications use the
-- approved event's persona and the stored contact's corresponding role.
CREATE FUNCTION app.f14_suppress_expiring_pushes(p_org uuid,p_allowed jsonb) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='2s' AS $$
DECLARE r record;
BEGIN
 IF app.b033_push_enabled(p_org) IS NOT TRUE THEN RETURN; END IF;
 FOR r IN SELECT z.claim_id,z.notification_id FROM app.b033_push_reservations z
  JOIN public.notifications n ON n.org_id=z.org_id AND n.id=z.notification_id
  LEFT JOIN public.contacts ct ON ct.org_id=n.org_id AND ct.id=n.recipient_contact_id
  LEFT JOIN app.b037_rent_push_claims rent ON rent.org_id=z.org_id AND rent.claim_id=z.claim_id
  LEFT JOIN app.b038_repair_pushes repair ON repair.org_id=z.org_id AND repair.claim_id=z.claim_id
  LEFT JOIN app.b039_dispatch_events dispatch ON dispatch.org_id=z.org_id AND dispatch.claim_id=z.claim_id
  LEFT JOIN app.b120_handoff_deliveries handoff ON handoff.org_id=z.org_id AND handoff.claim_id=z.claim_id
  LEFT JOIN app.b120_handoff_recipients hr ON hr.org_id=handoff.org_id AND hr.id=handoff.recipient_id
  CROSS JOIN LATERAL (SELECT p_allowed->>(CASE WHEN n.event_type='b038_repair' THEN n.payload->>'kind' ELSE n.event_type END) AS persona) policy
  WHERE z.org_id=p_org AND z.status IN ('reserved','dispatching','unknown')
   AND (z.notification_deadline<=now() OR z.retry_until<=now())
   AND (CASE WHEN rent.claim_id IS NOT NULL THEN policy.persona='tenant'
    WHEN repair.claim_id IS NOT NULL THEN policy.persona=repair.persona
    WHEN dispatch.claim_id IS NOT NULL THEN policy.persona='vendor'
    WHEN hr.id IS NOT NULL THEN policy.persona=hr.persona
    ELSE CASE policy.persona WHEN 'tenant' THEN ct.is_tenant WHEN 'owner' THEN ct.is_owner WHEN 'vendor' THEN ct.is_vendor ELSE false END
   END) IS NOT TRUE
  ORDER BY z.notification_deadline,z.claim_id LOOP
  PERFORM app.f14_suppress_line_claim(p_org,r.claim_id,r.notification_id);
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
   AND (p_allowed->>p.source_kind) IS DISTINCT FROM p.persona
  ORDER BY p.created_at,p.notification_id LOOP
  PERFORM app.f14_suppress_line_claim(p_org,r.claim_id,r.notification_id);
  RETURN QUERY SELECT r.notification_id;
 END LOOP;
 PERFORM app.f14_suppress_expiring_pushes(p_org,p_allowed);
END $$;

-- B-120 expiry can pick a row beyond the worker's pending page. Close every
-- denied pending nonstaff claim before it can enter the LINE fallback path.
CREATE FUNCTION app.f14_suppress_handoff_queue(p_org uuid,p_env_v2 boolean,p_allowed jsonb)
RETURNS TABLE(claim_id uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='2s' AS $$
DECLARE r record;
BEGIN
 IF app.b120_enabled(p_org,p_env_v2) IS NOT TRUE THEN RETURN; END IF;
 FOR r IN SELECT d.claim_id,d.notification_id FROM app.b120_handoff_deliveries d
  JOIN app.b120_handoff_recipients h ON h.org_id=d.org_id AND h.id=d.recipient_id
  JOIN app.b120_handoff_events e ON e.org_id=h.org_id AND e.id=h.event_id
  WHERE d.org_id=p_org AND d.status='pending' AND h.persona<>'staff'
   AND (p_allowed->>e.kind) IS DISTINCT FROM h.persona
  ORDER BY e.admitted_at,d.claim_id LOOP
  PERFORM app.f14_suppress_line_claim(p_org,r.claim_id,r.notification_id);
  RETURN QUERY SELECT r.claim_id;
 END LOOP;
END $$;

-- Load the persisted event and recipient before B-120's context gateway renders
-- content, mints a notification, or picks a channel. Preserve the existing admission.
CREATE FUNCTION app.f14_b120_pending(p_org uuid,p_env_v2 boolean,p_limit integer)
RETURNS TABLE(claim_id uuid,recipient_id uuid,kind text,persona text)
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='2s' AS $$
 SELECT p.claim_id,p.recipient_id,e.kind,r.persona FROM app.b120_pending(p_org,p_env_v2,p_limit) p
 JOIN app.b120_handoff_recipients r ON r.org_id=p_org AND r.id=p.recipient_id
 JOIN app.b120_handoff_events e ON e.org_id=r.org_id AND e.id=r.event_id
$$;

-- Existing LINE-triggered Email fallback attempts may have been queued before
-- F14. Resolve their persisted event/recipient scope without starting a provider
-- attempt or rendering data. Independent B-028 event families are outside this gateway.
CREATE FUNCTION app.f14_email_fallback_scope(p_org uuid,p_attempt uuid,p_token text)
RETURNS TABLE(kind text,personas text[])
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 WITH claim AS (
  SELECT a.source_kind,a.source_id FROM app.b028_delivery_attempts a
   WHERE a.org_id=p_org AND a.id=p_attempt AND a.channel='email' AND a.status='claimed'
    AND current_setting('app.active_org_id',true)=p_org::text
    AND a.claim_expires_at>clock_timestamp() AND a.claim_token_hash=encode(public.digest(p_token,'sha256'),'hex')
 )
 SELECT e.kind,ARRAY[h.persona] FROM claim a
 JOIN app.b120_handoff_recipients h ON h.org_id=p_org AND h.id=a.source_id
 JOIN app.b120_handoff_events e ON e.org_id=h.org_id AND e.id=h.event_id
 WHERE a.source_kind='b120_handoff'
 UNION ALL
 SELECT CASE WHEN n.event_type='b038_repair' THEN n.payload->>'kind' ELSE n.event_type END,
  CASE WHEN rent.claim_id IS NOT NULL THEN ARRAY['tenant']
   WHEN repair.claim_id IS NOT NULL THEN ARRAY[repair.persona]
   WHEN dispatch.claim_id IS NOT NULL THEN ARRAY['vendor']
   WHEN hr.id IS NOT NULL THEN ARRAY[hr.persona]
   ELSE array_remove(ARRAY[CASE WHEN ct.is_tenant THEN 'tenant' END,CASE WHEN ct.is_owner THEN 'owner' END,
    CASE WHEN ct.is_vendor THEN 'vendor' END],NULL) END
 FROM claim a JOIN public.notifications n ON n.org_id=p_org AND n.id=a.source_id
 LEFT JOIN public.contacts ct ON ct.org_id=n.org_id AND ct.id=n.recipient_contact_id
 LEFT JOIN app.b037_rent_push_claims rent ON rent.org_id=n.org_id AND rent.notification_id=n.id
 LEFT JOIN app.b038_repair_pushes repair ON repair.org_id=n.org_id AND repair.notification_id=n.id
 LEFT JOIN app.b039_dispatch_events dispatch ON dispatch.org_id=n.org_id AND dispatch.notification_id=n.id
 LEFT JOIN app.b120_handoff_deliveries handoff ON handoff.org_id=n.org_id AND handoff.notification_id=n.id
 LEFT JOIN app.b120_handoff_recipients hr ON hr.org_id=handoff.org_id AND hr.id=handoff.recipient_id
 WHERE a.source_kind='line_notification'
$$;

-- Generic B-028 adapter claims have no approved LINE event/recipient contract.
-- A suppressed claim is terminal in its existing failed state, with a distinct
-- reason; the normal failed-provider completion would requeue it.
CREATE FUNCTION app.f14_suppress_delivery_attempt(p_org uuid,p_attempt uuid,p_token text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='2s' AS $$
BEGIN
 IF current_setting('app.active_org_id',true) IS DISTINCT FROM p_org::text
  OR app.b028_delivery_enabled(p_org) IS NOT TRUE THEN RAISE EXCEPTION 'F14 delivery scope' USING ERRCODE='42501'; END IF;
 UPDATE app.b028_delivery_attempts a SET status='failed',failure_code='first_release_event_denied',
  claim_token_hash=NULL,claim_expires_at=NULL,updated_at=clock_timestamp()
  WHERE a.org_id=p_org AND a.id=p_attempt AND a.status='claimed'
   AND (a.channel='line' OR (a.channel='email' AND a.source_kind IN ('line_notification','b120_handoff') AND a.b120_provider_started_at IS NULL))
   AND a.claim_expires_at>clock_timestamp() AND a.claim_token_hash=encode(public.digest(p_token,'sha256'),'hex');
 IF NOT FOUND THEN RAISE EXCEPTION 'F14 delivery unavailable' USING ERRCODE='42501'; END IF;
 UPDATE app.b120_handoff_deliveries SET status='suppressed',reason='first_release_event_denied',attempted_at=clock_timestamp()
  WHERE org_id=p_org AND email_attempt_id=p_attempt AND status='email';
END $$;

REVOKE ALL ON FUNCTION app.f14_suppress_line_claim(uuid,uuid,uuid),app.f14_suppress_repair_queue(uuid,jsonb),
 app.f14_suppress_handoff_queue(uuid,boolean,jsonb),app.f14_suppress_expiring_pushes(uuid,jsonb),
 app.f14_b120_pending(uuid,boolean,integer),app.f14_email_fallback_scope(uuid,uuid,text),app.f14_suppress_delivery_attempt(uuid,uuid,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.f14_suppress_line_claim(uuid,uuid,uuid),app.f14_suppress_repair_queue(uuid,jsonb),
 app.f14_suppress_handoff_queue(uuid,boolean,jsonb),app.f14_suppress_expiring_pushes(uuid,jsonb),
 app.f14_b120_pending(uuid,boolean,integer),app.f14_email_fallback_scope(uuid,uuid,text),app.f14_suppress_delivery_attempt(uuid,uuid,text) TO service_role;
COMMIT;
