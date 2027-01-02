-- PLT-60: an owner whom the helper can't recognise in a LINE group is added by the manager, who has told them first. That is stored with who and when.
-- LINE says nothing about such an owner, so nobody sees them leave. When anybody leaves who isn't surely somebody else, every owner added by hand pauses until the manager
-- says that they are still there. The same when somebody we can't name writes the sentence that ends the answers: it may be one of them, and that request outlives the entry. After each adding the group is told anew, and nothing is answered there before.
-- An owner's own end is stronger: whoever stopped it can't be added. Off with platform_settings.owner_group.
-- When the sentence can't belong to any owner we know, nothing ends: the group is told so, at most once in ten minutes, and the manager's page shows that somebody asked and when, until a manager says that it is dealt with. Who it was isn't kept.
-- One new table (RLS on, no policy, no direct grants), two new columns of app.owner_groups, new functions, and new bodies for app.owner_group_linked, app.owner_group_own, app.owner_group_own_save, app.owner_group_moved, app.owner_group_can_stop, app.owner_group_stop_said, app.owner_group_finish and app.owner_group_list.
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
 -- When the manager last said that this owner is in the group, and since when that isn't sure any more, because somebody has left. That somebody asked for the end stands in app.owner_group_stops, so it outlives this entry.
 confirmed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 paused_at timestamptz,
 PRIMARY KEY (group_id,contact_id),
 FOREIGN KEY (org_id,contact_id) REFERENCES public.contacts(org_id,id) ON DELETE CASCADE
);
CREATE INDEX owner_group_hand_contact ON app.owner_group_hand(org_id,contact_id);
-- When somebody last asked for the end whom we can't take for any owner, and when the group was last told that nothing has ended. No name, no words, no number of theirs.
ALTER TABLE app.owner_groups ADD COLUMN unclear_at timestamptz, ADD COLUMN unclear_told_at timestamptz;
CREATE INDEX owner_group_hand_informed_by ON app.owner_group_hand(informed_by) WHERE informed_by IS NOT NULL;
ALTER TABLE app.owner_group_hand ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON app.owner_group_hand FROM PUBLIC,anon,authenticated,service_role;

