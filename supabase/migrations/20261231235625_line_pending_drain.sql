-- Gate b r5, Brand 3 test maintenance, PLT-55 / G4 / F14.
-- Never send, resolve a recipient, enqueue Email or any fallback, call
-- org-wide b033_push_expire, release retained quota, change flags or delete
-- history. No automatic maintenance. Every changed row and audit commit together.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';

DO $preflight$
BEGIN
 IF (SELECT md5(p.prosrc) FROM pg_catalog.pg_proc p WHERE p.oid=pg_catalog.to_regprocedure('app.b120_sent(uuid,uuid)'))
  IS DISTINCT FROM '7863eec3ce4b7a39f38d4979b0b99fa3' THEN
  RAISE EXCEPTION 'LINE drain: unexpected b120_sent predecessor' USING ERRCODE='23514';
 END IF;
 IF (SELECT md5(p.prosrc) FROM pg_catalog.pg_proc p WHERE p.oid=pg_catalog.to_regprocedure('app.b033_push_reserve(uuid,uuid,uuid,uuid,integer)'))
  IS DISTINCT FROM 'c69b9da4522592515cd1139637b9cfb9' THEN
  RAISE EXCEPTION 'LINE drain: unexpected b033_push_reserve predecessor' USING ERRCODE='23514';
 END IF;
END $preflight$;

-- Preserve the old Worker signature. Reconcile a sweep that raced an
-- already-authorized push without ever making the claim pending again.
CREATE OR REPLACE FUNCTION app.b120_sent(p_org uuid,p_claim uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
 UPDATE app.b120_handoff_deliveries d SET status='sent',reason=NULL
 WHERE d.org_id=p_org AND d.claim_id=p_claim AND d.status IN ('pending','suppressed','withheld')
  AND coalesce(nullif(current_setting('app.active_org_id',true),''),p_org::text)=p_org::text
  AND coalesce(d.reason,'') NOT IN ('operator_drain','operator_settle')
  AND d.email_attempt_id IS NULL
  AND NOT EXISTS(SELECT FROM app.b033_push_fallbacks f WHERE f.claim_id=p_claim)
  AND EXISTS(SELECT FROM app.b033_push_reservations r
   JOIN public.deliveries x ON x.org_id=r.org_id AND x.b033_claim_id=r.claim_id
    AND x.notification_id=r.notification_id AND x.line_channel_id=r.line_channel_id
   JOIN app.b120_handoff_recipients h ON h.org_id=d.org_id AND h.id=d.recipient_id
    AND h.contact_id=x.recipient_contact_id
   WHERE r.org_id=p_org AND r.claim_id=p_claim AND r.notification_id=d.notification_id AND r.status='settled'
    AND r.owner_token IS NULL AND isfinite(r.completed_at) AND r.fallback_claim_id IS NULL
    AND x.channel='line' AND x.status IN ('sent','delivered','read')
    AND x.sent_at IS NOT NULL AND x.counts_toward_quota AND x.error IS NULL);
END $$;

-- Preserve the 20261107000000 signature, settings, owner and ACL. Recheck
-- under the drain's claim lock even if BEGIN predates the notice deadline.
CREATE OR REPLACE FUNCTION app.b033_push_reserve(p_channel uuid,p_claim uuid,p_org uuid,p_notification uuid,p_limit int DEFAULT 180)
RETURNS TABLE(period_month date,status text,pushed_count int,reserved_count int)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app SET lock_timeout='2s' AS $$
DECLARE v_month date:=date_trunc('month',now() AT TIME ZONE 'Asia/Taipei')::date;
 v_res app.b033_push_reservations%ROWTYPE; v_budget app.b033_org_push_budgets%ROWTYPE;
 v_push int; v_reserved int; v_deadline timestamptz;
BEGIN
 IF p_claim IS NULL OR p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 180 THEN
  RAISE EXCEPTION 'Invalid reservation' USING ERRCODE='22023';
 END IF;
 IF app.b033_push_enabled(p_org) IS NOT TRUE OR app.b033_selected_channel(p_org) IS DISTINCT FROM p_channel THEN RETURN; END IF;
 SELECT greatest(n.created_at,n.scheduled_for)+interval '5 minutes' INTO v_deadline
 FROM public.notifications n WHERE n.id=p_notification AND n.org_id=p_org;
 IF NOT FOUND THEN RAISE EXCEPTION 'Notification unavailable' USING ERRCODE='22023'; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(p_claim::text,33));
 IF EXISTS(SELECT FROM public.notifications n WHERE n.id=p_notification AND n.org_id=p_org AND n.status='cancelled') THEN
  RAISE EXCEPTION 'Notification unavailable' USING ERRCODE='22023';
 END IF;
 IF EXISTS(SELECT 1 FROM app.b033_push_fallbacks WHERE claim_id=p_claim) THEN
  RETURN QUERY SELECT v_month,'fallback'::text,0,0; RETURN;
 END IF;
 SELECT * INTO v_res FROM app.b033_push_reservations r WHERE r.claim_id=p_claim FOR UPDATE;
 IF FOUND THEN
  IF v_res.line_channel_id<>p_channel OR v_res.org_id<>p_org OR v_res.notification_id<>p_notification THEN
   RAISE EXCEPTION 'Claim scope mismatch' USING ERRCODE='22023';
  END IF;
  RETURN QUERY SELECT u.period_month,v_res.status,u.pushed_count,u.reserved_count FROM public.line_push_usage u
   WHERE u.line_channel_id=p_channel AND u.period_month=v_res.period_month;
  RETURN;
 END IF;
 IF v_deadline<=now() THEN RETURN QUERY SELECT v_month,'expired'::text,0,0; RETURN; END IF;
 -- Lock org budget before channel counter everywhere. Both reservations commit or roll back together.
 SELECT * INTO v_budget FROM app.b033_org_push_budgets b
  WHERE b.line_channel_id=p_channel AND b.org_id=p_org AND b.period_month=v_month FOR UPDATE;
 IF NOT FOUND OR v_budget.used+v_budget.reserved>=v_budget.budget THEN
  RETURN QUERY SELECT v_month,'line_budget'::text,0,0; RETURN;
 END IF;
 INSERT INTO public.line_push_usage(line_channel_id,period_month) VALUES(p_channel,v_month) ON CONFLICT DO NOTHING;
 UPDATE public.line_push_usage u SET reserved_count=u.reserved_count+1,updated_at=now()
  WHERE u.line_channel_id=p_channel AND u.period_month=v_month AND u.pushed_count+u.reserved_count<p_limit
  RETURNING u.pushed_count,u.reserved_count INTO v_push,v_reserved;
 IF NOT FOUND THEN RETURN; END IF;
 UPDATE app.b033_org_push_budgets SET reserved=reserved+1
  WHERE line_channel_id=p_channel AND org_id=p_org AND app.b033_org_push_budgets.period_month=v_month;
 INSERT INTO app.b033_push_reservations(claim_id,line_channel_id,org_id,notification_id,period_month,notification_deadline)
  VALUES(p_claim,p_channel,p_org,p_notification,v_month,v_deadline);
 RETURN QUERY SELECT v_month,'reserved'::text,v_push,v_reserved;
END $$;

-- The dispatcher's two LINE hooks use this under advisory lock 33. Do not
-- narrow b120_authorized itself: b028_delivery_claim and b120_email_start
-- still need it after a handoff becomes 'email'.
CREATE FUNCTION app.b120_line_authorized(p_org uuid,p_recipient uuid,p_claim uuid,p_env_v2 boolean)
RETURNS boolean LANGUAGE sql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp SET lock_timeout='2s' AS $$
 SELECT (current_setting('app.active_org_id',true)=p_org::text
   AND EXISTS(SELECT 1 FROM app.b120_handoff_deliveries d WHERE d.org_id=p_org
     AND d.recipient_id=p_recipient AND d.claim_id=p_claim AND d.status='pending'
     -- A preference sweep can run without lock 33. Keep the owner pending
     -- through reserve/start, never through transport.
     FOR UPDATE NOWAIT)
   AND app.b120_authorized(p_org,p_recipient,p_env_v2)) IS TRUE
