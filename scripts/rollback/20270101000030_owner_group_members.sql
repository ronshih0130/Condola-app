-- Back to the version before. Put the previous app version back first: the new one calls these functions. What was kept about who is in a group goes, and so do the owners'
-- own ends: before the feature comes back, the owners who had stopped have to be asked again. public.audit_log keeps who stopped and when.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';
CREATE OR REPLACE FUNCTION app.owner_group_heard(p_channel uuid,p_group_hash text,p_identity_hash text,p_at timestamptz,p_version text,p_policies text[]) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE g app.owner_groups; i app.owner_group_invites; v_code boolean;
BEGIN
 g:=app.owner_group_of(p_channel,p_group_hash);
 IF g.id IS NULL THEN
  v_code:=EXISTS (SELECT 1 FROM app.helper_group_setups s WHERE s.line_channel_id=p_channel AND s.used_at IS NULL AND s.ended_at IS NULL AND s.expires_at>clock_timestamp());
  SELECT x.* INTO i FROM app.owner_group_invites x WHERE x.line_channel_id=p_channel AND x.group_hash=p_group_hash AND x.expires_at>clock_timestamp();
  IF i.token_hash IS NOT NULL AND app.owner_group_startable(p_channel) THEN
   RETURN jsonb_build_object('do','look','name',i.shown_name IS NULL,'tap',i.tap_token IS NOT DISTINCT FROM i.token_hash AND app.staff_line_on(),'text',v_code); END IF;
  RETURN CASE WHEN v_code OR EXISTS (SELECT 1 FROM app.helper_group_setups s WHERE s.line_channel_id=p_channel AND s.group_hash=p_group_hash AND s.ended_at IS NULL) THEN NULL ELSE '{"do":"silent","unknown":true}'::jsonb END;
 END IF;
 IF app.owner_group_silent(g.id) IS NOT NULL THEN RETURN '{"do":"silent"}'; END IF;
 -- The message that brings the notice isn't read either.
 IF g.told_version IS DISTINCT FROM p_version THEN RETURN jsonb_build_object('do','tell','round',g.told_round); END IF;
 -- LINE's clock and ours are two clocks. Nothing written before the notice is read, however late LINE delivers it.
 IF p_at<g.told_at+interval '2 seconds' THEN RETURN '{"do":"silent"}'; END IF;
 IF app.owner_group_may_read(g.org_id,p_channel,p_identity_hash,p_policies) IS NOT TRUE THEN RETURN '{"do":"unread"}'; END IF;
 RETURN jsonb_build_object('do','read','groupId',g.id);
END $$;
CREATE OR REPLACE FUNCTION app.owner_group_may_read(p_org uuid,p_channel uuid,p_identity_hash text,p_policies text[]) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT EXISTS (SELECT 1 FROM app.b033_line_identities i JOIN public.contacts c ON c.org_id=p_org AND c.user_id=i.user_id
  JOIN public.line_account_links k ON k.org_id=c.org_id AND k.contact_id=c.id AND k.login_identity_id=i.id AND k.status::text='linked' AND k.unlinked_at IS NULL AND k.identity_verified_at IS NOT NULL AND k.persona='owner'
  WHERE i.line_channel_id=p_channel AND i.provider_user_hash=p_identity_hash AND i.status='linked' AND i.unlinked_at IS NULL AND app.owner_group_owner_now(p_org,c.id)
   AND (SELECT s.privacy_version=ANY(p_policies) FROM public.consents s WHERE s.user_id=i.user_id ORDER BY s.recorded_at DESC,s.id DESC LIMIT 1))
$$;
CREATE OR REPLACE FUNCTION app.owner_group_finish(p_group uuid,p_why text) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE g app.owner_groups; uid uuid:=auth.uid();
BEGIN
 UPDATE app.owner_groups x SET ended_at=clock_timestamp(),ended_why=p_why,shown_name=NULL WHERE x.id=p_group AND x.ended_at IS NULL RETURNING x.* INTO g;
 IF g.id IS NULL THEN RETURN; END IF;
 INSERT INTO public.audit_log(org_id,actor_user_id,actor_role,table_name,row_id,action,event_type,new_row)
  VALUES(g.org_id,uid,CASE WHEN uid IS NULL THEN 'app' ELSE 'authenticated' END,'owner_groups',g.id::text,'update','owner_group_ended',jsonb_build_object('why',p_why));
END $$;
CREATE OR REPLACE FUNCTION app.owner_group_list(p_org uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 PERFORM app.owner_group_may(p_org);
 RETURN coalesce((SELECT jsonb_agg(jsonb_build_object('id',g.id,'name',g.shown_name,'startedAt',g.started_at,'silent',app.owner_group_silent(g.id)) ORDER BY g.started_at DESC,g.id)
  FROM app.owner_groups g WHERE g.org_id=p_org AND g.ended_at IS NULL),'[]'::jsonb);
END $$;
DROP FUNCTION app.owner_group_own_save(uuid,boolean),
 app.owner_group_own(),
 app.owner_group_stop_said(uuid,text,text), app.owner_group_can_stop(uuid,text),
 app.owner_group_stop(uuid,uuid,boolean,uuid,text),
 app.owner_group_moved(uuid,text,text[],boolean,timestamptz),
 app.owner_group_asked(uuid,uuid[],uuid[],timestamptz),
 app.owner_group_to_ask(uuid,text,text),
 app.owner_group_note(uuid,text,boolean,timestamptz),
 app.owner_group_others(uuid),
 app.owner_group_is_staff(uuid,text),
 app.owner_group_homes(uuid),
 app.owner_group_linked(uuid),
 app.owner_group_outsider(uuid),
 app.owner_group_ended_by(uuid,text,uuid,uuid),
 app.owner_group_owner_of(uuid,uuid,uuid);
ALTER TABLE app.owner_groups DROP COLUMN people_joined_at;
DROP TABLE app.owner_group_stops, app.owner_group_people;
COMMIT;
