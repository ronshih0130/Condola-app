-- Back to the version before. Put the previous app version back first: the new one calls these functions. The cards go, so their buttons do nothing any more; a day with more than 30 answers counts as full.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';
DROP FUNCTION app.owner_group_card(uuid,text,text,timestamptz,text,text[],text,jsonb);
DROP FUNCTION app.owner_group_card_holds(uuid,uuid,text,text,timestamptz,text,text[]);
DROP FUNCTION app.owner_group_card_open(uuid,text,jsonb);
DROP FUNCTION app.owner_group_choosing(uuid,text);
DROP FUNCTION app.owner_group_open(uuid,text);
DROP FUNCTION app.owner_group_pressed(uuid,uuid,integer);
DROP FUNCTION app.owner_group_reply(uuid,text,text,timestamptz,text,text[],text,date,date,boolean,uuid[],uuid[],boolean,text,boolean,boolean);
DROP FUNCTION app.owner_group_say(uuid,text,text,text,interval,jsonb);
CREATE FUNCTION app.owner_group_reply(p_channel uuid,p_group_hash text,p_identity_hash text,p_at timestamptz,p_version text,p_policies text[],p_question text,p_month date,p_until date,p_open boolean,p_units uuid[],p_rooms uuid[],p_one boolean,p_kind text,p_amounts boolean) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE h jsonb:=app.owner_group_heard(p_channel,p_group_hash,p_identity_hash,p_at,p_version,p_policies); g app.owner_groups; v_facts jsonb; v_about text; v_said text; v_id uuid;
BEGIN
 IF h->>'do' IS DISTINCT FROM 'read' OR p_question IS NULL OR p_question NOT IN ('report','paid','repair') THEN RETURN NULL; END IF;
 -- app.owner_group_heard holds the group's row, so two questions are answered one after the other.
 SELECT x.* INTO g FROM app.owner_groups x WHERE x.id=(h->>'groupId')::uuid;
 v_facts:=app.owner_group_facts(g.id,p_version,p_question,p_month,p_until,p_open,p_units,p_rooms,p_one,p_kind,p_amounts);
 IF v_facts IS NULL THEN RETURN NULL; END IF;
 v_about:=md5(jsonb_build_array(p_question,p_month,p_until,p_open,p_units,p_rooms,p_one,p_kind)::text); v_said:=md5(v_facts::text);
 IF EXISTS (SELECT 1 FROM app.owner_group_answers a WHERE a.group_id=g.id AND a.question=p_question AND a.about=v_about AND a.said=v_said
   AND (a.accepted_at>clock_timestamp()-interval '10 minutes' OR (a.accepted_at IS NULL AND a.created_at>clock_timestamp()-interval '1 minute'))) THEN RETURN NULL; END IF;
 INSERT INTO app.owner_group_days AS d (group_id,day,answer_count) SELECT g.id,(now() AT TIME ZONE o.timezone)::date,1 FROM public.organizations o WHERE o.id=g.org_id
  ON CONFLICT (group_id,day) DO UPDATE SET answer_count=d.answer_count+1 WHERE d.answer_count<30;
 IF NOT FOUND THEN RETURN NULL; END IF;
 INSERT INTO app.owner_group_answers(group_id,question,about,said) VALUES(g.id,p_question,v_about,v_said) RETURNING id INTO v_id;
 RETURN jsonb_build_object('id',v_id,'orgId',g.org_id,'facts',v_facts);
END $$;
REVOKE ALL ON FUNCTION app.owner_group_reply(uuid,text,text,timestamptz,text,text[],text,date,date,boolean,uuid[],uuid[],boolean,text,boolean) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.owner_group_reply(uuid,text,text,timestamptz,text,text[],text,date,date,boolean,uuid[],uuid[],boolean,text,boolean) TO service_role;
CREATE OR REPLACE FUNCTION app.owner_group_purge() RETURNS integer
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE n integer;
BEGIN
 DELETE FROM app.owner_group_invites i WHERE i.expires_at<=clock_timestamp();
 DELETE FROM app.owner_group_answers x WHERE x.created_at<now()-interval '90 days';
 DELETE FROM app.owner_group_days x WHERE x.day<current_date-90;
 DELETE FROM app.owner_groups g WHERE g.ended_at<now()-interval '90 days'; GET DIAGNOSTICS n=ROW_COUNT;
 RETURN n;
END $$;
DELETE FROM app.owner_group_answers WHERE question='card';
UPDATE app.owner_group_days SET answer_count=30 WHERE answer_count>30;
ALTER TABLE app.owner_group_answers DROP COLUMN options, DROP CONSTRAINT owner_group_answers_question_check, ADD CONSTRAINT owner_group_answers_question_check CHECK (question IN ('report','paid','repair','called'));
ALTER TABLE app.owner_group_days DROP CONSTRAINT owner_group_days_answer_count_check, ADD CONSTRAINT owner_group_days_answer_count_check CHECK (answer_count BETWEEN 0 AND 30);
COMMIT;