$$;
REVOKE ALL ON FUNCTION app.b120_line_authorized(uuid,uuid,uuid,boolean), app.b120_sent(uuid,uuid)
 FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION app.b120_line_authorized(uuid,uuid,uuid,boolean), app.b120_sent(uuid,uuid) TO service_role;

CREATE FUNCTION app.line_pending_scope(p_org uuid,p_quiet timestamptz)
RETURNS void LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp AS $$
BEGIN
 IF p_org IS NULL OR current_setting('app.active_org_id',true) IS DISTINCT FROM p_org::text THEN
  RAISE EXCEPTION 'LINE scope' USING ERRCODE='42501';
 END IF;
 IF NOT EXISTS(SELECT FROM public.organizations WHERE id=p_org) THEN
  RAISE EXCEPTION 'LINE scope' USING ERRCODE='42501';
 END IF;
 IF p_quiet IS NULL OR NOT isfinite(p_quiet) OR p_quiet>statement_timestamp()
    OR p_quiet<statement_timestamp()-interval '24 hours' THEN
  RAISE EXCEPTION 'LINE quiet interval' USING ERRCODE='22023';
 END IF;
END $$;

CREATE FUNCTION app.line_pending_ref(p_org uuid,p_table text,p_id uuid)
RETURNS text LANGUAGE sql IMMUTABLE STRICT SET search_path = pg_catalog, pg_temp AS $$
 SELECT 'sha256/'||encode(sha256(convert_to(p_org::text||'/'||p_table||'/'||p_id::text,'UTF8')),'hex')
$$;

