-- PLT-60: the AI money for groups of owners starts again each month instead of ending for good after US$0.10, and the daily clean-up can ask how much of it is gone.
-- One index, three new functions and a new body for app.helper_ai_reserve. No table changes, no row is seeded and no data changes. What was booked before counts in the month it was booked in.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';

-- Private. THE ONE PLACE for the amount: US$1 a month for all groups of owners together, in billionths of a US dollar.
CREATE FUNCTION app.helper_ai_owners_most() RETURNS bigint
LANGUAGE sql IMMUTABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$ SELECT 1000000000::bigint $$;

CREATE INDEX helper_ai_calls_owner_group ON app.helper_ai_calls(created_at) WHERE purpose='owner_group';

-- Private. This month's, by the calendar in Taiwan. A call whose cost never came counts with its full booking.
CREATE FUNCTION app.helper_ai_owners_spent() RETURNS bigint
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT coalesce(sum(coalesce(c.cost_nano,c.reserved_nano)),0)::bigint FROM app.helper_ai_calls c
 WHERE c.purpose='owner_group' AND c.created_at>=date_trunc('month',clock_timestamp() AT TIME ZONE 'Asia/Taipei') AT TIME ZONE 'Asia/Taipei'
$$;

-- For the daily clean-up: which month it is in Taiwan, how much of its amount is gone in whole per cent, rounded down, and whether it is used up. Nothing else.
-- full = less is left than one call may have to book (US$0.002, more than any of ours), so from now on calls are refused.
CREATE FUNCTION app.helper_ai_owners_month() RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT jsonb_build_object('month',to_char(clock_timestamp() AT TIME ZONE 'Asia/Taipei','YYYY-MM'),'share',s.spent*100/app.helper_ai_owners_most(),'full',s.spent+2000000>app.helper_ai_owners_most())
 FROM (SELECT app.helper_ai_owners_spent() AS spent) s
$$;

-- As before but for the amounts.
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
 -- Groups of owners have an amount of their own for each month. Everything else has US$1 in all, as before, and US$0.90 while owners' groups are switched on.
 IF p_purpose='owner_group' THEN
  IF app.helper_ai_owners_spent()+p_nano>app.helper_ai_owners_most() THEN RETURN NULL; END IF;
 ELSIF (SELECT coalesce(sum(coalesce(c.cost_nano,c.reserved_nano)),0) FROM app.helper_ai_calls c WHERE c.purpose<>'owner_group')+p_nano
  >(CASE WHEN EXISTS (SELECT 1 FROM public.platform_settings WHERE key='owner_group' AND value->'enabled'='true'::jsonb) THEN 900000000 ELSE 1000000000 END) THEN RETURN NULL; END IF;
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

REVOKE ALL ON FUNCTION app.helper_ai_owners_most(), app.helper_ai_owners_spent(), app.helper_ai_owners_month() FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.helper_ai_owners_month() TO service_role;
COMMIT;
