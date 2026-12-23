-- PLT-78-AC1…AC4 (Ron 2026-12-22): the helper's buttons post a sentence that names its repair, every linked tenant of the lease is
-- served, a newcomer is told, and the group pauses while somebody of another party is in it.
-- A sentence is matched by its keyed hash only (app.helper_draft_cards); the words themselves are not kept.
-- Still one function creates the repair: app.helper_draft_confirm, unchanged, reached through the handle of the card.
-- Additive: two tables, three columns, new functions, and new bodies for app.helper_drafts_expire, app.helper_group_reporter, app.helper_my_setup,
-- app.helper_turn, app.helper_draft_begin, app.helper_draft_advance, app.helper_draft_drop, app.helper_form_read and app.helper_form_sent (same signature, owner and grants).
-- The app version before this one keeps working. No row is changed.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';

-- One row per sentence of a draft. The same sentence again on a newer card of that draft belongs to the newer card.
CREATE TABLE app.helper_draft_cards (
 draft_id uuid NOT NULL REFERENCES app.helper_drafts(id) ON DELETE CASCADE,
 sentence_hash text NOT NULL CHECK (sentence_hash ~ '^[0-9a-f]{64}$'),
 act text NOT NULL CHECK (act IN ('send','drop','weekday_day','weekday_evening','weekend')),
 version integer NOT NULL,
 handle_hash text REFERENCES app.helper_draft_handles(handle_hash) ON DELETE CASCADE,
 PRIMARY KEY (draft_id,sentence_hash),
 CHECK ((act='send')=(handle_hash IS NOT NULL))
);
CREATE INDEX helper_draft_cards_sentence ON app.helper_draft_cards(sentence_hash);
CREATE INDEX helper_draft_cards_handle ON app.helper_draft_cards(handle_hash);
ALTER TABLE app.helper_draft_cards ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON app.helper_draft_cards FROM PUBLIC,anon,authenticated,service_role;

-- A time chosen with a button: a newer choice replaces it.
ALTER TABLE app.helper_draft_sources ADD COLUMN chosen boolean NOT NULL DEFAULT false;
ALTER TABLE app.helper_group_setups
 -- The group that got the joining message for this phrase.
 ADD COLUMN greeted_hash text CHECK (greeted_hash ~ '^[0-9a-f]{64}$'),
 -- Goes up when somebody joins: a notice composed before that does not count as told, however late LINE's answer is noted.
 ADD COLUMN told_round integer NOT NULL DEFAULT 0;
-- People of another party: when LINE says they were last seen in the group, and when they last left it. Both are LINE's own times, so the order in
-- which we handle the two does not matter. The group is paused as long as one of them is in it (app.helper_group_paused).
CREATE TABLE app.helper_group_outsiders (
 setup_id uuid NOT NULL REFERENCES app.helper_group_setups(id) ON DELETE CASCADE,
 identity_id uuid NOT NULL REFERENCES app.b033_line_identities(id) ON DELETE CASCADE,
 seen_at timestamptz NOT NULL DEFAULT '-infinity',
 left_at timestamptz NOT NULL DEFAULT '-infinity',
 PRIMARY KEY (setup_id,identity_id)
);
CREATE INDEX helper_group_outsiders_identity ON app.helper_group_outsiders(identity_id);
ALTER TABLE app.helper_group_outsiders ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON app.helper_group_outsiders FROM PUBLIC,anon,authenticated,service_role;

-- Private. As before, but the buttons of the time question work as long as their card, a day. Typed answers still count for an hour
-- only: app.helper_turn and app.helper_draft_answer keep looking at question_expires_at.
CREATE OR REPLACE FUNCTION app.helper_drafts_expire() RETURNS integer
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE r record; n integer:=0;
BEGIN
 FOR r IN SELECT d.id FROM app.helper_drafts d WHERE d.closed_at IS NULL
   AND (d.expires_at<=clock_timestamp() OR (d.state='ask_symptom' AND d.question_expires_at<=clock_timestamp()))
   ORDER BY d.id FOR UPDATE SKIP LOCKED LOOP
  PERFORM app.helper_draft_close(r.id,'expired'); n:=n+1;
 END LOOP;
 RETURN n;
END $$;