-- One row per durable owner, including history for explicit replay and
-- orphan attribution. Hash row versions, never return them to the caller.
CREATE FUNCTION app.line_pending_items(p_org uuid,p_quiet timestamptz)
RETURNS TABLE(lane text,claim uuid,notice uuid,owner_state text,res_state text,delivery_state text,
 delivery_id uuid,item_ref text,fingerprint text,code text,held boolean,notice_valid boolean,
 reservation_id uuid,uncertain boolean,owner_reason text,traced_email_id uuid)
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp SET timezone='UTC' AS $$
 WITH owners AS (
  SELECT CASE WHEN a.id IS NULL THEN 'legacyRent' ELSE 'v3Rent' END lane,
   'app.b037_rent_push_claims' tbl,c.claim_id claim,c.notification_id notice,c.state st,
   c.state='claimed' active,c.recipient_contact_id contact,c.attempted_at attempted,c.updated_at modified,
   c.email_claim_id email_id,NULL::uuid recipient,c.reason,c.suppression_reason preference,
   'line.'||c.kind||'.v1' template,
   CASE WHEN a.id IS NOT NULL THEN 'b136:'||a.id ELSE 'b037:'||c.event_id||':v1:'||c.recipient_contact_id||':'||c.reminder_offset END dedupe,
   c.kind event_type,coalesce(e.invoice_id,e.payment_id) source,
   CASE WHEN e.invoice_id IS NULL THEN 'payments' ELSE 'invoices' END source_table,
   c.lease_id lease,a.principal_id principal,
   (e.kind=c.kind AND e.lease_id=c.lease_id
     AND ((a.id IS NULL AND v.event_id IS NULL) OR (a.line_planned AND v.event_id IS NOT NULL AND a.invoice_id=e.invoice_id))) lineage,
   false email_only, jsonb_build_array(c.xmin,e.xmin,a.xmin,c.event_id,c.recipient_contact_id,c.attempted_at,c.updated_at,c.reason,
     rc.id,mail.id) version,
   -- b037_email_owner returns the B-010 recipient claim, never the provider
   -- attempt ID. Both keys are unique. Neither Email state governs LINE.
   rc.id rent_recipient,
   ((c.email_owner IS NULL OR c.email_owner='b010_claim') AND
    CASE WHEN a.email_planned THEN rc.id IS NOT NULL AND rc.principal_user_id IS NOT DISTINCT FROM a.principal_id
      AND mail.id IS NOT NULL ELSE rc.id IS NULL AND mail.id IS NULL END) rent_plan
  FROM app.b037_rent_push_claims c
  JOIN app.b010_source_events e ON e.org_id=c.org_id AND e.id=c.event_id
  LEFT JOIN app.b136_rent_event_owners v ON v.org_id=c.org_id AND v.event_id=c.event_id
  LEFT JOIN app.b136_rent_admissions a ON a.org_id=c.org_id AND a.event_id=c.event_id AND a.kind=c.kind
   AND a.contact_id=c.recipient_contact_id AND a.invoice_id=e.invoice_id
  LEFT JOIN app.b028_recipient_claims rc ON rc.org_id=a.org_id AND rc.event_id=a.event_id
   AND rc.contact_id=a.contact_id AND rc.channel='email'
  LEFT JOIN app.b028_delivery_attempts mail ON mail.org_id=a.org_id AND mail.source_kind='b136_rent' AND mail.source_id=a.id
   AND mail.recipient_key='tenant:'||a.contact_id AND mail.channel='email'
  WHERE c.org_id=p_org
  UNION ALL
  SELECT 'handoff','app.b120_handoff_deliveries',d.claim_id,d.notification_id,d.status,d.status='pending',
   h.contact_id,d.attempted_at,NULL,d.email_attempt_id,h.id,d.reason,NULL,'b120.'||e.kind,'b120:'||h.id,e.kind,e.source_id,
   e.source_table,e.lease_id,h.principal_id,CASE h.persona
    WHEN 'staff' THEN e.kind IN ('tenant_joined','payment_report_edited','payment_report_withdrawn')
    WHEN 'tenant' THEN e.kind IN ('payment_confirmed','payment_rejected','visit_proposed','handover_published')
    WHEN 'vendor' THEN e.kind IN ('dispatch_assigned','vendor_time_confirmed','vendor_acceptance_recorded','vendor_case_reopened')
    WHEN 'owner' THEN e.kind='repair_approval_requested' ELSE false END,
   h.persona='staff' OR (h.persona='tenant' AND e.kind='handover_published'),
   jsonb_build_array(d.xmin,h.xmin,e.xmin,h.id,e.id,d.attempted_at,d.reason,d.email_attempt_id),NULL,false
  FROM app.b120_handoff_deliveries d
  JOIN app.b120_handoff_recipients h ON h.org_id=d.org_id AND h.id=d.recipient_id
  JOIN app.b120_handoff_events e ON e.org_id=h.org_id AND e.id=h.event_id WHERE d.org_id=p_org
  UNION ALL
  SELECT 'repair','app.b038_repair_pushes',b.claim_id,b.notification_id,b.state,b.state IN ('queued','claimed'),
   b.recipient_contact_id,NULL,NULL,NULL,NULL,b.reason,NULL,'line_repair.'||b.source_kind,
   'b038:'||b.source_kind||':'||b.source_id||':'||b.recipient_contact_id,'b038_repair',b.ticket_id,
   'maintenance_tickets',NULL,NULL,b.state<>'done' OR b.completed_at IS NOT NULL,false,jsonb_build_array(b.xmin,b.outcome),NULL,false
  FROM app.b038_repair_pushes b WHERE b.org_id=p_org
  UNION ALL
  SELECT 'dispatch','app.b039_dispatch_events',b.claim_id,b.notification_id,b.status,b.status='pending',
   b.vendor_contact_id,NULL,NULL,NULL,NULL,b.reason,NULL,'line_dispatch_'||b.kind,
   'b039:'||b.kind||':'||b.job_id,'dispatch_'||b.kind,b.job_id,'repair_vendor_jobs',NULL,NULL,
   true,false,jsonb_build_array(b.xmin),NULL,false
  FROM app.b039_dispatch_events b WHERE b.org_id=p_org
 ), unique_owner AS (
  SELECT o.*,count(*) OVER(PARTITION BY o.claim)=1 AND
   (o.notice IS NULL OR count(*) OVER(PARTITION BY o.notice)=1) AS exclusive_owner FROM owners o
 ), evidence AS (
  SELECT o.*,n.status ns,n.created_at notice_at,r.id reservation_id,r.status rs,r.owner_token token,r.has_unknown uncertain,
   r.attempt_count attempts,r.started_at started,r.completed_at completed,r.notification_deadline deadline,r.retry_until retry,
   x.id xid_line,x.status::text ds,x.error err,x.queued_at queued,
   f.claim_id IS NOT NULL has_fallback,f.rent_independent independent,f.reason fallback_reason,f.created_at fallback_at,
   (o.exclusive_owner AND o.lineage AND
    ((o.notice IS NULL AND o.lane='handoff' AND (NOT o.active OR o.attempted IS NULL)) OR
     (n.id IS NOT NULL AND n.template_key=o.template AND n.dedupe_key=o.dedupe AND n.event_type=o.event_type
       AND n.recipient_contact_id IS NOT DISTINCT FROM o.contact AND n.related_id=o.source AND n.related_table=o.source_table
       AND (o.lane NOT IN ('handoff','v3Rent') OR (n.lease_id,n.recipient_user_id)
          IS NOT DISTINCT FROM (o.lease,o.principal))))) IS TRUE valid,
   (r.claim_id IS NOT NULL AND r.notification_id IS DISTINCT FROM o.notice)
   OR (f.claim_id IS NOT NULL AND (f.notification_id IS DISTINCT FROM o.notice
      OR (r.claim_id IS NOT NULL AND f.line_channel_id<>r.line_channel_id)))
   OR (x.id IS NOT NULL AND ((x.notification_id,x.recipient_contact_id) IS DISTINCT FROM (o.notice,o.contact)
     OR (r.claim_id IS NOT NULL AND x.line_channel_id IS DISTINCT FROM r.line_channel_id)
     OR (o.lane='v3Rent' AND f.claim_id IS NOT NULL AND x.line_channel_id IS DISTINCT FROM f.line_channel_id)))
   -- Claim keys are globally unique. Detect collisions without reading foreign evidence.
   OR EXISTS(SELECT FROM app.b033_push_reservations z WHERE z.claim_id=o.claim AND z.org_id<>p_org)
   OR EXISTS(SELECT FROM app.b033_push_fallbacks z WHERE z.claim_id=o.claim AND z.org_id<>p_org)
   OR EXISTS(SELECT FROM app.b033_push_reservations z WHERE z.org_id=p_org AND z.notification_id=o.notice AND z.claim_id<>o.claim)
   OR EXISTS(SELECT FROM app.b033_push_fallbacks z WHERE z.org_id=p_org AND z.notification_id=o.notice AND z.claim_id<>o.claim)
   OR EXISTS(SELECT FROM public.deliveries z WHERE ((z.org_id=p_org AND z.notification_id=o.notice) OR z.b033_claim_id=o.claim)
       AND z.id IS DISTINCT FROM x.id AND (z.channel='line' OR o.lane IN ('handoff','v3Rent')))
   OR EXISTS(SELECT FROM app.b028_delivery_attempts z WHERE z.org_id=p_org AND z.channel='email'
     AND ((z.source_kind='line_notification' AND z.source_id=o.notice AND z.id IS DISTINCT FROM legacy.id)
      OR (z.source_kind='b120_handoff' AND z.source_id=o.recipient AND z.id IS DISTINCT FROM o.email_id))) AS conflicting,
   -- b120_email may admit the exact attempt later without going through
   -- b120_push_fallback. Never treat a partial fallback chain as that route.
   (o.lane='handoff' AND o.st='email' AND a.id IS NOT NULL AND r.status IN ('released','expired') AND
     ((f.email_claim_id=a.id AND NOT f.rent_independent AND r.fallback_claim_id=a.id AND f.reason=o.reason)
      OR (o.reason='line_unavailable' AND f.claim_id IS NULL AND r.fallback_claim_id IS NULL))) IS TRUE traced_email,
   (o.lane='handoff' AND o.st IN ('suppressed','withheld') AND r.status='settled'
     AND coalesce(o.reason,'') NOT IN ('operator_drain','operator_settle')) IS TRUE correct_sent,
   (legacy.id IS NOT NULL AND (f.claim_id IS NULL OR f.email_claim_id=legacy.id)) IS TRUE legacy_email,
   (CASE WHEN f.claim_id IS NULL THEN o.email_id IS NULL AND r.fallback_claim_id IS NULL
    WHEN o.lane='v3Rent' AND f.rent_independent AND f.reason=x.error AND
     -- Only b037_resolve copies the decision onto a marked owner.
     CASE WHEN o.st='fallback' THEN o.email_id IS NOT DISTINCT FROM f.email_claim_id AND o.reason=f.reason
          ELSE o.st IN ('claimed','suppressed') AND o.email_id IS NULL END
    THEN CASE
     -- F14 B-136 expiry always leaves both pointers empty.
     WHEN r.status='expired' THEN f.email_claim_id IS NULL AND r.fallback_claim_id IS NULL
       AND x.status='failed' AND x.error='line_unknown_possible_duplicate'
     WHEN o.rent_plan AND f.email_claim_id IS NOT DISTINCT FROM o.rent_recipient THEN
       (r.claim_id IS NULL AND x.status='skipped') OR
       (r.status='released' AND x.status='failed' AND x.error='line_failed'
        AND r.fallback_claim_id IS NOT DISTINCT FROM f.email_claim_id)
    END
   END) IS TRUE clean_links,
   (x.provider='line_captured' AND x.sent_at IS NULL AND x.delivered_at IS NULL AND x.read_at IS NULL
      AND x.provider_message_id IS NULL AND x.counts_toward_quota IS FALSE) IS TRUE failed_evidence,
   (x.status IN ('sent','delivered','read') AND x.sent_at IS NOT NULL AND x.counts_toward_quota
     AND x.error IS NULL) IS TRUE success_evidence,
   -- app.plt77_drop_notices: the join was cancelled while LINE still owed an answer. It cancels the notice and skips the
   -- delivery, and leaves the reservation to its deadline.
   (o.lane IN ('handoff','v3Rent') AND NOT o.active AND n.status='cancelled' AND x.status='skipped'
     AND x.error='join_cancelled') IS TRUE join_cancelled,
   jsonb_build_array(o.version,n.xmin,n.status,n.created_at,r.xmin,r.id,r.status,r.notification_deadline,r.retry_until,
     r.attempt_count,r.started_at,r.completed_at,r.has_unknown,r.owner_token,r.fallback_claim_id,
     x.xmin,x.id,x.status,x.error,f.xmin,f.reason,a.xmin) facts
  FROM unique_owner o
  LEFT JOIN public.notifications n ON n.org_id=p_org AND n.id=o.notice
  LEFT JOIN app.b033_push_reservations r ON r.org_id=p_org AND r.claim_id=o.claim
  LEFT JOIN app.b033_push_fallbacks f ON f.org_id=p_org AND f.claim_id=o.claim
  LEFT JOIN public.deliveries x ON x.org_id=p_org AND x.b033_claim_id=o.claim AND x.channel='line'
  LEFT JOIN app.b028_delivery_attempts a ON a.org_id=p_org AND a.id=o.email_id AND a.channel='email'
   AND a.source_kind='b120_handoff' AND a.source_id=o.recipient AND a.recipient_key='handoff:'||o.recipient
  LEFT JOIN app.b028_delivery_attempts legacy ON o.lane IN ('legacyRent','repair','dispatch')
   AND legacy.org_id=p_org AND legacy.id=r.fallback_claim_id AND legacy.channel='email'
   AND legacy.source_kind='line_notification' AND legacy.source_id=o.notice AND legacy.recipient_key='contact:'||o.contact
 )
 SELECT e.lane,e.claim,e.notice,e.st,e.rs,e.ds,e.xid_line,app.line_pending_ref(p_org,e.tbl,e.claim),
  encode(sha256(convert_to(e.facts::text,'UTF8')),'hex'),
  CASE
   WHEN NOT e.valid THEN 'lineage'
   WHEN e.ns='running' THEN 'running'
   WHEN e.conflicting THEN 'conflict'
   WHEN e.rs='settled' AND e.reason IN ('operator_drain','operator_settle') THEN 'operator_send_incident'
   WHEN e.rs='settled' AND e.lane='v3Rent' AND e.st='suppressed' THEN 'accepted_rent_conflict'
   WHEN e.lane='v3Rent' AND NOT e.clean_links THEN 'conflict'
   WHEN e.lane='v3Rent' AND e.has_fallback AND NOT e.failed_evidence THEN 'conflict'
   WHEN e.email_only AND (e.rs IS NOT NULL OR e.ds='queued') THEN 'conflict'
   WHEN e.email_only THEN CASE WHEN e.active THEN 'email_only' ELSE 'terminal' END
   WHEN e.active AND e.lane IN ('legacyRent','dispatch','repair') THEN 'deferred'
   WHEN e.rs='reserved' THEN 'reserved'
   WHEN e.rs IN ('expired','released','settled') AND (e.token IS NOT NULL OR e.completed IS NULL
     OR NOT isfinite(e.completed) OR (e.rs='expired' AND NOT e.uncertain) OR (e.rs='released' AND e.uncertain)) THEN 'reservation'
   WHEN NOT e.active AND NOT e.correct_sent AND e.rs IS DISTINCT FROM 'unknown' AND e.rs IS DISTINCT FROM 'dispatching'
     AND e.ds IS DISTINCT FROM 'queued' THEN
    CASE
     WHEN e.rs='settled' AND (e.st NOT IN ('sent','done') OR NOT e.success_evidence) THEN 'conflict'
     WHEN e.rs='expired' AND (
       (e.join_cancelled AND e.failed_evidence)
       OR (e.traced_email AND e.failed_evidence AND e.ds='failed' AND e.err='operator_settle')
       OR (e.clean_links AND e.st IN ('suppressed','withheld','done','superseded','uncertain','fallback') AND
        ((e.err='operator_settle' AND e.ds='failed' AND e.failed_evidence AND e.st IN ('suppressed','withheld'))
         OR (e.err='line_unknown_suppressed' AND e.ds='failed' AND e.failed_evidence
             AND (e.st='suppressed' OR (e.lane='dispatch' AND e.st='uncertain' AND e.reason='stale_after_unknown')))
         OR (e.err='line_unknown_possible_duplicate' AND e.ds='failed' AND e.independent AND e.fallback_reason=e.err)
         OR (e.reason='first_release_event_denied' AND e.err=e.reason AND e.ds IN ('failed','skipped'))
         OR (e.reason='first_release_scope_error' AND e.lane IN ('repair','handoff'))
         OR (e.reason='suppressed_by_preference' AND (e.lane='handoff' OR e.preference=e.reason))))
       OR (e.lane IN ('legacyRent','repair','dispatch') AND e.st IN ('done','fallback','uncertain')
          AND e.ds='failed' AND e.err='line_unknown_possible_duplicate' AND e.legacy_email)
       ) IS NOT TRUE THEN 'expiry_evidence'
     ELSE 'terminal' END
   WHEN e.lane NOT IN ('handoff','v3Rent') THEN 'deferred'
   WHEN e.notice IS NOT NULL AND e.ns<>'queued'
     AND NOT (e.ns='cancelled' AND e.lane='v3Rent' AND e.st='suppressed')
     AND NOT (e.join_cancelled AND e.rs IN ('dispatching','unknown')) THEN 'conflict'
   WHEN (e.attempted IS NOT NULL AND (NOT isfinite(e.attempted) OR e.attempted>=p_quiet))
     OR (e.modified IS NOT NULL AND (NOT isfinite(e.modified) OR e.modified>=p_quiet))
     OR (e.notice_at IS NOT NULL AND (NOT isfinite(e.notice_at) OR e.notice_at>=p_quiet)) THEN 'recent'
   WHEN e.rs IS NULL THEN CASE
     WHEN e.active AND e.clean_links AND NOT e.has_fallback AND e.ds IS NULL THEN 'idle'
     WHEN e.lane='v3Rent' AND e.st='claimed' AND e.ds='skipped' AND e.clean_links
       AND e.independent AND e.fallback_reason=e.err AND e.failed_evidence
       AND isfinite(e.queued) AND e.queued<p_quiet AND isfinite(e.fallback_at) AND e.fallback_at<p_quiet
       THEN 'settle'
     ELSE 'conflict' END
   WHEN e.attempts<1 OR e.started IS NULL OR NOT isfinite(e.started) OR e.started>=p_quiet
     OR e.queued IS NULL OR NOT isfinite(e.queued) OR e.queued>=p_quiet OR e.completed>=p_quiet
     OR NOT isfinite(e.deadline) OR NOT isfinite(e.retry) OR least(e.deadline,e.retry)>transaction_timestamp()
     THEN 'deadline'
   WHEN e.rs='settled' THEN CASE WHEN (e.active OR e.correct_sent) AND e.success_evidence
     AND coalesce(e.reason,'') NOT IN ('operator_drain','operator_settle')
     AND e.clean_links AND NOT e.has_fallback THEN 'settle' ELSE 'conflict' END
   WHEN (e.rs='dispatching' AND e.token IS NULL) OR (e.rs<>'dispatching' AND e.token IS NOT NULL)
     OR (e.rs='unknown' AND NOT e.uncertain) THEN 'reservation'
   WHEN NOT e.failed_evidence OR (e.ds='queued' AND e.err IN ('line_dispatching','line_unknown')
      OR e.ds='failed' AND e.err IN ('line_unknown_possible_duplicate','line_unknown_suppressed','line_failed')
      OR e.join_cancelled) IS NOT TRUE
     THEN 'delivery'
   WHEN e.traced_email AND e.rs IN ('released','expired') THEN 'settle'
   WHEN e.clean_links AND (e.active OR e.st IN ('suppressed','withheld'))
    AND (NOT e.has_fallback OR (e.rs IN ('released','expired') AND e.fallback_reason=e.err)) THEN 'settle'
   ELSE 'conflict'
  END,
  coalesce(e.rs IN ('reserved','unknown','dispatching'),false),e.valid,e.reservation_id,e.uncertain,e.reason,
  CASE WHEN e.traced_email THEN e.email_id END
 FROM evidence e
