-- PLT-60: the helper answers one question in a group of owners: is the month's report ready. For two others it only gives the button to the page.
-- Never an amount, a tenant or a home. With owners of different homes in the group it says nothing about any state.
-- It saves what was asked (one of three names and a month) and what was said, without a word of anybody and without who asked; 90 days, app.owner_group_purge.
-- Off with platform_settings.owner_group. Two new tables (RLS on, no policy, no direct grants), new functions, new bodies for app.owner_group_purge
-- and app.helper_ai_reserve, one more purpose for app.helper_ai_calls.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';

CREATE TABLE app.owner_group_answers (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 group_id uuid NOT NULL REFERENCES app.owner_groups(id) ON DELETE CASCADE,
 question text NOT NULL CHECK (question IN ('report','paid','repair')),
 -- The first day of the month that was meant. NULL = no month in the answer.
 month date CHECK (month=date_trunc('month',month)::date),
 said text NOT NULL CHECK (said IN ('ready','not_yet','button')),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 -- When LINE took the reply.
 accepted_at timestamptz,
 CHECK (question='report' OR (month IS NULL AND said='button')),
 CHECK (said='button' OR month IS NOT NULL)
);
CREATE INDEX owner_group_answers_group ON app.owner_group_answers(group_id,created_at DESC);
CREATE INDEX owner_group_answers_old ON app.owner_group_answers(created_at);
-- How many messages were read and answered on one of the company's days.
CREATE TABLE app.owner_group_days (
 group_id uuid NOT NULL REFERENCES app.owner_groups(id) ON DELETE CASCADE,
 day date NOT NULL,
 read_count integer NOT NULL DEFAULT 0 CHECK (read_count BETWEEN 0 AND 150),
 answer_count integer NOT NULL DEFAULT 0 CHECK (answer_count BETWEEN 0 AND 30),
 PRIMARY KEY (group_id,day)
);
ALTER TABLE app.owner_group_answers ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.owner_group_days ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON app.owner_group_answers, app.owner_group_days FROM PUBLIC,anon,authenticated,service_role;

-- Private. The homes an owner has in this company today, by its own day.
CREATE FUNCTION app.owner_group_homes(p_org uuid,p_contact uuid) RETURNS uuid[]
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT ARRAY(SELECT DISTINCT p.id FROM public.organizations o JOIN public.property_owners po ON po.org_id=o.id AND po.owner_contact_id=p_contact
  JOIN public.properties p ON p.org_id=po.org_id AND p.id=po.property_id AND p.archived_at IS NULL
  WHERE o.id=p_org AND po.effective_from<=(now() AT TIME ZONE o.timezone)::date AND (po.effective_to IS NULL OR po.effective_to>(now() AT TIME ZONE o.timezone)::date) ORDER BY p.id)
$$;

