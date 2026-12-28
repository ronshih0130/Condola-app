-- Back to the version before. Put the previous app version back first: the new one calls these functions. The owners added by hand go, so their homes aren't answered about any more;
-- public.audit_log keeps who added them, who had told them and when.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';
CREATE OR REPLACE FUNCTION app.owner_group_linked(p_group uuid) RETURNS TABLE(contact_id uuid,fresh boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT o.id,bool_or(p.seen_at>clock_timestamp()-interval '1 day') FROM app.owner_groups g JOIN app.owner_group_people p ON p.group_id=g.id AND p.seen_at>p.left_at
  CROSS JOIN LATERAL app.owner_group_owner_of(g.org_id,g.line_channel_id,p.identity_id) AS o(id)
 WHERE g.id=p_group AND g.ended_at IS NULL
  AND NOT app.owner_group_ended_by(g.line_channel_id,g.group_hash,g.org_id,o.id)
 GROUP BY o.id
$$;
CREATE OR REPLACE FUNCTION app.owner_group_homes(p_group uuid) RETURNS TABLE(property_id uuid,fresh boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT po.property_id,bool_or(l.fresh) FROM app.owner_groups g JOIN public.organizations o ON o.id=g.org_id CROSS JOIN LATERAL (SELECT (now() AT TIME ZONE o.timezone)::date AS day) t
  CROSS JOIN LATERAL app.owner_group_linked(g.id) l
  JOIN public.property_owners po ON po.org_id=g.org_id AND po.owner_contact_id=l.contact_id AND po.effective_from<=t.day AND (po.effective_to IS NULL OR po.effective_to>t.day)
  JOIN public.properties p ON p.org_id=po.org_id AND p.id=po.property_id AND p.archived_at IS NULL
 WHERE g.id=p_group AND NOT EXISTS (SELECT 1 FROM public.property_owners x WHERE x.org_id=g.org_id AND x.property_id=po.property_id
   AND x.effective_from<=t.day AND (x.effective_to IS NULL OR x.effective_to>t.day) AND app.owner_group_ended_by(g.line_channel_id,g.group_hash,g.org_id,x.owner_contact_id))
 GROUP BY po.property_id
$$;
CREATE OR REPLACE FUNCTION app.owner_group_own() RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE uid uuid:=auth.uid(); v_org uuid:=nullif(current_setting('app.active_org_id',true),'')::uuid;
BEGIN
 IF uid IS NULL OR v_org IS NULL OR current_setting('app.env',true) IS DISTINCT FROM 'live' THEN RETURN '[]'; END IF;
 RETURN coalesce((SELECT jsonb_agg(jsonb_build_object('id',g.id,'name',CASE WHEN x.inside THEN g.shown_name END,'stopped',x.stopped,'homes',h.names) ORDER BY g.started_at,g.id)
  FROM app.owner_groups g
   CROSS JOIN LATERAL (SELECT coalesce(bool_or(app.owner_group_ended_by(g.line_channel_id,g.group_hash,g.org_id,c.id)),false) AS stopped,
     EXISTS (SELECT 1 FROM app.owner_group_people p JOIN app.b033_line_identities i ON i.id=p.identity_id AND i.user_id=uid AND i.status='linked' WHERE p.group_id=g.id AND p.seen_at>p.left_at) AS inside
    FROM public.contacts c WHERE c.org_id=g.org_id AND c.user_id=uid AND c.is_owner AND c.archived_at IS NULL) x
   CROSS JOIN LATERAL (SELECT coalesce(jsonb_agg(p.name ORDER BY p.name,p.id),'[]'::jsonb) AS names FROM public.properties p WHERE p.org_id=g.org_id AND p.id IN (SELECT o.property_id FROM app.owner_group_homes(g.id) o)
     AND EXISTS (SELECT 1 FROM public.property_owners po JOIN public.contacts c ON c.org_id=po.org_id AND c.id=po.owner_contact_id JOIN public.organizations o ON o.id=po.org_id WHERE po.org_id=p.org_id AND po.property_id=p.id
      AND c.user_id=uid AND c.is_owner AND c.archived_at IS NULL AND po.effective_from<=(now() AT TIME ZONE o.timezone)::date AND (po.effective_to IS NULL OR po.effective_to>(now() AT TIME ZONE o.timezone)::date))) h
  WHERE g.org_id=v_org AND g.ended_at IS NULL AND (x.stopped OR h.names<>'[]'::jsonb)),'[]'::jsonb);
END $$;
CREATE OR REPLACE FUNCTION app.owner_group_own_save(p_group uuid,p_stop boolean) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE v_contact uuid;
BEGIN
 IF p_stop IS NULL THEN RETURN false; END IF;
 PERFORM 1 FROM app.owner_groups g WHERE g.id=p_group AND g.ended_at IS NULL AND g.org_id::text=current_setting('app.active_org_id',true) FOR UPDATE;
 IF NOT FOUND OR NOT EXISTS (SELECT 1 FROM jsonb_array_elements(app.owner_group_own()) x WHERE x->>'id'=p_group::text) THEN RETURN false; END IF;
 FOR v_contact IN SELECT c.id FROM public.contacts c WHERE c.org_id::text=current_setting('app.active_org_id',true) AND c.user_id=auth.uid() AND c.is_owner AND c.archived_at IS NULL LOOP
  PERFORM app.owner_group_stop(p_group,v_contact,p_stop,auth.uid(),'page');
 END LOOP;
 RETURN true;
END $$;
CREATE OR REPLACE FUNCTION app.owner_group_moved(p_channel uuid,p_group_hash text,p_people text[],p_left boolean,p_at timestamptz) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE g app.owner_groups:=app.owner_group_of(p_channel,p_group_hash); v_hash text;
BEGIN
 IF g.id IS NULL THEN RETURN NULL; END IF;
 FOREACH v_hash IN ARRAY coalesce(p_people,'{}') LOOP PERFORM app.owner_group_note(g.id,v_hash,p_left,p_at); END LOOP;
 IF p_left THEN RETURN '{"do":"silent"}'; END IF;
 UPDATE app.owner_groups x SET people_joined_at=greatest(x.people_joined_at,p_at) WHERE x.id=g.id;
 RETURN app.owner_group_joined(p_channel,p_group_hash);
END $$;
CREATE OR REPLACE FUNCTION app.owner_group_can_stop(p_group uuid,p_identity_hash text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT EXISTS (SELECT 1 FROM app.owner_groups g JOIN app.b033_line_identities i ON i.line_channel_id=g.line_channel_id AND i.provider_user_hash=p_identity_hash
  CROSS JOIN LATERAL app.owner_group_owner_of(g.org_id,g.line_channel_id,i.id) WHERE g.id=p_group)
$$;
CREATE OR REPLACE FUNCTION app.owner_group_stop_said(p_channel uuid,p_group_hash text,p_identity_hash text) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE g app.owner_groups:=app.owner_group_of(p_channel,p_group_hash); r record; v_any boolean:=false;
BEGIN
 IF g.id IS NULL THEN RETURN NULL; END IF;
 FOR r IN SELECT o.id,i.user_id FROM app.b033_line_identities i CROSS JOIN LATERAL app.owner_group_owner_of(g.org_id,p_channel,i.id) AS o(id) WHERE i.line_channel_id=p_channel AND i.provider_user_hash=p_identity_hash LOOP
  PERFORM app.owner_group_stop(g.id,r.id,true,r.user_id,'line'); v_any:=true;
 END LOOP;
 RETURN CASE WHEN v_any THEN 'stopped' END;
END $$;
CREATE OR REPLACE FUNCTION app.owner_group_finish(p_group uuid,p_why text) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE g app.owner_groups; uid uuid:=auth.uid();
BEGIN
 UPDATE app.owner_groups x SET ended_at=clock_timestamp(),ended_why=p_why,shown_name=NULL WHERE x.id=p_group AND x.ended_at IS NULL RETURNING x.* INTO g;
 IF g.id IS NULL THEN RETURN; END IF;
 DELETE FROM app.owner_group_people p WHERE p.group_id=g.id;
 INSERT INTO public.audit_log(org_id,actor_user_id,actor_role,table_name,row_id,action,event_type,new_row)
  VALUES(g.org_id,uid,CASE WHEN uid IS NULL THEN 'app' ELSE 'authenticated' END,'owner_groups',g.id::text,'update','owner_group_ended',jsonb_build_object('why',p_why));
END $$;
CREATE OR REPLACE FUNCTION app.owner_group_list(p_org uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 PERFORM app.owner_group_may(p_org);
 RETURN coalesce((SELECT jsonb_agg(jsonb_build_object('id',g.id,'name',g.shown_name,'startedAt',g.started_at,'silent',app.owner_group_silent(g.id),'others',app.owner_group_others(g.id),'joinedAt',g.people_joined_at,
   'owners',(SELECT coalesce(jsonb_agg(jsonb_build_object('name',c.display_name,'homes',(SELECT count(DISTINCT h.property_id) FROM app.owner_group_homes(g.id) h JOIN public.property_owners po ON po.org_id=g.org_id AND po.property_id=h.property_id AND po.owner_contact_id=c.id
     JOIN public.organizations o ON o.id=g.org_id WHERE po.effective_from<=(now() AT TIME ZONE o.timezone)::date AND (po.effective_to IS NULL OR po.effective_to>(now() AT TIME ZONE o.timezone)::date))) ORDER BY c.display_name,c.id),'[]'::jsonb)
     FROM app.owner_group_linked(g.id) l JOIN public.contacts c ON c.org_id=g.org_id AND c.id=l.contact_id)) ORDER BY g.started_at DESC,g.id)
  FROM app.owner_groups g WHERE g.org_id=p_org AND g.ended_at IS NULL),'[]'::jsonb);
END $$;
DROP FUNCTION app.owner_group_addable(uuid),
 app.owner_group_hand_keep(uuid,uuid,uuid,boolean,text),
 app.owner_group_hand_add(uuid,uuid,uuid,boolean),
 app.owner_group_hand_log(uuid,uuid,text,uuid),
 app.owner_group_hand_seen(uuid,uuid),
 app.owner_group_hand_off(uuid,uuid);
DROP TABLE app.owner_group_hand;
COMMIT;