$$;

-- Gate b has no carry in this slice. Exclude only sources the brand
-- boundary prevents from ever becoming legacy work in this snapshot.
CREATE FUNCTION app.line_pending_readout(p_org uuid,p_quiet_since timestamptz)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp SET lock_timeout='2s' SET timezone='UTC' AS $$
DECLARE
 t timestamptz:=transaction_timestamp(); today date; v3 boolean; legacy boolean; unreachable boolean;
 since_at timestamptz; result jsonb;
BEGIN
 PERFORM app.line_pending_scope(p_org,p_quiet_since);
 SELECT (t AT TIME ZONE z.name)::date,app.org_brand_v3_effective(p_org),app.b120_legacy_allowed(p_org)
 INTO today,v3,legacy FROM public.organizations o
 LEFT JOIN pg_catalog.pg_timezone_names z ON z.name=o.timezone WHERE o.id=p_org;
 IF today IS NULL THEN RAISE EXCEPTION 'LINE timezone' USING ERRCODE='22023'; END IF;
 unreachable:=v3 IS TRUE AND legacy IS FALSE;
 SELECT coalesce((SELECT CASE WHEN c.scanned_at<t-interval '15 minutes' THEN t-interval '15 minutes'
       ELSE greatest(c.started_at,t-interval '24 hours') END
    FROM app.b038_repair_cursors c WHERE c.org_id=p_org),t-interval '15 minutes') INTO since_at;

 WITH items AS MATERIALIZED (SELECT * FROM app.line_pending_items(p_org,p_quiet_since)),
 -- Mirror 20261107100000 without volatile recipient/claim gateways. Use
 -- one snapshot date for ownership. No payloads or addresses leave SQL.
 estimates AS (
  SELECT v.id,v.submitted_at,v.designated_contact_id contact,v.ticket_id,
    (v.requires_owner_decision AND EXISTS(SELECT FROM app.b013_estimate_heads h
       WHERE h.org_id=p_org AND h.ticket_id=v.ticket_id AND h.current_version_id=v.id)
      AND NOT EXISTS(SELECT FROM app.b013_estimate_decisions d WHERE d.org_id=p_org AND d.version_id=v.id)
      AND NOT EXISTS(SELECT FROM app.b013_repair_emergencies j WHERE j.org_id=p_org AND j.version_id=v.id)) actionable
  FROM app.b013_estimate_versions v
  JOIN public.property_owners po ON po.org_id=p_org AND po.id=v.designated_ownership_id AND po.property_id=v.property_id
  JOIN public.properties p ON p.org_id=po.org_id AND p.id=po.property_id AND p.archived_at IS NULL
  JOIN public.contacts c ON c.org_id=po.org_id AND c.id=po.owner_contact_id AND c.id=v.designated_contact_id
    AND c.user_id=v.designated_principal_id AND c.is_owner AND c.archived_at IS NULL
  WHERE v.org_id=p_org AND po.effective_from<=today AND (po.effective_to IS NULL OR po.effective_to>today)
 ), repair_sources AS (
  SELECT 'ticket_status' kind,tc.id source,c.id contact
  FROM public.ticket_comments tc JOIN public.maintenance_tickets mt ON mt.org_id=tc.org_id AND mt.id=tc.ticket_id
  JOIN public.contacts c ON c.org_id=mt.org_id AND c.is_tenant AND c.archived_at IS NULL
    AND (c.id=mt.reported_by_contact_id OR (mt.reported_by_contact_id IS NULL AND c.user_id=mt.reported_by_user))
  WHERE tc.org_id=p_org AND tc.status_to IS NOT NULL AND NOT tc.is_internal AND tc.created_at>=since_at
    AND (mt.lease_id IS NULL OR EXISTS(SELECT FROM public.lease_parties lp JOIN public.leases l
      ON l.org_id=lp.org_id AND l.id=lp.lease_id WHERE lp.org_id=p_org AND lp.contact_id=c.id AND l.id=mt.lease_id
       AND l.status IN ('pending_signature','active','ended')))
  UNION ALL
  SELECT 'approval_requested',v.id,v.contact FROM estimates v JOIN public.maintenance_tickets mt
    ON mt.org_id=p_org AND mt.id=v.ticket_id WHERE v.actionable AND v.submitted_at>=since_at
  UNION ALL
  SELECT e.kind,e.id,v.contact FROM app.b013_repair_event_outbox e JOIN estimates v ON v.id=e.version_id
   JOIN public.maintenance_tickets mt ON mt.org_id=p_org AND mt.id=e.ticket_id
   WHERE e.org_id=p_org AND e.occurred_at>=since_at AND (e.kind='emergency_owner_notice' OR v.actionable)
 ), legacy_sources AS (
  SELECT e.id,CASE WHEN e.kind IN ('rent_due','rent_overdue') THEN e.local_date>today
   ELSE e.created_at>t+interval '1 day' END future
  FROM app.b010_source_events e WHERE e.org_id=p_org AND e.source IS DISTINCT FROM 'payment_result_in_app_only'
   AND ((e.kind IN ('rent_due','rent_overdue') AND e.local_date>=today)
     OR (e.kind IN ('payment_confirmed','payment_rejected') AND e.created_at>t-interval '7 days'))
   AND NOT EXISTS(SELECT FROM app.b136_rent_event_owners v WHERE v.org_id=p_org AND v.event_id=e.id)
   AND NOT EXISTS(SELECT FROM app.b037_rent_push_claims c WHERE c.org_id=p_org AND c.event_id=e.id)
   AND NOT EXISTS(SELECT FROM app.b037_event_marks m WHERE m.org_id=p_org AND m.event_id=e.id)
 ), admissions AS (
  SELECT e.local_date FROM app.b136_rent_admissions a JOIN app.b010_source_events e ON e.org_id=a.org_id AND e.id=a.event_id
   WHERE a.org_id=p_org AND a.line_planned AND a.suppression_reason IS NULL
    AND NOT EXISTS(SELECT FROM app.b037_rent_push_claims c WHERE c.org_id=p_org AND c.event_id=a.event_id
      AND c.recipient_contact_id=a.contact_id AND c.kind=a.kind)
 ), opr AS (
  SELECT stage,state,(num_nonnulls(line_quota_claim_id,line_quota_channel_id,line_quota_month)>0 OR line_quota_unknown) held
  FROM app.owner_payment_reminders WHERE org_id=p_org
 ), work(lane,code,held) AS (
  SELECT i.lane,i.code,i.held FROM items i WHERE i.code NOT IN ('terminal','email_only')
  UNION ALL SELECT 'legacyRent',CASE WHEN unreachable THEN 'unreachable_by_brand' ELSE 'legacy_source' END,false FROM legacy_sources
  UNION ALL SELECT 'repair',CASE WHEN unreachable THEN 'unreachable_by_brand' ELSE 'repair_discoverable' END,false
    FROM repair_sources s WHERE NOT EXISTS(SELECT FROM public.notifications n WHERE n.org_id=p_org
     AND n.dedupe_key='b038:'||s.kind||':'||s.source||':'||s.contact)
  UNION ALL SELECT 'v3Rent','unclaimed',false FROM admissions WHERE local_date>=today OR local_date IS NULL
  UNION ALL SELECT 'ownerPaymentReminder',stage,held FROM opr WHERE state IN ('pending','claimed') OR held
  UNION ALL SELECT 'b028Line','attempt',false FROM app.b028_delivery_attempts
   WHERE org_id=p_org AND channel='line' AND status IN ('queued','claimed')
 ), lanes AS (
  SELECT l.name,count(w.code) pending,count(*) FILTER(WHERE w.code='idle') idle,
    count(*) FILTER(WHERE w.code='unreachable_by_brand') excluded,count(*) FILTER(WHERE w.held) held
  FROM unnest(ARRAY['legacyRent','v3Rent','repair','dispatch','handoff','ownerPaymentReminder','b028Line']) l(name)
  LEFT JOIN work w ON w.lane=l.name GROUP BY l.name
 ), orphan AS (
  -- Union by envelope, even for null claim IDs and mismatched prefixes.
  SELECT n.id FROM public.notifications n WHERE n.org_id=p_org AND n.status IN ('queued','running')
   AND (n.payload->>'source' IN ('b037','b136','b120') OR n.event_type='b038_repair'
     OR starts_with(n.template_key,'line.') OR starts_with(n.template_key,'line_repair.')
     OR starts_with(n.template_key,'line_dispatch_') OR starts_with(n.template_key,'b120.')
     OR starts_with(n.dedupe_key,'b037:') OR starts_with(n.dedupe_key,'b136:') OR starts_with(n.dedupe_key,'b038:')
     OR starts_with(n.dedupe_key,'b039:') OR starts_with(n.dedupe_key,'b120:'))
   AND NOT EXISTS(SELECT FROM items i WHERE i.notice=n.id AND i.notice_valid)
  UNION
  SELECT coalesce(x.notification_id,x.id) FROM public.deliveries x WHERE x.org_id=p_org AND x.channel='line' AND x.status='queued'
   AND NOT EXISTS(SELECT FROM items i WHERE i.claim=x.b033_claim_id AND i.notice=x.notification_id AND i.notice_valid)
  UNION
  SELECT r.notification_id FROM app.b033_push_reservations r WHERE r.org_id=p_org
   AND (r.status IN ('reserved','unknown','dispatching','expired') OR r.owner_token IS NOT NULL)
   AND NOT EXISTS(SELECT FROM items i WHERE i.claim=r.claim_id AND i.notice=r.notification_id AND i.notice_valid)
  UNION
  SELECT f.notification_id FROM app.b033_push_fallbacks f WHERE f.org_id=p_org
   AND NOT EXISTS(SELECT FROM items i WHERE i.claim=f.claim_id AND i.notice=f.notification_id AND i.notice_valid)
  UNION
  SELECT i.claim FROM items i WHERE NOT i.notice_valid AND i.notice IS NULL
 ), gate AS (
  SELECT (s.value->'enabled'='false'::jsonb AND isfinite(s.updated_at) AND s.updated_at<=p_quiet_since
    AND p_quiet_since<=t-interval '5 minutes') IS TRUE closed,s.key FROM public.platform_settings s
   WHERE s.key IN ('line_push','owner_payment_reminders')
 )
 SELECT jsonb_build_object('version',5,'as_of',t,
   'worker_verification','external_required','worker_version',NULL,'old_invocations_ended',NULL,
   'brand',jsonb_build_object('effective_v3',v3,'legacy_allowed',legacy,'unreachable_by_brand',unreachable),
   'gate_closed',EXISTS(SELECT FROM gate WHERE key='line_push' AND closed),
   'opr_switch_off',EXISTS(SELECT FROM gate WHERE key='owner_payment_reminders' AND closed),
   'lanes',(SELECT jsonb_object_agg(name,jsonb_build_object('pending_total',pending,'idle',idle,'blocked',pending-idle,
     'held',held,'unreachable_by_brand',excluded,'gate_pending',pending-excluded)) FROM lanes),
   'blockers',coalesce((SELECT jsonb_object_agg(code,n) FROM (SELECT code,count(*) n FROM work
     WHERE code NOT IN ('idle','unreachable_by_brand') GROUP BY code) b),'{}'::jsonb),
   'unattributed',(SELECT count(*) FROM orphan),
   'retained_expired',(SELECT count(*) FROM app.b033_push_reservations WHERE org_id=p_org AND status='expired' AND has_unknown),
   'legacy_sources',(SELECT count(*) FROM legacy_sources),
   'future_sources',(SELECT count(*) FROM legacy_sources WHERE future),
   'repair_discoverable',(SELECT count(*) FROM work WHERE lane='repair' AND code IN ('unreachable_by_brand','repair_discoverable')),
   'aged_out',(SELECT count(*) FROM admissions WHERE local_date<today),
   'email_only',(SELECT count(*) FROM items WHERE code='email_only'),
   'queued_fallback_email',(SELECT count(*) FROM app.b028_delivery_attempts a WHERE a.org_id=p_org AND a.channel='email'
     AND a.status='queued' AND a.source_kind<>'b136_rent'
     AND (a.source_kind='line_notification' OR EXISTS(SELECT FROM app.b033_push_fallbacks f
       WHERE f.org_id=p_org AND NOT f.rent_independent AND f.email_claim_id=a.id) OR EXISTS(SELECT FROM items i WHERE i.traced_email_id=a.id))),
   'opr',jsonb_build_object('reported',(SELECT count(*) FROM work WHERE code='reported'),
      'day3',(SELECT count(*) FROM work WHERE code='day3'),'held',(SELECT count(*) FROM opr WHERE held)),
   'clear',NOT EXISTS(SELECT FROM work WHERE code<>'unreachable_by_brand') AND NOT EXISTS(SELECT FROM orphan)
     AND (SELECT count(*) FROM gate WHERE closed)=2)
 INTO result;
 RETURN result;
