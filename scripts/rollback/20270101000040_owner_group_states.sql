-- Back to the version before. Put the previous app version back first: the new one calls these functions. Nothing is lost but the hashes of the last answers.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';
CREATE OR REPLACE FUNCTION app.owner_group_waiting(p_org uuid,p_token_hash text) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 PERFORM app.owner_group_may(p_org);
 RETURN coalesce((SELECT jsonb_build_object('name',g.shown_name,'started',true) FROM app.owner_groups g WHERE g.token_hash=p_token_hash AND g.org_id=p_org AND g.ended_at IS NULL),
  (SELECT jsonb_build_object('name',i.shown_name,'started',false) FROM app.owner_group_invites i WHERE i.token_hash=p_token_hash AND i.expires_at>clock_timestamp()
   AND app.owner_group_on(p_org) AND app.owner_group_startable(i.line_channel_id) AND app.b137_channel_active(p_org,i.line_channel_id)));
END $$;
CREATE OR REPLACE FUNCTION app.staff_line_channel(p_org uuid) RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT c.id FROM public.line_channels c WHERE c.mode='platform_default' AND c.login_channel_id IS NOT NULL AND app.staff_line_on() AND app.owner_group_on(p_org)
  AND app.owner_group_startable(c.id) AND app.b137_channel_active(p_org,c.id)
  AND EXISTS (SELECT 1 FROM public.organizations o WHERE o.id=p_org AND o.feature_flags @> '{"brand_v2":true,"brand_v3":true,"brand_v4":true}')
$$;
DROP FUNCTION app.owner_group_reply_holds(uuid,uuid,text,text,timestamptz,text,text[],text,date,date,boolean,uuid[],uuid[],boolean,text,boolean),
 app.owner_group_reply(uuid,text,text,timestamptz,text,text[],text,date,date,boolean,uuid[],uuid[],boolean,text,boolean),
 app.owner_group_facts(uuid,text,text,date,date,boolean,uuid[],uuid[],boolean,text,boolean),
 app.owner_group_repairs(uuid,uuid[],boolean,uuid[],uuid[],boolean,text,uuid[],date,date),
 app.owner_group_places(uuid),
 app.owner_group_report(uuid,uuid,date,date,uuid[],boolean),
 app.owner_report_shown(uuid),
 app.owner_space_month(uuid,uuid[],date[]),
 app.owner_space_repairs(uuid,uuid[],uuid[]),
 app.owner_space_bills(uuid,uuid,date),
 app.owner_space_long(uuid),
 app.owner_group_amounts_on(uuid);
ALTER TABLE app.owner_group_answers DROP COLUMN about, DROP COLUMN said;
COMMIT;
