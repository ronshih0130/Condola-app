-- Put the previous app version back first: the new one calls three of the functions dropped here. Then remove platform_settings.line_group_leave.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';

CREATE OR REPLACE FUNCTION app.helper_group_greet(p_channel uuid,p_group_hash text) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
BEGIN
 IF NOT app.helper_group_join_ready(p_channel) THEN RETURN false; END IF;
 UPDATE app.helper_group_setups s SET greeted_hash=p_group_hash WHERE s.line_channel_id=p_channel AND s.used_at IS NULL AND s.ended_at IS NULL;
 RETURN true;
END $$;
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
 RETURN CASE WHEN EXISTS (SELECT 1 FROM app.helper_group_setups x WHERE x.line_channel_id=p_channel AND x.greeted_hash=p_group_hash AND x.used_at IS NULL
   AND x.ended_at IS NULL AND x.expires_at>clock_timestamp() AND x.failed_attempts<5 AND app.helper_group_lease_ok(x.org_id,x.lease_id,p_channel)) THEN 'waiting' END;
END $$;
DROP FUNCTION app.line_group_to_leave(uuid,text);
DROP FUNCTION app.line_group_set_up(uuid,text);
DROP FUNCTION app.helper_group_left(uuid,text,timestamptz);
DROP FUNCTION app.helper_group_redeem(uuid,text,text,text,timestamptz);
DROP FUNCTION app.line_group_leave_on();
COMMIT;