END $$;

CREATE FUNCTION app.line_pending_audit(p_org uuid,p_run uuid,p_lane text,p_table text,p_ref text,
 p_old text,p_new text,p_columns text[],p_settle boolean)
RETURNS bigint LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE receipt bigint;
BEGIN
 INSERT INTO public.audit_log(org_id,actor_user_id,actor_role,table_name,row_id,action,event_type,
   old_row,new_row,changed_cols,reason,request_id,occurred_at)
 VALUES(p_org,NULL,'service_role',p_table,p_ref,'update',
   CASE WHEN p_settle THEN 'line_pending_settled' ELSE 'line_pending_drained' END,
   jsonb_build_object('lane',p_lane,'status',p_old),jsonb_build_object('lane',p_lane,'status',p_new),p_columns,
   CASE WHEN p_settle THEN 'operator_settle' ELSE 'operator_drain' END,p_run::text,clock_timestamp())
 RETURNING id INTO STRICT receipt;
 RETURN receipt;
END $$;

-- Private common planner. Only the fixed wrappers below choose an operation.
CREATE FUNCTION app.line_pending_apply(p_op text,p_org uuid,p_run uuid,p_quiet timestamptz,
 p_refs text[],p_dry boolean,p_digest text)
RETURNS TABLE(item_kind text,item_ref text,result text,code text,plan_digest text,audit_id bigint,total bigint)
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp SET timezone='UTC' AS $$
DECLARE
 settling boolean:=p_op='settle'; target record; w record; gate record; parents record;
 new_state text; receipt bigint; new_reason text; changed text[]; approved text; report jsonb;
