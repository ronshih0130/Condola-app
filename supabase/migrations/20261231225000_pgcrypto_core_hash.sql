-- Supabase keeps pgcrypto in the `extensions` schema, so a schema-qualified
-- public.digest() or public.gen_random_bytes() raises 42883 there when the
-- statement runs. These plpgsql bodies were created fine (plpgsql resolves calls
-- at run time) and pass locally where pgcrypto sat in public. Replace the calls
-- with core equivalents that need no extension or schema:
--   public.digest(x,'sha256')            -> sha256(convert_to(x,'UTF8'))  (same bytes for UTF8 text)
--   encode(public.gen_random_bytes(32),'hex') -> two gen_random_uuid() without dashes (64 hex chars)
-- Nothing else in any body changes. CREATE OR REPLACE keeps owner and ACL.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';

DO $preflight$
BEGIN
 IF current_setting('server_encoding')<>'UTF8' THEN
  RAISE EXCEPTION 'pgcrypto core hash preflight: server_encoding is not UTF8' USING ERRCODE='23514';
 END IF;
 IF (SELECT md5(p.prosrc) FROM pg_catalog.pg_proc p WHERE p.oid='app.b017_govern(uuid,uuid,uuid,uuid,text,uuid,uuid,text[])'::regprocedure)
   IS DISTINCT FROM 'd83f96a4d43def7290352ea0aa2dfa8b' THEN
  RAISE EXCEPTION 'pgcrypto core hash preflight: app.b017_govern changed' USING ERRCODE='23514';
 END IF;
 IF (SELECT md5(p.prosrc) FROM pg_catalog.pg_proc p WHERE p.oid='app.b028_delivery_claim(uuid,text,integer,integer)'::regprocedure)
   IS DISTINCT FROM 'df1d6208ece8ecfea4b24584098c60d5' THEN
  RAISE EXCEPTION 'pgcrypto core hash preflight: app.b028_delivery_claim changed' USING ERRCODE='23514';
 END IF;
 IF (SELECT md5(p.prosrc) FROM pg_catalog.pg_proc p WHERE p.oid='app.b028_delivery_complete(uuid,text,text,text,text)'::regprocedure)
   IS DISTINCT FROM '2b896db312d0a7a81b313d9cbc1b86c0' THEN
  RAISE EXCEPTION 'pgcrypto core hash preflight: app.b028_delivery_complete changed' USING ERRCODE='23514';
 END IF;
 IF (SELECT md5(p.prosrc) FROM pg_catalog.pg_proc p WHERE p.oid='app.b038_claimed(uuid,uuid,text)'::regprocedure)
   IS DISTINCT FROM '93a793ddae2d124df2cb4833948ff290' THEN
  RAISE EXCEPTION 'pgcrypto core hash preflight: app.b038_claimed changed' USING ERRCODE='23514';
 END IF;
 IF (SELECT md5(p.prosrc) FROM pg_catalog.pg_proc p WHERE p.oid='app.b038_repair_authorize(uuid,uuid,text)'::regprocedure)
   IS DISTINCT FROM 'e92a9f4596891b5dd55ed5022e2e84c6' THEN
  RAISE EXCEPTION 'pgcrypto core hash preflight: app.b038_repair_authorize changed' USING ERRCODE='23514';
 END IF;
 IF (SELECT md5(p.prosrc) FROM pg_catalog.pg_proc p WHERE p.oid='app.b120_email_cancel(uuid,uuid,text,text)'::regprocedure)
   IS DISTINCT FROM '91bfae65b7ea6405462ac46b9bc129d8' THEN
  RAISE EXCEPTION 'pgcrypto core hash preflight: app.b120_email_cancel changed' USING ERRCODE='23514';
 END IF;
 IF (SELECT md5(p.prosrc) FROM pg_catalog.pg_proc p WHERE p.oid='app.b120_email_start(uuid,uuid,text,boolean)'::regprocedure)
   IS DISTINCT FROM 'f3b29dc442550ea69d729ad811116669' THEN
  RAISE EXCEPTION 'pgcrypto core hash preflight: app.b120_email_start changed' USING ERRCODE='23514';
 END IF;
 IF (SELECT md5(p.prosrc) FROM pg_catalog.pg_proc p WHERE p.oid='app.b136_email_cancel(uuid,uuid,text)'::regprocedure)
   IS DISTINCT FROM '526cd0e9176c89ac34dfcedd19c82db8' THEN
  RAISE EXCEPTION 'pgcrypto core hash preflight: app.b136_email_cancel changed' USING ERRCODE='23514';
 END IF;
 IF (SELECT md5(p.prosrc) FROM pg_catalog.pg_proc p WHERE p.oid='app.b136_email_start(uuid,uuid,text)'::regprocedure)
   IS DISTINCT FROM '45206bc45882f2e9a5c32fba8ac71639' THEN
  RAISE EXCEPTION 'pgcrypto core hash preflight: app.b136_email_start changed' USING ERRCODE='23514';
 END IF;
