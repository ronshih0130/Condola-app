-- PLT-60: the shared LINE account leaves a group it was just added to when nobody of a company set that group up.
-- Off until platform_settings.line_group_leave is {"enabled": true}; no row is seeded. No table and no data changes.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';

-- Private. Is this group tied, or is a code waiting on this account? Whether the helper is on, its lease and its end date don't matter
-- here: switching the helper off must never look like a group nobody knows. A new way to tie a group belongs into this function.
CREATE FUNCTION app.line_group_set_up(p_channel uuid,p_group_hash text) RETURNS boolean
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT EXISTS (SELECT 1 FROM app.helper_group_setups s WHERE s.line_channel_id=p_channel AND s.ended_at IS NULL
  AND (s.group_hash=p_group_hash OR (s.used_at IS NULL AND s.expires_at>clock_timestamp())))
$$;

-- True only when everything is certain: the switch, our own shared account (never a company's own), and nobody set the group up.
CREATE FUNCTION app.line_group_to_leave(p_channel uuid,p_group_hash text) RETURNS boolean
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
 SELECT coalesce(p_group_hash ~ '^[0-9a-f]{64}$'
  AND EXISTS (SELECT 1 FROM public.platform_settings f WHERE f.key='line_group_leave' AND f.value->'enabled'='true'::jsonb)
  AND EXISTS (SELECT 1 FROM public.line_channels c WHERE c.id=p_channel AND c.mode='platform_default' AND c.is_active)
  AND NOT app.line_group_set_up(p_channel,p_group_hash),false)
$$;

-- With the switch on, nothing is said before the code was posted: LINE doesn't tell which group the code is meant for.
CREATE OR REPLACE FUNCTION app.helper_group_greet(p_channel uuid,p_group_hash text) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
BEGIN
 IF EXISTS (SELECT 1 FROM public.platform_settings f WHERE f.key='line_group_leave' AND f.value->'enabled'='true'::jsonb) THEN RETURN false; END IF;
 IF NOT app.helper_group_join_ready(p_channel) THEN RETURN false; END IF;
 UPDATE app.helper_group_setups s SET greeted_hash=p_group_hash WHERE s.line_channel_id=p_channel AND s.used_at IS NULL AND s.ended_at IS NULL;
 RETURN true;
END $$;

-- LINE may repeat that the account was removed, also after it came back and the group was tied again. Only a tie from before that moment
-- ends; two seconds for the difference between LINE's clock and ours. The function without the time stays for the version before this one.
CREATE FUNCTION app.helper_group_left(p_channel uuid,p_group_hash text,p_at timestamptz) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
BEGIN
 IF EXISTS (SELECT 1 FROM app.helper_group_setups s WHERE s.line_channel_id=p_channel AND s.group_hash=p_group_hash AND s.ended_at IS NULL
   AND s.used_at<=p_at+interval '2 seconds') THEN PERFORM app.helper_group_left(p_channel,p_group_hash); END IF;
END $$;

REVOKE ALL ON FUNCTION app.line_group_set_up(uuid,text), app.line_group_to_leave(uuid,text), app.helper_group_left(uuid,text,timestamptz)
 FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.line_group_to_leave(uuid,text), app.helper_group_left(uuid,text,timestamptz) TO service_role;
COMMIT;