BEGIN
 PERFORM app.line_pending_scope(p_org,p_quiet);
 IF p_run IS NULL OR p_dry IS NULL OR (p_dry AND p_digest IS NOT NULL)
   OR (p_refs IS NOT NULL AND (cardinality(p_refs) NOT BETWEEN 1 AND 100 OR array_ndims(p_refs)<>1
     OR array_lower(p_refs,1)<>1 OR EXISTS(SELECT FROM unnest(p_refs) v WHERE v IS NULL OR v !~ '^sha256/[0-9a-f]{64}$')
     OR (SELECT count(DISTINCT v) FROM unnest(p_refs) v)<>cardinality(p_refs)))
   OR (NOT p_dry AND (cardinality(p_refs) IS DISTINCT FROM 1 OR p_digest IS NULL OR p_digest !~ '^[0-9a-f]{64}$')) THEN
  RAISE EXCEPTION 'LINE plan arguments' USING ERRCODE='22023';
 END IF;
 IF NOT p_dry THEN
  IF current_setting('transaction_isolation')<>'read committed' OR p_quiet>clock_timestamp()-interval '5 minutes'
    OR p_quiet<clock_timestamp()-interval '24 hours' THEN
   RAISE EXCEPTION 'LINE quiet interval or isolation' USING ERRCODE='22023';
  END IF;
  SELECT s.value,s.updated_at INTO gate FROM public.platform_settings s WHERE s.key='line_push' FOR UPDATE NOWAIT;
  IF NOT FOUND OR gate.value->'enabled' IS DISTINCT FROM 'false'::jsonb OR isfinite(gate.updated_at) IS NOT TRUE
    OR gate.updated_at>p_quiet THEN RAISE EXCEPTION 'LINE gate' USING ERRCODE='55000'; END IF;
  PERFORM FROM public.organizations WHERE id=p_org FOR SHARE NOWAIT;
  IF app.org_brand_v3_effective(p_org) IS NOT TRUE THEN RAISE EXCEPTION 'LINE brand' USING ERRCODE='42501'; END IF;
  -- Operator acknowledgment only. The DB cannot prove deployment or that
  -- old invocations ended. Refuse an unverified run even with a valid digest.
  IF current_setting('app.line_drain_verified_run',true) IS DISTINCT FROM p_run::text
    OR current_setting('statement_timeout')='0' THEN
   RAISE EXCEPTION 'LINE rollout confirmation or timeout missing' USING ERRCODE='55000';
  END IF;
  PERFORM FROM public.platform_settings WHERE key='owner_payment_reminders' FOR UPDATE NOWAIT;
  IF NOT FOUND THEN RAISE EXCEPTION 'LINE OPR gate missing' USING ERRCODE='55000'; END IF;
  report:=app.line_pending_readout(p_org,p_quiet);
  IF report->'gate_closed' IS DISTINCT FROM 'true'::jsonb OR report->'opr_switch_off' IS DISTINCT FROM 'true'::jsonb
    OR report->'unattributed' IS DISTINCT FROM '0'::jsonb
    OR EXISTS(SELECT FROM unnest(ARRAY['legacyRent','repair','dispatch','ownerPaymentReminder','b028Line']) l(name)
      WHERE report->'lanes'->l.name->'gate_pending' IS DISTINCT FROM '0'::jsonb) THEN
   RAISE EXCEPTION 'LINE gate, deferred lane or unattributed evidence' USING ERRCODE='55000';
  END IF;

  SELECT i.* INTO target FROM app.line_pending_items(p_org,p_quiet) i
   WHERE i.item_ref=p_refs[1] AND (i.lane=p_op OR (settling AND i.lane IN ('v3Rent','handoff')));
  IF NOT FOUND THEN
   RETURN QUERY SELECT p_op,p_refs[1],'not_found'::text,'not_found'::text,NULL::text,NULL::bigint,1::bigint;
   RETURN;
  END IF;
  IF target.lane='v3Rent' THEN
   SELECT e.lease_id,e.invoice_id,e.payment_id,e.id,c.recipient_contact_id INTO STRICT parents FROM app.b037_rent_push_claims c
    JOIN app.b010_source_events e ON e.org_id=c.org_id AND e.id=c.event_id
    WHERE c.org_id=p_org AND c.claim_id=target.claim;
   PERFORM FROM public.leases WHERE org_id=p_org AND id=parents.lease_id FOR SHARE NOWAIT;
   PERFORM FROM public.invoices WHERE org_id=p_org AND id=parents.invoice_id FOR UPDATE NOWAIT;
   IF NOT FOUND THEN RAISE EXCEPTION 'LINE invoice' USING ERRCODE='23514'; END IF;
   IF parents.payment_id IS NOT NULL THEN
    PERFORM FROM public.payments WHERE org_id=p_org AND id=parents.payment_id FOR SHARE NOWAIT;
   END IF;
   PERFORM FROM app.b037_rent_push_claims WHERE org_id=p_org AND claim_id=target.claim AND event_id=parents.id FOR UPDATE NOWAIT;
   IF NOT FOUND THEN RAISE EXCEPTION 'LINE claim changed' USING ERRCODE='40001'; END IF;
   PERFORM FROM app.b136_rent_admissions WHERE org_id=p_org AND event_id=parents.id AND invoice_id=parents.invoice_id FOR SHARE NOWAIT;
  END IF;
  IF NOT pg_try_advisory_xact_lock(hashtextextended(target.claim::text,33)) THEN
   RAISE EXCEPTION 'LINE claim busy' USING ERRCODE='55P03';
  END IF;
  IF target.lane='handoff' THEN
   PERFORM FROM app.b120_handoff_deliveries WHERE org_id=p_org AND claim_id=target.claim FOR UPDATE NOWAIT;
   IF NOT FOUND THEN RAISE EXCEPTION 'LINE handoff changed' USING ERRCODE='40001'; END IF;
  END IF;
  PERFORM FROM app.b033_push_reservations WHERE org_id=p_org AND (claim_id=target.claim OR notification_id=target.notice) FOR UPDATE NOWAIT;
  PERFORM FROM public.notifications WHERE org_id=p_org AND id=target.notice FOR UPDATE NOWAIT;
  PERFORM FROM public.deliveries WHERE org_id=p_org AND (b033_claim_id=target.claim OR notification_id=target.notice) FOR UPDATE NOWAIT;
  PERFORM FROM app.b033_push_fallbacks WHERE org_id=p_org AND (claim_id=target.claim OR notification_id=target.notice) FOR SHARE NOWAIT;
  IF target.lane='v3Rent' THEN
   -- Keep the recipient claim and independent attempt stable during reclassification.
   PERFORM FROM app.b033_push_fallbacks f
    JOIN app.b028_recipient_claims rc ON rc.org_id=f.org_id AND rc.id=f.email_claim_id AND rc.event_id=parents.id
     AND rc.contact_id=parents.recipient_contact_id
    JOIN app.b136_rent_admissions a ON a.org_id=rc.org_id AND a.event_id=rc.event_id AND a.contact_id=rc.contact_id
    JOIN app.b028_delivery_attempts mail ON mail.org_id=a.org_id AND mail.source_kind='b136_rent' AND mail.source_id=a.id
     AND mail.recipient_key='tenant:'||a.contact_id AND mail.channel='email'
    WHERE f.org_id=p_org AND f.claim_id=target.claim AND f.rent_independent
    FOR SHARE OF rc,mail NOWAIT;
  END IF;
  PERFORM FROM app.b028_delivery_attempts a JOIN app.b120_handoff_deliveries d ON d.org_id=a.org_id AND d.email_attempt_id=a.id
    WHERE d.org_id=p_org AND d.claim_id=target.claim FOR SHARE OF a NOWAIT;
 END IF;

 -- A fresh statement after the locks, also the only preview query.
 FOR w IN
  WITH candidates AS (
   SELECT i.* FROM app.line_pending_items(p_org,p_quiet) i
    WHERE (i.lane=p_op OR (settling AND i.lane IN ('v3Rent','handoff')))
     AND (p_refs IS NOT NULL OR (i.code NOT IN ('terminal','email_only')
       AND (NOT settling OR i.code='settle' OR i.res_state IS NOT NULL)))
  ), selection AS (
   SELECT i.*,coalesce(i.item_ref,r.ref) selected FROM candidates i FULL JOIN unnest(p_refs) r(ref) ON r.ref=i.item_ref
    WHERE p_refs IS NULL OR r.ref IS NOT NULL
  )
  SELECT s.*,count(*) OVER() n,count(*) OVER(PARTITION BY s.selected) matches
  FROM selection s ORDER BY CASE WHEN s.code=CASE WHEN settling THEN 'settle' ELSE 'idle' END THEN 0 ELSE 1 END,
   s.selected COLLATE "C" LIMIT 100
 LOOP
  IF w.matches<>1 THEN RAISE EXCEPTION 'LINE reference collision' USING ERRCODE='23514'; END IF;
  item_kind:=coalesce(w.lane,p_op); item_ref:=w.selected; total:=w.n;
  code:=coalesce(w.code,'not_found'); audit_id:=NULL; plan_digest:=NULL;
  IF w.claim IS NULL THEN result:='not_found';
  ELSIF w.code='terminal' THEN result:='already_terminal';
  ELSIF w.code<>(CASE WHEN settling THEN 'settle' ELSE 'idle' END) THEN result:='blocked';
  ELSE
   approved:=encode(sha256(convert_to(jsonb_build_array(p_op,p_org,p_run,extract(epoch FROM p_quiet),
     w.lane,w.item_ref,w.notice,w.fingerprint)::text,'UTF8')),'hex');
   IF p_dry THEN
    result:=CASE WHEN settling THEN 'would_settle' ELSE 'would_drain' END;
    plan_digest:=approved;
   ELSIF approved<>p_digest OR w.claim<>target.claim OR w.notice IS DISTINCT FROM target.notice THEN
    result:='changed';
   ELSE
    IF settling AND w.res_state IN ('dispatching','unknown') THEN
     UPDATE app.b033_push_reservations SET status='expired',has_unknown=true,owner_token=NULL,completed_at=clock_timestamp()
      WHERE org_id=p_org AND claim_id=w.claim AND notification_id=w.notice AND status=w.res_state
       AND least(notification_deadline,retry_until)<=clock_timestamp();
     IF NOT FOUND THEN RAISE EXCEPTION 'LINE reservation changed' USING ERRCODE='40001'; END IF;
     changed:=ARRAY['status','completed_at'];
     IF NOT w.uncertain THEN changed:=array_append(changed,'has_unknown'); END IF;
     IF w.res_state='dispatching' THEN changed:=array_append(changed,'owner_token'); END IF;
     audit_id:=app.line_pending_audit(p_org,p_run,w.lane,'b033_push_reservations',
       app.line_pending_ref(p_org,'app.b033_push_reservations',w.reservation_id),w.res_state,'expired',changed,true);
    END IF;
    new_state:=CASE WHEN w.res_state='settled' THEN 'sent' ELSE 'suppressed' END;
    new_reason:=CASE WHEN new_state='sent' THEN NULL WHEN settling THEN 'operator_settle' ELSE 'operator_drain' END;
    IF w.owner_state IN ('claimed','pending') OR (w.lane='handoff' AND new_state='sent') THEN
     IF w.lane='handoff' THEN
      UPDATE app.b120_handoff_deliveries d SET status=new_state,reason=new_reason,attempted_at=clock_timestamp()
       WHERE d.org_id=p_org AND d.claim_id=w.claim AND d.status=w.owner_state AND d.notification_id IS NOT DISTINCT FROM w.notice
        AND (d.status='pending' OR (new_state='sent' AND d.status IN ('suppressed','withheld')
          AND coalesce(d.reason,'') NOT IN ('operator_drain','operator_settle')));
      changed:=ARRAY['status','attempted_at'];
     ELSE
      UPDATE app.b037_rent_push_claims c SET state=new_state,reason=new_reason,updated_at=clock_timestamp()
       WHERE c.org_id=p_org AND c.claim_id=w.claim AND c.state='claimed' AND c.notification_id=w.notice;
      changed:=ARRAY['state','updated_at'];
     END IF;
     IF NOT FOUND THEN RAISE EXCEPTION 'LINE owner changed' USING ERRCODE='40001'; END IF;
     IF w.owner_reason IS DISTINCT FROM new_reason THEN changed:=array_append(changed,'reason'); END IF;
     audit_id:=app.line_pending_audit(p_org,p_run,w.lane,
      CASE WHEN w.lane='handoff' THEN 'b120_handoff_deliveries' ELSE 'b037_rent_push_claims' END,
      w.item_ref,w.owner_state,new_state,changed,settling);
    END IF;
    IF settling AND w.delivery_state='queued' THEN
     UPDATE public.deliveries SET status='failed',error='operator_settle'
      WHERE org_id=p_org AND id=w.delivery_id AND b033_claim_id=w.claim AND notification_id=w.notice
       AND channel='line' AND status='queued';
     IF NOT FOUND THEN RAISE EXCEPTION 'LINE delivery changed' USING ERRCODE='40001'; END IF;
     receipt:=app.line_pending_audit(p_org,p_run,w.lane,'deliveries',
      app.line_pending_ref(p_org,'public.deliveries',w.delivery_id),'queued','failed',ARRAY['status','error'],true);
     audit_id:=coalesce(audit_id,receipt);
    ELSIF NOT settling AND w.notice IS NOT NULL THEN
     UPDATE public.notifications SET status='cancelled' WHERE org_id=p_org AND id=w.notice AND status='queued';
     IF NOT FOUND THEN RAISE EXCEPTION 'LINE notice changed' USING ERRCODE='40001'; END IF;
     PERFORM app.line_pending_audit(p_org,p_run,w.lane,'notifications',
      app.line_pending_ref(p_org,'public.notifications',w.notice),'queued','cancelled',ARRAY['status'],false);
    END IF;
    IF audit_id IS NULL THEN RAISE EXCEPTION 'LINE missing change receipt' USING ERRCODE='23514'; END IF;
    result:=CASE WHEN settling THEN 'settled' ELSE 'drained' END;
   END IF;
  END IF;
  RETURN NEXT;
 END LOOP;
