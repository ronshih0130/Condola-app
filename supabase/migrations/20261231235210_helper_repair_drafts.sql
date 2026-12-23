-- PLT-60-AC5…AC8/AC13a, PLT-62-AC1, PLT-69 (one staging test, 2026-12-22): reporting a repair in the linked LINE group.
-- Consent rows, one open draft per tenant, our short-lived copy of the message text, one-tap handles. No model here.
-- Message text exists only in app.helper_draft_sources and only while its draft is open: every way a draft ends deletes it.
-- A draft that runs out cannot be used from that moment; its words go with the next group message, or in the nightly purge.
-- Six new tables (RLS on, no policy, no direct grants), new gateways, and new bodies for two functions of
-- 20261231235200 (app.helper_group_left, app.helper_purge: same signature, owner and grants).
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';

-- PLT-69: append only; the newest row counts. 「改用自行填寫」 (manual) is also how consent is taken back.
CREATE TABLE app.helper_consents (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
 user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
 choice text NOT NULL CHECK (choice IN ('ai','manual')),
 version text NOT NULL CHECK (version ~ '^[a-z0-9.-]{1,40}$'),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX helper_consents_latest ON app.helper_consents(org_id,user_id,created_at DESC,id);
CREATE INDEX helper_consents_user ON app.helper_consents(user_id);

CREATE TABLE app.helper_drafts (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
 lease_id uuid NOT NULL,
 setup_id uuid NOT NULL REFERENCES app.helper_group_setups(id) ON DELETE CASCADE,
 user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
 state text NOT NULL DEFAULT 'reading' CHECK (state IN ('reading','ask_symptom','ask_time','review','confirmed','dropped','unsent','replaced','expired')),
 version integer NOT NULL DEFAULT 1,
 item text CHECK (char_length(item) BETWEEN 1 AND 30),
 symptom text CHECK (char_length(symptom) BETWEEN 1 AND 60),
 started text CHECK (char_length(started) BETWEEN 1 AND 30),
 slots text[] NOT NULL DEFAULT '{}' CHECK (slots <@ ARRAY['weekday_day','weekday_evening','weekend']),
 unclear smallint NOT NULL DEFAULT 0,
 typed_prompted boolean NOT NULL DEFAULT false,
 question_expires_at timestamptz,
 -- When LINE accepted the reply that shows this draft; NULL = nobody has seen it, so nobody can confirm it.
 presented_at timestamptz,
 ticket_id uuid REFERENCES public.maintenance_tickets(id) ON DELETE SET NULL,
 created_at timestamptz NOT NULL DEFAULT now(),
 expires_at timestamptz NOT NULL,
 closed_at timestamptz,
 FOREIGN KEY (org_id,lease_id) REFERENCES public.leases(org_id,id) ON DELETE CASCADE,
 CHECK (expires_at <= created_at + interval '24 hours'),
 CHECK ((closed_at IS NULL) = (state IN ('reading','ask_symptom','ask_time','review')))
);
CREATE UNIQUE INDEX helper_drafts_open ON app.helper_drafts(setup_id,user_id) WHERE closed_at IS NULL;
CREATE INDEX helper_drafts_lease ON app.helper_drafts(org_id,lease_id);
CREATE INDEX helper_drafts_user ON app.helper_drafts(user_id);
CREATE INDEX helper_drafts_ticket ON app.helper_drafts(ticket_id);

CREATE TABLE app.helper_draft_sources (
 draft_id uuid NOT NULL REFERENCES app.helper_drafts(id) ON DELETE CASCADE,
 message_hash text NOT NULL CHECK (message_hash ~ '^[0-9a-f]{64}$'),
 seq integer NOT NULL,
 body text NOT NULL CHECK (char_length(body) <= 10000),
 -- LINE's time of the message or of its newest edit: an older edit that arrives late changes nothing.
 said_at timestamptz NOT NULL,
 PRIMARY KEY (draft_id,message_hash)
);
CREATE INDEX helper_draft_sources_message ON app.helper_draft_sources(message_hash);

-- What a 「確認」 button carries: a random value of which only the hash is kept, for one draft and one version.
CREATE TABLE app.helper_draft_handles (
 handle_hash text PRIMARY KEY CHECK (handle_hash ~ '^[0-9a-f]{64}$'),
 draft_id uuid NOT NULL REFERENCES app.helper_drafts(id) ON DELETE CASCADE,
 version integer NOT NULL
);
CREATE INDEX helper_draft_handles_draft ON app.helper_draft_handles(draft_id);

-- What the helper must not say again for a while. `about` is a fixed word or a hash, never text.
CREATE TABLE app.helper_quiet (
 setup_id uuid NOT NULL REFERENCES app.helper_group_setups(id) ON DELETE CASCADE,
 about text NOT NULL CHECK (about ~ '^(unclear|(offer|declined):[0-9a-f]{64})$'),
 until timestamptz NOT NULL,
 PRIMARY KEY (setup_id,about)
);

-- Unsent messages (keyed hash only), so one that is read or delivered late can never become a draft again.
CREATE TABLE app.helper_gone_messages (
 setup_id uuid NOT NULL REFERENCES app.helper_group_setups(id) ON DELETE CASCADE,
 message_hash text NOT NULL CHECK (message_hash ~ '^[0-9a-f]{64}$'),
 created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY (setup_id,message_hash)
);
CREATE INDEX helper_gone_messages_age ON app.helper_gone_messages(created_at);

ALTER TABLE app.helper_consents ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.helper_drafts ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.helper_draft_sources ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.helper_draft_handles ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.helper_quiet ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.helper_gone_messages ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON app.helper_consents, app.helper_drafts, app.helper_draft_sources, app.helper_draft_handles, app.helper_quiet, app.helper_gone_messages
 FROM PUBLIC,anon,authenticated,service_role;

-- Private. The one way a draft ends. The caller holds the draft's row. The words go with it.
CREATE FUNCTION app.helper_draft_close(p_draft uuid,p_state text) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 DELETE FROM app.helper_draft_sources s WHERE s.draft_id=p_draft;
 UPDATE app.helper_drafts d SET state=p_state,closed_at=now(),question_expires_at=NULL,item=NULL,symptom=NULL,started=NULL,slots='{}'
  WHERE d.id=p_draft AND d.closed_at IS NULL;
END $$;

-- Private. Ends every draft whose day, or whose question's hour, has passed.
CREATE FUNCTION app.helper_drafts_expire() RETURNS integer
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE r record; n integer:=0;
BEGIN
 FOR r IN SELECT d.id FROM app.helper_drafts d WHERE d.closed_at IS NULL
   AND (d.expires_at<=clock_timestamp() OR (d.state IN ('ask_symptom','ask_time') AND d.question_expires_at<=clock_timestamp()))
   ORDER BY d.id FOR UPDATE SKIP LOCKED LOOP
  PERFORM app.helper_draft_close(r.id,'expired'); n:=n+1;
 END LOOP;
 RETURN n;
END $$;

-- Private. The linked group's own tenant, checked again at every call; no row for anyone else.
CREATE FUNCTION app.helper_group_reporter(p_channel uuid,p_group_hash text,p_identity_hash text)
RETURNS TABLE(setup_id uuid,org_id uuid,lease_id uuid,user_id uuid,contact_id uuid,ends_at timestamptz)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT s.id,s.org_id,s.lease_id,i.user_id,t.contact,s.expires_at
 FROM app.helper_group_setups s JOIN app.b033_line_identities i ON i.id=s.line_identity_id AND i.provider_user_hash=p_identity_hash
  CROSS JOIN LATERAL (SELECT app.helper_group_tenant(s.org_id,s.lease_id,p_channel,i.id) AS contact) t
 WHERE s.line_channel_id=p_channel AND s.group_hash=p_group_hash AND s.used_at IS NOT NULL AND s.ended_at IS NULL
  AND s.expires_at>clock_timestamp() AND app.helper_group_lease_ok(s.org_id,s.lease_id,p_channel) AND t.contact IS NOT NULL
$$;

-- Private. When this person agreed to exactly this version, or NULL (never, taken back, or an older version).
CREATE FUNCTION app.helper_consented_at(p_org uuid,p_user uuid,p_version text) RETURNS timestamptz
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT CASE WHEN c.choice='ai' AND c.version=p_version THEN c.created_at END FROM app.helper_consents c
  WHERE c.org_id=p_org AND c.user_id=p_user ORDER BY c.created_at DESC,c.id DESC LIMIT 1
$$;

-- Private. Property, unit and room of the group's lease.
CREATE FUNCTION app.helper_place(p_org uuid,p_lease uuid) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT p.name || coalesce(' ' || u.label,'') || coalesce(' ' || r.label,'') FROM public.leases l
  JOIN public.units u ON u.id=l.unit_id JOIN public.properties p ON p.id=u.property_id
  LEFT JOIN public.rooms r ON r.id=l.target_room_id WHERE l.org_id=p_org AND l.id=p_lease
$$;

-- One tenant turn: agreed or not, and the open draft. NULL for everyone but the group's own tenant.
CREATE FUNCTION app.helper_turn(p_channel uuid,p_group_hash text,p_identity_hash text,p_message_hash text,p_version text,p_at timestamptz) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE r record; d app.helper_drafts;
BEGIN
 -- Whoever speaks: drafts that ran out lose their words now.
 PERFORM app.helper_drafts_expire();
 SELECT * INTO r FROM app.helper_group_reporter(p_channel,p_group_hash,p_identity_hash);
 IF r.setup_id IS NULL THEN RETURN NULL; END IF;
 -- The dates again: a draft that another call holds right now is skipped by the line above.
 SELECT x.* INTO d FROM app.helper_drafts x WHERE x.setup_id=r.setup_id AND x.user_id=r.user_id AND x.closed_at IS NULL
  AND x.expires_at>clock_timestamp() AND coalesce(x.question_expires_at>clock_timestamp(),true);
 RETURN jsonb_build_object('place',app.helper_place(r.org_id,r.lease_id),
  -- Words sent before the tenant agreed are not read.
  'agreed',coalesce(app.helper_consented_at(r.org_id,r.user_id,p_version)<=p_at,false),
  'draft',CASE WHEN d.id IS NOT NULL THEN jsonb_build_object('id',d.id,'version',d.version,'state',d.state,
    'fields',jsonb_build_object('item',d.item,'symptom',d.symptom,'started',d.started,'slots',to_jsonb(d.slots)),
    'presented',coalesce(d.presented_at<=p_at,false),
    'hasMessage',EXISTS (SELECT 1 FROM app.helper_draft_sources s WHERE s.draft_id=d.id AND s.message_hash=p_message_hash)) END);
END $$;

-- Starts a draft from one message, or again from an edited one (p_edit: only when an open draft was made from it; the
-- other messages of that draft come along). Any open draft of this person stops. Returns the words to read, or NULL.
CREATE FUNCTION app.helper_draft_begin(p_channel uuid,p_group_hash text,p_identity_hash text,p_message_hash text,p_body text,
 p_version text,p_at timestamptz,p_edit boolean) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE r record; prev app.helper_drafts; v_id uuid; v_keep jsonb:='[]'::jsonb; v_text text;
BEGIN
 SELECT * INTO r FROM app.helper_group_reporter(p_channel,p_group_hash,p_identity_hash);
 IF r.setup_id IS NULL THEN RETURN NULL; END IF;
 -- The setup row serializes the drafts and unsends of one group. Lock order everywhere: setup, then draft.
 PERFORM 1 FROM app.helper_group_setups s WHERE s.id=r.setup_id AND s.ended_at IS NULL FOR NO KEY UPDATE;
 IF NOT FOUND OR coalesce(app.helper_consented_at(r.org_id,r.user_id,p_version)<=p_at,false) IS NOT TRUE THEN RETURN NULL; END IF;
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

-- The tenant's answer to the open question. Two answers at once: one gets the new version, the other NULL.
CREATE FUNCTION app.helper_draft_answer(p_draft uuid,p_version integer,p_message_hash text,p_body text,p_at timestamptz) RETURNS integer
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE d app.helper_drafts;
BEGIN
 PERFORM 1 FROM app.helper_group_setups s WHERE s.id=(SELECT x.setup_id FROM app.helper_drafts x WHERE x.id=p_draft) FOR NO KEY UPDATE;
 SELECT x.* INTO d FROM app.helper_drafts x WHERE x.id=p_draft FOR UPDATE;
 IF EXISTS (SELECT 1 FROM app.helper_gone_messages g WHERE g.setup_id=d.setup_id AND g.message_hash=p_message_hash) THEN RETURN NULL; END IF;
 IF d.id IS NULL OR d.version<>p_version OR d.state NOT IN ('ask_symptom','ask_time') OR d.expires_at<=clock_timestamp()
  OR d.question_expires_at<=clock_timestamp() THEN RETURN NULL; END IF;
 INSERT INTO app.helper_draft_sources(draft_id,message_hash,seq,body,said_at)
  VALUES(d.id,p_message_hash,(SELECT coalesce(max(s.seq),0)+1 FROM app.helper_draft_sources s WHERE s.draft_id=d.id),p_body,p_at)
  ON CONFLICT DO NOTHING;
 IF NOT FOUND THEN RETURN NULL; END IF;
 UPDATE app.helper_drafts x SET version=x.version+1 WHERE x.id=d.id;
 RETURN d.version+1;
END $$;

-- The next step after reading. Refused (false) when the draft changed while the text was being read: unsent, edited,
-- answered, withdrawn or replaced. p_called = the tenant called the helper by name, which lifts today's 「先不用報修」.
CREATE FUNCTION app.helper_draft_advance(p_draft uuid,p_version integer,p_state text,p_item text,p_symptom text,p_started text,p_slots text[],
 p_handle_hash text,p_called boolean) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE d app.helper_drafts;
BEGIN
 IF p_state NOT IN ('ask_symptom','ask_time','review') OR (p_state='review') IS DISTINCT FROM (p_handle_hash IS NOT NULL) THEN
  RAISE EXCEPTION 'helper_state' USING ERRCODE='22023'; END IF;
 SELECT x.* INTO d FROM app.helper_drafts x WHERE x.id=p_draft FOR UPDATE;
 IF d.id IS NULL OR d.closed_at IS NOT NULL OR d.version<>p_version OR d.expires_at<=clock_timestamp() THEN RETURN false; END IF;
 IF NOT p_called AND EXISTS (SELECT 1 FROM app.helper_quiet q WHERE q.setup_id=d.setup_id AND q.until>clock_timestamp()
   AND q.about='declined:'||encode(sha256(convert_to(p_item,'UTF8')),'hex')) THEN
  PERFORM app.helper_draft_close(d.id,'dropped'); RETURN false; END IF;
 UPDATE app.helper_drafts x SET state=p_state,version=x.version+1,item=p_item,symptom=p_symptom,started=p_started,slots=coalesce(p_slots,'{}'),
  question_expires_at=CASE WHEN p_state<>'review' THEN least(now()+interval '1 hour',x.expires_at) END,
  presented_at=NULL WHERE x.id=d.id;
 IF p_state='review' THEN INSERT INTO app.helper_draft_handles(handle_hash,draft_id,version) VALUES(p_handle_hash,d.id,d.version+1); END IF;
 RETURN true;
END $$;

-- LINE accepted the reply that shows this version of the draft. Only from now on can 「確認」 create a repair.
CREATE FUNCTION app.helper_draft_presented(p_draft uuid,p_version integer) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
BEGIN
 UPDATE app.helper_drafts d SET presented_at=clock_timestamp() WHERE d.id=p_draft AND d.version=p_version AND d.state='review'
  AND d.presented_at IS NULL AND d.expires_at>clock_timestamp();
 RETURN FOUND;
END $$;

-- The answer was not understood. True the first time only; the question stays open for its hour.
CREATE FUNCTION app.helper_draft_unclear(p_draft uuid,p_version integer) RETURNS boolean
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
 WITH u AS (UPDATE app.helper_drafts d SET unclear=d.unclear+1 WHERE d.id=p_draft AND d.version=p_version AND d.closed_at IS NULL RETURNING d.unclear)
 SELECT coalesce((SELECT u.unclear=1 FROM u),false)
$$;

-- Drops an open draft. 「先不用報修」 (p_declined) also keeps the helper quiet about that item until the company's next day.
CREATE FUNCTION app.helper_draft_drop(p_draft uuid,p_version integer,p_declined boolean) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE d app.helper_drafts;
BEGIN
 SELECT x.* INTO d FROM app.helper_drafts x WHERE x.id=p_draft FOR UPDATE;
 IF d.id IS NULL OR d.closed_at IS NOT NULL OR d.version<>p_version THEN RETURN false; END IF;
 IF p_declined AND d.item IS NOT NULL THEN
  INSERT INTO app.helper_quiet(setup_id,about,until) SELECT d.setup_id,'declined:'||encode(sha256(convert_to(d.item,'UTF8')),'hex'),
    (date_trunc('day',now() AT TIME ZONE o.timezone)+interval '1 day') AT TIME ZONE o.timezone FROM public.organizations o WHERE o.id=d.org_id
   ON CONFLICT (setup_id,about) DO UPDATE SET until=excluded.until;
 END IF;
 PERFORM app.helper_draft_close(d.id,'dropped');
 RETURN true;
END $$;

-- A message was unsent, or (p_edited) edited into something else than a repair. Our copy goes; an open draft made from
-- it goes with it, and an unsent message is remembered by its hash. LINE offers no reply to an unsend.
CREATE FUNCTION app.helper_message_gone(p_channel uuid,p_group_hash text,p_message_hash text,p_edited boolean) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='5s' AS $$
DECLARE s record; r record;
BEGIN
 FOR s IN SELECT x.id FROM app.helper_group_setups x WHERE x.line_channel_id=p_channel AND x.group_hash=p_group_hash
   ORDER BY x.id FOR NO KEY UPDATE LOOP
  IF NOT p_edited THEN INSERT INTO app.helper_gone_messages(setup_id,message_hash) VALUES(s.id,p_message_hash) ON CONFLICT DO NOTHING; END IF;
  FOR r IN SELECT d.id FROM app.helper_drafts d WHERE d.setup_id=s.id AND d.closed_at IS NULL
    AND EXISTS (SELECT 1 FROM app.helper_draft_sources x WHERE x.draft_id=d.id AND x.message_hash=p_message_hash)
    ORDER BY d.id FOR UPDATE OF d LOOP
   PERFORM app.helper_draft_close(r.id,CASE WHEN p_edited THEN 'replaced' ELSE 'unsent' END);
  END LOOP;
 END LOOP;
END $$;

-- 「要建立報修嗎？」 is said once for one matter (offer: and its hash) until the company's next day, "not understood" once an hour,
-- in a linked group. True = say it now.
CREATE FUNCTION app.helper_say_once(p_channel uuid,p_group_hash text,p_about text) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE v_setup uuid; v_until timestamptz;
BEGIN
 IF p_about IS NULL OR p_about !~ '^(unclear|offer:[0-9a-f]{64})$' THEN RAISE EXCEPTION 'helper_about' USING ERRCODE='22023'; END IF;
 SELECT s.id,CASE WHEN p_about='unclear' THEN clock_timestamp()+interval '1 hour'
   ELSE (date_trunc('day',now() AT TIME ZONE o.timezone)+interval '1 day') AT TIME ZONE o.timezone END INTO v_setup,v_until
  FROM app.helper_group_setups s JOIN public.organizations o ON o.id=s.org_id WHERE s.line_channel_id=p_channel AND s.group_hash=p_group_hash
  AND s.used_at IS NOT NULL AND s.ended_at IS NULL AND s.expires_at>clock_timestamp() AND app.helper_group_lease_ok(s.org_id,s.lease_id,p_channel);
 IF v_setup IS NULL THEN RETURN false; END IF;
 INSERT INTO app.helper_quiet AS q(setup_id,about,until) VALUES(v_setup,p_about,v_until)
  ON CONFLICT (setup_id,about) DO UPDATE SET until=excluded.until WHERE q.until<=clock_timestamp();
 RETURN FOUND;
END $$;

-- 「確認」: a tap (p_handle_hash) or the typed word (NULL). Codes: confirmed, already, changed, unsent, not_reporter,
-- needs_typed (a tap without a person, once per draft), and NULL = say nothing. Only 'confirmed' writes, exactly once.
-- The repair is the same row the tenant's own form makes (createTicket): same archive locks, number lock and timeline.
CREATE FUNCTION app.helper_draft_confirm(p_channel uuid,p_group_hash text,p_identity_hash text,p_handle_hash text,p_at timestamptz) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='5s' AS $$
DECLARE r record; d app.helper_drafts; h app.helper_draft_handles; l record; a record; v_ticket uuid; v_number integer; v_place text; v_item text;
 v_line text; v_times text; v_scope text; v_try integer:=0;
BEGIN
 IF p_handle_hash IS NOT NULL THEN
  -- The handle must belong to this group; one from another group, or an invented one, reads as nothing.
  SELECT x.* INTO h FROM app.helper_draft_handles x JOIN app.helper_drafts y ON y.id=x.draft_id JOIN app.helper_group_setups s ON s.id=y.setup_id
   WHERE x.handle_hash=p_handle_hash AND s.line_channel_id=p_channel AND s.group_hash=p_group_hash AND s.used_at IS NOT NULL AND s.ended_at IS NULL
    AND s.expires_at>clock_timestamp() AND app.helper_group_lease_ok(s.org_id,s.lease_id,p_channel);
  IF h.draft_id IS NULL THEN RETURN NULL; END IF;
  IF p_identity_hash IS NULL THEN
   UPDATE app.helper_drafts x SET typed_prompted=true WHERE x.id=h.draft_id AND x.state='review' AND x.version=h.version AND NOT x.typed_prompted
    AND x.presented_at IS NOT NULL AND x.expires_at>clock_timestamp();
   RETURN CASE WHEN FOUND THEN '{"result":"needs_typed"}'::jsonb END;
  END IF;
 END IF;
 SELECT * INTO r FROM app.helper_group_reporter(p_channel,p_group_hash,p_identity_hash);
 IF r.setup_id IS NULL THEN RETURN CASE WHEN p_handle_hash IS NOT NULL THEN '{"result":"not_reporter"}'::jsonb END; END IF;
 IF p_handle_hash IS NOT NULL THEN SELECT x.* INTO d FROM app.helper_drafts x WHERE x.id=h.draft_id;
  IF d.user_id IS DISTINCT FROM r.user_id OR d.setup_id IS DISTINCT FROM r.setup_id THEN RETURN '{"result":"not_reporter"}'::jsonb; END IF;
 ELSE
  SELECT x.* INTO d FROM app.helper_drafts x WHERE x.setup_id=r.setup_id AND x.user_id=r.user_id AND x.state='review' AND x.presented_at<=p_at
   AND x.expires_at>clock_timestamp();
  IF d.id IS NULL THEN RETURN NULL; END IF;
 END IF;

 -- Lock order as the form's: organization, property/unit/room archive keys, lease, ticket numbers; then the draft.
 PERFORM 1 FROM public.organizations o WHERE o.id=r.org_id FOR SHARE;
 SELECT x.property_id,x.unit_id,x.target_room_id INTO l FROM public.leases x WHERE x.org_id=r.org_id AND x.id=r.lease_id;
 v_scope:='condola:record-archive:'||r.org_id::text||':';
 PERFORM pg_advisory_xact_lock_shared(hashtextextended(v_scope||'property:'||l.property_id::text,0));
 PERFORM pg_advisory_xact_lock_shared(hashtextextended(v_scope||'unit:'||l.unit_id::text,0));
 IF l.target_room_id IS NOT NULL THEN PERFORM pg_advisory_xact_lock_shared(hashtextextended(v_scope||'room:'||l.target_room_id::text,0)); END IF;
 SELECT x.property_id,x.unit_id,x.target_room_id INTO a FROM public.leases x WHERE x.org_id=r.org_id AND x.id=r.lease_id FOR SHARE;
 PERFORM pg_advisory_xact_lock(hashtext('tickets:'||r.org_id::text));
 SELECT x.* INTO d FROM app.helper_drafts x WHERE x.id=d.id FOR UPDATE;
 -- Read again under the locks: the draft, then the person, the lease and the place.
 IF d.state='confirmed' THEN RETURN '{"result":"already"}'::jsonb; END IF;
 IF d.state='unsent' THEN RETURN '{"result":"unsent"}'::jsonb; END IF;
 IF d.id IS NULL OR d.state<>'review' OR d.expires_at<=clock_timestamp() OR d.presented_at IS NULL
  OR (p_handle_hash IS NOT NULL AND h.version<>d.version)
  OR (p_handle_hash IS NULL AND (d.presented_at>p_at)) THEN RETURN '{"result":"changed"}'::jsonb; END IF;
 IF NOT EXISTS (SELECT 1 FROM app.helper_group_reporter(p_channel,p_group_hash,p_identity_hash) n
   WHERE n.setup_id=r.setup_id AND n.user_id=r.user_id AND n.contact_id=r.contact_id)
  OR (a.property_id,a.unit_id) IS DISTINCT FROM (l.property_id,l.unit_id) OR a.target_room_id IS DISTINCT FROM l.target_room_id
  OR NOT EXISTS (SELECT 1 FROM public.units u JOIN public.properties p ON p.org_id=u.org_id AND p.id=u.property_id
    LEFT JOIN public.rooms m ON m.org_id=u.org_id AND m.unit_id=u.id AND m.id=l.target_room_id
    WHERE u.org_id=r.org_id AND u.id=l.unit_id AND p.id=l.property_id AND u.archived_at IS NULL AND p.archived_at IS NULL AND m.archived_at IS NULL
     AND CASE WHEN l.target_room_id IS NULL THEN u.rental_mode::text='whole_unit' ELSE m.id IS NOT NULL AND u.rental_mode::text='by_room' END)
 THEN RETURN '{"result":"changed"}'::jsonb; END IF;

 v_place:=app.helper_place(r.org_id,r.lease_id); v_item:=d.item;
 v_line:=d.item||'：'||d.symptom||coalesce('，'||d.started,'')||'（小幫手整理）';
 SELECT string_agg(CASE x WHEN 'weekday_day' THEN '平日白天' WHEN 'weekday_evening' THEN '平日晚上' ELSE '週末' END,'、'
   ORDER BY array_position(ARRAY['weekday_day','weekday_evening','weekend'],x)) INTO v_times FROM unnest(d.slots) x;
 IF v_times IS NOT NULL THEN v_line:=v_line||E'\n'||'方便的時段：'||v_times||'（小幫手整理）'; END IF;
 -- The timeline row and any audit trigger name the tenant, exactly as when they send the form.
 PERFORM set_config('request.jwt.claim.sub',r.user_id::text,true);
 LOOP
  v_try:=v_try+1;
  SELECT coalesce(max(t.ticket_number),1000)+1 INTO v_number FROM public.maintenance_tickets t WHERE t.org_id=r.org_id;
  BEGIN
   INSERT INTO public.maintenance_tickets(org_id,ticket_number,property_id,unit_id,room_id,lease_id,category,priority,status,title,description,
     reported_by_user,reported_by_contact_id)
    VALUES(r.org_id,v_number,l.property_id,l.unit_id,l.target_room_id,r.lease_id,'other','normal','open',d.item||'：'||d.symptom,v_line,r.user_id,r.contact_id)
    RETURNING id INTO v_ticket;
   EXIT;
  -- A staff repair may take the same number: it does not hold the number lock.
  EXCEPTION WHEN unique_violation THEN IF v_try>=5 THEN RAISE; END IF;
  END;
 END LOOP;
 PERFORM app.note_ticket_opened(v_ticket);
 PERFORM app.helper_draft_close(d.id,'confirmed');
 UPDATE app.helper_drafts x SET ticket_id=v_ticket WHERE x.id=d.id;
 INSERT INTO public.audit_log(org_id,actor_user_id,actor_role,table_name,row_id,action,event_type)
  VALUES(r.org_id,r.user_id,'app','maintenance_tickets',v_ticket::text,'insert','helper_repair_confirmed');
 RETURN jsonb_build_object('result','confirmed','place',v_place,'item',v_item);
END $$;

-- The signed-in tenant's side (auth.uid(), under the pinned company). ----------------------------------------------

-- Private. The live group link of the signed-in tenant, if there is one.
CREATE FUNCTION app.helper_my_setup(p_org uuid) RETURNS TABLE(setup_id uuid,lease_id uuid,user_id uuid)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT s.id,s.lease_id,i.user_id FROM app.helper_group_setups s JOIN app.b033_line_identities i ON i.id=s.line_identity_id
 WHERE i.user_id=auth.uid() AND s.org_id=p_org AND current_setting('app.active_org_id',true)=p_org::text
  AND s.used_at IS NOT NULL AND s.ended_at IS NULL AND s.expires_at>clock_timestamp()
  AND app.helper_group_lease_ok(s.org_id,s.lease_id,s.line_channel_id)
  AND app.helper_group_tenant(s.org_id,s.lease_id,s.line_channel_id,i.id) IS NOT NULL
 ORDER BY s.used_at DESC LIMIT 1
$$;

-- NULL = no page for this person. choice is NULL when this version was never answered.
CREATE FUNCTION app.helper_consent_read(p_org uuid,p_version text) RETURNS jsonb
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT jsonb_build_object('choice',(SELECT CASE WHEN c.version=p_version THEN c.choice END FROM app.helper_consents c
   WHERE c.org_id=p_org AND c.user_id=m.user_id ORDER BY c.created_at DESC,c.id DESC LIMIT 1)) FROM app.helper_my_setup(p_org) m
$$;

-- 「使用 AI 整理」 or 「改用自行填寫」. Taking it back also ends the open draft and deletes our copy of its words.
CREATE FUNCTION app.helper_consent_set(p_org uuid,p_choice text,p_version text) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE m record; r record;
BEGIN
 SELECT * INTO m FROM app.helper_my_setup(p_org);
 IF m.setup_id IS NULL THEN RETURN false; END IF;
 PERFORM 1 FROM app.helper_group_setups s WHERE s.id=m.setup_id FOR NO KEY UPDATE;
 INSERT INTO app.helper_consents(org_id,user_id,choice,version) VALUES(p_org,m.user_id,p_choice,p_version);
 IF p_choice<>'ai' THEN
  FOR r IN SELECT d.id FROM app.helper_drafts d WHERE d.org_id=p_org AND d.user_id=m.user_id AND d.closed_at IS NULL ORDER BY d.id FOR UPDATE LOOP
   PERFORM app.helper_draft_close(r.id,'dropped');
  END LOOP;
 END IF;
 RETURN true;
END $$;

-- 「修改」 and 「建立報修」: the form's lease, and the open draft's own fields when there is one.
CREATE FUNCTION app.helper_form_read(p_org uuid) RETURNS jsonb
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT jsonb_build_object('leaseId',m.lease_id,'draftId',d.id,'item',d.item,'symptom',d.symptom,'started',d.started,'slots',coalesce(to_jsonb(d.slots),'[]'::jsonb))
 FROM app.helper_my_setup(p_org) m LEFT JOIN app.helper_drafts d ON d.setup_id=m.setup_id AND d.user_id=m.user_id AND d.closed_at IS NULL
  AND d.expires_at>clock_timestamp() AND coalesce(d.question_expires_at>clock_timestamp(),true)
$$;

-- Sending the form for this lease ends the person's open draft, in the form's own transaction (after its number lock,
-- the same order as app.helper_draft_confirm), so a later 「確認」 cannot make a second repair. p_draft is the draft the
-- form was opened from, if any: false = that draft was already confirmed, closed or ran out, and the form must not be saved.
CREATE FUNCTION app.helper_form_sent(p_lease uuid,p_draft uuid) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='5s' AS $$
DECLARE r record;
BEGIN
 IF p_draft IS NOT NULL THEN
  PERFORM 1 FROM app.helper_drafts d WHERE d.id=p_draft AND d.user_id=auth.uid() AND d.lease_id=p_lease AND d.closed_at IS NULL FOR UPDATE;
  IF NOT FOUND OR NOT EXISTS (SELECT 1 FROM app.helper_drafts d WHERE d.id=p_draft AND d.closed_at IS NULL AND d.expires_at>clock_timestamp()) THEN
   RETURN false; END IF;
 END IF;
 FOR r IN SELECT d.id FROM app.helper_drafts d WHERE d.user_id=auth.uid() AND d.lease_id=p_lease AND d.closed_at IS NULL ORDER BY d.id FOR UPDATE LOOP
  PERFORM app.helper_draft_close(r.id,'replaced');
 END LOOP;
 RETURN true;
END $$;

-- New bodies for two functions of 20261231235200. ------------------------------------------------------------------
CREATE OR REPLACE FUNCTION app.helper_group_left(p_channel uuid,p_group_hash text) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE v_setup uuid; r record;
BEGIN
 UPDATE app.helper_group_setups s SET ended_at=now()
  WHERE s.line_channel_id=p_channel AND s.group_hash=p_group_hash AND s.used_at IS NOT NULL AND s.ended_at IS NULL RETURNING s.id INTO v_setup;
 FOR r IN SELECT d.id FROM app.helper_drafts d WHERE d.setup_id=v_setup AND d.closed_at IS NULL ORDER BY d.id FOR UPDATE LOOP
  PERFORM app.helper_draft_close(r.id,'dropped');
 END LOOP;
END $$;

CREATE OR REPLACE FUNCTION app.helper_purge() RETURNS integer
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE n integer; total integer;
BEGIN
 total:=app.helper_drafts_expire();
 DELETE FROM app.helper_quiet q WHERE q.until<now(); GET DIAGNOSTICS n=ROW_COUNT; total:=total+n;
 DELETE FROM app.helper_gone_messages g WHERE g.created_at<now()-interval '2 days'; GET DIAGNOSTICS n=ROW_COUNT; total:=total+n;
 DELETE FROM app.helper_drafts d WHERE d.closed_at<now()-interval '7 days'; GET DIAGNOSTICS n=ROW_COUNT; total:=total+n;
 DELETE FROM app.helper_group_setups s WHERE s.expires_at<now()-interval '7 days'; GET DIAGNOSTICS n=ROW_COUNT; total:=total+n;
 DELETE FROM app.helper_urgent_events e WHERE e.created_at<now()-interval '31 days'; GET DIAGNOSTICS n=ROW_COUNT;
 RETURN total+n;
END $$;

REVOKE ALL ON FUNCTION app.helper_draft_close(uuid,text), app.helper_drafts_expire(), app.helper_group_reporter(uuid,text,text),
 app.helper_consented_at(uuid,uuid,text), app.helper_place(uuid,uuid), app.helper_turn(uuid,text,text,text,text,timestamptz),
 app.helper_draft_begin(uuid,text,text,text,text,text,timestamptz,boolean), app.helper_draft_answer(uuid,integer,text,text,timestamptz),
 app.helper_draft_advance(uuid,integer,text,text,text,text,text[],text,boolean), app.helper_draft_presented(uuid,integer), app.helper_draft_unclear(uuid,integer),
 app.helper_draft_drop(uuid,integer,boolean), app.helper_message_gone(uuid,text,text,boolean), app.helper_say_once(uuid,text,text),
 app.helper_draft_confirm(uuid,text,text,text,timestamptz), app.helper_my_setup(uuid), app.helper_consent_read(uuid,text),
 app.helper_consent_set(uuid,text,text), app.helper_form_read(uuid), app.helper_form_sent(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.helper_turn(uuid,text,text,text,text,timestamptz),
 app.helper_draft_begin(uuid,text,text,text,text,text,timestamptz,boolean), app.helper_draft_answer(uuid,integer,text,text,timestamptz),
 app.helper_draft_advance(uuid,integer,text,text,text,text,text[],text,boolean), app.helper_draft_presented(uuid,integer), app.helper_draft_unclear(uuid,integer),
 app.helper_draft_drop(uuid,integer,boolean), app.helper_message_gone(uuid,text,text,boolean), app.helper_say_once(uuid,text,text),
 app.helper_draft_confirm(uuid,text,text,text,timestamptz) TO service_role;
GRANT EXECUTE ON FUNCTION app.helper_consent_read(uuid,text), app.helper_consent_set(uuid,text,text), app.helper_form_read(uuid),
 app.helper_form_sent(uuid,uuid) TO authenticated;
COMMIT;
