-- B120-F1 / PLT-55-AC5, OWN-29 and J7.5: Design ruling 2026-12-09.
-- Bell admission depends on the effective center and existing brand check, not outbound.
-- Payment confirmation already has its B010/neutral center row; keep its duplicate guard.
-- b120_emit, b120_enabled, b120_pending, and b120_recipient_current are unchanged.
-- Supersedes the header note in 20261209090000_j7_report_notice.sql that bells are gated by
-- handoff_notifications_v3: after this migration only LINE/Email handoff depends on v3.
-- No backfill: events admitted before this migration with center ON and v3 OFF keep no bell.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';
-- Pin the latest body (B119 vendor notice; J7 does not replace this helper).
DO $b120_f1_preflight$
BEGIN
 IF (SELECT md5(p.prosrc) FROM pg_proc p WHERE p.oid='app.b120_bell_emit(uuid,uuid,boolean)'::regprocedure)
  IS DISTINCT FROM '05ecaeeb66da4dc450e25ac38b13b0e9' THEN RAISE EXCEPTION 'B120-F1 preflight: app.b120_bell_emit changed' USING ERRCODE='23514'; END IF;
END $b120_f1_preflight$;

CREATE OR REPLACE FUNCTION app.b120_bell_emit(p_org uuid,p_event uuid,p_env_v2 boolean) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE e app.b120_handoff_events; v_recipient app.b120_handoff_recipients; ce uuid;j uuid;
BEGIN
 IF app.b120_brand(p_org,p_env_v2) IS NOT TRUE
 OR NOT app.b120_flag(p_org,'notification_center_v2') THEN RETURN; END IF;
 SELECT * INTO e FROM app.b120_handoff_events WHERE org_id=p_org AND id=p_event AND created_tx_id=txid_current();
 IF NOT FOUND OR e.kind='payment_confirmed' THEN RETURN; END IF;
 IF e.kind='dispatch_assigned' THEN
  j:=e.source_id;
 ELSIF e.kind='vendor_time_confirmed' THEN
  SELECT a.repair_vendor_job_id INTO j FROM app.b088_time_responses tr JOIN app.b013_repair_appointments a
   ON a.org_id=tr.org_id AND a.id=tr.appointment_id WHERE tr.org_id=p_org AND tr.id=e.source_id;
  IF j IS NULL THEN RETURN; END IF;
 ELSIF e.kind='vendor_acceptance_recorded' THEN
  SELECT vendor_job_id INTO j FROM app.b119_vendor_acceptance_events WHERE org_id=p_org AND id=e.source_id AND kind='staff_proxy_accepted';
  IF j IS NULL THEN RETURN; END IF;
 END IF;
 INSERT INTO app.b028_center_events(org_id,kind,occurred_at,b120_event_id,ticket_id,job_id,b120_dispatch_owned)
 VALUES(p_org,CASE WHEN e.kind='dispatch_assigned' THEN 'vendor_job_assigned' ELSE e.kind END,
  e.admitted_at,e.id,CASE WHEN j IS NOT NULL THEN e.ticket_id END,j,e.kind='dispatch_assigned')
 ON CONFLICT (org_id,b120_event_id) DO NOTHING RETURNING id INTO ce;
 IF ce IS NULL THEN RETURN; END IF;
 FOR v_recipient IN SELECT * FROM app.b120_handoff_recipients WHERE org_id=p_org AND event_id=e.id LOOP
  IF v_recipient.persona='vendor' THEN
   INSERT INTO app.b028_center_recipients(org_id,event_id,persona,ticket_id,job_id,b120_recipient_id)
    VALUES(p_org,ce,'vendor_job',e.ticket_id,j,v_recipient.id) ON CONFLICT DO NOTHING;
  ELSIF v_recipient.principal_id IS NOT NULL THEN
   INSERT INTO app.b028_center_recipients(org_id,event_id,persona,principal_user_id,member_id,contact_id,b120_recipient_id)
    VALUES(p_org,ce,v_recipient.persona,v_recipient.principal_id,v_recipient.member_id,v_recipient.contact_id,v_recipient.id) ON CONFLICT DO NOTHING;
  END IF;
 END LOOP;
END $$;
-- This is an internal source-transaction helper, not a callable gateway.
REVOKE ALL ON FUNCTION app.b120_bell_emit(uuid,uuid,boolean) FROM PUBLIC,anon,authenticated,service_role;
COMMIT;