END $$;

CREATE FUNCTION app.line_drain_v3_rent(p_org uuid,p_run_id uuid,p_quiet_since timestamptz,
 p_refs text[] DEFAULT NULL,p_dry_run boolean DEFAULT true,p_approved_digest text DEFAULT NULL)
RETURNS TABLE(item_kind text,item_ref text,result text,code text,plan_digest text,audit_id bigint,total bigint)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET lock_timeout='2s' AS $$
 SELECT * FROM app.line_pending_apply('v3Rent',p_org,p_run_id,p_quiet_since,p_refs,p_dry_run,p_approved_digest)
$$;

CREATE FUNCTION app.line_drain_handoff(p_org uuid,p_run_id uuid,p_quiet_since timestamptz,
 p_refs text[] DEFAULT NULL,p_dry_run boolean DEFAULT true,p_approved_digest text DEFAULT NULL)
RETURNS TABLE(item_kind text,item_ref text,result text,code text,plan_digest text,audit_id bigint,total bigint)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET lock_timeout='2s' AS $$
 SELECT * FROM app.line_pending_apply('handoff',p_org,p_run_id,p_quiet_since,p_refs,p_dry_run,p_approved_digest)
$$;

CREATE FUNCTION app.line_settle_uncertain(p_org uuid,p_run_id uuid,p_quiet_since timestamptz,
 p_refs text[] DEFAULT NULL,p_dry_run boolean DEFAULT true,p_approved_digest text DEFAULT NULL)
