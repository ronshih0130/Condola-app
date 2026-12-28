-- First of the owners' group files to go back. Put the previous app version back first: the new one calls these functions. The connections of admins and managers
-- are deleted, and they connect again if the feature comes back; groups that are in use go on, and buttons that wait lead to our page again only when the
-- account is added anew. The log stays. Then remove platform_settings.staff_line.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';
CREATE OR REPLACE FUNCTION app.owner_group_heard(p_channel uuid,p_group_hash text,p_identity_hash text,p_at timestamptz,p_version text,p_policies text[]) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE g app.owner_groups;
BEGIN
 g:=app.owner_group_of(p_channel,p_group_hash);
 IF g.id IS NULL THEN
  RETURN (SELECT '{"do":"look"}'::jsonb FROM app.owner_group_invites i WHERE i.line_channel_id=p_channel AND i.group_hash=p_group_hash AND i.shown_name IS NULL AND i.expires_at>clock_timestamp() AND app.owner_group_startable(p_channel));
 END IF;
 IF app.owner_group_silent(g.id) IS NOT NULL THEN RETURN '{"do":"silent"}'; END IF;
 -- The message that brings the notice isn't read either.
 IF g.told_version IS DISTINCT FROM p_version THEN RETURN jsonb_build_object('do','tell','round',g.told_round); END IF;
 -- LINE's clock and ours are two clocks. Nothing written before the notice is read, however late LINE delivers it.
 IF p_at<g.told_at+interval '2 seconds' THEN RETURN '{"do":"silent"}'; END IF;
 IF app.owner_group_may_read(g.org_id,p_channel,p_identity_hash,p_policies) IS NOT TRUE THEN RETURN '{"do":"unread"}'; END IF;
 RETURN jsonb_build_object('do','read','groupId',g.id);
END $$;
DROP TRIGGER staff_line_member_left ON public.org_members;
DROP FUNCTION app.owner_group_tap(uuid,text,text,timestamptz),
 app.owner_group_tappable(text),
 app.staff_line_status(uuid),
 app.staff_line_begin(uuid,uuid,text,text,text),
 app.staff_line_claim(uuid,uuid,uuid,text,text),
 app.staff_line_save(uuid,text),
 app.staff_line_end(uuid),
 app.staff_line_member_left(),
 app.staff_line_purge(),
 app.staff_line_me(uuid),
 app.staff_line_orgs(uuid),
 app.staff_line_may(uuid,uuid),
 app.staff_line_channel(uuid),
 app.staff_line_on();
ALTER TABLE app.owner_group_invites DROP COLUMN shown_at, DROP COLUMN tap_token;
DROP TABLE app.staff_line_flows, app.staff_line_accounts;
COMMIT;
