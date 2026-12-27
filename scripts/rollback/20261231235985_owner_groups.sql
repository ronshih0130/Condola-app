-- Put the previous app version back first: the new one calls these functions. The owners' groups, their lists and their notes are deleted; the log stays.
-- Leaving is switched off first: without these tables every such group looks unknown, and the account would leave it at its next message. Then remove platform_settings.owner_group.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';
DELETE FROM public.platform_settings WHERE key='line_group_leave';

CREATE OR REPLACE FUNCTION app.line_group_set_up(p_channel uuid,p_group_hash text) RETURNS boolean
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT EXISTS (SELECT 1 FROM app.helper_group_setups s WHERE s.line_channel_id=p_channel AND s.ended_at IS NULL
  AND (s.group_hash=p_group_hash OR (s.used_at IS NULL AND s.expires_at>clock_timestamp())))
$$;
DROP TRIGGER helper_group_setups_not_twice ON app.helper_group_setups;
DROP FUNCTION app.owner_group_on(uuid),
 app.owner_group_owner_now(uuid,uuid),
 app.owner_group_present(uuid,uuid),
 app.owner_group_is_staff(uuid,uuid),
 app.owner_group_silent(uuid),
 app.owner_group_finish(uuid,text),
 app.owner_group_note(uuid,text,boolean,timestamptz),
 app.owner_group_tie(uuid,text,text,text,timestamptz),
 app.owner_group_others(uuid),
 app.owner_group_lapse(uuid,text),
 app.owner_group_not_twice(),
 app.owner_group_shown(uuid,text,text,integer),
 app.owner_group_heard(uuid,text,text,timestamptz,text,text[]),
 app.owner_group_moved(uuid,text,text[],boolean,timestamptz),
 app.owner_group_told(uuid,text,text,integer),
 app.owner_group_removed(uuid,text,timestamptz),
 app.owner_group_purge(),
 app.owner_group_may(uuid),
 app.owner_group_code(uuid,uuid[],text),
 app.owner_group_decide(uuid,uuid,boolean),
 app.owner_group_change(uuid,uuid,uuid,text),
 app.owner_group_end(uuid,uuid),
 app.owner_group_list(uuid),
 app.owner_group_of(uuid,text),
 app.owner_group_mine(uuid,uuid);
DROP TABLE app.owner_group_departures, app.owner_group_people, app.owner_group_owners, app.owner_groups;
COMMIT;