END $preflight$;

CREATE OR REPLACE FUNCTION app.b017_govern(p_org uuid, p_user uuid, p_session uuid, p_request uuid, p_op text, p_role uuid, p_member uuid, p_grants text[])
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'app'
AS $function$
DECLARE ceiling text[]; desired text[]; actor_role text; target_user uuid; version integer;
 receipt app.b017_governance_receipts; hash text; result jsonb;
BEGIN
 PERFORM app.b017_lock(p_org);
 IF p_request IS NULL OR NOT app.b017_session(p_org,p_user,p_session) THEN RAISE EXCEPTION 'B017 session' USING ERRCODE='42501'; END IF;
 SELECT role::text INTO actor_role FROM public.org_members WHERE org_id=p_org AND user_id=p_user;
 ceiling:=app.b017_effective(p_org,p_user);
 IF actor_role<>'admin' OR NOT coalesce('team.manage'=ANY(ceiling),false) THEN RAISE EXCEPTION 'B017 governance denied' USING ERRCODE='42501'; END IF;
 hash:=encode(sha256(convert_to(jsonb_build_array(p_user,p_op,p_role,p_member,p_grants)::text,'UTF8')),'hex');
 SELECT * INTO receipt FROM app.b017_governance_receipts WHERE org_id=p_org AND request_id=p_request;
 IF FOUND THEN
   IF receipt.actor_id<>p_user OR receipt.digest<>hash THEN RAISE EXCEPTION 'B017 conflicting replay' USING ERRCODE='22023'; END IF;
   RETURN receipt.result;
 END IF;
 IF p_op IN ('create','revise') THEN
   desired:=p_grants;
   IF desired IS NULL OR array_position(desired,NULL) IS NOT NULL
     OR cardinality(desired)<>(SELECT count(DISTINCT x) FROM unnest(desired) x)
     OR NOT desired <@ array_remove(app.b017_native('admin'),'data.export')
     OR NOT desired <@ ceiling THEN RAISE EXCEPTION 'B017 grant ceiling' USING ERRCODE='42501'; END IF;
 END IF;
 IF p_op='create' THEN
   p_role:=gen_random_uuid(); version:=1;
   INSERT INTO app.b017_roles(org_id,id,current_revision) VALUES(p_org,p_role,version);
   INSERT INTO app.b017_role_revisions(org_id,role_id,revision,grants,created_by) VALUES(p_org,p_role,version,desired,p_user);
 ELSE
   IF p_op<>'unassign' THEN
     SELECT current_revision INTO version FROM app.b017_roles WHERE org_id=p_org AND id=p_role AND NOT retired;
     IF NOT FOUND THEN RAISE EXCEPTION 'B017 role unavailable' USING ERRCODE='42501'; END IF;
   END IF;
   IF p_op='revise' THEN
     version:=version+1;
     INSERT INTO app.b017_role_revisions(org_id,role_id,revision,grants,created_by) VALUES(p_org,p_role,version,desired,p_user);
     UPDATE app.b017_roles SET current_revision=version WHERE org_id=p_org AND id=p_role;
   ELSIF p_op='retire' THEN
     UPDATE app.b017_roles SET retired=true WHERE org_id=p_org AND id=p_role;
   ELSIF p_op IN ('assign','unassign') THEN
     SELECT user_id INTO target_user FROM public.org_members WHERE org_id=p_org AND id=p_member;
     IF NOT FOUND THEN RAISE EXCEPTION 'B017 member unavailable' USING ERRCODE='42501'; END IF;
     IF p_op='assign' THEN
       SELECT grants INTO desired FROM app.b017_role_revisions WHERE org_id=p_org AND role_id=p_role AND revision=version;
     ELSE
       p_role:=NULL; version:=NULL;
       SELECT app.b017_native(role::text) INTO desired FROM public.org_members WHERE org_id=p_org AND id=p_member;
     END IF;
     IF NOT desired <@ ceiling THEN RAISE EXCEPTION 'B017 assignment ceiling' USING ERRCODE='42501'; END IF;
     IF NOT desired <@ (SELECT app.b017_native(role::text) FROM public.org_members WHERE org_id=p_org AND id=p_member)
     THEN RAISE EXCEPTION 'B017 cross-base grants deferred: grants must be a subset of the member native role' USING ERRCODE='42501'; END IF;
     INSERT INTO app.b017_assignments(org_id,user_id,role_id,revision) VALUES(p_org,target_user,p_role,version)
       ON CONFLICT(org_id,user_id) DO UPDATE SET role_id=excluded.role_id, revision=excluded.revision,updated_at=clock_timestamp();
   ELSE RAISE EXCEPTION 'B017 invalid operation' USING ERRCODE='22023'; END IF;
 END IF;
 -- Prevent both direct self-assignment and indirect revise/retire self-lockout.
 IF NOT coalesce(app.b017_effective(p_org,p_user) @> ARRAY['team.manage','settings.edit'],false)
 THEN RAISE EXCEPTION 'B017 self lockout' USING ERRCODE='42501'; END IF;
 PERFORM app.b017_preserve_admin(p_org);
 result:=jsonb_build_object('roleId',p_role,'revision',version,'operation',p_op);
 INSERT INTO app.b017_governance_receipts(org_id,request_id,actor_id,digest,result) VALUES(p_org,p_request,p_user,hash,result);
 RETURN result;