-- Private. The company's own people.
CREATE FUNCTION app.helper_is_staff(p_org uuid,p_identity_hash text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT EXISTS (SELECT 1 FROM app.b033_line_identities i JOIN public.org_members m ON m.user_id=i.user_id AND m.org_id=p_org AND m.status::text='active'
   WHERE i.provider_user_hash=p_identity_hash AND i.status='linked' AND i.unlinked_at IS NULL)
  OR EXISTS (SELECT 1 FROM app.line_identity_owners o JOIN app.staff_line_bindings b ON b.owner_id=o.id AND b.org_id=p_org AND b.state='linked'
   JOIN public.org_members m ON m.org_id=b.org_id AND m.id=b.member_id AND m.status::text='active' WHERE o.provider_user_hash=p_identity_hash AND o.state='active')
$$;

-- Private. A vendor, an owner, or a tenant of another lease of this company: someone who must not read this lease's repairs.
CREATE FUNCTION app.helper_is_outsider(p_setup uuid,p_identity uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT EXISTS (SELECT 1 FROM app.helper_group_setups s JOIN app.b033_line_identities i ON i.id=p_identity AND i.status='linked' AND i.unlinked_at IS NULL
   JOIN public.line_account_links k ON k.login_identity_id=i.id AND k.org_id=s.org_id AND k.status::text='linked' AND k.unlinked_at IS NULL
  WHERE s.id=p_setup AND NOT app.helper_is_staff(s.org_id,i.provider_user_hash)
   AND (i.persona IN ('vendor','owner')
    OR (NOT EXISTS (SELECT 1 FROM public.lease_parties p WHERE p.org_id=s.org_id AND p.lease_id=s.lease_id AND p.contact_id=k.contact_id)
     AND EXISTS (SELECT 1 FROM public.lease_parties p JOIN public.leases l ON l.org_id=p.org_id AND l.id=p.lease_id AND l.status::text='active'
      WHERE p.org_id=s.org_id AND p.contact_id=k.contact_id))))
$$;

-- Private. Asked again every time, so the pause ends by itself when nobody of them is of another party any more.
CREATE FUNCTION app.helper_group_paused(p_setup uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT EXISTS (SELECT 1 FROM app.helper_group_outsiders o WHERE o.setup_id=p_setup AND o.seen_at>o.left_at AND app.helper_is_outsider(p_setup,o.identity_id))
$$;

-- Private. The live linked group, paused or not.
CREATE FUNCTION app.helper_live_setup(p_channel uuid,p_group_hash text) RETURNS TABLE(setup_id uuid,org_id uuid)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT s.id,s.org_id FROM app.helper_group_setups s WHERE s.line_channel_id=p_channel AND s.group_hash=p_group_hash AND s.used_at IS NOT NULL
  AND s.ended_at IS NULL AND s.expires_at>clock_timestamp() AND app.helper_group_lease_ok(s.org_id,s.lease_id,p_channel)
$$;

-- Private. Any tenant of the group's lease whose own LINE identity is linked (Ron 2026-12-22), checked again at every call.
CREATE OR REPLACE FUNCTION app.helper_group_reporter(p_channel uuid,p_group_hash text,p_identity_hash text)
RETURNS TABLE(setup_id uuid,org_id uuid,lease_id uuid,user_id uuid,contact_id uuid,ends_at timestamptz)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT s.id,s.org_id,s.lease_id,i.user_id,t.contact,s.expires_at
 FROM app.helper_group_setups s JOIN app.b033_line_identities i ON i.line_channel_id=s.line_channel_id AND i.provider_user_hash=p_identity_hash
  CROSS JOIN LATERAL (SELECT app.helper_group_tenant(s.org_id,s.lease_id,p_channel,i.id) AS contact) t
 WHERE s.line_channel_id=p_channel AND s.group_hash=p_group_hash AND s.used_at IS NOT NULL AND s.ended_at IS NULL
  AND s.expires_at>clock_timestamp() AND app.helper_group_lease_ok(s.org_id,s.lease_id,p_channel) AND t.contact IS NOT NULL
  AND NOT app.helper_group_paused(s.id)
$$;

CREATE OR REPLACE FUNCTION app.helper_my_setup(p_org uuid) RETURNS TABLE(setup_id uuid,lease_id uuid,user_id uuid)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT s.id,s.lease_id,i.user_id FROM app.helper_group_setups s JOIN app.b033_line_identities i ON i.line_channel_id=s.line_channel_id
 WHERE i.user_id=auth.uid() AND s.org_id=p_org AND current_setting('app.active_org_id',true)=p_org::text
  AND s.used_at IS NOT NULL AND s.ended_at IS NULL AND s.expires_at>clock_timestamp()
  AND app.helper_group_lease_ok(s.org_id,s.lease_id,s.line_channel_id)
  AND app.helper_group_tenant(s.org_id,s.lease_id,s.line_channel_id,i.id) IS NOT NULL
 ORDER BY s.used_at DESC LIMIT 1
$$;

-- Someone who is not a tenant of the lease wrote, or LINE did not say who (p_identity_hash NULL). NULL = not a linked group.
-- outsider = one more person the group is paused for; paused = it already was; staff; unknown = 「要建立報修嗎？」 is all they get.
CREATE FUNCTION app.helper_speaker(p_channel uuid,p_group_hash text,p_identity_hash text,p_at timestamptz) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE s record; v_identity uuid; v_before boolean; v_now boolean;
BEGIN
 SELECT * INTO s FROM app.helper_live_setup(p_channel,p_group_hash);
 IF s.setup_id IS NULL THEN RETURN NULL; END IF;
 SELECT i.id INTO v_identity FROM app.b033_line_identities i WHERE i.line_channel_id=p_channel AND i.provider_user_hash=p_identity_hash;
 IF v_identity IS NOT NULL AND app.helper_is_outsider(s.setup_id,v_identity) THEN
  SELECT o.seen_at>o.left_at INTO v_before FROM app.helper_group_outsiders o WHERE o.setup_id=s.setup_id AND o.identity_id=v_identity;
  INSERT INTO app.helper_group_outsiders AS o (setup_id,identity_id,seen_at) VALUES(s.setup_id,v_identity,p_at)
   ON CONFLICT (setup_id,identity_id) DO UPDATE SET seen_at=greatest(o.seen_at,excluded.seen_at) RETURNING o.seen_at>o.left_at INTO v_now;
  -- Already paused for them, or they have left since they wrote this: silence either way.
  IF coalesce(v_before,false) OR NOT v_now THEN RETURN 'paused'; END IF;
  INSERT INTO public.audit_log(org_id,actor_role,table_name,row_id,action,event_type)
   VALUES(s.org_id,'app','helper_group_setups',s.setup_id::text,'update','helper_group_paused');
  RETURN 'outsider';
 END IF;
 RETURN CASE WHEN app.helper_group_paused(s.setup_id) THEN 'paused' WHEN app.helper_is_staff(s.org_id,p_identity_hash) THEN 'staff' ELSE 'unknown' END;
END $$;

-- The joining message, once per phrase as before; it also remembers which group got it.
CREATE FUNCTION app.helper_group_greet(p_channel uuid,p_group_hash text) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
BEGIN
 IF NOT app.helper_group_join_ready(p_channel) THEN RETURN false; END IF;
 UPDATE app.helper_group_setups s SET greeted_hash=p_group_hash WHERE s.line_channel_id=p_channel AND s.used_at IS NULL AND s.ended_at IS NULL;
 RETURN true;
END $$;

-- People joined. linked = send the welcome: until LINE has taken it, nothing in the group is read. waiting = not set up yet, but this
-- group got the joining message, so they get it too. NULL = say nothing (another group, or paused, also because of one of them).
CREATE FUNCTION app.helper_group_joined(p_channel uuid,p_group_hash text,p_identities text[],p_at timestamptz) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE s record; v_hash text;
BEGIN
 -- Also while the helper is switched off or the lease is not ready: when it goes on, they have to be told first.
 UPDATE app.helper_group_setups x SET ai_told_version=NULL,ai_told_at=NULL,told_round=x.told_round+1
  WHERE x.line_channel_id=p_channel AND x.group_hash=p_group_hash AND x.used_at IS NOT NULL AND x.ended_at IS NULL;
 SELECT * INTO s FROM app.helper_live_setup(p_channel,p_group_hash);
 IF s.setup_id IS NOT NULL THEN
  FOREACH v_hash IN ARRAY coalesce(p_identities,'{}') LOOP PERFORM app.helper_speaker(p_channel,p_group_hash,v_hash,p_at); END LOOP;
  RETURN CASE WHEN NOT app.helper_group_paused(s.setup_id) THEN 'linked' END;
 END IF;
 RETURN CASE WHEN EXISTS (SELECT 1 FROM app.helper_group_setups x WHERE x.line_channel_id=p_channel AND x.greeted_hash=p_group_hash AND x.used_at IS NULL
   AND x.ended_at IS NULL AND x.expires_at>clock_timestamp() AND x.failed_attempts<5 AND app.helper_group_lease_ok(x.org_id,x.lease_id,p_channel)) THEN 'waiting' END;
END $$;

-- People left. The group goes on when nobody of another party is left in it. LINE may repeat this after they came back: only what was seen before counts.
CREATE FUNCTION app.helper_group_parted(p_channel uuid,p_group_hash text,p_identities text[],p_at timestamptz) RETURNS void
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
 INSERT INTO app.helper_group_outsiders AS o (setup_id,identity_id,left_at)
  SELECT s.id,i.id,p_at FROM app.helper_group_setups s JOIN app.b033_line_identities i ON i.line_channel_id=s.line_channel_id AND i.provider_user_hash=ANY(p_identities)
  WHERE s.line_channel_id=p_channel AND s.group_hash=p_group_hash AND s.used_at IS NOT NULL AND s.ended_at IS NULL
   AND (app.helper_is_outsider(s.id,i.id) OR EXISTS (SELECT 1 FROM app.helper_group_outsiders x WHERE x.setup_id=s.id AND x.identity_id=i.id))
 ON CONFLICT (setup_id,identity_id) DO UPDATE SET left_at=greatest(o.left_at,excluded.left_at)
$$;

-- Asked just before a reply with the notice, and given back when LINE has accepted it.
CREATE FUNCTION app.helper_notice_round(p_channel uuid,p_group_hash text) RETURNS integer
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT s.told_round FROM app.helper_group_setups s WHERE s.line_channel_id=p_channel AND s.group_hash=p_group_hash AND s.used_at IS NOT NULL AND s.ended_at IS NULL
$$;

-- LINE accepted a reply with the notice in this linked group. The first time counts, and only if nobody joined since it was composed.
CREATE FUNCTION app.helper_group_told(p_channel uuid,p_group_hash text,p_version text,p_round integer) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE r record;
BEGIN
 UPDATE app.helper_group_setups s SET ai_told_version=p_version,ai_told_at=clock_timestamp()
  WHERE s.line_channel_id=p_channel AND s.group_hash=p_group_hash AND s.used_at IS NOT NULL AND s.ended_at IS NULL AND s.expires_at>clock_timestamp()
   AND s.ai_told_version IS DISTINCT FROM p_version AND s.told_round=p_round
  RETURNING s.id,s.org_id INTO r;
 IF r.id IS NULL THEN RETURN false; END IF;
 INSERT INTO public.audit_log(org_id,actor_role,table_name,row_id,action,event_type,new_row)
  VALUES(r.org_id,'app','helper_group_setups',r.id::text,'update','helper_group_ai_told',jsonb_build_object('version',p_version));
 RETURN true;
END $$;

-- As before, and: gone = the message was taken back already; late = the open time question after its hour.
CREATE OR REPLACE FUNCTION app.helper_turn(p_channel uuid,p_group_hash text,p_identity_hash text,p_message_hash text,p_version text,p_at timestamptz) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE r record; d app.helper_drafts; v_reads boolean; v_gone boolean; v_draft jsonb;
BEGIN
 -- Whoever speaks: drafts that ran out lose their words now.
 PERFORM app.helper_drafts_expire();
 SELECT * INTO r FROM app.helper_group_reporter(p_channel,p_group_hash,p_identity_hash);
 IF r.setup_id IS NULL THEN RETURN NULL; END IF;
 -- The dates again: a draft that another call holds right now is skipped by the line above.
 SELECT x.* INTO d FROM app.helper_drafts x WHERE x.setup_id=r.setup_id AND x.user_id=r.user_id AND x.closed_at IS NULL
  AND x.expires_at>clock_timestamp() AND (x.state='ask_time' OR coalesce(x.question_expires_at>clock_timestamp(),true));
 -- Words sent before the group was told are not read.
 v_reads:=coalesce(app.helper_reads_from(r.setup_id,r.user_id,p_version)<=p_at,false);
 v_gone:=EXISTS (SELECT 1 FROM app.helper_gone_messages g WHERE g.setup_id=r.setup_id AND g.message_hash=p_message_hash);
 IF d.id IS NOT NULL THEN v_draft:=jsonb_build_object('id',d.id,'version',d.version,'state',d.state,
    'fields',jsonb_build_object('item',d.item,'symptom',d.symptom,'started',d.started,'slots',to_jsonb(d.slots)),
    'presented',coalesce(d.presented_at<=p_at,false),
    'hasMessage',EXISTS (SELECT 1 FROM app.helper_draft_sources s WHERE s.draft_id=d.id AND s.message_hash=p_message_hash)); END IF;
 RETURN jsonb_build_object('place',app.helper_place(r.org_id,r.lease_id),
  -- 'agreed' is the same answer under its old name, for the app version before this one.
  'reads',v_reads,'agreed',v_reads,'tell',app.helper_must_tell(r.setup_id,r.user_id,p_version),
  -- late = the hour for a typed answer is over; the buttons of the question still work, an edit or a new report still ends it.
  'gone',v_gone,'draft',CASE WHEN coalesce(d.question_expires_at>clock_timestamp(),true) THEN v_draft END,
  'late',CASE WHEN d.question_expires_at<=clock_timestamp() THEN v_draft END);
END $$;

-- As before, and it says whether an unsent repair was really replaced: the person may have sent it while the AI was reading.
CREATE OR REPLACE FUNCTION app.helper_draft_begin(p_channel uuid,p_group_hash text,p_identity_hash text,p_message_hash text,p_body text,
 p_version text,p_at timestamptz,p_edit boolean) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE r record; prev app.helper_drafts; v_id uuid; v_keep jsonb:='[]'::jsonb; v_text text; v_replaced boolean:=false;
BEGIN
 SELECT * INTO r FROM app.helper_group_reporter(p_channel,p_group_hash,p_identity_hash);
 IF r.setup_id IS NULL THEN RETURN NULL; END IF;
 -- The setup row serializes the drafts and unsends of one group. Lock order everywhere: setup, then draft.
 PERFORM 1 FROM app.helper_group_setups s WHERE s.id=r.setup_id AND s.ended_at IS NULL FOR NO KEY UPDATE;
 IF NOT FOUND THEN RETURN NULL; END IF;
 IF coalesce(app.helper_reads_from(r.setup_id,r.user_id,p_version)<=p_at,false) IS NOT TRUE THEN
  -- An edit that may not be read still ends the draft made from the words before it.
  IF p_edit THEN
   SELECT x.id INTO v_id FROM app.helper_drafts x WHERE x.setup_id=r.setup_id AND x.user_id=r.user_id AND x.closed_at IS NULL
    AND EXISTS (SELECT 1 FROM app.helper_draft_sources s WHERE s.draft_id=x.id AND s.message_hash=p_message_hash AND s.said_at<=p_at) FOR UPDATE;
   IF v_id IS NOT NULL THEN PERFORM app.helper_draft_close(v_id,'replaced'); END IF;
  END IF;
  RETURN NULL;
 END IF;
 IF EXISTS (SELECT 1 FROM app.helper_gone_messages g WHERE g.setup_id=r.setup_id AND g.message_hash=p_message_hash) THEN RETURN NULL; END IF;
 SELECT x.* INTO prev FROM app.helper_drafts x WHERE x.setup_id=r.setup_id AND x.user_id=r.user_id AND x.closed_at IS NULL FOR UPDATE;
 IF p_edit THEN
  IF prev.id IS NULL OR prev.expires_at<=clock_timestamp() OR NOT EXISTS (SELECT 1 FROM app.helper_draft_sources s WHERE s.draft_id=prev.id AND s.message_hash=p_message_hash AND s.said_at<=p_at) THEN RETURN NULL; END IF;
  SELECT jsonb_agg(jsonb_build_object('h',s.message_hash,'p',s.seq,'b',CASE WHEN s.message_hash=p_message_hash THEN p_body ELSE s.body END,
    't',CASE WHEN s.message_hash=p_message_hash THEN p_at ELSE s.said_at END))
   INTO v_keep FROM app.helper_draft_sources s WHERE s.draft_id=prev.id;
 ELSE v_keep:=jsonb_build_array(jsonb_build_object('h',p_message_hash,'p',1,'b',p_body,'t',p_at));
 END IF;
 IF prev.id IS NOT NULL THEN
  v_replaced:=NOT p_edit AND prev.state<>'reading' AND prev.expires_at>clock_timestamp();
  PERFORM app.helper_draft_close(prev.id,'replaced');
 END IF;
 -- An edit keeps the earlier words, so it keeps their day as well.
 INSERT INTO app.helper_drafts(org_id,lease_id,setup_id,user_id,created_at,expires_at)
  VALUES(r.org_id,r.lease_id,r.setup_id,r.user_id,CASE WHEN p_edit THEN prev.created_at ELSE now() END,
   CASE WHEN p_edit THEN prev.expires_at ELSE least(now()+interval '24 hours',r.ends_at) END) RETURNING id INTO v_id;
 INSERT INTO app.helper_draft_sources(draft_id,message_hash,seq,body,said_at)
  SELECT v_id,k->>'h',(k->>'p')::integer,k->>'b',(k->>'t')::timestamptz FROM jsonb_array_elements(v_keep) k;
 SELECT string_agg(x.body,E'\n' ORDER BY x.seq) INTO v_text FROM app.helper_draft_sources x WHERE x.draft_id=v_id;
 RETURN jsonb_build_object('id',v_id,'version',1,'text',v_text,'replaced',v_replaced);
END $$;

-- As before, but 「先不用報修」 is one person's own: it never keeps the helper quiet towards a roommate, and never ends their repair.
CREATE OR REPLACE FUNCTION app.helper_draft_advance(p_draft uuid,p_version integer,p_state text,p_item text,p_symptom text,p_started text,p_slots text[],
 p_handle_hash text,p_called boolean) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE d app.helper_drafts;
BEGIN
 IF p_state NOT IN ('ask_symptom','ask_time','review') OR (p_state='review') IS DISTINCT FROM (p_handle_hash IS NOT NULL) THEN
  RAISE EXCEPTION 'helper_state' USING ERRCODE='22023'; END IF;
 SELECT x.* INTO d FROM app.helper_drafts x WHERE x.id=p_draft FOR UPDATE;
 IF d.id IS NULL OR d.closed_at IS NOT NULL OR d.version<>p_version OR d.expires_at<=clock_timestamp() THEN RETURN false; END IF;
 IF NOT p_called AND EXISTS (SELECT 1 FROM app.helper_quiet q WHERE q.setup_id=d.setup_id AND q.until>clock_timestamp()
   AND q.about='declined:'||encode(sha256(convert_to(d.user_id::text||':'||p_item,'UTF8')),'hex')) THEN
  PERFORM app.helper_draft_close(d.id,'dropped'); RETURN false; END IF;
 UPDATE app.helper_drafts x SET state=p_state,version=x.version+1,item=p_item,symptom=p_symptom,started=p_started,slots=coalesce(p_slots,'{}'),
  question_expires_at=CASE WHEN p_state<>'review' THEN least(now()+interval '1 hour',x.expires_at) END,
  presented_at=NULL WHERE x.id=d.id;
 IF p_state='review' THEN INSERT INTO app.helper_draft_handles(handle_hash,draft_id,version) VALUES(p_handle_hash,d.id,d.version+1); END IF;
 RETURN true;
END $$;

CREATE OR REPLACE FUNCTION app.helper_draft_drop(p_draft uuid,p_version integer,p_declined boolean) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE d app.helper_drafts;
BEGIN
 SELECT x.* INTO d FROM app.helper_drafts x WHERE x.id=p_draft FOR UPDATE;
 IF d.id IS NULL OR d.closed_at IS NOT NULL OR d.version<>p_version THEN RETURN false; END IF;
 IF p_declined AND d.item IS NOT NULL THEN
  INSERT INTO app.helper_quiet(setup_id,about,until) SELECT d.setup_id,'declined:'||encode(sha256(convert_to(d.user_id::text||':'||d.item,'UTF8')),'hex'),
    (date_trunc('day',now() AT TIME ZONE o.timezone)+interval '1 day') AT TIME ZONE o.timezone FROM public.organizations o WHERE o.id=d.org_id
   ON CONFLICT (setup_id,about) DO UPDATE SET until=excluded.until;
 END IF;
 PERFORM app.helper_draft_close(d.id,'dropped');
 RETURN true;
END $$;

-- As before, but the form also opens from a time question that is older than an hour: its buttons still work, so sending the form must end it.
CREATE OR REPLACE FUNCTION app.helper_form_read(p_org uuid) RETURNS jsonb
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT jsonb_build_object('leaseId',m.lease_id,'draftId',d.id,'item',d.item,'symptom',d.symptom,'started',d.started,'slots',coalesce(to_jsonb(d.slots),'[]'::jsonb))
 FROM app.helper_my_setup(p_org) m LEFT JOIN app.helper_drafts d ON d.setup_id=m.setup_id AND d.user_id=m.user_id AND d.closed_at IS NULL
  AND d.expires_at>clock_timestamp() AND (d.state='ask_time' OR coalesce(d.question_expires_at>clock_timestamp(),true))
$$;

-- The next question or card, together with the sentences of its buttons ([{"hash","act"}]).
CREATE FUNCTION app.helper_draft_show(p_draft uuid,p_version integer,p_state text,p_item text,p_symptom text,p_started text,p_slots text[],
 p_handle_hash text,p_called boolean,p_cards jsonb) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
BEGIN
 IF NOT app.helper_draft_advance(p_draft,p_version,p_state,p_item,p_symptom,p_started,p_slots,p_handle_hash,p_called) THEN RETURN false; END IF;
 INSERT INTO app.helper_draft_cards(draft_id,sentence_hash,act,version,handle_hash)
  SELECT p_draft,c->>'hash',c->>'act',p_version+1,CASE WHEN c->>'act'='send' THEN p_handle_hash END FROM jsonb_array_elements(p_cards) c
  ON CONFLICT (draft_id,sentence_hash) DO UPDATE SET act=excluded.act,version=excluded.version,handle_hash=excluded.handle_hash;
 RETURN true;
END $$;

-- A button was tapped: its sentence came as a message. The writer's own open repair is looked for first, then their earlier ones, then
-- other people's. {"result":"unknown"} = no card has this sentence; NULL = say nothing.
CREATE FUNCTION app.helper_card_press(p_channel uuid,p_group_hash text,p_identity_hash text,p_sentence_hash text,p_message_hash text,p_at timestamptz) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='5s' AS $$
DECLARE s record; r record; c record; d app.helper_drafts; v jsonb;
BEGIN
 SELECT * INTO s FROM app.helper_live_setup(p_channel,p_group_hash);
 IF s.setup_id IS NULL OR app.helper_group_paused(s.setup_id)
  OR EXISTS (SELECT 1 FROM app.helper_gone_messages g WHERE g.setup_id=s.setup_id AND g.message_hash=p_message_hash) THEN RETURN NULL; END IF;
 SELECT * INTO r FROM app.helper_group_reporter(p_channel,p_group_hash,p_identity_hash);
 IF r.setup_id IS NULL AND p_identity_hash IS NOT NULL AND app.helper_speaker(p_channel,p_group_hash,p_identity_hash,p_at) IN ('outsider','paused') THEN RETURN NULL; END IF;
 SELECT q.*,coalesce(q.user_id=r.user_id,false) AS mine INTO c FROM (
   SELECT k.act,k.version AS shown,k.handle_hash,x.id,x.user_id,x.state,x.version,x.presented_at,x.created_at,
    x.closed_at IS NULL AND x.expires_at>clock_timestamp() AS live
   FROM app.helper_draft_cards k JOIN app.helper_drafts x ON x.id=k.draft_id WHERE k.sentence_hash=p_sentence_hash AND x.setup_id=s.setup_id) q
  ORDER BY coalesce(q.user_id=r.user_id AND q.live,false) DESC,coalesce(q.user_id=r.user_id,false) DESC,q.created_at DESC LIMIT 1;
 IF c.id IS NULL THEN RETURN '{"result":"unknown"}'::jsonb; END IF;
 IF c.state='confirmed' THEN RETURN '{"result":"already"}'::jsonb; END IF;
 -- LINE did not say who tapped: nothing is done in anybody's name, the form is offered.
 IF p_identity_hash IS NULL THEN RETURN CASE WHEN c.act<>'drop' THEN '{"result":"needs_person"}'::jsonb END; END IF;
 IF NOT c.mine THEN RETURN CASE c.act WHEN 'drop' THEN NULL WHEN 'send' THEN '{"result":"not_reporter"}'::jsonb ELSE '{"result":"not_chooser"}'::jsonb END; END IF;
 IF NOT c.live THEN RETURN CASE WHEN c.act<>'drop' THEN '{"result":"lost"}'::jsonb END; END IF;

 IF c.act='send' THEN
  IF c.shown<>c.version OR c.state<>'review' THEN RETURN '{"result":"newer"}'::jsonb; END IF;
  -- LINE gave no answer to the reply with this card, but its button was used: the caller notes that it was shown and asks again.
  IF c.presented_at IS NULL THEN RETURN jsonb_build_object('result','unshown','id',c.id,'version',c.version); END IF;
  v:=app.helper_draft_confirm(p_channel,p_group_hash,p_identity_hash,c.handle_hash,p_at);
  RETURN CASE WHEN v->>'result' IN ('changed','unsent') THEN '{"result":"lost"}'::jsonb ELSE v END;
 END IF;
 IF c.act='drop' THEN RETURN CASE WHEN app.helper_draft_drop(c.id,c.version,true) THEN '{"result":"dropped"}'::jsonb END; END IF;

 -- A time: it changes only this person's own draft. Lock order as everywhere: setup, then draft.
 PERFORM 1 FROM app.helper_group_setups x WHERE x.id=s.setup_id FOR NO KEY UPDATE;
 SELECT x.* INTO d FROM app.helper_drafts x WHERE x.id=c.id FOR UPDATE;
 IF d.closed_at IS NOT NULL OR d.expires_at<=clock_timestamp() OR d.state NOT IN ('ask_time','review') OR (d.state='review' AND d.slots=ARRAY[c.act] AND d.presented_at IS NOT NULL) THEN RETURN NULL; END IF;
 DELETE FROM app.helper_draft_sources x WHERE x.draft_id=d.id AND (x.chosen OR x.body IN ('平日白天','平日晚上','週末'));
 INSERT INTO app.helper_draft_sources(draft_id,message_hash,seq,body,said_at,chosen)
  VALUES(d.id,p_message_hash,(SELECT coalesce(max(x.seq),0)+1 FROM app.helper_draft_sources x WHERE x.draft_id=d.id),
   CASE c.act WHEN 'weekday_day' THEN '平日白天' WHEN 'weekday_evening' THEN '平日晚上' ELSE '週末' END,p_at,true) ON CONFLICT DO NOTHING;
 -- Not shown yet: if the new card cannot be saved, the same tap works again.
 UPDATE app.helper_drafts x SET version=x.version+1,presented_at=NULL WHERE x.id=d.id;
 RETURN jsonb_build_object('result','time','place',app.helper_place(r.org_id,r.lease_id),'id',d.id,'version',d.version+1,
  'fields',jsonb_build_object('item',d.item,'symptom',d.symptom,'started',d.started,'slots',jsonb_build_array(c.act)));
END $$;

-- As before, but the draft the form was opened from counts as sent, so its card answers 「此筆已送出」 instead of asking for the repair again.
CREATE OR REPLACE FUNCTION app.helper_form_sent(p_lease uuid,p_draft uuid) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='5s' AS $$
DECLARE r record;
BEGIN
 IF p_draft IS NOT NULL THEN
  PERFORM 1 FROM app.helper_drafts d WHERE d.id=p_draft AND d.user_id=auth.uid() AND d.lease_id=p_lease AND d.closed_at IS NULL FOR UPDATE;
  IF NOT FOUND OR NOT EXISTS (SELECT 1 FROM app.helper_drafts d WHERE d.id=p_draft AND d.closed_at IS NULL AND d.expires_at>clock_timestamp()) THEN
   RETURN false; END IF;
 END IF;
 FOR r IN SELECT d.id FROM app.helper_drafts d WHERE d.user_id=auth.uid() AND d.lease_id=p_lease AND d.closed_at IS NULL ORDER BY d.id FOR UPDATE LOOP
  PERFORM app.helper_draft_close(r.id,CASE WHEN r.id=p_draft THEN 'confirmed' ELSE 'replaced' END);
 END LOOP;
 RETURN true;
END $$;

REVOKE ALL ON FUNCTION app.helper_is_staff(uuid,text), app.helper_is_outsider(uuid,uuid), app.helper_group_paused(uuid), app.helper_live_setup(uuid,text),
 app.helper_speaker(uuid,text,text,timestamptz), app.helper_group_greet(uuid,text), app.helper_group_joined(uuid,text,text[],timestamptz), app.helper_group_parted(uuid,text,text[],timestamptz),
 app.helper_notice_round(uuid,text), app.helper_group_told(uuid,text,text,integer), app.helper_draft_show(uuid,integer,text,text,text,text,text[],text,boolean,jsonb), app.helper_card_press(uuid,text,text,text,text,timestamptz)
 FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.helper_speaker(uuid,text,text,timestamptz), app.helper_group_greet(uuid,text), app.helper_group_joined(uuid,text,text[],timestamptz),
 app.helper_group_parted(uuid,text,text[],timestamptz), app.helper_notice_round(uuid,text), app.helper_group_told(uuid,text,text,integer),
 app.helper_draft_show(uuid,integer,text,text,text,text,text[],text,boolean,jsonb),
 app.helper_card_press(uuid,text,text,text,text,timestamptz) TO service_role;
COMMIT;
