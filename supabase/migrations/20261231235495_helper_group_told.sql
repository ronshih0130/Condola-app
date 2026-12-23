-- PLT-60/PLT-69 (Ron 2026-12-22): tenants are not asked to choose between AI and the form any more. Instead the group is told,
-- before the helper reads anything, that an outside AI service handles its messages. Told = LINE accepted a reply with the
-- notice in exactly this group. Only words sent after that are read.
-- Additive: three columns, four functions, and new bodies for app.helper_turn, app.helper_draft_begin and app.helper_purge (same
-- signature, owner and grants). The app version before this one passes its consent version and keeps working by consent. No row is changed;
-- app.helper_consents stays, and an earlier 「改用自行填寫」 is still respected.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';

ALTER TABLE app.helper_group_setups
 ADD COLUMN ai_told_group text CHECK (ai_told_group ~ '^[0-9a-f]{64}$'),
 ADD COLUMN ai_told_version text CHECK (ai_told_version ~ '^[a-z0-9.-]{1,40}$'),
 ADD COLUMN ai_told_at timestamptz,
 ADD CONSTRAINT helper_group_setups_ai_told CHECK (num_nulls(ai_told_group,ai_told_version,ai_told_at) IN (0,3));

-- Private. The newest choice of the time when there was one is 「改用自行填寫」: this person's words are not read.
CREATE FUNCTION app.helper_declined(p_org uuid,p_user uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT coalesce((SELECT c.choice='manual' FROM app.helper_consents c WHERE c.org_id=p_org AND c.user_id=p_user
  ORDER BY c.created_at DESC,c.id DESC LIMIT 1),false)
$$;

-- Private. From when on this person's words in the linked group may be read, or NULL.
CREATE FUNCTION app.helper_reads_from(p_setup uuid,p_user uuid,p_version text) RETURNS timestamptz
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT CASE WHEN app.helper_declined(s.org_id,p_user) THEN NULL
   WHEN s.ai_told_group=s.group_hash AND s.ai_told_version=p_version THEN s.ai_told_at
   ELSE app.helper_consented_at(s.org_id,p_user,p_version) END
 FROM app.helper_group_setups s WHERE s.id=p_setup
$$;

-- Private. The group has not been told in this version, and telling it would change something for this person.
CREATE FUNCTION app.helper_must_tell(p_setup uuid,p_user uuid,p_version text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT coalesce((SELECT NOT app.helper_declined(s.org_id,p_user) AND app.helper_reads_from(s.id,p_user,p_version) IS NULL
  FROM app.helper_group_setups s WHERE s.id=p_setup),false)
$$;

-- LINE accepted a reply with the notice in this group: the linked group, or the one that was just greeted and is not linked yet.
-- The first time counts. A phrase redeemed in another group than the greeted one does not count as told.
CREATE FUNCTION app.helper_group_told(p_channel uuid,p_group_hash text,p_version text) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE r record;
BEGIN
 UPDATE app.helper_group_setups s SET ai_told_group=p_group_hash,ai_told_version=p_version,ai_told_at=clock_timestamp()
  WHERE s.line_channel_id=p_channel AND s.ended_at IS NULL AND s.expires_at>clock_timestamp()
   AND (s.group_hash=p_group_hash OR (s.used_at IS NULL AND s.greeted_at IS NOT NULL))
   AND (s.ai_told_group,s.ai_told_version) IS DISTINCT FROM (p_group_hash,p_version)
  RETURNING s.id,s.org_id INTO r;
 IF r.id IS NULL THEN RETURN false; END IF;
 INSERT INTO public.audit_log(org_id,actor_role,table_name,row_id,action,event_type,new_row)
  VALUES(r.org_id,'app','helper_group_setups',r.id::text,'update','helper_group_ai_told',jsonb_build_object('version',p_version));
 RETURN true;
END $$;

-- One tenant turn: may the words be read, must the group be told first, and the open draft. NULL for everyone but the group's own tenant.
CREATE OR REPLACE FUNCTION app.helper_turn(p_channel uuid,p_group_hash text,p_identity_hash text,p_message_hash text,p_version text,p_at timestamptz) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE r record; d app.helper_drafts; v_reads boolean;
BEGIN
 -- Whoever speaks: drafts that ran out lose their words now.
 PERFORM app.helper_drafts_expire();
 SELECT * INTO r FROM app.helper_group_reporter(p_channel,p_group_hash,p_identity_hash);
 IF r.setup_id IS NULL THEN RETURN NULL; END IF;
 -- The dates again: a draft that another call holds right now is skipped by the line above.
 SELECT x.* INTO d FROM app.helper_drafts x WHERE x.setup_id=r.setup_id AND x.user_id=r.user_id AND x.closed_at IS NULL
  AND x.expires_at>clock_timestamp() AND coalesce(x.question_expires_at>clock_timestamp(),true);
 -- Words sent before the group was told are not read.
 v_reads:=coalesce(app.helper_reads_from(r.setup_id,r.user_id,p_version)<=p_at,false);
 RETURN jsonb_build_object('place',app.helper_place(r.org_id,r.lease_id),
  -- 'agreed' is the same answer under its old name, for the app version before this one.
  'reads',v_reads,'agreed',v_reads,'tell',app.helper_must_tell(r.setup_id,r.user_id,p_version),
  'draft',CASE WHEN d.id IS NOT NULL THEN jsonb_build_object('id',d.id,'version',d.version,'state',d.state,
    'fields',jsonb_build_object('item',d.item,'symptom',d.symptom,'started',d.started,'slots',to_jsonb(d.slots)),
    'presented',coalesce(d.presented_at<=p_at,false),
    'hasMessage',EXISTS (SELECT 1 FROM app.helper_draft_sources s WHERE s.draft_id=d.id AND s.message_hash=p_message_hash)) END);
END $$;

CREATE OR REPLACE FUNCTION app.helper_draft_begin(p_channel uuid,p_group_hash text,p_identity_hash text,p_message_hash text,p_body text,
 p_version text,p_at timestamptz,p_edit boolean) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE r record; prev app.helper_drafts; v_id uuid; v_keep jsonb:='[]'::jsonb; v_text text;
BEGIN
 SELECT * INTO r FROM app.helper_group_reporter(p_channel,p_group_hash,p_identity_hash);
 IF r.setup_id IS NULL THEN RETURN NULL; END IF;
 -- The setup row serializes the drafts and unsends of one group. Lock order everywhere: setup, then draft.
 PERFORM 1 FROM app.helper_group_setups s WHERE s.id=r.setup_id AND s.ended_at IS NULL FOR NO KEY UPDATE;
 IF NOT FOUND OR coalesce(app.helper_reads_from(r.setup_id,r.user_id,p_version)<=p_at,false) IS NOT TRUE THEN RETURN NULL; END IF;
 IF EXISTS (SELECT 1 FROM app.helper_gone_messages g WHERE g.setup_id=r.setup_id AND g.message_hash=p_message_hash) THEN RETURN NULL; END IF;
 SELECT x.* INTO prev FROM app.helper_drafts x WHERE x.setup_id=r.setup_id AND x.user_id=r.user_id AND x.closed_at IS NULL FOR UPDATE;
 IF p_edit THEN
  IF prev.id IS NULL OR prev.expires_at<=clock_timestamp() OR NOT EXISTS (SELECT 1 FROM app.helper_draft_sources s WHERE s.draft_id=prev.id AND s.message_hash=p_message_hash AND s.said_at<=p_at) THEN RETURN NULL; END IF;
  SELECT jsonb_agg(jsonb_build_object('h',s.message_hash,'p',s.seq,'b',CASE WHEN s.message_hash=p_message_hash THEN p_body ELSE s.body END,
    't',CASE WHEN s.message_hash=p_message_hash THEN p_at ELSE s.said_at END))
   INTO v_keep FROM app.helper_draft_sources s WHERE s.draft_id=prev.id;
 ELSE v_keep:=jsonb_build_array(jsonb_build_object('h',p_message_hash,'p',1,'b',p_body,'t',p_at));
 END IF;
 IF prev.id IS NOT NULL THEN PERFORM app.helper_draft_close(prev.id,'replaced'); END IF;
 INSERT INTO app.helper_drafts(org_id,lease_id,setup_id,user_id,expires_at)
  VALUES(r.org_id,r.lease_id,r.setup_id,r.user_id,least(now()+interval '24 hours',r.ends_at)) RETURNING id INTO v_id;
 INSERT INTO app.helper_draft_sources(draft_id,message_hash,seq,body,said_at)
  SELECT v_id,k->>'h',(k->>'p')::integer,k->>'b',(k->>'t')::timestamptz FROM jsonb_array_elements(v_keep) k;
 SELECT string_agg(x.body,E'\n' ORDER BY x.seq) INTO v_text FROM app.helper_draft_sources x WHERE x.draft_id=v_id;
 RETURN jsonb_build_object('id',v_id,'version',1,'text',v_text);
END $$;

-- A draft's words live at most a day, also in a group where nobody writes again. This runs once a night (03:00 in Taiwan), so it
-- ends every open draft: one left for the next night would be older than 24 hours by then.
CREATE OR REPLACE FUNCTION app.helper_purge() RETURNS integer
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE r record; n integer; total integer;
BEGIN
 total:=app.helper_drafts_expire();
 FOR r IN SELECT d.id FROM app.helper_drafts d WHERE d.closed_at IS NULL ORDER BY d.id FOR UPDATE SKIP LOCKED LOOP
  PERFORM app.helper_draft_close(r.id,'expired'); total:=total+1;
 END LOOP;
 DELETE FROM app.helper_quiet q WHERE q.until<now(); GET DIAGNOSTICS n=ROW_COUNT; total:=total+n;
 DELETE FROM app.helper_gone_messages g WHERE g.created_at<now()-interval '2 days'; GET DIAGNOSTICS n=ROW_COUNT; total:=total+n;
 DELETE FROM app.helper_drafts d WHERE d.closed_at<now()-interval '7 days'; GET DIAGNOSTICS n=ROW_COUNT; total:=total+n;
 DELETE FROM app.helper_group_setups s WHERE s.expires_at<now()-interval '7 days'; GET DIAGNOSTICS n=ROW_COUNT; total:=total+n;
 DELETE FROM app.helper_urgent_events e WHERE e.created_at<now()-interval '31 days'; GET DIAGNOSTICS n=ROW_COUNT;
 RETURN total+n;
END $$;

REVOKE ALL ON FUNCTION app.helper_declined(uuid,uuid), app.helper_reads_from(uuid,uuid,text), app.helper_must_tell(uuid,uuid,text),
 app.helper_group_told(uuid,text,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.helper_group_told(uuid,text,text) TO service_role;
COMMIT;