-- Private. May a state be said in front of everybody who sits in the group? Only if every listed owner in it has exactly the homes of the one who asks.
CREATE FUNCTION app.owner_group_alone(p_group uuid,p_contact uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT NOT EXISTS (SELECT 1 FROM app.owner_group_owners o WHERE o.group_id=p_group AND o.removed_at IS NULL AND o.contact_id IS DISTINCT FROM p_contact
  AND (o.contact_id IS NULL OR (app.owner_group_present(p_group,o.contact_id) AND app.owner_group_homes(o.org_id,o.contact_id) IS DISTINCT FROM app.owner_group_homes(o.org_id,p_contact))))
$$;

-- Private. The homes of the version of a report that its page shows, as app.statement_document works them out. NULL = that page shows no report.
CREATE FUNCTION app.owner_report_homes(p_statement uuid) RETURNS uuid[]
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE s public.owner_statements; v app.b014_statement_versions; d jsonb; m jsonb;
BEGIN
 SELECT * INTO s FROM public.owner_statements x WHERE x.id=p_statement;
 IF s.id IS NULL THEN RETURN NULL; END IF;
 SELECT * INTO v FROM app.b014_statement_versions x WHERE x.org_id=s.org_id AND x.statement_id=s.id ORDER BY x.version_no DESC LIMIT 1;
 SELECT x.detail INTO d FROM app.owner_statement_details x WHERE x.org_id=s.org_id AND x.statement_id=s.id AND x.version_id IS NOT DISTINCT FROM v.id;
 IF d IS NULL THEN
  IF v.id IS NOT NULL THEN RETURN NULL; END IF;
  RETURN ARRAY(SELECT DISTINCT l.property_id FROM public.owner_statement_lines l WHERE l.org_id=s.org_id AND l.statement_id=s.id AND l.property_id IS NOT NULL);
 END IF;
 m:=d->'snapshot';
 IF (d->>'owner_contact_id'=s.owner_contact_id::text AND m->>'statement_id'=s.id::text AND m->>'currency'=s.currency::text AND m->>'period_start'=s.period_start::text
   AND m->>'period_end'=s.period_end::text AND (v.id IS NULL OR m=v.snapshot)) IS NOT TRUE THEN RETURN NULL; END IF;
 RETURN ARRAY(SELECT value::uuid FROM jsonb_array_elements_text(d->'properties'));
END $$;

-- Private. ready = every report of this month is issued and this owner can open each of them now. not_yet = none was ever issued, and one can still be expected.
-- button = anything else: withdrawn, unreadable, one currency still open, too long ago, nothing let.
CREATE FUNCTION app.owner_group_report_state(p_org uuid,p_contact uuid,p_month date) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT CASE WHEN r.issued>0 AND r.other=0 AND r.readable THEN 'ready'
  WHEN r.any_row=0 AND p_month>=(date_trunc('month',c.day)-interval '1 month')::date AND NOT EXISTS (SELECT 1 FROM public.owner_statements s WHERE s.org_id=p_org
    AND s.owner_contact_id=p_contact AND s.status='issued' AND s.period_start>=(p_month+interval '1 month')::date)
   AND EXISTS (SELECT 1 FROM public.leases l WHERE l.org_id=p_org AND l.property_id=ANY(app.owner_group_homes(p_org,p_contact)) AND l.status IN ('active','ended','terminated')
    AND l.term && daterange(p_month,(p_month+interval '1 month')::date)) THEN 'not_yet'
  ELSE 'button' END
 FROM (SELECT (now() AT TIME ZONE o.timezone)::date AS day,(SELECT x.user_id FROM public.contacts x WHERE x.org_id=o.id AND x.id=p_contact) AS user_id FROM public.organizations o WHERE o.id=p_org) c
 CROSS JOIN LATERAL (SELECT count(*) FILTER (WHERE s.status='issued') AS issued,count(*) FILTER (WHERE s.status='draft') AS other,count(*) FILTER (WHERE s.status<>'draft') AS any_row,
   coalesce(bool_and(app.owner_report_reader(s.id,c.user_id,app.owner_report_homes(s.id),c.day)) FILTER (WHERE s.status='issued'),false) AS readable
  FROM public.owner_statements s WHERE s.org_id=p_org AND s.owner_contact_id=p_contact AND s.period_start>=p_month AND s.period_start<(p_month+interval '1 month')::date) r
$$;

-- Private. What may be said now, in front of this group.
CREATE FUNCTION app.owner_group_say(p_group uuid,p_contact uuid,p_question text,p_month date) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT CASE WHEN p_question='report' AND p_month IS NOT NULL AND app.owner_group_alone(p_group,p_contact) THEN app.owner_group_report_state(g.org_id,p_contact,p_month) ELSE 'button' END
 FROM app.owner_groups g WHERE g.id=p_group
$$;

-- One more message is going to the AI today. False = the day is full, or the group has been switched off, ended or paused since it was heard. The group's row is held first, so two messages at once can't both take the last place.
CREATE FUNCTION app.owner_group_read(p_group uuid) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE v_org uuid;
BEGIN
 SELECT g.org_id INTO v_org FROM app.owner_groups g WHERE g.id=p_group AND g.ended_at IS NULL FOR UPDATE;
 -- Asked only now: whatever was being changed while this waited for the row counts.
 IF v_org IS NULL OR app.owner_group_silent(p_group) IS NOT NULL THEN RETURN false; END IF;
 INSERT INTO app.owner_group_days AS d (group_id,day,read_count) SELECT p_group,(now() AT TIME ZONE o.timezone)::date,1 FROM public.organizations o WHERE o.id=v_org
  ON CONFLICT (group_id,day) DO UPDATE SET read_count=d.read_count+1 WHERE d.read_count<150;
 RETURN FOUND;
END $$;

-- What to say. The person and the group are checked again from the start: time has passed since the message was read. NULL = say nothing.
-- p_month is the month the message names, or NULL. A month nobody can mean gives the button without a month.
CREATE FUNCTION app.owner_group_answer(p_channel uuid,p_group_hash text,p_identity_hash text,p_at timestamptz,p_version text,p_policies text[],p_question text,p_month date) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE h jsonb:=app.owner_group_heard(p_channel,p_group_hash,p_identity_hash,p_at,p_version,p_policies); g app.owner_groups; v_today date; v_month date; v_said text; v_id uuid;
BEGIN
 IF h->>'do' IS DISTINCT FROM 'read' OR p_question IS NULL OR p_question NOT IN ('report','paid','repair') THEN RETURN NULL; END IF;
 -- app.owner_group_heard holds the group's row, so two questions are answered one after the other.
 SELECT x.* INTO g FROM app.owner_groups x WHERE x.id=(h->>'groupId')::uuid;
 SELECT (now() AT TIME ZONE o.timezone)::date INTO v_today FROM public.organizations o WHERE o.id=g.org_id;
 IF p_question='report' THEN
  -- Without a month: the last full one.
  v_month:=date_trunc('month',coalesce(p_month,(date_trunc('month',v_today)-interval '1 month')::date))::date;
  IF v_month NOT BETWEEN (date_trunc('month',v_today)-interval '12 months')::date AND (date_trunc('month',v_today)+interval '1 month')::date THEN v_month:=NULL; END IF;
 END IF;
 -- The same question isn't answered twice within ten minutes. One that is just on its way counts for a minute.
 IF EXISTS (SELECT 1 FROM app.owner_group_answers a WHERE a.group_id=g.id AND a.question=p_question AND a.month IS NOT DISTINCT FROM v_month
   AND (a.accepted_at>clock_timestamp()-interval '10 minutes' OR (a.accepted_at IS NULL AND a.created_at>clock_timestamp()-interval '1 minute'))) THEN RETURN NULL; END IF;
 INSERT INTO app.owner_group_days AS d (group_id,day,answer_count) VALUES(g.id,v_today,1) ON CONFLICT (group_id,day) DO UPDATE SET answer_count=d.answer_count+1 WHERE d.answer_count<30;
 IF NOT FOUND THEN RETURN NULL; END IF;
 v_said:=app.owner_group_say(g.id,(h->>'contactId')::uuid,p_question,v_month);
 INSERT INTO app.owner_group_answers(group_id,question,month,said) VALUES(g.id,p_question,v_month,v_said) RETURNING id INTO v_id;
 RETURN jsonb_build_object('id',v_id,'orgId',g.org_id,'said',v_said,'month',to_char(v_month,'YYYY-MM'));
END $$;

-- Asked right before the reply goes to LINE: is everything still so? False = nothing is sent.
CREATE FUNCTION app.owner_group_answer_holds(p_answer uuid,p_channel uuid,p_group_hash text,p_identity_hash text,p_at timestamptz,p_version text,p_policies text[]) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE h jsonb:=app.owner_group_heard(p_channel,p_group_hash,p_identity_hash,p_at,p_version,p_policies);
BEGIN
 RETURN coalesce(h->>'do'='read' AND EXISTS (SELECT 1 FROM app.owner_group_answers a WHERE a.id=p_answer AND a.group_id=(h->>'groupId')::uuid AND a.accepted_at IS NULL
  AND a.said=app.owner_group_say(a.group_id,(h->>'contactId')::uuid,a.question,a.month)),false);
END $$;

CREATE FUNCTION app.owner_group_answered(p_answer uuid) RETURNS void
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
 UPDATE app.owner_group_answers a SET accepted_at=clock_timestamp() WHERE a.id=p_answer AND a.accepted_at IS NULL
$$;

-- As before, and what was answered goes after 90 days.
CREATE OR REPLACE FUNCTION app.owner_group_purge() RETURNS integer
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE r record; n integer;
BEGIN
 FOR r IN SELECT g.id FROM app.owner_groups g WHERE g.ended_at IS NULL AND g.confirmed_at IS NULL
   AND coalesce(g.tied_at+interval '24 hours',g.code_expires_at)<=clock_timestamp() ORDER BY g.id FOR UPDATE SKIP LOCKED LOOP PERFORM app.owner_group_finish(r.id,'unanswered'); END LOOP;
 DELETE FROM app.owner_group_answers x WHERE x.created_at<now()-interval '90 days';
 DELETE FROM app.owner_group_days x WHERE x.day<current_date-90;
 DELETE FROM app.owner_groups g WHERE g.ended_at<now()-interval '90 days'; GET DIAGNOSTICS n=ROW_COUNT;
 RETURN n;
END $$;

ALTER TABLE app.helper_ai_calls DROP CONSTRAINT helper_ai_calls_purpose_check,
 ADD CONSTRAINT helper_ai_calls_purpose_check CHECK (purpose IN ('group','check','direct','form','owner_group'));

CREATE OR REPLACE FUNCTION app.helper_ai_reserve(p_purpose text,p_nano bigint) RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE v_id uuid;
BEGIN
 IF p_purpose IS NULL OR p_purpose NOT IN ('group','check','direct','form','owner_group') OR p_nano IS NULL OR p_nano<=0 THEN
  RAISE EXCEPTION 'helper_ai_reserve' USING ERRCODE='22023'; END IF;
 IF p_purpose IN ('group','check') AND NOT EXISTS (SELECT 1 FROM app.helper_group_setups s WHERE s.ended_at IS NULL AND s.expires_at>clock_timestamp()
   AND (s.used_at IS NOT NULL OR p_purpose='check') AND app.helper_group_lease_ok(s.org_id,s.lease_id,s.line_channel_id)) THEN RETURN NULL; END IF;
 -- One at a time, so two calls together cannot pass the cap.
 PERFORM pg_advisory_xact_lock(hashtextextended('condola:helper-ai-spend',0));
 IF (SELECT coalesce(sum(coalesce(c.cost_nano,c.reserved_nano)),0) FROM app.helper_ai_calls c)+p_nano>1000000000 THEN RETURN NULL; END IF;
 -- Groups of owners have US$0.10 of it to themselves: they never get more, and nobody else gets theirs.
 IF (SELECT coalesce(sum(coalesce(c.cost_nano,c.reserved_nano)),0) FROM app.helper_ai_calls c WHERE (c.purpose='owner_group')=(p_purpose='owner_group'))+p_nano
  >(CASE WHEN p_purpose='owner_group' THEN 100000000 ELSE 900000000 END) THEN RETURN NULL; END IF;
 IF p_purpose='owner_group' AND NOT EXISTS (SELECT 1 FROM app.owner_groups g WHERE g.confirmed_at IS NOT NULL AND g.ended_at IS NULL AND app.owner_group_on(g.org_id)) THEN RETURN NULL; END IF;
 -- The made-up list may use at most US$0.30 of it, so it cannot take the group's money.
 IF p_purpose='check' AND (SELECT coalesce(sum(coalesce(c.cost_nano,c.reserved_nano)),0) FROM app.helper_ai_calls c WHERE c.purpose='check')+p_nano>300000000 THEN RETURN NULL; END IF;
 -- One-to-one answers and the report form: only while their switch is on, and at most US$0.20 of it each.
 IF p_purpose IN ('direct','form') THEN
  IF NOT EXISTS (SELECT 1 FROM public.platform_settings WHERE key=CASE p_purpose WHEN 'direct' THEN 'assistant_one_to_one' ELSE 'assistant_form' END
    AND value->'enabled'='true'::jsonb) THEN RETURN NULL; END IF;
  IF (SELECT coalesce(sum(coalesce(c.cost_nano,c.reserved_nano)),0) FROM app.helper_ai_calls c WHERE c.purpose=p_purpose)+p_nano>200000000 THEN RETURN NULL; END IF;
 END IF;
 INSERT INTO app.helper_ai_calls(purpose,reserved_nano) VALUES(p_purpose,p_nano) RETURNING id INTO v_id;
 RETURN v_id;
END $$;

REVOKE ALL ON FUNCTION app.owner_group_homes(uuid,uuid), app.owner_group_alone(uuid,uuid), app.owner_report_homes(uuid), app.owner_group_report_state(uuid,uuid,date),
 app.owner_group_say(uuid,uuid,text,date), app.owner_group_read(uuid), app.owner_group_answer(uuid,text,text,timestamptz,text,text[],text,date),
 app.owner_group_answer_holds(uuid,uuid,text,text,timestamptz,text,text[]), app.owner_group_answered(uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.owner_group_read(uuid), app.owner_group_answer(uuid,text,text,timestamptz,text,text[],text,date),
 app.owner_group_answer_holds(uuid,uuid,text,text,timestamptz,text,text[]), app.owner_group_answered(uuid) TO service_role;
COMMIT;
