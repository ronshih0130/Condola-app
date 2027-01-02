-- PLT-60: a question in a group of owners that isn't plain is shown first and answered when somebody presses its button. A card keeps what each of its buttons stands for:
-- the question, the ids of the homes and rooms, the months, and a checksum that shows whether they are still the same. No name, no word of anybody and not who asked or pressed. The button carries the card's number and its place on it.
-- After a day a button does nothing any more, and the next daily clean-up takes away what it stood for. Whatever is pressed is checked and read anew.
-- Cards and answers count together, 60 a day in a group instead of 30 answers. Off with platform_settings.owner_group.
-- One new column on app.owner_group_answers and two wider checks, new functions, new bodies for app.owner_group_reply and app.owner_group_purge. No row is seeded and no data changes.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';

ALTER TABLE app.owner_group_answers ADD COLUMN options jsonb CHECK (jsonb_typeof(options)='array' AND jsonb_array_length(options) BETWEEN 1 AND 16 AND octet_length(options::text)<=60000),
 DROP CONSTRAINT owner_group_answers_question_check, ADD CONSTRAINT owner_group_answers_question_check CHECK (question IN ('report','paid','repair','called','card')),
 ADD CONSTRAINT owner_group_answers_options_card CHECK (question='card' OR options IS NULL);
ALTER TABLE app.owner_group_days DROP CONSTRAINT owner_group_days_answer_count_check, ADD CONSTRAINT owner_group_days_answer_count_check CHECK (answer_count BETWEEN 0 AND 60);

