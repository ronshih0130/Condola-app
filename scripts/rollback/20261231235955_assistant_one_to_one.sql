-- Remove the allowlist and drain calls first. Retain every booking in the shared total.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';
LOCK TABLE public.platform_settings IN SHARE ROW EXCLUSIVE MODE;
DO $$
BEGIN
 IF EXISTS (SELECT 1 FROM public.platform_settings WHERE key IN ('assistant_one_to_one','assistant_form')) THEN
  RAISE EXCEPTION 'assistant_setting_present';
 END IF;
END $$;
DROP POLICY assistant_settings_private ON public.platform_settings;
DROP FUNCTION app.assistant_one_to_one(uuid,text);
ALTER TABLE app.helper_ai_calls DROP CONSTRAINT helper_ai_calls_purpose_check,
 ADD CONSTRAINT helper_ai_calls_purpose_check CHECK (purpose IN ('group','check')) NOT VALID;
DO $$
BEGIN
 IF NOT EXISTS (SELECT 1 FROM app.helper_ai_calls WHERE purpose IN ('direct','form')) THEN
  ALTER TABLE app.helper_ai_calls VALIDATE CONSTRAINT helper_ai_calls_purpose_check;
 END IF;
END $$;

CREATE OR REPLACE FUNCTION app.helper_ai_reserve(p_purpose text,p_nano bigint) RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE v_id uuid;
BEGIN
 IF p_purpose IS NULL OR p_purpose NOT IN ('group','check') OR p_nano IS NULL OR p_nano<=0 THEN
  RAISE EXCEPTION 'helper_ai_reserve' USING ERRCODE='22023'; END IF;
 IF NOT EXISTS (SELECT 1 FROM app.helper_group_setups s WHERE s.ended_at IS NULL AND s.expires_at>clock_timestamp()
   AND (s.used_at IS NOT NULL OR p_purpose='check') AND app.helper_group_lease_ok(s.org_id,s.lease_id,s.line_channel_id)) THEN RETURN NULL; END IF;
 -- One at a time, so two calls together cannot pass the cap.
 PERFORM pg_advisory_xact_lock(hashtextextended('condola:helper-ai-spend',0));
 IF (SELECT coalesce(sum(coalesce(c.cost_nano,c.reserved_nano)),0) FROM app.helper_ai_calls c)+p_nano>1000000000 THEN RETURN NULL; END IF;
 -- The made-up list may use at most US$0.30 of it, so it cannot take the group's money.
 IF p_purpose='check' AND (SELECT coalesce(sum(coalesce(c.cost_nano,c.reserved_nano)),0) FROM app.helper_ai_calls c WHERE c.purpose='check')+p_nano>300000000 THEN RETURN NULL; END IF;
 INSERT INTO app.helper_ai_calls(purpose,reserved_nano) VALUES(p_purpose,p_nano) RETURNING id INTO v_id;
 RETURN v_id;
END $$;
COMMIT;
