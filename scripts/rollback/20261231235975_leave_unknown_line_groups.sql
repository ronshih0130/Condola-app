-- Put the previous app version back first: the new one calls the two functions dropped here. Then remove platform_settings.line_group_leave.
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
DROP FUNCTION app.line_group_to_leave(uuid,text);
DROP FUNCTION app.line_group_set_up(uuid,text);
DROP FUNCTION app.helper_group_left(uuid,text,timestamptz);
COMMIT;
