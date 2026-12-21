-- OPR-AC1_REPORT_TIME / RD-08: discover only the original report's first
-- untouched stage. Claim and delivery still own all writes and rechecks.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';

CREATE FUNCTION app.owner_payment_reminder_reported_due(p_org uuid,p_report uuid) RETURNS SETOF uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE allowed jsonb; now_at timestamptz;
BEGIN
 IF app.owner_payment_reminder_line_enabled(p_org) IS NOT TRUE THEN RETURN; END IF;

 -- Match line_context's entire-list validation before taking a stage lock.
 SELECT value->'allowed_contact_ids' INTO allowed FROM public.platform_settings WHERE key='line_push';
 IF jsonb_typeof(allowed) IS DISTINCT FROM 'array' THEN RETURN; END IF;
 IF EXISTS(SELECT 1 FROM jsonb_array_elements(allowed) x
   WHERE jsonb_typeof(x)<>'string' OR x#>>'{}' !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')
 THEN RETURN; END IF;

 now_at:=clock_timestamp();
 RETURN QUERY SELECT q.id FROM app.owner_payment_reminders q
 WHERE q.org_id=p_org AND q.report_id=p_report AND q.payment_id=p_report
   AND q.stage='reported' AND q.state='pending' AND q.line_quota_claim_id IS NULL
   AND q.attempted_at IS NULL AND q.due_at<=now_at AND now_at<q.reported_at+interval '72 hours'
   AND (q.retry_after IS NULL OR q.retry_after<=now_at)
   AND EXISTS(SELECT 1 FROM jsonb_array_elements_text(allowed) x WHERE lower(x)=q.owner_contact_id::text)
   AND NOT EXISTS(SELECT 1 FROM app.b120_handoff_preferences pref
     WHERE pref.org_id=p_org AND pref.persona='owner' AND pref.contact_id=q.owner_contact_id
       AND NOT pref.handoff_action);
END $$;
REVOKE ALL ON FUNCTION app.owner_payment_reminder_reported_due(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.owner_payment_reminder_reported_due(uuid,uuid) TO service_role;
COMMIT;