END $function$;

CREATE OR REPLACE FUNCTION app.b028_delivery_claim(p_org uuid, p_channel text, p_limit integer, p_ttl_seconds integer)
 RETURNS TABLE(attempt_id uuid, token text, source_kind text, source_id uuid, recipient_key text, attempt integer)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'app'
 SET lock_timeout TO '2s'
AS $function$
DECLARE v_row app.b028_delivery_attempts%ROWTYPE; v_token text; v_on timestamptz;
BEGIN
  IF app.b028_delivery_enabled(p_org) IS NOT TRUE THEN RETURN; END IF;
  IF p_channel IS NULL OR p_channel NOT IN ('email','line') OR p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100
    OR p_ttl_seconds IS NULL OR p_ttl_seconds NOT BETWEEN 1 AND 3600 THEN
    RAISE EXCEPTION 'Invalid delivery claim' USING ERRCODE='22023';
  END IF;
  SELECT max(t.became_on_at) INTO v_on FROM app.b028_delivery_on_transitions t WHERE t.org_id=p_org;
  IF v_on IS NOT NULL THEN
    UPDATE app.b028_delivery_attempts SET status='failed',claim_token_hash=NULL,claim_expires_at=NULL,
      failure_code='stale_admission',updated_at=clock_timestamp()
      WHERE id IN (SELECT a.id FROM app.b028_delivery_attempts a
        LEFT JOIN app.b028_notification_events e ON e.org_id=a.org_id AND e.id=a.source_id
        WHERE a.org_id=p_org AND a.channel=p_channel AND a.suppression_reason IS NULL AND a.source_kind='b028_event'
          AND coalesce(e.admitted_at,a.created_at)<v_on
          AND (a.status='queued' OR (a.status='claimed' AND a.claim_expires_at<=clock_timestamp()))
        FOR UPDATE OF a SKIP LOCKED);
  END IF;
  -- B-120: expired started Email is unknown, never another provider call.
  UPDATE app.b028_delivery_attempts x SET status='unknown',failure_code='b120_started_expired',
   claim_token_hash=NULL,claim_expires_at=NULL,updated_at=clock_timestamp()
   WHERE x.org_id=p_org AND x.source_kind IN ('b120_handoff','b136_rent') AND x.status='claimed'
   AND x.claim_expires_at<=clock_timestamp() AND x.b120_provider_started_at IS NOT NULL;
  -- Keep preference cleanup as nonblocking as the claim loop. Current
  -- eligibility still denies gated rows whose suppression write must retry.
  UPDATE app.b136_rent_admissions a SET suppression_reason='suppressed_by_preference'
   WHERE a.id IN (SELECT r.id FROM app.b136_rent_admissions r
    WHERE r.org_id=p_org AND r.suppression_reason IS NULL
     AND app.b136_suppression_pending(p_org,r.id)
     AND NOT app.b120_category_allowed(p_org,'tenant',r.contact_id,'handoff_action')
    FOR UPDATE OF r SKIP LOCKED);
  UPDATE app.b028_delivery_attempts d SET suppression_reason='suppressed_by_preference',
   status='failed',claim_token_hash=NULL,claim_expires_at=NULL,updated_at=clock_timestamp()
   WHERE d.id IN (SELECT x.id FROM app.b028_delivery_attempts x
    JOIN app.b136_rent_admissions a ON x.org_id=a.org_id AND x.source_id=a.id
    WHERE a.org_id=p_org AND a.suppression_reason IS NOT NULL AND x.source_kind='b136_rent'
     AND (x.status='queued' OR (x.status='claimed' AND x.b120_provider_started_at IS NULL))
     AND x.suppression_reason IS NULL AND x.failure_code IS NULL
    FOR UPDATE OF x SKIP LOCKED);
  UPDATE app.b028_delivery_attempts d SET suppression_reason='suppressed_by_preference',status='failed',
   claim_token_hash=NULL,claim_expires_at=NULL,updated_at=clock_timestamp()
   WHERE d.id IN (SELECT a.id FROM app.b028_delivery_attempts a
    WHERE a.org_id=p_org AND a.channel=p_channel AND a.status IN ('queued','claimed')
     AND a.b120_provider_started_at IS NULL
     AND a.suppression_reason IS NULL AND a.failure_code IS NULL
     AND (
      (a.source_kind='line_notification' AND (a.status='queued' OR a.claim_expires_at<=clock_timestamp())
       AND NOT app.b120_notification_allowed(p_org,a.source_id))
      OR (a.source_kind='b120_handoff' AND EXISTS(SELECT 1 FROM app.b120_handoff_recipients r
       WHERE r.org_id=p_org AND r.id=a.source_id AND r.persona<>'staff'
        AND NOT app.b120_category_allowed(p_org,r.persona,r.contact_id,r.preference_key))))
    FOR UPDATE OF a SKIP LOCKED);
  FOR v_row IN SELECT a.* FROM app.b028_delivery_attempts a
    WHERE a.org_id=p_org AND a.channel=p_channel AND a.suppression_reason IS NULL
      AND (a.source_kind<>'line_notification' OR app.b120_notification_allowed(p_org,a.source_id))
      AND NOT (p_channel='email' AND app.b001s3a_generic_invite_suppressed(p_org,a.source_kind,a.source_id))
      AND (a.source_kind<>'b120_handoff' OR (a.b120_provider_started_at IS NULL
       AND app.b120_authorized(p_org,a.source_id,current_setting('app.b120_env_v2',true)='true')))
      AND (a.source_kind<>'b136_rent' OR (a.channel='email' AND a.b120_provider_started_at IS NULL
       AND app.b136_email_claim_current(p_org,a.id,clock_timestamp()) IS TRUE))
      AND NOT (a.source_kind='line_notification' AND app.b120_legacy_allowed(p_org) IS NOT TRUE
       AND app.b120_legacy_notification(p_org,a.source_id))
      AND (a.status='queued' OR (a.status='claimed' AND a.claim_expires_at<=clock_timestamp()))
    ORDER BY a.created_at,a.id LIMIT p_limit FOR UPDATE OF a SKIP LOCKED
  LOOP
    IF v_row.attempt>=5 THEN
      UPDATE app.b028_delivery_attempts SET status='failed',claim_token_hash=NULL,claim_expires_at=NULL,
        failure_code='claim_expired',updated_at=clock_timestamp() WHERE id=v_row.id;
      CONTINUE;
    END IF;
    v_token:=replace(gen_random_uuid()::text||gen_random_uuid()::text,'-','');
    UPDATE app.b028_delivery_attempts SET status='claimed',attempt=v_row.attempt+1,
      claim_token_hash=encode(sha256(convert_to(v_token,'UTF8')),'hex'),
      claim_expires_at=clock_timestamp()+make_interval(secs=>p_ttl_seconds),
      provider_ref=NULL,failure_code=NULL,updated_at=clock_timestamp() WHERE id=v_row.id;
    RETURN QUERY SELECT v_row.id,v_token,v_row.source_kind,v_row.source_id,v_row.recipient_key,v_row.attempt+1;
  END LOOP;
