-- OPR-AC4/AC5. Avoid a stage -> payment FK lock after taking the stage lock.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';

DO $preflight$
BEGIN
 IF (SELECT md5(p.prosrc) FROM pg_catalog.pg_proc p WHERE p.oid='app.owner_payment_reminder_finish(uuid,uuid,uuid,text)'::regprocedure)
   IS DISTINCT FROM 'ee6038162e926e3739c31e98eda9c382' THEN
  RAISE EXCEPTION 'owner reminder settlement preflight: finish changed' USING ERRCODE='23514';
 END IF;
END $preflight$;

CREATE OR REPLACE FUNCTION app.owner_payment_reminder_finish(p_org uuid,p_id uuid,p_claim uuid,p_outcome text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='2s' AS $$
DECLARE r app.owner_payment_reminders; quota_settled boolean:=false;
BEGIN
 IF p_claim IS NULL OR p_outcome IS NULL OR p_outcome NOT IN ('delivered','pre_send_failure','suppressed','unknown','unknown_expired','first_release_event_denied') THEN RETURN false; END IF;
 SELECT * INTO r FROM app.owner_payment_reminders q WHERE q.org_id=p_org AND q.id=p_id FOR UPDATE;
 IF NOT FOUND THEN RETURN false; END IF;
 -- F14 denies new claims before recipient work. Never clear an outstanding
 -- hold with a policy denial in place of settlement or reconciliation.
 IF p_outcome='first_release_event_denied' AND r.line_quota_claim_id IS NOT NULL THEN RETURN false; END IF;
 IF p_outcome='unknown' THEN
  IF r.line_quota_claim_id IS DISTINCT FROM p_claim THEN RETURN false; END IF;
  IF r.state='claimed' AND r.claim_id=p_claim THEN
   UPDATE app.owner_payment_reminders SET line_quota_unknown=true WHERE org_id=p_org AND id=p_id;
   RETURN true;
  END IF;
  IF r.state<>'suppressed' THEN RETURN false; END IF;
  -- The request already ended and the payment closed during transport.
  p_outcome:='suppressed';
 END IF;
 IF r.line_quota_claim_id IS NOT NULL THEN
  IF r.line_quota_claim_id IS DISTINCT FROM p_claim THEN RETURN false; END IF;
  IF r.line_quota_unknown AND p_outcome='pre_send_failure' THEN RETURN false; END IF;
  UPDATE app.b033_org_push_budgets b SET reserved=b.reserved-1,
   used=b.used+CASE WHEN p_outcome='delivered' THEN 1 ELSE 0 END
  WHERE b.line_channel_id=r.line_quota_channel_id AND b.org_id=p_org AND b.period_month=r.line_quota_month;
  IF NOT FOUND THEN RAISE EXCEPTION 'owner reminder quota budget missing'; END IF;
  UPDATE public.line_push_usage u SET reserved_count=u.reserved_count-1,
   pushed_count=u.pushed_count+CASE WHEN p_outcome='delivered' THEN 1 ELSE 0 END,updated_at=now()
  WHERE u.line_channel_id=r.line_quota_channel_id AND u.period_month=r.line_quota_month;
  IF NOT FOUND THEN RAISE EXCEPTION 'owner reminder quota usage missing'; END IF;
  quota_settled:=true;
 END IF;
 -- The first UPDATE creates a tuple owned by this transaction. A second
 -- UPDATE of that tuple can recheck both payment FKs and request KEY SHARE
 -- behind a claimant holding the payment FOR UPDATE and waiting on this stage.
 -- Clear the hold and transition the stage in the same row version.
 UPDATE app.owner_payment_reminders q SET
   line_quota_claim_id=NULL,line_quota_channel_id=NULL,line_quota_month=NULL,line_quota_unknown=false,
   state=CASE p_outcome WHEN 'delivered' THEN 'completed' WHEN 'pre_send_failure' THEN 'pending' ELSE 'suppressed' END,
   claim_id=NULL,reason=p_outcome,
   retry_after=CASE WHEN p_outcome='pre_send_failure' THEN clock_timestamp()+interval '5 minutes' END,
   completed_at=CASE WHEN p_outcome<>'pre_send_failure' THEN clock_timestamp() END
 WHERE q.org_id=p_org AND q.id=p_id AND
  ((q.claim_id=p_claim AND q.state='claimed')
   -- The provider accepted an already in-flight push while the report was
   -- closed. Record the accepted stage without reopening any suppressed stage.
   OR (quota_settled AND p_outcome='delivered' AND q.state='suppressed'));
 IF NOT FOUND AND quota_settled THEN
  -- Only the hold matched (e.g. the payment already closed). Preserve
  -- the original state, reason and completion time. No prior row was updated.
  UPDATE app.owner_payment_reminders q SET
    line_quota_claim_id=NULL,line_quota_channel_id=NULL,line_quota_month=NULL,line_quota_unknown=false
  WHERE q.org_id=p_org AND q.id=p_id AND q.line_quota_claim_id=p_claim;
  -- Fail closed: never return success with both counters released and the hold still set.
  IF NOT FOUND THEN RAISE EXCEPTION 'owner reminder hold missing after settlement'; END IF;
 END IF;
 RETURN FOUND OR quota_settled;
END $$;
REVOKE ALL ON FUNCTION app.owner_payment_reminder_finish(uuid,uuid,uuid,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.owner_payment_reminder_finish(uuid,uuid,uuid,text) TO service_role;
COMMIT;