RETURNS TABLE(item_kind text,item_ref text,result text,code text,plan_digest text,audit_id bigint,total bigint)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET lock_timeout='2s' AS $$
 SELECT * FROM app.line_pending_apply('settle',p_org,p_run_id,p_quiet_since,p_refs,p_dry_run,p_approved_digest)
$$;

REVOKE ALL ON FUNCTION
 app.line_pending_scope(uuid,timestamptz),
 app.line_pending_ref(uuid,text,uuid),
 app.line_pending_items(uuid,timestamptz),
 app.line_pending_audit(uuid,uuid,text,text,text,text,text,text[],boolean),
 app.line_pending_apply(text,uuid,uuid,timestamptz,text[],boolean,text),
 app.line_pending_readout(uuid,timestamptz),
 app.line_drain_v3_rent(uuid,uuid,timestamptz,text[],boolean,text),
 app.line_drain_handoff(uuid,uuid,timestamptz,text[],boolean,text),
 app.line_settle_uncertain(uuid,uuid,timestamptz,text[],boolean,text)
 FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION
 app.line_pending_readout(uuid,timestamptz),
 app.line_drain_v3_rent(uuid,uuid,timestamptz,text[],boolean,text),
 app.line_drain_handoff(uuid,uuid,timestamptz,text[],boolean,text),
 app.line_settle_uncertain(uuid,uuid,timestamptz,text[],boolean,text)
 TO service_role;
COMMIT;
