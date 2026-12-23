-- PLT-78 (Ron 2026-12-22): LINE's event log and the helper's danger records are kept 90 days, everywhere, with no extra time.
-- A danger counts from the last time it was reported, so one that is still being reported stays; one nobody took over goes too.
-- Everything else counts from the day it came in. On staging app.helper_purge already drops the replay keys of danger reports
-- (hashes only) after 31 days; that stays as it is. The repairs, their messages and the audit log are not touched.
-- Additive: one service-only function and one index. No row changes with this migration; the 03:00 (Taiwan) job deletes.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';

CREATE INDEX b033_webhook_events_age ON app.b033_webhook_events(received_at);

-- Counts what is 90 days old, then deletes up to p_limit rows of each kind. 0 = count only.
CREATE FUNCTION app.line_records_expire(p_limit integer) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE v_until timestamptz:=now()-interval '90 days'; due jsonb; events integer:=0; dangers integer:=0; reports integer:=0;
BEGIN
 IF p_limit IS NULL OR p_limit NOT BETWEEN 0 AND 1000 THEN RAISE EXCEPTION 'invalid limit' USING ERRCODE='22023'; END IF;
 SELECT jsonb_build_object(
  'events',(SELECT count(*) FROM app.b033_webhook_events e WHERE e.received_at<=v_until),
  'dangers',(SELECT count(*) FROM app.helper_urgent_items u WHERE u.last_reported_at<=v_until),
  'reports',(SELECT count(*) FROM app.helper_urgent_events r WHERE r.created_at<=v_until)) INTO due;
 IF p_limit>0 THEN
  DELETE FROM app.b033_webhook_events d WHERE (d.line_channel_id,d.webhook_event_id) IN (
   SELECT e.line_channel_id,e.webhook_event_id FROM app.b033_webhook_events e WHERE e.received_at<=v_until
   ORDER BY e.received_at LIMIT p_limit FOR UPDATE SKIP LOCKED);
  GET DIAGNOSTICS events=ROW_COUNT;
  DELETE FROM app.helper_urgent_events d WHERE (d.line_channel_id,d.event_hash) IN (
   SELECT r.line_channel_id,r.event_hash FROM app.helper_urgent_events r WHERE r.created_at<=v_until
   ORDER BY r.created_at LIMIT p_limit FOR UPDATE SKIP LOCKED);
  GET DIAGNOSTICS reports=ROW_COUNT;
  -- Reported again while this runs: the row is locked or no longer matches, and stays. Reports of a deleted danger that are
  -- still there go with it and are not in the count.
  DELETE FROM app.helper_urgent_items d WHERE d.id IN (
   SELECT u.id FROM app.helper_urgent_items u WHERE u.last_reported_at<=v_until
   ORDER BY u.last_reported_at LIMIT p_limit FOR UPDATE SKIP LOCKED);
  GET DIAGNOSTICS dangers=ROW_COUNT;
 END IF;
 RETURN jsonb_build_object('due',due,'gone',jsonb_build_object('events',events,'dangers',dangers,'reports',reports));
END $$;
REVOKE ALL ON FUNCTION app.line_records_expire(integer) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.line_records_expire(integer) TO service_role;
COMMIT;
