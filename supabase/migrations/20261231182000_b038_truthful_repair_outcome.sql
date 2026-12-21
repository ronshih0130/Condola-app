-- B-038 PR 4A: truthful completion and restricted runner claim.
BEGIN;
SET LOCAL lock_timeout='2s';
SET LOCAL statement_timeout='60s';

-- Strict superset of the old validated constraint; no historical rewrites.
ALTER TABLE app.b038_repair_pushes DROP CONSTRAINT b038_repair_pushes_outcome_check;
ALTER TABLE app.b038_repair_pushes ADD CONSTRAINT b038_repair_pushes_outcome_check
 CHECK (outcome IN ('accepted','fallback','withheld','superseded','skipped_no_recipient')) NOT VALID;
ALTER TABLE app.b038_repair_pushes VALIDATE CONSTRAINT b038_repair_pushes_outcome_check;

-- The restricted runner must resolve the transient target before any fallback
-- decision, even for aged or exhausted rows. Do not run organization-wide expiry
-- here, which can enqueue Email before resolution. The legacy gateway is unchanged.
CREATE FUNCTION app.b038_repair_claim_line(p_org uuid, p_limit int, p_ttl_seconds int, p_exclude uuid[] DEFAULT '{}')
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
   AND (p.state='queued' OR (p.state='claimed' AND p.claim_expires_at<=clock_timestamp()))
   AND NOT (p.notification_id = ANY(coalesce(p_exclude,'{}'::uuid[])))
   AND (p.retry_after IS NULL OR p.retry_after<=clock_timestamp())
   ORDER BY p.created_at, p.notification_id LIMIT 100 FOR UPDATE OF p SKIP LOCKED LOOP
  v_expired:=r.attempts>=8 OR clock_timestamp()>=r.created_at+interval '5 minutes';
  v_token:=encode(public.gen_random_bytes(32),'hex');
  UPDATE app.b038_repair_pushes p SET state='claimed',attempts=p.attempts+CASE WHEN v_expired THEN 0 ELSE 1 END,retry_after=NULL,reason=NULL,
   claim_token_hash=encode(public.digest(v_token,'sha256'),'hex'),
   claim_expires_at=clock_timestamp()+make_interval(secs=>p_ttl_seconds)
   WHERE p.notification_id=r.notification_id;
  RETURN QUERY SELECT r.notification_id, r.claim_id, v_token, r.persona, r.recipient_contact_id, r.source_kind,
   app.b033_selected_channel(p_org), v_expired;
  v_n:=v_n+1;
  EXIT WHEN v_n>=p_limit;
 END LOOP;
END $$;

