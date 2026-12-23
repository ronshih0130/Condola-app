-- PLT-55: whether somebody is a friend of the official account came only from LINE's follow and unfollow events, and
-- those are kept only for a linked person. Who added the account before joining stayed "not a friend" for good.
-- During a LINE sign-in the server now asks LINE Login's friendship status, and keeps yes or no and the date.
-- No backfill, no send.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';

INSERT INTO public.platform_settings(key,value) VALUES
 ('line_friend_check','{"enabled":false,"allowed_org_ids":[],"prompt":false}') ON CONFLICT(key) DO NOTHING;

-- An invitation is joined one request after LINE's answer. Until then the answer, or a later follow or unfollow event,
-- waits on that sign-in's own row.
-- friend_by_page: only the page inside LINE said so, not LINE itself.
ALTER TABLE app.b033_line_flows ADD COLUMN friend_answer boolean, ADD COLUMN friend_answered_at timestamptz,
 ADD COLUMN friend_by_page boolean NOT NULL DEFAULT false,
 ADD CONSTRAINT b033_line_flows_friend_answer_check CHECK((friend_answer IS NULL)=(friend_answered_at IS NULL));
CREATE INDEX line_friend_running_flows ON app.b033_line_flows(verified_hash) WHERE verified_hash IS NOT NULL AND consumed_at IS NULL;

-- What LINE itself last answered to the server about this person, and when an answer opened the identity although no event
-- said so. app.line_friend_proven reads them for a new link.
ALTER TABLE app.b033_line_identities ADD COLUMN friend_answer boolean, ADD COLUMN friend_answered_at timestamptz,
 ADD COLUMN friend_opened_at timestamptz,
 ADD CONSTRAINT b033_line_identities_friend_answer_check CHECK((friend_answer IS NULL)=(friend_answered_at IS NULL));

