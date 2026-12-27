-- Put the previous app version back first. What was answered is deleted; every booking of money stays in the shared total.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';

CREATE OR REPLACE FUNCTION app.owner_group_purge() RETURNS integer
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE r record; n integer;
BEGIN
 FOR r IN SELECT g.id FROM app.owner_groups g WHERE g.ended_at IS NULL AND g.confirmed_at IS NULL
   AND coalesce(g.tied_at+interval '24 hours',g.code_expires_at)<=clock_timestamp() ORDER BY g.id FOR UPDATE SKIP LOCKED LOOP PERFORM app.owner_group_finish(r.id,'unanswered'); END LOOP;
 DELETE FROM app.owner_groups g WHERE g.ended_at<now()-interval '90 days'; GET DIAGNOSTICS n=ROW_COUNT;
 RETURN n;
END $$;
CREATE OR REPLACE FUNCTION app.helper_ai_reserve(p_purpose text,p_nano bigint) RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE v_id uuid;
BEGIN
 IF p_purpose IS NULL OR p_purpose NOT IN ('group','check','direct','form') OR p_nano IS NULL OR p_nano<=0 THEN
  RAISE EXCEPTION 'helper_ai_reserve' USING ERRCODE='22023'; END IF;
 IF p_purpose IN ('group','check') AND NOT EXISTS (SELECT 1 FROM app.helper_group_setups s WHERE s.ended_at IS NULL AND s.expires_at>clock_timestamp()
   AND (s.used_at IS NOT NULL OR p_purpose='check') AND app.helper_group_lease_ok(s.org_id,s.lease_id,s.line_channel_id)) THEN RETURN NULL; END IF;
 -- One at a time, so two calls together cannot pass the cap.
 PERFORM pg_advisory_xact_lock(hashtextextended('condola:helper-ai-spend',0));
 IF (SELECT coalesce(sum(coalesce(c.cost_nano,c.reserved_nano)),0) FROM app.helper_ai_calls c)+p_nano>1000000000 THEN RETURN NULL; END IF;
 -- The made-up list may use at most US$0.30 of it, so it cannot take the group's money.
 IF p_purpose='check' AND (SELECT coalesce(sum(coalesce(c.cost_nano,c.reserved_nano)),0) FROM app.helper_ai_calls c WHERE c.purpose='check')+p_nano>300000000 THEN RETURN NULL; END IF;
 -- One-to-one answers and the report form: only while their switch is on, and at most US$0.20 of it each.
 IF p_purpose IN ('direct','form') THEN
  IF NOT EXISTS (SELECT 1 FROM public.platform_settings WHERE key=CASE p_purpose WHEN 'direct' THEN 'assistant_one_to_one' ELSE 'assistant_form' END
    AND value->'enabled'='true'::jsonb) THEN RETURN NULL; END IF;
  IF (SELECT coalesce(sum(coalesce(c.cost_nano,c.reserved_nano)),0) FROM app.helper_ai_calls c WHERE c.purpose=p_purpose)+p_nano>200000000 THEN RETURN NULL; END IF;
 END IF;
 INSERT INTO app.helper_ai_calls(purpose,reserved_nano) VALUES(p_purpose,p_nano) RETURNING id INTO v_id;
 RETURN v_id;
END $$;
ALTER TABLE app.helper_ai_calls DROP CONSTRAINT helper_ai_calls_purpose_check,
 ADD CONSTRAINT helper_ai_calls_purpose_check CHECK (purpose IN ('group','check','direct','form')) NOT VALID;
DO $$
BEGIN
 IF NOT EXISTS (SELECT 1 FROM app.helper_ai_calls WHERE purpose='owner_group') THEN ALTER TABLE app.helper_ai_calls VALIDATE CONSTRAINT helper_ai_calls_purpose_check; END IF;
END $$;
DROP FUNCTION app.owner_group_answered(uuid), app.owner_group_answer_holds(uuid,uuid,text,text,timestamptz,text,text[]),
 app.owner_group_answer(uuid,text,text,timestamptz,text,text[],text,date), app.owner_group_read(uuid), app.owner_group_say(uuid,uuid,text,date),
 app.owner_group_report_state(uuid,uuid,date), app.owner_report_homes(uuid), app.owner_group_alone(uuid,uuid), app.owner_group_homes(uuid,uuid);
DROP TABLE app.owner_group_days, app.owner_group_answers;
COMMIT;
