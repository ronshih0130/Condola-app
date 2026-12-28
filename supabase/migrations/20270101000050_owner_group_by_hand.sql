-- PLT-60: an owner whom the helper can't recognise in a LINE group is added by the manager, who has told them first. That is stored with who and when.
-- LINE says nothing about such an owner, so nobody sees them leave. When anybody leaves who isn't surely somebody else, every owner added by hand pauses until the manager
-- says that they are still there. The same when somebody we can't name writes the sentence that ends the answers: it may be one of them. After each adding the group is told anew, and nothing is answered there before.
-- An owner's own end is stronger: whoever stopped it can't be added. Off with platform_settings.owner_group.
-- One new table (RLS on, no policy, no direct grants), new functions, and new bodies for app.owner_group_linked, app.owner_group_moved, app.owner_group_can_stop, app.owner_group_stop_said, app.owner_group_finish and app.owner_group_list.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';

CREATE TABLE app.owner_group_hand (
 group_id uuid NOT NULL REFERENCES app.owner_groups(id) ON DELETE CASCADE,
 org_id uuid NOT NULL,
 contact_id uuid NOT NULL,
 -- Who said 「已告知這位屋主」, and when. public.audit_log keeps it after the group has ended.
 informed_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
 informed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 -- When the manager last said that this owner is in the group, and since when that isn't sure any more.
 confirmed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 paused_at timestamptz,
 -- left = somebody has left, stop = somebody in the group asked for the end.
 paused_why text CHECK (paused_why IN ('left','stop')),
 CHECK ((paused_at IS NULL)=(paused_why IS NULL)),
 PRIMARY KEY (group_id,contact_id),
 FOREIGN KEY (org_id,contact_id) REFERENCES public.contacts(org_id,id) ON DELETE CASCADE
);
CREATE INDEX owner_group_hand_contact ON app.owner_group_hand(org_id,contact_id);
CREATE INDEX owner_group_hand_informed_by ON app.owner_group_hand(informed_by) WHERE informed_by IS NOT NULL;
ALTER TABLE app.owner_group_hand ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON app.owner_group_hand FROM PUBLIC,anon,authenticated,service_role;

-- Private. Does an owner added by hand count now? NULL = yes. gone = no owner here any more, stopped = they ended it, asked = somebody in the group asked for the end,
-- paused = somebody has left who may have been this owner, or LINE, which had shown them there, says that they are gone.
CREATE FUNCTION app.owner_group_hand_off(p_group uuid,p_contact uuid) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT CASE WHEN NOT app.owner_group_owner_now(g.org_id,h.contact_id) THEN 'gone' WHEN app.owner_group_ended_by(g.line_channel_id,g.group_hash,g.org_id,h.contact_id) THEN 'stopped'
  WHEN h.paused_why='stop' THEN 'asked'
  WHEN h.paused_at IS NOT NULL OR EXISTS (SELECT 1 FROM app.owner_group_people p CROSS JOIN LATERAL app.owner_group_owner_of(g.org_id,g.line_channel_id,p.identity_id) AS o(id)
   WHERE p.group_id=g.id AND o.id=h.contact_id AND p.confirmed AND p.left_at>p.seen_at AND p.left_at>h.confirmed_at) THEN 'paused' END
 FROM app.owner_group_hand h JOIN app.owner_groups g ON g.id=h.group_id AND g.org_id=h.org_id WHERE h.group_id=p_group AND h.contact_id=p_contact
$$;