-- Both switches of one company. Missing or malformed is off.
CREATE FUNCTION app.line_friend_check_on(p_org uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT EXISTS (
  SELECT 1 FROM public.organizations o JOIN public.platform_settings s ON s.key='line_friend_check'
  WHERE o.id=p_org AND o.feature_flags->'line_friend_check'='true'::jsonb AND s.value->'enabled'='true'::jsonb
   AND jsonb_typeof(s.value->'allowed_org_ids')='array' AND s.value->'allowed_org_ids' @> jsonb_build_array(o.id::text))
$$;

-- The newest of LINE's answers and events counts. p_checked_at is taken before the question, so an event that came in
-- between, or comes later, wins. Same rows and same order of locks as app.b033_webhook_record.
-- The identity is shared by all companies on the channel; only LINE's events say no there. An answer goes to the links of
-- companies whose switch is on, or with p_org to that company's alone. A yes also opens the shared identity, because a
-- message needs both; it leaves the day of the last event as it is, and no other company's link changes. A page's answer
-- (p_by_page) is never kept as LINE's own.
-- Not callable from outside.
CREATE FUNCTION app.line_friend_write(p_channel uuid,p_identity_hash text,p_friend boolean,p_checked_at timestamptz,p_org uuid,p_by_page boolean) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='2s' AS $$
DECLARE v_identity uuid;
BEGIN
 PERFORM app.lock_line_owner('line',p_identity_hash);
 SELECT id INTO v_identity FROM app.b033_line_identities
  WHERE line_channel_id=p_channel AND provider_user_hash=p_identity_hash AND status='linked' AND unlinked_at IS NULL
   AND (friend_state_at IS NULL OR friend_state_at<p_checked_at) FOR UPDATE;
 IF NOT FOUND THEN RETURN false; END IF;
 IF NOT p_by_page THEN UPDATE app.b033_line_identities SET friend_answer=p_friend,friend_answered_at=p_checked_at
  WHERE id=v_identity AND (friend_answered_at IS NULL OR friend_answered_at<p_checked_at); END IF;
 UPDATE public.line_account_links SET is_friend=p_friend,friend_event_at=p_checked_at,friend_event_id=NULL
  WHERE login_identity_id=v_identity AND line_channel_id=p_channel AND status='linked' AND unlinked_at IS NULL
   AND (p_org IS NULL OR org_id=p_org) AND app.line_friend_check_on(org_id)
   AND (friend_event_at IS NULL OR friend_event_at<p_checked_at);
 IF NOT FOUND THEN RETURN false; END IF;
 IF p_friend THEN UPDATE app.b033_line_identities SET friend_state=true,friend_opened_at=p_checked_at WHERE id=v_identity AND NOT friend_state; END IF;
 RETURN true;
END $$;

-- What a new link may start with: the newest of LINE's events and LINE's own answers to the server. A page's yes opens the
-- identity for its own company, and proves nothing to the next one.
CREATE FUNCTION app.line_friend_proven(p_identity uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT coalesce((SELECT CASE
   WHEN i.friend_answered_at IS NOT NULL AND (i.friend_state_at IS NULL OR i.friend_state_at<i.friend_answered_at) THEN i.friend_answer
   WHEN i.friend_opened_at IS NULL OR i.friend_state_at>=i.friend_opened_at THEN i.friend_state
   ELSE false END FROM app.b033_line_identities i WHERE i.id=p_identity),false)
$$;
DO $patch$
DECLARE fn regprocedure:='app.b033_link(uuid,text,uuid,text)'::regprocedure; body text; amended text;
BEGIN
 SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid=fn;
 IF md5(body)<>'8203a1ed713341ee03252275d1c3dff1' THEN RAISE EXCEPTION 'friend check: b033_link changed' USING ERRCODE='23514'; END IF;
 amended:=replace(body,'now(),p_consent,true,ident.friend_state)','now(),p_consent,true,app.line_friend_proven(ident.id))');
 IF md5(amended)<>'4134b90a0e88d83f541f4dd2d3cec093' THEN RAISE EXCEPTION 'friend check: b033_link patch failed' USING ERRCODE='23514'; END IF;
 EXECUTE replace(pg_catalog.pg_get_functiondef(fn),body,amended);
END $patch$;

-- LINE's answer to the server, or (p_by_page) to the page inside LINE, which counts only in this sign-in's company.
-- The sign-in's own row takes it while the person hasn't joined yet; that row comes first,
-- as in a join, so the two never wait for each other. A person who is already linked gets it at once.
CREATE FUNCTION app.line_friend_answered(p_flow uuid,p_identity_hash text,p_friend boolean,p_checked_at timestamptz,p_by_page boolean DEFAULT false) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='2s' AS $$
DECLARE v_channel uuid; v_org uuid;
BEGIN
 IF p_flow IS NULL OR p_identity_hash IS NULL OR p_friend IS NULL OR p_checked_at IS NULL OR p_by_page IS NULL
  OR p_checked_at<clock_timestamp()-interval '5 minutes' OR p_checked_at>clock_timestamp()+interval '1 minute' THEN RETURN false; END IF;
 SELECT line_channel_id,org_id INTO v_channel,v_org FROM app.b033_line_flows
  WHERE id=p_flow AND verified_hash=p_identity_hash AND kind<>'esign_identity' FOR UPDATE;
 IF NOT FOUND THEN RETURN false; END IF;
 UPDATE app.b033_line_flows SET friend_answer=p_friend,friend_answered_at=p_checked_at,friend_by_page=p_by_page WHERE id=p_flow AND consumed_at IS NULL
  AND (friend_answered_at IS NULL OR friend_answered_at<p_checked_at);
 RETURN app.line_friend_write(v_channel,p_identity_hash,p_friend,p_checked_at,CASE WHEN p_by_page THEN v_org END,p_by_page);
END $$;

-- A follow or unfollow event of somebody who is about to join. Without a link app.b033_webhook_record keeps nothing, and
-- the answer on the sign-in's own row would win at the join although it is older. Called before the lock on the person,
-- because a join also takes its own row first. Only sign-ins of companies whose switch is on are locked, so with the switch
-- off this waits for nobody.
CREATE FUNCTION app.line_friend_event(p_channel uuid,p_identity_hash text,p_friend boolean,p_event_ts timestamptz) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='2s' AS $$
BEGIN
 IF p_channel IS NULL OR p_identity_hash IS NULL OR p_friend IS NULL OR p_event_ts IS NULL THEN RETURN; END IF;
 PERFORM 1 FROM app.b033_line_flows WHERE verified_hash=p_identity_hash AND consumed_at IS NULL
  AND line_channel_id=p_channel AND kind<>'esign_identity' AND expires_at>clock_timestamp()
  AND app.line_friend_check_on(org_id) ORDER BY id FOR UPDATE;
 UPDATE app.b033_line_flows SET friend_answer=p_friend,friend_answered_at=p_event_ts,friend_by_page=false WHERE verified_hash=p_identity_hash
  AND consumed_at IS NULL AND line_channel_id=p_channel AND kind<>'esign_identity' AND expires_at>clock_timestamp()
  AND app.line_friend_check_on(org_id)
  AND (friend_answered_at IS NULL OR friend_answered_at<p_event_ts OR (friend_answered_at=p_event_ts AND NOT p_friend));
END $$;

-- At the join: what LINE said last in this same sign-in.
CREATE FUNCTION app.line_friend_joined(p_flow uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE f app.b033_line_flows%ROWTYPE;
BEGIN
 SELECT * INTO f FROM app.b033_line_flows WHERE id=p_flow AND friend_answer IS NOT NULL AND verified_hash IS NOT NULL;
 IF NOT FOUND THEN RETURN false; END IF;
 RETURN app.line_friend_write(f.line_channel_id,f.verified_hash,f.friend_answer,f.friend_answered_at,f.org_id,f.friend_by_page);
END $$;

REVOKE ALL ON FUNCTION app.line_friend_check_on(uuid),app.line_friend_write(uuid,text,boolean,timestamptz,uuid,boolean),app.line_friend_proven(uuid),
 app.line_friend_answered(uuid,text,boolean,timestamptz,boolean),app.line_friend_event(uuid,text,boolean,timestamptz),
 app.line_friend_joined(uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.line_friend_check_on(uuid),app.line_friend_answered(uuid,text,boolean,timestamptz,boolean),
 app.line_friend_event(uuid,text,boolean,timestamptz),app.line_friend_joined(uuid) TO service_role;
COMMIT;
