-- Back to the version before. Put the previous app version back first: the new one calls these functions. Nothing is lost but the hashes of the last answers.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';
CREATE OR REPLACE FUNCTION app.staff_line_status(p_org uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE uid uuid:=app.staff_line_me(p_org);
BEGIN
 RETURN jsonb_build_object('may',app.staff_line_may(p_org,uid),'open',p_org=ANY(app.staff_line_orgs(uid)),'several',cardinality(app.staff_line_orgs(uid))>1,
  'connected',(SELECT s.connected_at FROM app.staff_line_accounts s WHERE s.org_id=p_org AND s.user_id=uid));
END $$;
CREATE OR REPLACE FUNCTION app.owner_group_waiting(p_org uuid,p_token_hash text) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 PERFORM app.owner_group_may(p_org);
 RETURN coalesce((SELECT jsonb_build_object('name',g.shown_name,'started',true) FROM app.owner_groups g WHERE g.token_hash=p_token_hash AND g.org_id=p_org AND g.ended_at IS NULL),
  (SELECT jsonb_build_object('name',i.shown_name,'started',false) FROM app.owner_group_invites i WHERE i.token_hash=p_token_hash AND i.expires_at>clock_timestamp()
   AND app.owner_group_on(p_org) AND app.owner_group_startable(i.line_channel_id) AND app.b137_channel_active(p_org,i.line_channel_id)));
END $$;
CREATE OR REPLACE FUNCTION app.owner_group_tap(p_channel uuid,p_group_hash text,p_identity_hash text,p_at timestamptz) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE i app.owner_group_invites; v_orgs uuid[]:='{}'; v_users uuid[]; v_id uuid;
BEGIN
 PERFORM app.owner_group_lock(p_group_hash);
 SELECT x.* INTO i FROM app.owner_group_invites x WHERE x.line_channel_id=p_channel AND x.group_hash=p_group_hash AND x.expires_at>clock_timestamp() AND x.joined_at<=p_at FOR UPDATE;
 IF i.token_hash IS NULL OR i.tap_token IS DISTINCT FROM i.token_hash OR app.staff_line_on() IS NOT TRUE OR app.owner_group_startable(p_channel) IS NOT TRUE THEN RETURN NULL; END IF;
 SELECT array_agg(DISTINCT s.user_id) INTO v_users FROM app.staff_line_accounts s
  WHERE s.identity_hash=p_identity_hash AND app.staff_line_may(s.org_id,s.user_id) AND app.staff_line_channel(s.org_id)=p_channel;
 -- All companies of the person count, also one where they haven't connected: the group may be meant for that one.
 IF cardinality(v_users)=1 THEN v_orgs:=app.staff_line_orgs(v_users[1]); END IF;
 IF cardinality(v_orgs)=1 AND i.shown_name IS NOT NULL THEN
  DELETE FROM app.owner_group_invites x WHERE x.token_hash=i.token_hash;
  INSERT INTO app.owner_groups(org_id,line_channel_id,group_hash,token_hash,joined_at,shown_name) VALUES(v_orgs[1],i.line_channel_id,i.group_hash,i.token_hash,i.joined_at,i.shown_name) RETURNING id INTO v_id;
  INSERT INTO public.audit_log(org_id,actor_user_id,actor_role,table_name,row_id,action,event_type,new_row)
   VALUES(v_orgs[1],v_users[1],'app','owner_groups',v_id::text,'insert','owner_group_started','{"by":"line"}');
  RETURN '{"do":"tell","round":0}';
 END IF;
 IF i.shown_at>clock_timestamp()-interval '10 minutes' THEN RETURN '{"do":"silent"}'; END IF;
 UPDATE app.owner_group_invites x SET shown_at=clock_timestamp() WHERE x.token_hash=i.token_hash;
 RETURN jsonb_build_object('do','card','joined',round(extract(epoch FROM i.joined_at)*1000));
END $$;
DROP FUNCTION app.owner_group_reply_holds(uuid,uuid,text,text,timestamptz,text,text[],text,date,date,boolean,uuid[],uuid[],boolean,text,boolean),
 app.owner_group_reply(uuid,text,text,timestamptz,text,text[],text,date,date,boolean,uuid[],uuid[],boolean,text,boolean),
 app.owner_group_facts(uuid,text,text,date,date,boolean,uuid[],uuid[],boolean,text,boolean),
 app.owner_group_repairs(uuid,uuid[],uuid[],uuid[],boolean,text,uuid[],date,date),
 app.owner_group_names(uuid),
 app.staff_line_alone(uuid),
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