-- As before, and the owners whom the manager added. LINE can't be asked about them, so they are fresh as long as they count.
CREATE OR REPLACE FUNCTION app.owner_group_linked(p_group uuid) RETURNS TABLE(contact_id uuid,fresh boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT a.id,bool_or(a.fresh) FROM (
  SELECT o.id,p.seen_at>clock_timestamp()-interval '1 day' AS fresh FROM app.owner_groups g JOIN app.owner_group_people p ON p.group_id=g.id AND p.seen_at>p.left_at
   CROSS JOIN LATERAL app.owner_group_owner_of(g.org_id,g.line_channel_id,p.identity_id) AS o(id)
  WHERE g.id=p_group AND g.ended_at IS NULL
   AND NOT app.owner_group_ended_by(g.line_channel_id,g.group_hash,g.org_id,o.id)
  UNION ALL
  SELECT h.contact_id,true FROM app.owner_groups g JOIN app.owner_group_hand h ON h.group_id=g.id AND h.org_id=g.org_id
  WHERE g.id=p_group AND g.ended_at IS NULL AND app.owner_group_hand_off(g.id,h.contact_id) IS NULL) a
 GROUP BY a.id
$$;

-- As before, and for the owners added by hand when people leave. Whoever is connected takes their own entry with them, also when the manager has pressed since, unless LINE has shown them there later.
-- Only that person, or a connected owner, is surely somebody else than the others: a tenant or a member of staff may also be an owner whom we don't know as one, so everybody else pauses all of them.
-- An event from before the manager's word pauses nobody: they looked at the group later. The two clocks may differ by some seconds. '' = LINE didn't say who it was.
CREATE OR REPLACE FUNCTION app.owner_group_moved(p_channel uuid,p_group_hash text,p_people text[],p_left boolean,p_at timestamptz) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE g app.owner_groups:=app.owner_group_of(p_channel,p_group_hash); v_hash text; v_known boolean; r record;
BEGIN
 IF g.id IS NULL THEN RETURN NULL; END IF;
 FOREACH v_hash IN ARRAY coalesce(p_people,'{}') LOOP
  PERFORM app.owner_group_note(g.id,v_hash,p_left,p_at);
  CONTINUE WHEN NOT p_left;
  v_known:=EXISTS (SELECT 1 FROM app.b033_line_identities i CROSS JOIN LATERAL app.owner_group_owner_of(g.org_id,p_channel,i.id) WHERE i.line_channel_id=p_channel AND i.provider_user_hash=v_hash);
  FOR r IN SELECT DISTINCT c.id FROM app.b033_line_identities i JOIN public.line_account_links k ON k.org_id=g.org_id AND k.login_identity_id=i.id
    JOIN public.contacts c ON c.org_id=k.org_id AND (c.id=k.contact_id OR c.user_id=i.user_id) WHERE i.line_channel_id=p_channel AND i.provider_user_hash=v_hash LOOP
   DELETE FROM app.owner_group_hand h WHERE h.group_id=g.id AND h.contact_id=r.id AND p_at>=g.joined_at
    AND NOT EXISTS (SELECT 1 FROM app.owner_group_people p JOIN app.b033_line_identities i ON i.id=p.identity_id WHERE p.group_id=g.id AND i.provider_user_hash=v_hash AND p.seen_at>p_at);
   IF FOUND THEN v_known:=true; PERFORM app.owner_group_hand_log(g.id,r.id,'owner_group_owner_left',NULL); END IF;
  END LOOP;
  IF v_known IS NOT TRUE THEN UPDATE app.owner_group_hand h SET paused_at=clock_timestamp(),paused_why='left' WHERE h.group_id=g.id AND h.paused_at IS NULL AND h.confirmed_at<p_at+interval '10 seconds'; END IF;
 END LOOP;
 IF p_left THEN RETURN '{"do":"silent"}'; END IF;
 UPDATE app.owner_groups x SET people_joined_at=greatest(x.people_joined_at,p_at) WHERE x.id=g.id;
 RETURN app.owner_group_joined(p_channel,p_group_hash);
END $$;

-- As before, and everybody while an owner is there by hand: they can't be recognised, and the notice promises them that they can end it here.
CREATE OR REPLACE FUNCTION app.owner_group_can_stop(p_group uuid,p_identity_hash text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT EXISTS (SELECT 1 FROM app.owner_groups g JOIN app.b033_line_identities i ON i.line_channel_id=g.line_channel_id AND i.provider_user_hash=p_identity_hash
  CROSS JOIN LATERAL app.owner_group_owner_of(g.org_id,g.line_channel_id,i.id) WHERE g.id=p_group) OR EXISTS (SELECT 1 FROM app.owner_group_hand h WHERE h.group_id=p_group)
$$;

-- As before for an owner we recognise. paused = it was somebody else, so every owner added by hand pauses until the manager has asked them: rather too quiet than going on against an owner's word.
CREATE OR REPLACE FUNCTION app.owner_group_stop_said(p_channel uuid,p_group_hash text,p_identity_hash text) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE g app.owner_groups:=app.owner_group_of(p_channel,p_group_hash); r record; v_any boolean:=false;
BEGIN
 IF g.id IS NULL THEN RETURN NULL; END IF;
 FOR r IN SELECT o.id,i.user_id FROM app.b033_line_identities i CROSS JOIN LATERAL app.owner_group_owner_of(g.org_id,p_channel,i.id) AS o(id) WHERE i.line_channel_id=p_channel AND i.provider_user_hash=p_identity_hash LOOP
  PERFORM app.owner_group_stop(g.id,r.id,true,r.user_id,'line'); v_any:=true;
 END LOOP;
 IF v_any THEN RETURN 'stopped'; END IF;
 FOR r IN UPDATE app.owner_group_hand h SET paused_at=clock_timestamp(),paused_why='stop' WHERE h.group_id=g.id AND h.paused_why IS DISTINCT FROM 'stop' RETURNING h.contact_id LOOP
  PERFORM app.owner_group_hand_log(g.id,r.contact_id,'owner_group_stop_asked',NULL);
 END LOOP;
 RETURN CASE WHEN EXISTS (SELECT 1 FROM app.owner_group_hand h WHERE h.group_id=g.id) THEN 'paused' END;
END $$;

-- Private. One line in the log: which owner, and with the adding that they had been told.
CREATE FUNCTION app.owner_group_hand_log(p_group uuid,p_contact uuid,p_event text,p_user uuid) RETURNS void
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 INSERT INTO public.audit_log(org_id,actor_user_id,actor_role,table_name,row_id,action,event_type,new_row)
  SELECT g.org_id,p_user,CASE WHEN p_user IS NULL THEN 'app' ELSE 'authenticated' END,'owner_groups',g.id::text,'update',p_event,
   jsonb_build_object('contact',p_contact)||CASE WHEN p_event='owner_group_owner_added' THEN '{"informed":true}'::jsonb ELSE '{}'::jsonb END FROM app.owner_groups g WHERE g.id=p_group
$$;

-- 「新增屋主」. The manager says that this owner is in the group and has been told. ok = it is so now; not_told = that wasn't said; stopped = the owner ended it, and only they take it back; known = LINE shows them there, so nothing has to be added;
-- paused = added before and waiting for the manager's word, which has its own button; missing = the group or the owner isn't there any more.
CREATE FUNCTION app.owner_group_hand_add(p_org uuid,p_group uuid,p_contact uuid,p_told boolean) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE uid uuid:=app.owner_group_may(p_org); g app.owner_groups;
BEGIN
 IF p_told IS NOT TRUE THEN RETURN 'not_told'; END IF;
 SELECT x.* INTO g FROM app.owner_groups x WHERE x.org_id=p_org AND x.id=p_group AND x.ended_at IS NULL FOR UPDATE;
 IF g.id IS NULL OR app.owner_group_owner_now(p_org,p_contact) IS NOT TRUE THEN RETURN 'missing'; END IF;
 IF app.owner_group_ended_by(g.line_channel_id,g.group_hash,p_org,p_contact) THEN RETURN 'stopped'; END IF;
 -- Pressed twice.
 IF EXISTS (SELECT 1 FROM app.owner_group_hand h WHERE h.group_id=g.id AND h.contact_id=p_contact) THEN RETURN CASE WHEN app.owner_group_hand_off(g.id,p_contact) IS NULL THEN 'ok' ELSE 'paused' END; END IF;
 IF EXISTS (SELECT 1 FROM app.owner_group_linked(g.id) l WHERE l.contact_id=p_contact) THEN RETURN 'known'; END IF;
 INSERT INTO app.owner_group_hand(group_id,org_id,contact_id,informed_by) VALUES(g.id,p_org,p_contact,uid);
 PERFORM app.owner_group_hand_log(g.id,p_contact,'owner_group_owner_added',uid);
 -- The next message there brings the notice again.
 PERFORM app.owner_group_joined(g.line_channel_id,g.group_hash);
 RETURN 'ok';
END $$;

-- 「仍在群組中」 (p_keep) and 「移除」 for an owner added by hand. An owner whom LINE shows there goes only by leaving or by their own end.
CREATE FUNCTION app.owner_group_hand_keep(p_org uuid,p_group uuid,p_contact uuid,p_keep boolean) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE uid uuid:=app.owner_group_may(p_org);
BEGIN
 PERFORM 1 FROM app.owner_groups x WHERE x.org_id=p_org AND x.id=p_group AND x.ended_at IS NULL FOR UPDATE;
 IF NOT FOUND OR p_keep IS NULL THEN RETURN 'missing'; END IF;
 IF p_keep THEN UPDATE app.owner_group_hand h SET confirmed_at=clock_timestamp(),paused_at=NULL,paused_why=NULL WHERE h.group_id=p_group AND h.contact_id=p_contact;
 ELSE DELETE FROM app.owner_group_hand h WHERE h.group_id=p_group AND h.contact_id=p_contact; END IF;
 -- Removed already is removed.
 IF NOT FOUND THEN RETURN CASE WHEN p_keep THEN 'missing' ELSE 'ok' END; END IF;
 PERFORM app.owner_group_hand_log(p_group,p_contact,CASE WHEN p_keep THEN 'owner_group_owner_confirmed' ELSE 'owner_group_owner_removed' END,uid);
 RETURN 'ok';
END $$;

-- The owners of this company who have a home today, with their homes, so that the manager sees before the press what the group will be answered about.
CREATE FUNCTION app.owner_group_addable(p_org uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 PERFORM app.owner_group_may(p_org);
 RETURN coalesce((SELECT jsonb_agg(jsonb_build_object('id',c.id,'name',c.display_name,'homes',x.names) ORDER BY c.display_name,c.id) FROM public.contacts c JOIN public.organizations o ON o.id=c.org_id
  CROSS JOIN LATERAL (SELECT jsonb_agg(p.name ORDER BY p.name,p.id) AS names FROM public.properties p WHERE p.org_id=c.org_id AND p.archived_at IS NULL AND EXISTS (SELECT 1 FROM public.property_owners po WHERE po.org_id=p.org_id AND po.property_id=p.id
   AND po.owner_contact_id=c.id AND po.effective_from<=(now() AT TIME ZONE o.timezone)::date AND (po.effective_to IS NULL OR po.effective_to>(now() AT TIME ZONE o.timezone)::date))) x
  WHERE c.org_id=p_org AND c.is_owner AND c.archived_at IS NULL AND x.names IS NOT NULL),'[]'::jsonb);
END $$;

-- As before, and the entries by hand go with the group.
CREATE OR REPLACE FUNCTION app.owner_group_finish(p_group uuid,p_why text) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE g app.owner_groups; uid uuid:=auth.uid();
BEGIN
 UPDATE app.owner_groups x SET ended_at=clock_timestamp(),ended_why=p_why,shown_name=NULL WHERE x.id=p_group AND x.ended_at IS NULL RETURNING x.* INTO g;
 IF g.id IS NULL THEN RETURN; END IF;
 DELETE FROM app.owner_group_people p WHERE p.group_id=g.id;
 DELETE FROM app.owner_group_hand h WHERE h.group_id=g.id;
 INSERT INTO public.audit_log(org_id,actor_user_id,actor_role,table_name,row_id,action,event_type,new_row)
  VALUES(g.org_id,uid,CASE WHEN uid IS NULL THEN 'app' ELSE 'authenticated' END,'owner_groups',g.id::text,'update','owner_group_ended',jsonb_build_object('why',p_why));
END $$;

-- As before, and the owners added by hand, also those who don't count at the moment and why. Nobody stands there twice: who is paused by hand and shown there by LINE is an owner as before.
CREATE OR REPLACE FUNCTION app.owner_group_list(p_org uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 PERFORM app.owner_group_may(p_org);
 RETURN coalesce((SELECT jsonb_agg(jsonb_build_object('id',g.id,'name',g.shown_name,'startedAt',g.started_at,'silent',app.owner_group_silent(g.id),'others',app.owner_group_others(g.id),'joinedAt',g.people_joined_at,
   'owners',(SELECT coalesce(jsonb_agg(jsonb_build_object('id',c.id,'name',c.display_name,'homes',(SELECT count(DISTINCT h.property_id) FROM app.owner_group_homes(g.id) h JOIN public.property_owners po ON po.org_id=g.org_id AND po.property_id=h.property_id AND po.owner_contact_id=c.id
     JOIN public.organizations o ON o.id=g.org_id WHERE po.effective_from<=(now() AT TIME ZONE o.timezone)::date AND (po.effective_to IS NULL OR po.effective_to>(now() AT TIME ZONE o.timezone)::date))) ORDER BY c.display_name,c.id),'[]'::jsonb)
     FROM app.owner_group_linked(g.id) l JOIN public.contacts c ON c.org_id=g.org_id AND c.id=l.contact_id WHERE NOT EXISTS (SELECT 1 FROM app.owner_group_hand x WHERE x.group_id=g.id AND x.contact_id=c.id AND app.owner_group_hand_off(g.id,c.id) IS NULL)),
   'hand',(SELECT coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object('id',c.id,'name',c.display_name,'off',app.owner_group_hand_off(g.id,c.id),'informedAt',x.informed_at)) ORDER BY c.display_name,c.id),'[]'::jsonb)
     FROM app.owner_group_hand x JOIN public.contacts c ON c.org_id=x.org_id AND c.id=x.contact_id WHERE x.group_id=g.id
     AND (app.owner_group_hand_off(g.id,c.id) IS NULL OR NOT EXISTS (SELECT 1 FROM app.owner_group_linked(g.id) l WHERE l.contact_id=c.id)))) ORDER BY g.started_at DESC,g.id)
  FROM app.owner_groups g WHERE g.org_id=p_org AND g.ended_at IS NULL),'[]'::jsonb);
END $$;

REVOKE ALL ON FUNCTION app.owner_group_hand_off(uuid,uuid), app.owner_group_hand_log(uuid,uuid,text,uuid), app.owner_group_hand_add(uuid,uuid,uuid,boolean), app.owner_group_hand_keep(uuid,uuid,uuid,boolean), app.owner_group_addable(uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.owner_group_hand_add(uuid,uuid,uuid,boolean), app.owner_group_hand_keep(uuid,uuid,uuid,boolean), app.owner_group_addable(uuid) TO authenticated;
COMMIT;