-- Private. Has this owner ended it themselves? app.owner_group_ended_by also says yes when somebody has only asked who may have been this owner.
CREATE FUNCTION app.owner_group_own_end(p_group uuid,p_contact uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT EXISTS (SELECT 1 FROM app.owner_groups g JOIN public.contacts c ON c.org_id=g.org_id AND c.id=p_contact
  JOIN app.owner_group_stops s ON s.org_id=g.org_id AND s.line_channel_id=g.line_channel_id AND s.group_hash=g.group_hash AND (s.contact_id=c.id OR s.user_id=c.user_id) WHERE g.id=p_group AND NOT s.asked)
$$;

-- Private. Does an owner added by hand count now? NULL = yes. gone = no owner here any more, stopped = they ended it, asked = somebody in the group asked for the end,
-- paused = somebody has left who may have been this owner, or LINE, which had shown them there, says that they are gone.
CREATE FUNCTION app.owner_group_hand_off(p_group uuid,p_contact uuid) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT CASE WHEN app.owner_group_ended_by(g.line_channel_id,g.group_hash,g.org_id,h.contact_id) AND NOT app.owner_group_own_end(g.id,h.contact_id) THEN 'asked'
  WHEN NOT app.owner_group_owner_now(g.org_id,h.contact_id) THEN 'gone' WHEN app.owner_group_own_end(g.id,h.contact_id) THEN 'stopped'
  WHEN h.paused_at IS NOT NULL OR EXISTS (SELECT 1 FROM app.owner_group_people p CROSS JOIN LATERAL app.owner_group_owner_of(g.org_id,g.line_channel_id,p.identity_id) AS o(id)
   WHERE p.group_id=g.id AND o.id=h.contact_id AND p.confirmed AND p.left_at>p.seen_at AND p.left_at>h.confirmed_at) THEN 'paused' END
 FROM app.owner_group_hand h JOIN app.owner_groups g ON g.id=h.group_id AND g.org_id=h.org_id WHERE h.group_id=p_group AND h.contact_id=p_contact
$$;

-- Private. One line of the page about an owner, so that a press can be compared with it: how it stands, and since when. Each later leaving or asking makes it another one.
-- on = they count, request = somebody asked for the end and there is no entry by hand any more, none = nothing to press; the others as in app.owner_group_hand_off.
CREATE FUNCTION app.owner_group_hand_seen(p_group uuid,p_contact uuid) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT concat_ws(' ',CASE WHEN h.group_id IS NOT NULL THEN coalesce(app.owner_group_hand_off(g.id,c.id),'on') WHEN s.asked AND NOT s.own THEN 'request' ELSE 'none' END,extract(epoch FROM h.paused_at)::text,extract(epoch FROM s.at)::text)
 FROM app.owner_groups g JOIN public.contacts c ON c.org_id=g.org_id AND c.id=p_contact LEFT JOIN app.owner_group_hand h ON h.group_id=g.id AND h.contact_id=c.id
  CROSS JOIN LATERAL (SELECT max(x.stopped_at) AS at,coalesce(bool_or(x.asked),false) AS asked,coalesce(bool_or(NOT x.asked),false) AS own FROM app.owner_group_stops x
   WHERE x.org_id=g.org_id AND x.line_channel_id=g.line_channel_id AND x.group_hash=g.group_hash AND (x.contact_id=c.id OR x.user_id=c.user_id)) s
 WHERE g.id=p_group
$$;

-- Private. The owners who may be this person whom we don't recognise as an owner: those added by hand, and those for whom a request to end it stands, also when their entry is gone. Each time it is said counts. Surely not whoever LINE shows there with the account they connected: that one would be recognised, unless LINE doesn't say who it was.
-- Being connected isn't enough: they may be in the group with another account.
CREATE FUNCTION app.owner_group_hand_maybe(p_group uuid,p_identity_hash text) RETURNS SETOF uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT c.id FROM app.owner_groups g JOIN public.contacts c ON c.org_id=g.org_id
 WHERE g.id=p_group AND c.id IN (SELECT h.contact_id FROM app.owner_group_hand h WHERE h.group_id=p_group UNION SELECT k.id FROM app.owner_group_stops s JOIN public.contacts k ON k.org_id=s.org_id AND (k.id=s.contact_id OR k.user_id=s.user_id)
   WHERE s.asked AND s.org_id=g.org_id AND s.line_channel_id=g.line_channel_id AND s.group_hash=g.group_hash)
  AND (p_identity_hash IS NULL OR NOT EXISTS (SELECT 1 FROM app.owner_group_people p JOIN app.b033_line_identities i ON i.id=p.identity_id AND i.user_id=c.user_id
  CROSS JOIN LATERAL app.owner_group_owner_of(g.org_id,g.line_channel_id,i.id) WHERE p.group_id=g.id AND p.seen_at>p.left_at))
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

-- As before, and paused = nothing is said about their homes, but they haven't ended it themselves: somebody asked for the end, or has left. They can end it for good, or say that it goes on.
CREATE OR REPLACE FUNCTION app.owner_group_own() RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE uid uuid:=auth.uid(); v_org uuid:=nullif(current_setting('app.active_org_id',true),'')::uuid;
BEGIN
 IF uid IS NULL OR v_org IS NULL OR current_setting('app.env',true) IS DISTINCT FROM 'live' THEN RETURN '[]'; END IF;
 RETURN coalesce((SELECT jsonb_agg(jsonb_build_object('id',g.id,'name',CASE WHEN x.inside THEN g.shown_name END,'stopped',x.stopped,'homes',h.names)||CASE WHEN x.paused AND NOT x.stopped AND h.names='[]'::jsonb THEN '{"paused":true}'::jsonb ELSE '{}'::jsonb END ORDER BY g.started_at,g.id)
  FROM app.owner_groups g
   CROSS JOIN LATERAL (SELECT coalesce(bool_or(app.owner_group_own_end(g.id,c.id)),false) AS stopped,
     coalesce(bool_or(app.owner_group_ended_by(g.line_channel_id,g.group_hash,g.org_id,c.id) OR app.owner_group_hand_off(g.id,c.id)='paused'),false) AS paused,
     EXISTS (SELECT 1 FROM app.owner_group_people p JOIN app.b033_line_identities i ON i.id=p.identity_id AND i.user_id=uid AND i.status='linked' WHERE p.group_id=g.id AND p.seen_at>p.left_at) AS inside
    FROM public.contacts c WHERE c.org_id=g.org_id AND c.user_id=uid AND c.is_owner AND c.archived_at IS NULL) x
   CROSS JOIN LATERAL (SELECT coalesce(jsonb_agg(p.name ORDER BY p.name,p.id),'[]'::jsonb) AS names FROM public.properties p WHERE p.org_id=g.org_id AND p.id IN (SELECT o.property_id FROM app.owner_group_homes(g.id) o)
     AND EXISTS (SELECT 1 FROM public.property_owners po JOIN public.contacts c ON c.org_id=po.org_id AND c.id=po.owner_contact_id JOIN public.organizations o ON o.id=po.org_id WHERE po.org_id=p.org_id AND po.property_id=p.id
      AND c.user_id=uid AND c.is_owner AND c.archived_at IS NULL AND po.effective_from<=(now() AT TIME ZONE o.timezone)::date AND (po.effective_to IS NULL OR po.effective_to>(now() AT TIME ZONE o.timezone)::date))) h
  WHERE g.org_id=v_org AND g.ended_at IS NULL AND (x.stopped OR x.paused OR h.names<>'[]'::jsonb)),'[]'::jsonb);
END $$;

-- As before, and an owner who says themselves that it goes on needs no manager to say so.
CREATE OR REPLACE FUNCTION app.owner_group_own_save(p_group uuid,p_stop boolean) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE v_contact uuid;
BEGIN
 IF p_stop IS NULL THEN RETURN false; END IF;
 PERFORM 1 FROM app.owner_groups g WHERE g.id=p_group AND g.ended_at IS NULL AND g.org_id::text=current_setting('app.active_org_id',true) FOR UPDATE;
 IF NOT FOUND OR NOT EXISTS (SELECT 1 FROM jsonb_array_elements(app.owner_group_own()) x WHERE x->>'id'=p_group::text) THEN RETURN false; END IF;
 FOR v_contact IN SELECT c.id FROM public.contacts c WHERE c.org_id::text=current_setting('app.active_org_id',true) AND c.user_id=auth.uid() AND c.is_owner AND c.archived_at IS NULL LOOP
  PERFORM app.owner_group_stop(p_group,v_contact,p_stop,auth.uid(),'page');
  IF NOT p_stop THEN UPDATE app.owner_group_hand h SET confirmed_at=clock_timestamp(),paused_at=NULL WHERE h.group_id=p_group AND h.contact_id=v_contact; END IF;
 END LOOP;
 RETURN true;
END $$;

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
  IF v_known IS NOT TRUE THEN UPDATE app.owner_group_hand h SET paused_at=clock_timestamp() WHERE h.group_id=g.id AND h.confirmed_at<p_at+interval '10 seconds'; END IF;
 END LOOP;
 IF p_left THEN RETURN '{"do":"silent"}'; END IF;
 UPDATE app.owner_groups x SET people_joined_at=greatest(x.people_joined_at,p_at) WHERE x.id=g.id;
 RETURN app.owner_group_joined(p_channel,p_group_hash);
END $$;

-- As before, and whoever may be an owner added by hand: they can't be recognised, and the notice promises them that they can end it here.
CREATE OR REPLACE FUNCTION app.owner_group_can_stop(p_group uuid,p_identity_hash text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT EXISTS (SELECT 1 FROM app.owner_groups g JOIN app.b033_line_identities i ON i.line_channel_id=g.line_channel_id AND i.provider_user_hash=p_identity_hash
  CROSS JOIN LATERAL app.owner_group_owner_of(g.org_id,g.line_channel_id,i.id) WHERE g.id=p_group) OR EXISTS (SELECT 1 FROM app.owner_group_hand_maybe(p_group,p_identity_hash))
$$;

-- As before for an owner we recognise. paused = it was somebody else, so every owner added by hand who may have been it is out until the manager has asked them: rather too quiet than going on against an owner's word.
-- That holds like their own end, also when they connect LINE, leave and return, or are removed and added again, and when the group is started anew. Each time it is said counts, so that nobody lifts one they haven't seen.
-- unclear = it can't be any owner we know, so nothing has ended and the group is told that; noted = the same, but the group was told within the last ten minutes. It silences nobody: otherwise anybody could switch the helper off for everybody.
CREATE OR REPLACE FUNCTION app.owner_group_stop_said(p_channel uuid,p_group_hash text,p_identity_hash text) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE g app.owner_groups:=app.owner_group_of(p_channel,p_group_hash); r record; v_any boolean:=false;
BEGIN
 IF g.id IS NULL THEN RETURN NULL; END IF;
 FOR r IN SELECT o.id,i.user_id FROM app.b033_line_identities i CROSS JOIN LATERAL app.owner_group_owner_of(g.org_id,p_channel,i.id) AS o(id) WHERE i.line_channel_id=p_channel AND i.provider_user_hash=p_identity_hash LOOP
  PERFORM app.owner_group_stop(g.id,r.id,true,r.user_id,'line'); v_any:=true;
 END LOOP;
 -- After an answer that something has ended, the next one for whom nothing has ended is told so at once.
 IF v_any THEN UPDATE app.owner_groups x SET unclear_told_at=NULL WHERE x.id=g.id AND x.unclear_told_at IS NOT NULL; RETURN 'stopped'; END IF;
 FOR r IN SELECT c.id,c.user_id FROM app.owner_group_hand_maybe(g.id,p_identity_hash) AS m(id) JOIN public.contacts c ON c.org_id=g.org_id AND c.id=m.id ORDER BY c.id LOOP
  v_any:=true;
  INSERT INTO app.owner_group_stops AS s (org_id,contact_id,user_id,line_channel_id,group_hash,asked) VALUES(g.org_id,r.id,r.user_id,g.line_channel_id,g.group_hash,true)
   ON CONFLICT (contact_id,line_channel_id,group_hash) DO UPDATE SET stopped_at=clock_timestamp(),user_id=coalesce(excluded.user_id,s.user_id) WHERE s.asked;
  IF FOUND THEN PERFORM app.owner_group_hand_log(g.id,r.id,'owner_group_stop_asked',NULL); END IF;
 END LOOP;
 IF v_any THEN UPDATE app.owner_groups x SET unclear_told_at=NULL WHERE x.id=g.id AND x.unclear_told_at IS NOT NULL; RETURN 'paused'; END IF;
 UPDATE app.owner_groups x SET unclear_at=clock_timestamp() WHERE x.id=g.id;
 RETURN CASE WHEN g.unclear_told_at>clock_timestamp()-interval '10 minutes' THEN 'noted' ELSE 'unclear' END;
END $$;
-- LINE has taken the reply that nothing has ended. Only now do the ten minutes begin, and only now is it logged, so that nobody can fill the log.
CREATE FUNCTION app.owner_group_unclear_told(p_channel uuid,p_group_hash text) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE g app.owner_groups:=app.owner_group_of(p_channel,p_group_hash);
BEGIN
 IF g.id IS NULL OR g.unclear_told_at>clock_timestamp()-interval '10 minutes' THEN RETURN; END IF;
 UPDATE app.owner_groups x SET unclear_told_at=clock_timestamp() WHERE x.id=g.id;
 PERFORM app.owner_group_hand_log(g.id,NULL,'owner_group_stop_unclear',NULL);
END $$;

-- Private. One line in the log: which owner, and with the adding that they had been told.
CREATE FUNCTION app.owner_group_hand_log(p_group uuid,p_contact uuid,p_event text,p_user uuid) RETURNS void
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 INSERT INTO public.audit_log(org_id,actor_user_id,actor_role,table_name,row_id,action,event_type,new_row)
  SELECT g.org_id,p_user,CASE WHEN p_user IS NULL THEN 'app' ELSE 'authenticated' END,'owner_groups',g.id::text,'update',p_event,
   jsonb_build_object('contact',p_contact)||CASE WHEN p_event='owner_group_owner_added' THEN '{"informed":true}'::jsonb ELSE '{}'::jsonb END FROM app.owner_groups g WHERE g.id=p_group
$$;

-- 「新增屋主」. The manager says that this owner is in the group and has been told. ok = it is so now; not_told = that wasn't said; stopped = the owner ended it, and only they take it back; known = LINE shows them there, so nothing has to be added;
-- paused = it is there and waits for the manager's word, which has its own button: added before, or somebody had asked for the end; missing = the group or the owner isn't there any more.
CREATE FUNCTION app.owner_group_hand_add(p_org uuid,p_group uuid,p_contact uuid,p_told boolean) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE uid uuid:=app.owner_group_may(p_org); g app.owner_groups;
BEGIN
 IF p_told IS NOT TRUE THEN RETURN 'not_told'; END IF;
 SELECT x.* INTO g FROM app.owner_groups x WHERE x.org_id=p_org AND x.id=p_group AND x.ended_at IS NULL FOR UPDATE;
 IF g.id IS NULL OR app.owner_group_owner_now(p_org,p_contact) IS NOT TRUE THEN RETURN 'missing'; END IF;
 IF app.owner_group_own_end(g.id,p_contact) THEN RETURN 'stopped'; END IF;
 -- Pressed twice.
 IF EXISTS (SELECT 1 FROM app.owner_group_hand h WHERE h.group_id=g.id AND h.contact_id=p_contact) THEN RETURN CASE WHEN app.owner_group_hand_off(g.id,p_contact) IS NULL THEN 'ok' ELSE 'paused' END; END IF;
 IF EXISTS (SELECT 1 FROM app.owner_group_linked(g.id) l WHERE l.contact_id=p_contact) THEN RETURN 'known'; END IF;
 INSERT INTO app.owner_group_hand(group_id,org_id,contact_id,informed_by) VALUES(g.id,p_org,p_contact,uid);
 PERFORM app.owner_group_hand_log(g.id,p_contact,'owner_group_owner_added',uid);
 -- The next message there brings the notice again.
 PERFORM app.owner_group_joined(g.line_channel_id,g.group_hash);
 RETURN CASE WHEN app.owner_group_hand_off(g.id,p_contact) IS NULL THEN 'ok' ELSE 'paused' END;
END $$;

-- 「仍在群組中」 (p_keep) and 「移除」 for an owner added by hand. An owner whom LINE shows there goes only by leaving or by their own end.
-- p_seen = what app.owner_group_list said about this entry. changed = somebody has left or asked for the end since, so the manager looks again first.
-- 「移除」 lifts no request to end it: that goes on without the entry, and stays on the page until the manager has asked the owner.
CREATE FUNCTION app.owner_group_hand_keep(p_org uuid,p_group uuid,p_contact uuid,p_keep boolean,p_seen text) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE uid uuid:=app.owner_group_may(p_org); v_now text;
BEGIN
 PERFORM 1 FROM app.owner_groups x WHERE x.org_id=p_org AND x.id=p_group AND x.ended_at IS NULL FOR UPDATE;
 IF NOT FOUND OR p_keep IS NULL THEN RETURN 'missing'; END IF;
 v_now:=coalesce(app.owner_group_hand_seen(p_group,p_contact),'none');
 -- Removed already is removed, and a request without an entry has nothing to remove.
 IF v_now LIKE 'none%' OR (v_now LIKE 'request%' AND NOT p_keep) THEN RETURN CASE WHEN p_keep THEN 'missing' ELSE 'ok' END; END IF;
 -- Pressed twice, or lifted by the owner meanwhile: nothing is left to lift.
 IF p_seen IS DISTINCT FROM v_now THEN RETURN CASE WHEN p_keep AND v_now LIKE 'on%' THEN 'ok' ELSE 'changed' END; END IF;
 IF p_keep THEN
  UPDATE app.owner_group_hand x SET confirmed_at=clock_timestamp(),paused_at=NULL WHERE x.group_id=p_group AND x.contact_id=p_contact;
  -- What somebody asked, never what the owner ended themselves.
  DELETE FROM app.owner_group_stops s USING app.owner_groups g,public.contacts c WHERE g.id=p_group AND c.org_id=g.org_id AND c.id=p_contact AND s.asked
   AND s.org_id=g.org_id AND s.line_channel_id=g.line_channel_id AND s.group_hash=g.group_hash AND (s.contact_id=c.id OR s.user_id=c.user_id);
 ELSE DELETE FROM app.owner_group_hand x WHERE x.group_id=p_group AND x.contact_id=p_contact; END IF;
 PERFORM app.owner_group_hand_log(p_group,p_contact,CASE WHEN p_keep THEN 'owner_group_owner_confirmed' ELSE 'owner_group_owner_removed' END,uid);
 RETURN 'ok';
END $$;

-- Private. When somebody last asked for the end in this LINE group whom we couldn't take for any owner, as the page shows it and as a press is compared with it. Also from before the group was started anew. NULL = nobody, or a manager has said that it is dealt with.
CREATE FUNCTION app.owner_group_unclear(p_group uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT CASE WHEN max(x.unclear_at) IS NOT NULL THEN jsonb_build_object('at',max(x.unclear_at),'seen',extract(epoch FROM max(x.unclear_at))::text) END
 FROM app.owner_groups g JOIN app.owner_groups x ON x.org_id=g.org_id AND x.line_channel_id=g.line_channel_id AND x.group_hash=g.group_hash WHERE g.id=p_group
$$;
-- 「已處理」 for that. changed = somebody has asked again since the page was read. It ends nothing and brings nothing back.
CREATE FUNCTION app.owner_group_unclear_done(p_org uuid,p_group uuid,p_seen text) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE uid uuid:=app.owner_group_may(p_org); g app.owner_groups; v_now text;
BEGIN
 SELECT x.* INTO g FROM app.owner_groups x WHERE x.org_id=p_org AND x.id=p_group AND x.ended_at IS NULL FOR UPDATE;
 IF g.id IS NULL THEN RETURN 'missing'; END IF;
 v_now:=app.owner_group_unclear(g.id)->>'seen';
 IF v_now IS NULL THEN RETURN 'ok'; END IF;
 IF p_seen IS DISTINCT FROM v_now THEN RETURN 'changed'; END IF;
 UPDATE app.owner_groups x SET unclear_at=NULL WHERE x.org_id=g.org_id AND x.line_channel_id=g.line_channel_id AND x.group_hash=g.group_hash AND x.unclear_at IS NOT NULL;
 PERFORM app.owner_group_hand_log(g.id,NULL,'owner_group_stop_settled',uid);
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

-- As before, and the owners added by hand, also those who don't count at the moment and why, and whoever is only kept out by a request, also without an entry: it can silence a home they share with others. Nobody stands there twice: who is paused by hand and shown there by LINE is an owner as before. unclear = app.owner_group_unclear.
CREATE OR REPLACE FUNCTION app.owner_group_list(p_org uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 PERFORM app.owner_group_may(p_org);
 RETURN coalesce((SELECT jsonb_agg(jsonb_build_object('id',g.id,'name',g.shown_name,'startedAt',g.started_at,'silent',app.owner_group_silent(g.id),'others',app.owner_group_others(g.id),'joinedAt',g.people_joined_at,'unclear',app.owner_group_unclear(g.id),
   'owners',(SELECT coalesce(jsonb_agg(jsonb_build_object('id',c.id,'name',c.display_name,'homes',(SELECT count(DISTINCT h.property_id) FROM app.owner_group_homes(g.id) h JOIN public.property_owners po ON po.org_id=g.org_id AND po.property_id=h.property_id AND po.owner_contact_id=c.id
     JOIN public.organizations o ON o.id=g.org_id WHERE po.effective_from<=(now() AT TIME ZONE o.timezone)::date AND (po.effective_to IS NULL OR po.effective_to>(now() AT TIME ZONE o.timezone)::date))) ORDER BY c.display_name,c.id),'[]'::jsonb)
     FROM app.owner_group_linked(g.id) l JOIN public.contacts c ON c.org_id=g.org_id AND c.id=l.contact_id WHERE NOT EXISTS (SELECT 1 FROM app.owner_group_hand x WHERE x.group_id=g.id AND x.contact_id=c.id AND app.owner_group_hand_off(g.id,c.id) IS NULL)),
   'hand',(SELECT coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object('id',c.id,'name',c.display_name,'off',CASE WHEN x.group_id IS NULL THEN 'asked' ELSE app.owner_group_hand_off(g.id,c.id) END,'seen',e.seen,'informedAt',x.informed_at)) ORDER BY c.display_name,c.id),'[]'::jsonb)
     FROM public.contacts c LEFT JOIN app.owner_group_hand x ON x.group_id=g.id AND x.contact_id=c.id CROSS JOIN LATERAL (SELECT app.owner_group_hand_seen(g.id,c.id) AS seen) e
     WHERE c.org_id=g.org_id AND c.id IN (SELECT y.contact_id FROM app.owner_group_hand y WHERE y.group_id=g.id UNION SELECT k.id FROM app.owner_group_stops s JOIN public.contacts k ON k.org_id=s.org_id AND (k.id=s.contact_id OR k.user_id=s.user_id)
       WHERE s.asked AND s.org_id=g.org_id AND s.line_channel_id=g.line_channel_id AND s.group_hash=g.group_hash)
     AND CASE WHEN x.group_id IS NOT NULL THEN app.owner_group_hand_off(g.id,c.id) IS NULL OR NOT EXISTS (SELECT 1 FROM app.owner_group_linked(g.id) l WHERE l.contact_id=c.id)
      ELSE e.seen LIKE 'request%' AND EXISTS (SELECT 1 FROM public.property_owners po JOIN public.organizations o ON o.id=po.org_id JOIN public.properties pr ON pr.org_id=po.org_id AND pr.id=po.property_id AND pr.archived_at IS NULL WHERE po.org_id=g.org_id AND po.owner_contact_id=c.id
       AND po.effective_from<=(now() AT TIME ZONE o.timezone)::date AND (po.effective_to IS NULL OR po.effective_to>(now() AT TIME ZONE o.timezone)::date)) END)) ORDER BY g.started_at DESC,g.id)
  FROM app.owner_groups g WHERE g.org_id=p_org AND g.ended_at IS NULL),'[]'::jsonb);
END $$;

REVOKE ALL ON FUNCTION app.owner_group_own_end(uuid,uuid), app.owner_group_hand_maybe(uuid,text), app.owner_group_hand_off(uuid,uuid), app.owner_group_hand_seen(uuid,uuid), app.owner_group_hand_log(uuid,uuid,text,uuid), app.owner_group_hand_add(uuid,uuid,uuid,boolean), app.owner_group_hand_keep(uuid,uuid,uuid,boolean,text), app.owner_group_addable(uuid), app.owner_group_unclear(uuid), app.owner_group_unclear_done(uuid,uuid,text), app.owner_group_unclear_told(uuid,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.owner_group_hand_add(uuid,uuid,uuid,boolean), app.owner_group_hand_keep(uuid,uuid,uuid,boolean,text), app.owner_group_addable(uuid), app.owner_group_unclear_done(uuid,uuid,text) TO authenticated;
GRANT EXECUTE ON FUNCTION app.owner_group_unclear_told(uuid,text) TO service_role;
COMMIT;