END $function$;

CREATE OR REPLACE FUNCTION app.b028_delivery_complete(p_attempt uuid, p_token text, p_result text, p_provider_ref text, p_failure_code text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'app'
 SET lock_timeout TO '2s'
AS $function$
DECLARE v_org uuid; v_attempt integer;
BEGIN
  -- Completion has no org parameter: the service must pin its org in this transaction.
  SELECT o.id INTO v_org FROM public.organizations o
    WHERE o.id::text=nullif(current_setting('app.active_org_id',true),'');
  IF v_org IS NULL OR app.b028_delivery_enabled(v_org) IS NOT TRUE THEN
    RAISE EXCEPTION 'Delivery unavailable' USING ERRCODE='42501';
  END IF;
  IF p_result IS NULL OR p_result NOT IN ('captured','accepted','failed','unknown') THEN
    RAISE EXCEPTION 'Invalid delivery result' USING ERRCODE='22023';
  END IF;
  SELECT a.attempt INTO v_attempt FROM app.b028_delivery_attempts a
    WHERE a.id=p_attempt AND a.org_id=v_org FOR UPDATE NOWAIT; -- row contention => 55P03 busy; other lock waits bounded by lock_timeout (55P03)
  UPDATE app.b028_delivery_attempts SET status=p_result,provider_ref=p_provider_ref,failure_code=p_failure_code,
    claim_token_hash=NULL,claim_expires_at=NULL,updated_at=clock_timestamp()
    WHERE id=p_attempt AND org_id=v_org AND status='claimed' AND claim_expires_at>clock_timestamp()
      AND claim_token_hash=encode(sha256(convert_to(p_token,'UTF8')),'hex');
  IF NOT FOUND THEN RAISE EXCEPTION 'Delivery unavailable' USING ERRCODE='42501'; END IF;
  IF p_result='failed' AND v_attempt<5 AND NOT EXISTS(SELECT 1 FROM app.b028_delivery_attempts WHERE id=p_attempt AND source_kind IN ('b120_handoff','b136_rent')) THEN -- B-120/B136 terminal
    UPDATE app.b028_delivery_attempts SET status='queued',updated_at=clock_timestamp() WHERE id=p_attempt;
  END IF;
END $function$;

CREATE OR REPLACE FUNCTION app.b038_claimed(p_org uuid, p_notification uuid, p_token text)
 RETURNS app.b038_repair_pushes
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'app', 'pg_temp'
AS $function$
DECLARE r app.b038_repair_pushes%ROWTYPE;
BEGIN
 SELECT * INTO r FROM app.b038_repair_pushes p WHERE p.org_id=p_org AND p.notification_id=p_notification FOR UPDATE;
 IF NOT FOUND OR r.state<>'claimed' OR p_token IS NULL OR r.claim_expires_at<=clock_timestamp()
  OR r.claim_token_hash IS DISTINCT FROM encode(sha256(convert_to(p_token,'UTF8')),'hex') THEN
  RAISE EXCEPTION 'Repair push claim unavailable' USING ERRCODE='42501';
 END IF;
 RETURN r;
END $function$;

CREATE OR REPLACE FUNCTION app.b038_repair_authorize(p_org uuid, p_notification uuid, p_token text)
 RETURNS text
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'app', 'pg_temp'
 SET lock_timeout TO '2s'
AS $function$
DECLARE r app.b038_repair_pushes%ROWTYPE;
BEGIN
 SELECT * INTO r FROM app.b038_repair_pushes p WHERE p.org_id=p_org AND p.notification_id=p_notification FOR UPDATE;
 IF NOT FOUND OR r.state<>'claimed' OR p_token IS NULL OR r.claim_expires_at<=clock_timestamp()
  OR r.claim_token_hash IS DISTINCT FROM encode(sha256(convert_to(p_token,'UTF8')),'hex') THEN RETURN 'skip'; END IF;
 IF app.b038_repair_enabled(p_org) IS NOT TRUE THEN RETURN 'skip'; END IF;
 BEGIN
  PERFORM 1 FROM public.contacts c WHERE c.org_id=p_org AND c.id=r.recipient_contact_id FOR SHARE NOWAIT;
  IF r.persona='tenant' THEN
   PERFORM 1 FROM public.maintenance_tickets t WHERE t.org_id=p_org AND t.id=r.ticket_id FOR SHARE NOWAIT;
   PERFORM 1 FROM public.lease_parties lp
    JOIN public.maintenance_tickets t ON t.org_id=lp.org_id AND t.lease_id=lp.lease_id
    JOIN public.leases l ON l.org_id=lp.org_id AND l.id=lp.lease_id
    WHERE t.org_id=p_org AND t.id=r.ticket_id AND lp.contact_id=r.recipient_contact_id FOR SHARE OF lp, l NOWAIT;
   RETURN CASE WHEN app.b038_tenant_authorized(p_org,r.ticket_id,r.recipient_contact_id) THEN 'allow' ELSE 'deny' END;
  END IF;
  PERFORM 1 FROM app.b013_estimate_versions v
   JOIN public.property_owners po ON po.org_id=v.org_id AND po.id=v.designated_ownership_id
   JOIN public.properties pr ON pr.org_id=po.org_id AND pr.id=po.property_id
   WHERE v.org_id=p_org AND v.id=r.version_id FOR SHARE OF po, pr NOWAIT;
 EXCEPTION WHEN lock_not_available THEN RETURN 'skip';
 END;
 IF app.b038_owner_authorized(p_org,r.version_id,r.recipient_contact_id) IS NOT TRUE THEN RETURN 'deny'; END IF;
 IF r.source_kind IN ('approval_requested','approval_reminder_24h') AND app.b038_approval_current(p_org,r.version_id) IS NOT TRUE THEN
  RETURN 'skip';
 END IF;
 RETURN 'allow';
END $function$;

CREATE OR REPLACE FUNCTION app.b120_email_cancel(p_org uuid, p_attempt uuid, p_token text, p_reason text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
BEGIN
 IF current_setting('app.active_org_id',true) IS DISTINCT FROM p_org::text
 OR p_reason NOT IN ('b120_policy_denied','b120_context_unavailable','f15_free_text_withheld') THEN
  RAISE EXCEPTION 'B120 scope' USING ERRCODE='42501'; END IF;
 UPDATE app.b028_delivery_attempts a SET status='failed',failure_code=p_reason,
  claim_token_hash=NULL,claim_expires_at=NULL,updated_at=clock_timestamp()
 WHERE a.org_id=p_org AND a.id=p_attempt AND a.status='claimed' AND a.claim_expires_at>clock_timestamp()
  AND a.claim_token_hash=encode(sha256(convert_to(p_token,'UTF8')),'hex')
  AND a.source_kind IN ('b120_handoff','b028_event','line_notification');
END $function$;

CREATE OR REPLACE FUNCTION app.b120_email_start(p_org uuid, p_attempt uuid, p_token text, p_env_v2 boolean)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'app'
AS $function$
DECLARE a app.b028_delivery_attempts;ctx jsonb;
BEGIN
 SELECT * INTO a FROM app.b028_delivery_attempts WHERE org_id=p_org AND id=p_attempt FOR UPDATE;
 IF NOT FOUND OR a.source_kind<>'b120_handoff' OR a.channel<>'email' OR a.status<>'claimed'
 OR a.claim_expires_at<=clock_timestamp() OR a.claim_token_hash<>encode(sha256(convert_to(p_token,'UTF8')),'hex')
 OR a.b120_provider_started_at IS NOT NULL OR NOT app.b120_authorized(p_org,a.source_id,p_env_v2) THEN RETURN NULL; END IF;
 ctx:=app.b120_context(p_org,a.source_id,p_env_v2);
 IF ctx IS NULL OR nullif(ctx->>'email','') IS NULL THEN RETURN NULL; END IF;
 UPDATE app.b028_delivery_attempts SET b120_provider_started_at=clock_timestamp() WHERE id=p_attempt;
 RETURN ctx;
END $function$;

CREATE OR REPLACE FUNCTION app.b136_email_cancel(p_org uuid, p_attempt uuid, p_token text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'app', 'pg_temp'
 SET lock_timeout TO '2s'
AS $function$
BEGIN
 IF current_setting('app.active_org_id',true) IS DISTINCT FROM p_org::text THEN
  RAISE EXCEPTION 'B136 scope' USING ERRCODE='42501'; END IF;
 UPDATE app.b028_delivery_attempts d SET status='failed',failure_code='b136_context_unavailable',
  claim_token_hash=NULL,claim_expires_at=NULL,updated_at=clock_timestamp()
 WHERE d.org_id=p_org AND d.id=p_attempt AND d.source_kind='b136_rent' AND d.channel='email'
  AND d.status='claimed' AND d.claim_expires_at>clock_timestamp()
  AND d.claim_token_hash=encode(sha256(convert_to(p_token,'UTF8')),'hex');
END $function$;

CREATE OR REPLACE FUNCTION app.b136_email_start(p_org uuid, p_attempt uuid, p_token text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'app', 'pg_temp'
 SET lock_timeout TO '2s'
AS $function$
DECLARE d app.b028_delivery_attempts%ROWTYPE; a app.b136_rent_admissions%ROWTYPE; ctx jsonb;
BEGIN
 IF current_setting('app.active_org_id',true) IS DISTINCT FROM p_org::text THEN RETURN NULL; END IF;
 SELECT * INTO d FROM app.b028_delivery_attempts x WHERE x.org_id=p_org AND x.id=p_attempt FOR UPDATE;
 IF NOT FOUND OR d.source_kind<>'b136_rent' OR d.channel<>'email' OR d.status<>'claimed'
  OR d.claim_expires_at<=clock_timestamp() OR d.claim_token_hash IS DISTINCT FROM encode(sha256(convert_to(p_token,'UTF8')),'hex')
  OR d.b120_provider_started_at IS NOT NULL THEN RETURN NULL; END IF;
 SELECT * INTO a FROM app.b136_rent_admissions x WHERE x.org_id=p_org AND x.id=d.source_id;
 IF NOT FOUND THEN RETURN NULL; END IF;
 PERFORM 1 FROM public.leases l JOIN app.b010_source_events e ON e.org_id=l.org_id AND e.lease_id=l.id
  WHERE l.org_id=p_org AND e.id=a.event_id FOR SHARE OF l;
 PERFORM 1 FROM public.invoices i WHERE i.org_id=p_org AND i.id=a.invoice_id FOR SHARE;
 PERFORM 1 FROM public.contacts c WHERE c.org_id=p_org AND c.id=a.contact_id FOR SHARE;
 IF app.b136_email_claim_current(p_org,p_attempt,clock_timestamp()) IS NOT TRUE THEN RETURN NULL; END IF;
 SELECT jsonb_build_object('kind',a.kind,'email',btrim(c.email::text),'locale',c.locale,'name',c.display_name,
  'company',o.name,'companyEmail',o.contact_email::text,'companyPhone',o.contact_phone,'dueDate',i.due_date::text,
  'periodStart',i.period_start::text,'balanceMinor',i.balance_minor::text,'currency',i.currency::text,
  'address',coalesce(nullif(p.address_display,''),p.name),'unitLabel',u.label,'roomLabel',r.label)
 INTO ctx FROM public.contacts c JOIN public.organizations o ON o.id=c.org_id
 JOIN public.invoices i ON i.org_id=c.org_id AND i.id=a.invoice_id
 JOIN public.leases l ON l.org_id=i.org_id AND l.id=i.lease_id
 JOIN public.properties p ON p.org_id=i.org_id AND p.id=i.property_id
 JOIN public.units u ON u.org_id=l.org_id AND u.id=l.unit_id
 LEFT JOIN public.rooms r ON r.org_id=l.org_id AND r.id=l.target_room_id
 WHERE c.org_id=p_org AND c.id=a.contact_id;
 IF ctx IS NULL THEN RETURN NULL; END IF;
 UPDATE app.b028_delivery_attempts SET b120_provider_started_at=clock_timestamp() WHERE id=p_attempt AND org_id=p_org;
 RETURN ctx;
END $function$;

COMMIT;
