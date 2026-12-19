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
 source_kind text, channel_id uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='2s' AS $$
DECLARE r app.b038_repair_pushes%ROWTYPE; v_token text; v_n int:=0;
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
  v_token:=encode(public.gen_random_bytes(32),'hex');
  UPDATE app.b038_repair_pushes p SET state='claimed',attempts=p.attempts+1,retry_after=NULL,reason=NULL,
   claim_token_hash=encode(public.digest(v_token,'sha256'),'hex'),
   claim_expires_at=clock_timestamp()+make_interval(secs=>p_ttl_seconds)
   WHERE p.notification_id=r.notification_id;
  RETURN QUERY SELECT r.notification_id, r.claim_id, v_token, r.persona, r.recipient_contact_id, r.source_kind,
   app.b033_selected_channel(p_org);
  v_n:=v_n+1;
  EXIT WHEN v_n>=p_limit;
 END LOOP;
END $$;

CREATE OR REPLACE FUNCTION app.b038_repair_complete(p_org uuid, p_notification uuid, p_token text, p_outcome text, p_reason text)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='2s' AS $$
DECLARE r app.b038_repair_pushes%ROWTYPE;
BEGIN
 IF p_outcome IS NULL OR p_outcome NOT IN ('accepted','fallback','requeue','skipped_no_recipient')
  OR (p_outcome='skipped_no_recipient' AND p_reason IS DISTINCT FROM 'skipped_no_recipient')
  OR (p_reason IS NOT NULL AND p_reason !~ '^[a-z_]{1,64}$') THEN
  RAISE EXCEPTION 'Invalid repair push result' USING ERRCODE='22023';
 END IF;
 r:=app.b038_claimed(p_org,p_notification,p_token);
 IF p_outcome='requeue' THEN
  UPDATE app.b038_repair_pushes p SET state='queued',claim_token_hash=NULL,claim_expires_at=NULL
   WHERE p.notification_id=r.notification_id;
 ELSE
  UPDATE app.b038_repair_pushes p SET state='done',outcome=p_outcome,reason=p_reason,completed_at=now(),
   claim_token_hash=NULL,claim_expires_at=NULL WHERE p.notification_id=r.notification_id;
 END IF;
END $$;

REVOKE ALL ON FUNCTION app.b038_repair_claim_line(uuid,int,int,uuid[]) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b038_repair_claim_line(uuid,int,int,uuid[]) TO service_role;
REVOKE EXECUTE ON FUNCTION app.b038_repair_complete(uuid,uuid,text,text,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION app.b038_repair_complete(uuid,uuid,text,text,text) TO service_role;
COMMIT;
