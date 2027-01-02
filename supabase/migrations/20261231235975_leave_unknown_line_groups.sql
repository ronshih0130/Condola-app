-- PLT-60: the shared LINE account leaves a group it was just added to when nobody of a company set that group up.
-- Off until platform_settings.line_group_leave is {"enabled": true}; no row is seeded. No table and no data changes.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';

-- Private. The switch.
CREATE FUNCTION app.line_group_leave_on() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT EXISTS (SELECT 1 FROM public.platform_settings f WHERE f.key='line_group_leave' AND f.value->'enabled'='true'::jsonb)
$$;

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
  AND app.line_group_leave_on()
  AND EXISTS (SELECT 1 FROM public.line_channels c WHERE c.id=p_channel AND c.mode='platform_default' AND c.is_active)
  AND NOT app.line_group_set_up(p_channel,p_group_hash),false)
$$;

-- With the switch on, nothing is said before the code was posted: LINE doesn't tell which group the code is meant for.
CREATE OR REPLACE FUNCTION app.helper_group_greet(p_channel uuid,p_group_hash text) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
BEGIN
 IF app.line_group_leave_on() THEN RETURN false; END IF;
 IF NOT app.helper_group_join_ready(p_channel) THEN RETURN false; END IF;
 UPDATE app.helper_group_setups s SET greeted_hash=p_group_hash WHERE s.line_channel_id=p_channel AND s.used_at IS NULL AND s.ended_at IS NULL;
 RETURN true;
END $$;

-- The same for somebody who joins such a group while a code waits: a group greeted before the switch went on gets no second message.
CREATE OR REPLACE FUNCTION app.helper_group_joined(p_channel uuid,p_group_hash text,p_identities text[],p_at timestamptz) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE s record; v_hash text;
BEGIN
 -- Also while the helper is switched off or the lease is not ready: when it goes on, they have to be told first.
 UPDATE app.helper_group_setups x SET ai_told_version=NULL,ai_told_at=NULL,told_round=x.told_round+1
  WHERE x.line_channel_id=p_channel AND x.group_hash=p_group_hash AND x.used_at IS NOT NULL AND x.ended_at IS NULL;
 SELECT * INTO s FROM app.helper_live_setup(p_channel,p_group_hash);
 IF s.setup_id IS NOT NULL THEN
  FOREACH v_hash IN ARRAY coalesce(p_identities,'{}') LOOP PERFORM app.helper_speaker(p_channel,p_group_hash,v_hash,p_at); END LOOP;
  RETURN CASE WHEN NOT app.helper_group_paused(s.setup_id) THEN 'linked' END;
 END IF;
 RETURN CASE WHEN NOT app.line_group_leave_on() AND EXISTS (SELECT 1 FROM app.helper_group_setups x WHERE x.line_channel_id=p_channel AND x.greeted_hash=p_group_hash AND x.used_at IS NULL
   AND x.ended_at IS NULL AND x.expires_at>clock_timestamp() AND x.failed_attempts<5 AND app.helper_group_lease_ok(x.org_id,x.lease_id,p_channel)) THEN 'waiting' END;
END $$;

-- The code was posted at p_at by LINE's clock. When LINE delivers late, a removal from just after it is still newer than the tie.
CREATE FUNCTION app.helper_group_redeem(p_channel uuid,p_group_hash text,p_identity_hash text,p_phrase_hash text,p_at timestamptz) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE v text:=app.helper_group_redeem(p_channel,p_group_hash,p_identity_hash,p_phrase_hash);
BEGIN
 IF v='linked' THEN UPDATE app.helper_group_setups s SET used_at=least(s.used_at,p_at) WHERE s.phrase_hash=p_phrase_hash; END IF;
 RETURN v;
END $$;

-- LINE may repeat that the account was removed, also after it came back and the group was tied again. Only a tie from before that moment
-- ends; two seconds for a tie that has our clock's time. The two functions without the time stay for the version before this one.
CREATE FUNCTION app.helper_group_left(p_channel uuid,p_group_hash text,p_at timestamptz) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
BEGIN
 IF EXISTS (SELECT 1 FROM app.helper_group_setups s WHERE s.line_channel_id=p_channel AND s.group_hash=p_group_hash AND s.ended_at IS NULL
   AND s.used_at<=p_at+interval '2 seconds') THEN PERFORM app.helper_group_left(p_channel,p_group_hash); END IF;
END $$;

REVOKE ALL ON FUNCTION app.line_group_leave_on(), app.line_group_set_up(uuid,text), app.line_group_to_leave(uuid,text), app.helper_group_left(uuid,text,timestamptz),
 app.helper_group_redeem(uuid,text,text,text,timestamptz)
 FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.line_group_to_leave(uuid,text), app.helper_group_left(uuid,text,timestamptz), app.helper_group_redeem(uuid,text,text,text,timestamptz) TO service_role;
COMMIT;