-- Private. THE ONE PLACE that counts what the helper says (the functions of the version before, app.owner_group_answer and app.owner_group_called, keep their own 30 and aren't used any more): 60 a day in a group, and the same about the same not again within p_window, unless the answer has changed. One that is just on its way counts for a minute at most.
-- The caller holds the group's row. NULL = say nothing.
CREATE FUNCTION app.owner_group_say(p_group uuid,p_question text,p_about text,p_said text,p_window interval,p_options jsonb) RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE v_id uuid;
BEGIN
 IF EXISTS (SELECT 1 FROM app.owner_group_answers a WHERE a.group_id=p_group AND a.question=p_question AND a.about=p_about AND a.said=p_said
   AND (a.accepted_at>clock_timestamp()-p_window OR (a.accepted_at IS NULL AND a.created_at>clock_timestamp()-least(p_window,interval '1 minute')))) THEN RETURN NULL; END IF;
 INSERT INTO app.owner_group_days AS d (group_id,day,answer_count) SELECT g.id,(now() AT TIME ZONE o.timezone)::date,1 FROM app.owner_groups g JOIN public.organizations o ON o.id=g.org_id WHERE g.id=p_group
  ON CONFLICT (group_id,day) DO UPDATE SET answer_count=d.answer_count+1 WHERE d.answer_count<60;
 IF NOT FOUND THEN RETURN NULL; END IF;
 INSERT INTO app.owner_group_answers(group_id,question,about,said,options) VALUES(p_group,p_question,p_about,p_said,p_options) RETURNING id INTO v_id;
 RETURN v_id;
END $$;

-- As before, and p_pressed = a button asked: somebody waits for it, so the same answer may come again after ten seconds instead of ten minutes.
DROP FUNCTION app.owner_group_reply(uuid,text,text,timestamptz,text,text[],text,date,date,boolean,uuid[],uuid[],boolean,text,boolean);
CREATE FUNCTION app.owner_group_reply(p_channel uuid,p_group_hash text,p_identity_hash text,p_at timestamptz,p_version text,p_policies text[],p_question text,p_month date,p_until date,p_open boolean,p_units uuid[],p_rooms uuid[],p_one boolean,p_kind text,p_amounts boolean,p_pressed boolean DEFAULT false) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE h jsonb:=app.owner_group_heard(p_channel,p_group_hash,p_identity_hash,p_at,p_version,p_policies); g app.owner_groups; v_facts jsonb; v_id uuid;
BEGIN
 IF h->>'do' IS DISTINCT FROM 'read' OR p_question IS NULL OR p_question NOT IN ('report','paid','repair') THEN RETURN NULL; END IF;
 -- app.owner_group_heard holds the group's row, so two questions are answered one after the other.
 SELECT x.* INTO g FROM app.owner_groups x WHERE x.id=(h->>'groupId')::uuid;
 -- A button that was pressed names its homes. One that isn't the group's any more makes it an old button, and the others alone would be the answer to another one.
 IF p_pressed IS TRUE AND EXISTS (SELECT 1 FROM unnest(p_units) x(unit) WHERE NOT EXISTS (SELECT 1 FROM public.units u JOIN app.owner_group_homes(g.id) h ON h.property_id=u.property_id WHERE u.org_id=g.org_id AND u.id=x.unit)) THEN RETURN NULL; END IF;
 v_facts:=app.owner_group_facts(g.id,p_version,p_question,p_month,p_until,p_open,p_units,p_rooms,p_one,p_kind,p_amounts);
 IF v_facts IS NULL THEN RETURN NULL; END IF;
 v_id:=app.owner_group_say(g.id,p_question,md5(jsonb_build_array(p_question,p_month,p_until,p_open,p_units,p_rooms,p_one,p_kind)::text),md5(v_facts::text),CASE WHEN p_pressed IS TRUE THEN interval '10 seconds' ELSE interval '10 minutes' END,NULL);
 IF v_id IS NULL THEN RETURN NULL; END IF;
 RETURN jsonb_build_object('id',v_id,'orgId',g.org_id,'facts',v_facts);
END $$;

-- Private. May a home be named here at all? As in app.owner_group_facts: not while a connected tenant or vendor may be in the group, and not before LINE has been asked who is there.
CREATE FUNCTION app.owner_group_open(p_group uuid,p_version text) RETURNS boolean
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT app.owner_group_others(g.id) IS FALSE AND NOT EXISTS (SELECT 1 FROM app.owner_group_homes(g.id) h WHERE h.fresh IS NOT TRUE)
  AND NOT EXISTS (SELECT 1 FROM app.owner_group_to_ask(g.line_channel_id,g.group_hash,p_version) a WHERE a.needed) FROM app.owner_groups g WHERE g.id=p_group
$$;

-- What the next card depends on. owners = how many are known here now, without those who stopped. NULL = the group has ended or is switched off.
-- none = it is certain that this group has no home now. Not while a tenant or vendor is known here, whose home then exists, nor while anybody is left whom LINE should be asked about,
-- nor while a connected owner or vendor of the company is left whom LINE hasn't told us about today, also when it can't be asked about them: they may be here.
-- And not while an owner is only paused, because somebody has left or asked for the end who may have been them: nobody has said yet that they have stopped.
CREATE FUNCTION app.owner_group_choosing(p_group uuid,p_version text) RETURNS jsonb
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT CASE WHEN g.ended_at IS NULL AND app.owner_group_silent(g.id) IS NULL THEN jsonb_build_object('owners',(SELECT count(*) FROM app.owner_group_linked(g.id)),'open',app.owner_group_open(g.id,p_version),
  'none',NOT EXISTS (SELECT 1 FROM app.owner_group_homes(g.id)) AND app.owner_group_others(g.id) IS FALSE AND NOT EXISTS (SELECT 1 FROM app.owner_group_to_ask(g.line_channel_id,g.group_hash,p_version))
   AND NOT EXISTS (SELECT 1 FROM public.line_account_links k WHERE k.org_id=g.org_id AND k.line_channel_id=g.line_channel_id AND k.status::text='linked'
    AND CASE k.persona WHEN 'owner' THEN app.owner_group_owner_now(g.org_id,k.contact_id) AND NOT app.owner_group_ended_by(g.line_channel_id,g.group_hash,g.org_id,k.contact_id) WHEN 'vendor' THEN app.owner_group_outsider(k.id) ELSE false END
    AND NOT EXISTS (SELECT 1 FROM app.owner_group_people p WHERE p.group_id=g.id AND p.identity_id=k.login_identity_id AND greatest(p.seen_at,p.left_at,p.asked_at)>clock_timestamp()-interval '1 day'))
   AND NOT EXISTS (SELECT 1 FROM app.owner_group_hand x WHERE x.group_id=g.id AND app.owner_group_hand_off(g.id,x.contact_id) IN ('paused','asked'))
   AND NOT EXISTS (SELECT 1 FROM app.owner_group_stops s JOIN public.contacts c ON c.org_id=s.org_id AND (c.id=s.contact_id OR c.user_id=s.user_id)
    WHERE s.asked AND s.org_id=g.org_id AND s.line_channel_id=g.line_channel_id AND s.group_hash=g.group_hash AND app.owner_group_owner_now(g.org_id,c.id))) END
 FROM app.owner_groups g WHERE g.id=p_group
$$;

-- Private. May this card be shown now? One that names a home only while homes may be named, and only homes of this group.
CREATE FUNCTION app.owner_group_card_open(p_group uuid,p_version text,p_options jsonb) RETURNS boolean
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 WITH named AS (SELECT (x#>>'{}')::uuid AS home FROM jsonb_path_query(p_options,'$[*].homes[*]') x)
 SELECT NOT EXISTS (SELECT 1 FROM named) OR (app.owner_group_open(p_group,p_version) IS TRUE AND NOT EXISTS (SELECT 1 FROM named n WHERE n.home NOT IN (SELECT h.property_id FROM app.owner_group_homes(p_group) h)))
$$;

-- One card with buttons, or one sentence without: counted, and what the buttons stand for is kept. p_text is only compared, never kept. NULL = say nothing.
CREATE FUNCTION app.owner_group_card(p_channel uuid,p_group_hash text,p_identity_hash text,p_at timestamptz,p_version text,p_policies text[],p_text text,p_options jsonb) RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE h jsonb:=app.owner_group_heard(p_channel,p_group_hash,p_identity_hash,p_at,p_version,p_policies); v_group uuid:=(h->>'groupId')::uuid;
BEGIN
 IF h->>'do' IS DISTINCT FROM 'read' OR app.owner_group_card_open(v_group,p_version,p_options) IS NOT TRUE THEN RETURN NULL; END IF;
 RETURN app.owner_group_say(v_group,'card',md5(jsonb_build_array(p_text,p_options)::text),md5(''),interval '10 seconds',nullif(p_options,'[]'::jsonb));
END $$;

-- Asked right before the card goes to LINE. False = nothing is sent.
CREATE FUNCTION app.owner_group_card_holds(p_card uuid,p_channel uuid,p_group_hash text,p_identity_hash text,p_at timestamptz,p_version text,p_policies text[]) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE h jsonb:=app.owner_group_heard(p_channel,p_group_hash,p_identity_hash,p_at,p_version,p_policies);
BEGIN
 RETURN h->>'do' IS NOT DISTINCT FROM 'read' AND EXISTS (SELECT 1 FROM app.owner_group_answers a WHERE a.id=p_card AND a.question='card' AND a.accepted_at IS NULL AND a.group_id=(h->>'groupId')::uuid
  AND app.owner_group_card_open(a.group_id,p_version,coalesce(a.options,'[]'::jsonb)));
END $$;

-- What one button stands for. NULL = older than a day, or not a card of this group. Whether its homes still count is asked again with whatever comes next.
CREATE FUNCTION app.owner_group_pressed(p_group uuid,p_card uuid,p_button integer) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT a.options->p_button FROM app.owner_group_answers a JOIN app.owner_groups g ON g.id=a.group_id WHERE a.id=p_card AND a.group_id=p_group AND g.ended_at IS NULL AND a.question='card' AND p_button>=0 AND a.created_at>clock_timestamp()-interval '1 day'
$$;

-- As before, and what the buttons of older cards stood for goes.
CREATE OR REPLACE FUNCTION app.owner_group_purge() RETURNS integer
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE n integer;
BEGIN
 DELETE FROM app.owner_group_invites i WHERE i.expires_at<=clock_timestamp();
 DELETE FROM app.owner_group_answers x WHERE x.created_at<now()-interval '90 days';
 UPDATE app.owner_group_answers x SET options=NULL WHERE x.options IS NOT NULL AND x.created_at<=now()-interval '1 day';
 DELETE FROM app.owner_group_days x WHERE x.day<current_date-90;
 DELETE FROM app.owner_groups g WHERE g.ended_at<now()-interval '90 days'; GET DIAGNOSTICS n=ROW_COUNT;
 RETURN n;
END $$;

REVOKE ALL ON FUNCTION app.owner_group_say(uuid,text,text,text,interval,jsonb), app.owner_group_open(uuid,text), app.owner_group_choosing(uuid,text), app.owner_group_card_open(uuid,text,jsonb), app.owner_group_card(uuid,text,text,timestamptz,text,text[],text,jsonb), app.owner_group_card_holds(uuid,uuid,text,text,timestamptz,text,text[]), app.owner_group_pressed(uuid,uuid,integer),
 app.owner_group_reply(uuid,text,text,timestamptz,text,text[],text,date,date,boolean,uuid[],uuid[],boolean,text,boolean,boolean) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.owner_group_choosing(uuid,text), app.owner_group_card(uuid,text,text,timestamptz,text,text[],text,jsonb), app.owner_group_card_holds(uuid,uuid,text,text,timestamptz,text,text[]), app.owner_group_pressed(uuid,uuid,integer), app.owner_group_reply(uuid,text,text,timestamptz,text,text[],text,date,date,boolean,uuid[],uuid[],boolean,text,boolean,boolean) TO service_role;
COMMIT;
