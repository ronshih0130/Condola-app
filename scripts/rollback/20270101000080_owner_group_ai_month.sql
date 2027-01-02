-- Back to US$0.10 in all for groups of owners: once that much was ever booked, they get only buttons again. Every booking stays, and the total of US$1 for everything counts them all again: whatever owners' groups have used in all months together is then missing for the tenants' group, the check list, one-to-one answers and the report form. At US$1 or more none of those gets a call either, and nothing is spent by mistake. Look at the sum before this is run. Put the previous app version back first: the new one asks app.helper_ai_owners_month.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';

CREATE OR REPLACE FUNCTION app.helper_ai_reserve(p_purpose text,p_nano bigint) RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE v_id uuid;
BEGIN
 IF p_purpose IS NULL OR p_purpose NOT IN ('group','check','direct','form','owner_group') OR p_nano IS NULL OR p_nano<=0 THEN
  RAISE EXCEPTION 'helper_ai_reserve' USING ERRCODE='22023'; END IF;
 IF p_purpose IN ('group','check') AND NOT EXISTS (SELECT 1 FROM app.helper_group_setups s WHERE s.ended_at IS NULL AND s.expires_at>clock_timestamp()
   AND (s.used_at IS NOT NULL OR p_purpose='check') AND app.helper_group_lease_ok(s.org_id,s.lease_id,s.line_channel_id)) THEN RETURN NULL; END IF;
 -- One at a time, so two calls together cannot pass the cap.
 PERFORM pg_advisory_xact_lock(hashtextextended('condola:helper-ai-spend',0));
 IF (SELECT coalesce(sum(coalesce(c.cost_nano,c.reserved_nano)),0) FROM app.helper_ai_calls c)+p_nano>1000000000 THEN RETURN NULL; END IF;
 -- Groups of owners have US$0.10 of it to themselves: they never get more, and nobody else gets theirs while they are switched on.
 IF (SELECT coalesce(sum(coalesce(c.cost_nano,c.reserved_nano)),0) FROM app.helper_ai_calls c WHERE (c.purpose='owner_group')=(p_purpose='owner_group'))+p_nano
  >(CASE WHEN p_purpose='owner_group' THEN 100000000
   WHEN EXISTS (SELECT 1 FROM public.platform_settings WHERE key='owner_group' AND value->'enabled'='true'::jsonb) THEN 900000000 ELSE 1000000000 END) THEN RETURN NULL; END IF;
 IF p_purpose='owner_group' AND NOT EXISTS (SELECT 1 FROM app.owner_groups g WHERE g.ended_at IS NULL AND app.owner_group_on(g.org_id)) THEN RETURN NULL; END IF;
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
DROP FUNCTION app.helper_ai_owners_month(), app.helper_ai_owners_spent(), app.helper_ai_owners_most();
DROP INDEX app.helper_ai_calls_owner_group;
COMMIT;