CREATE OR REPLACE FUNCTION app.b038_repair_complete(p_org uuid, p_notification uuid, p_token text, p_outcome text, p_reason text)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='2s' AS $$
DECLARE r app.b038_repair_pushes%ROWTYPE; v_state text; v_email uuid; v_reason text; v_res app.b033_push_reservations%ROWTYPE;
BEGIN
 IF p_outcome IS NULL OR p_outcome NOT IN ('accepted','fallback','requeue','skipped_no_recipient','expire')
  OR (p_outcome='skipped_no_recipient' AND p_reason IS DISTINCT FROM 'skipped_no_recipient')
  OR (p_reason IS NOT NULL AND p_reason !~ '^[a-z_]{1,64}$') THEN
  RAISE EXCEPTION 'Invalid repair push result' USING ERRCODE='22023';
 END IF;
 r:=app.b038_claimed(p_org,p_notification,p_token);
 IF p_outcome='expire' THEN
  IF r.attempts<8 AND clock_timestamp()<r.created_at+interval '5 minutes' THEN
   RAISE EXCEPTION 'Repair push is not expired' USING ERRCODE='22023';
  END IF;
  IF app.b038_repair_enabled(p_org) IS NOT TRUE THEN
   UPDATE app.b038_repair_pushes p SET state='queued',claim_token_hash=NULL,claim_expires_at=NULL
    WHERE p.notification_id=r.notification_id;
   RETURN;
  END IF;
  -- After target resolution or an expired claim error, use the legacy expiry path, including B-033 uncertain claims.
   BEGIN
    IF r.source_kind IN ('approval_requested','approval_reminder_24h')
     AND app.b038_approval_current(p_org,r.version_id) IS NOT TRUE THEN
     v_state:='superseded'; v_reason:='repair_superseded';
    ELSE
     v_reason:=CASE WHEN (CASE r.persona WHEN 'tenant' THEN app.b038_tenant_authorized(p_org,r.ticket_id,r.recipient_contact_id)
       ELSE app.b038_owner_authorized(p_org,r.version_id,r.recipient_contact_id) END) IS TRUE
      THEN 'repair_push_expired' ELSE 'repair_authority_revoked' END;
     -- The shared expiry sweep is org-wide. Apply its legacy repair reservation
     -- bookkeeping only to this claimed row, retaining uncertain quota.
     PERFORM pg_advisory_xact_lock(hashtextextended(r.claim_id::text,33));
     SELECT * INTO v_res FROM app.b033_push_reservations x
      WHERE x.org_id=p_org AND x.notification_id=r.notification_id AND x.claim_id=r.claim_id
       AND x.status IN ('reserved','dispatching','unknown')
       AND (x.notification_deadline<=now() OR x.retry_until<=now())
      FOR UPDATE NOWAIT;
     IF FOUND THEN
      v_email:=app.b028_delivery_enqueue(p_org,'line_notification',r.notification_id,'contact:'||r.recipient_contact_id::text,'email');
      INSERT INTO public.deliveries(org_id,notification_id,recipient_contact_id,line_channel_id,channel,provider,status,error,counts_toward_quota,b033_claim_id)
      VALUES(p_org,r.notification_id,r.recipient_contact_id,v_res.line_channel_id,'line','line_captured','failed','line_unknown_possible_duplicate',false,r.claim_id)
      ON CONFLICT(b033_claim_id,channel) WHERE b033_claim_id IS NOT NULL DO UPDATE SET status='failed',error=excluded.error;
      INSERT INTO public.deliveries(org_id,notification_id,recipient_contact_id,line_channel_id,channel,provider,status,error,counts_toward_quota,b033_claim_id)
      VALUES(p_org,r.notification_id,r.recipient_contact_id,v_res.line_channel_id,'email','b028_email','queued','line_unknown_possible_duplicate',false,v_email)
      ON CONFLICT(b033_claim_id,channel) WHERE b033_claim_id IS NOT NULL DO NOTHING;
      UPDATE app.b033_push_reservations SET status='expired',has_unknown=true,owner_token=NULL,
       completed_at=now(),fallback_claim_id=v_email WHERE claim_id=r.claim_id;
     END IF;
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
 ELSIF p_outcome='requeue' THEN
  UPDATE app.b038_repair_pushes p SET state='queued',claim_token_hash=NULL,claim_expires_at=NULL,
   retry_after=CASE WHEN p_reason='repair_processing_error'
    OR (p_reason='target_resolution_error' AND (r.attempts>=8 OR clock_timestamp()>=r.created_at+interval '5 minutes'))
    THEN clock_timestamp()+interval '30 seconds' ELSE p.retry_after END
   WHERE p.notification_id=r.notification_id;
 ELSE
  UPDATE app.b038_repair_pushes p SET state='done',outcome=p_outcome,reason=p_reason,completed_at=now(),
   claim_token_hash=NULL,claim_expires_at=NULL WHERE p.notification_id=r.notification_id;
 END IF;
END $$;

REVOKE ALL ON FUNCTION app.b038_repair_claim_line(uuid,int,int,uuid[]) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b038_repair_claim_line(uuid,int,int,uuid[]) TO service_role;
REVOKE ALL ON FUNCTION app.b038_repair_complete(uuid,uuid,text,text,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b038_repair_complete(uuid,uuid,text,text,text) TO service_role;
COMMIT;
