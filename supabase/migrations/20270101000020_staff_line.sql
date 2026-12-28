-- PLT-60: an admin or manager connects a LINE account once, and from then on starts an owners' group with one tap in the group. It only recognises the
-- person: nobody is signed in with it and no message is sent because of it, so it has its own small table and touches neither the LINE sign-in nor B-041.
-- And a change asked for with the first version: a message in a group that nobody has set up isn't looked at any more, unless a tenants' code is waiting.
-- Off until platform_settings.staff_line is on, besides the switches of the owners' groups; no row is seeded.
-- LINE's user number, name and picture are never stored: only the keyed hash that LINE's own events are compared by, too.
-- Two new tables (RLS on, no policy, no direct grants), two new columns, new functions, one new trigger, and a new body for app.owner_group_heard.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';

CREATE TABLE app.staff_line_accounts (
 org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
 user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
 identity_hash text NOT NULL CHECK (identity_hash ~ '^[0-9a-f]{64}$'),
 connected_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY (org_id,user_id),
 -- One LINE account is one person of a company. In another company it may be connected again.
 UNIQUE (org_id,identity_hash),
 FOREIGN KEY (org_id,user_id) REFERENCES public.org_members(org_id,user_id) ON DELETE CASCADE
);
CREATE INDEX staff_line_accounts_identity ON app.staff_line_accounts(identity_hash);

-- On the way to LINE and back: ten minutes, once, one for each person of a company.
CREATE TABLE app.staff_line_flows (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
 user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
 session_id uuid NOT NULL REFERENCES public.auth_sessions(id) ON DELETE CASCADE,
 line_channel_id uuid NOT NULL REFERENCES public.line_channels(id) ON DELETE CASCADE,
 -- Of three random values: LINE gives the first back, the browser keeps the second, the third stands in LINE's signed answer.
 state_hash text NOT NULL UNIQUE CHECK (state_hash ~ '^[0-9a-f]{64}$'),
 proof_hash text NOT NULL CHECK (proof_hash ~ '^[0-9a-f]{64}$'),
 nonce_hash text NOT NULL CHECK (nonce_hash ~ '^[0-9a-f]{64}$'),
 expires_at timestamptz NOT NULL DEFAULT clock_timestamp()+interval '10 minutes',
 claimed_at timestamptz,
 UNIQUE (org_id,user_id)
);
ALTER TABLE app.staff_line_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.staff_line_flows ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON app.staff_line_accounts, app.staff_line_flows FROM PUBLIC,anon,authenticated,service_role;

-- tap_token = the card with this token_hash carried the button that posts our sentence, and the words that say it is looked for. Never an older card, nor the
-- next one that an older app sends.
-- shown_at = when somebody we didn't recognise was last shown the way to our page.
ALTER TABLE app.owner_group_invites ADD COLUMN tap_token text, ADD COLUMN shown_at timestamptz;

-- The one switch of this file. Anything missing or odd is off.
CREATE FUNCTION app.staff_line_on() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT EXISTS (SELECT 1 FROM public.platform_settings f WHERE f.key='staff_line' AND f.value->'enabled'='true'::jsonb)
$$;

-- Private. The LINE account this company's people connect to: our shared one, and only where they can start owners' groups, which has a page only in 4.0.
-- NULL = not available, and a connection made before does nothing.
CREATE FUNCTION app.staff_line_channel(p_org uuid) RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT c.id FROM public.line_channels c WHERE c.mode='platform_default' AND c.login_channel_id IS NOT NULL AND app.staff_line_on() AND app.owner_group_on(p_org)
  AND app.owner_group_startable(c.id) AND app.b137_channel_active(p_org,c.id)
  AND EXISTS (SELECT 1 FROM public.organizations o WHERE o.id=p_org AND o.feature_flags @> '{"brand_v2":true,"brand_v3":true,"brand_v4":true}')
$$;

-- Private. Admin or manager of this company now, as their own role, and not paused. Asked again every time.
CREATE FUNCTION app.staff_line_may(p_org uuid,p_user uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT EXISTS (SELECT 1 FROM public.org_members m WHERE m.org_id=p_org AND m.user_id=p_user AND m.role IN ('admin','manager')
   AND m.status='active' AND NOT app.b056_member_paused(m.org_id,m.user_id))
  AND NOT EXISTS (SELECT 1 FROM app.b017_assignments a WHERE a.org_id=p_org AND a.user_id=p_user AND a.role_id IS NOT NULL)
$$;

-- Private. Every company in which this person may start an owners' group now, connected there or not.
CREATE FUNCTION app.staff_line_orgs(p_user uuid) RETURNS uuid[]
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT coalesce(array_agg(m.org_id ORDER BY m.org_id),'{}') FROM public.org_members m WHERE m.user_id=p_user AND app.staff_line_may(m.org_id,p_user) AND app.staff_line_channel(m.org_id) IS NOT NULL
$$;

-- Private. The signed-in person, who works in this company now. Raises otherwise.
CREATE FUNCTION app.staff_line_me(p_org uuid) RETURNS uuid
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 IF auth.uid() IS NULL OR current_setting('app.active_org_id',true) IS DISTINCT FROM p_org::text OR current_setting('app.env',true) IS DISTINCT FROM 'live'
  THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 RETURN auth.uid();
END $$;

-- For the row on 我的帳號. may = the role allows it; open = this person may connect here now; connected = since when, also when the role has changed: they can
-- always end it; several = more than one company, so a tap alone doesn't say which.
CREATE FUNCTION app.staff_line_status(p_org uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE uid uuid:=app.staff_line_me(p_org);
BEGIN
 RETURN jsonb_build_object('may',app.staff_line_may(p_org,uid),'open',p_org=ANY(app.staff_line_orgs(uid)),'several',cardinality(app.staff_line_orgs(uid))>1,
  'connected',(SELECT s.connected_at FROM app.staff_line_accounts s WHERE s.org_id=p_org AND s.user_id=uid));
END $$;

-- 「綁定 LINE」. The number of LINE's sign-in page, or NULL = not available. An older attempt of this person ends.
CREATE FUNCTION app.staff_line_begin(p_org uuid,p_session uuid,p_state text,p_proof text,p_nonce text) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE uid uuid:=app.staff_line_me(p_org); v_channel uuid:=app.staff_line_channel(p_org);
BEGIN
 IF v_channel IS NULL OR app.staff_line_may(p_org,uid) IS NOT TRUE
  OR NOT EXISTS (SELECT 1 FROM public.auth_sessions s WHERE s.id=p_session AND s.user_id=uid AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp()) THEN RETURN NULL; END IF;
 INSERT INTO app.staff_line_flows AS f (org_id,user_id,session_id,line_channel_id,state_hash,proof_hash,nonce_hash) VALUES(p_org,uid,p_session,v_channel,p_state,p_proof,p_nonce)
  ON CONFLICT (org_id,user_id) DO UPDATE SET id=excluded.id,session_id=excluded.session_id,line_channel_id=excluded.line_channel_id,state_hash=excluded.state_hash,
   proof_hash=excluded.proof_hash,nonce_hash=excluded.nonce_hash,expires_at=excluded.expires_at,claimed_at=NULL;
 RETURN (SELECT c.login_channel_id FROM public.line_channels c WHERE c.id=v_channel);
END $$;

-- LINE sent somebody back. Counts once, in the same browser and the same sign-in, before LINE is asked who it is. NULL = not ours, used or too late.
CREATE FUNCTION app.staff_line_claim(p_org uuid,p_user uuid,p_session uuid,p_state text,p_proof text) RETURNS jsonb
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
 WITH u AS (UPDATE app.staff_line_flows f SET claimed_at=clock_timestamp() WHERE f.state_hash=p_state AND f.proof_hash=p_proof AND f.org_id=p_org AND f.user_id=p_user
   AND f.session_id=p_session AND f.claimed_at IS NULL AND f.expires_at>clock_timestamp() RETURNING f.*)
 SELECT jsonb_build_object('flow',u.id,'nonce',u.nonce_hash,'login',c.login_channel_id,'loginRef',c.login_channel_secret_ref,'messageRef',c.messaging_channel_secret_ref,'provider',c.line_provider_id)
  FROM u JOIN public.line_channels c ON c.id=u.line_channel_id
$$;

-- LINE's signed answer named the account. Everything is asked again: LINE and the person took their time. ok | taken = a colleague's | gone.
CREATE FUNCTION app.staff_line_save(p_flow uuid,p_identity_hash text) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE f app.staff_line_flows; v_old text;
BEGIN
 -- The member's row first, as in a suspension: whoever is suspended at this moment waits for this, and the trigger below then finds the row.
 PERFORM 1 FROM public.org_members m JOIN app.staff_line_flows x ON x.org_id=m.org_id AND x.user_id=m.user_id WHERE x.id=p_flow FOR SHARE OF m;
 DELETE FROM app.staff_line_flows x WHERE x.id=p_flow AND x.claimed_at>clock_timestamp()-interval '2 minutes' RETURNING x.* INTO f;
 IF f.id IS NULL THEN RETURN 'gone'; END IF;
 IF app.staff_line_may(f.org_id,f.user_id) IS NOT TRUE OR app.staff_line_channel(f.org_id) IS DISTINCT FROM f.line_channel_id
  OR NOT EXISTS (SELECT 1 FROM public.auth_sessions s WHERE s.id=f.session_id AND s.user_id=f.user_id AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp()) THEN RETURN 'gone'; END IF;
 -- A row the trigger had to leave behind claims nothing.
 DELETE FROM app.staff_line_accounts s WHERE s.org_id=f.org_id AND s.identity_hash=p_identity_hash AND s.user_id<>f.user_id
  AND NOT EXISTS (SELECT 1 FROM public.org_members m WHERE m.org_id=s.org_id AND m.user_id=s.user_id AND m.status::text='active');
 SELECT s.identity_hash INTO v_old FROM app.staff_line_accounts s WHERE s.org_id=f.org_id AND s.user_id=f.user_id FOR UPDATE;
 IF v_old=p_identity_hash THEN RETURN 'ok'; END IF;
 BEGIN
  INSERT INTO app.staff_line_accounts(org_id,user_id,identity_hash) VALUES(f.org_id,f.user_id,p_identity_hash)
   ON CONFLICT (org_id,user_id) DO UPDATE SET identity_hash=excluded.identity_hash,connected_at=excluded.connected_at;
 EXCEPTION WHEN unique_violation THEN RETURN 'taken'; END;
 INSERT INTO public.audit_log(org_id,actor_user_id,actor_role,table_name,row_id,action,event_type) VALUES(f.org_id,f.user_id,'authenticated','staff_line_accounts',f.user_id::text,
  CASE WHEN v_old IS NULL THEN 'insert' ELSE 'update' END::public.audit_action,'staff_line_connected');
 RETURN 'ok';
END $$;

-- 「解除綁定」. Always possible, whatever the role and the switches say now. Groups that are in use go on: they belong to the company.
CREATE FUNCTION app.staff_line_end(p_org uuid) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE uid uuid:=app.staff_line_me(p_org);
BEGIN
 -- An attempt that is still at LINE's doesn't bring it back.
 DELETE FROM app.staff_line_flows f WHERE f.org_id=p_org AND f.user_id=uid;
 DELETE FROM app.staff_line_accounts s WHERE s.org_id=p_org AND s.user_id=uid;
 IF FOUND THEN INSERT INTO public.audit_log(org_id,actor_user_id,actor_role,table_name,row_id,action,event_type) VALUES(p_org,uid,'authenticated','staff_line_accounts',uid::text,'delete','staff_line_disconnected'); END IF;
END $$;

-- Private. Suspended or removed: the connection goes in the same step. It never stops that step: if our table can't be had, app.staff_line_may says no
-- anyway, and the daily clean-up takes the row.
CREATE FUNCTION app.staff_line_member_left() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='1s' AS $$
BEGIN
 BEGIN
  DELETE FROM app.staff_line_flows f WHERE f.org_id=NEW.org_id AND f.user_id=NEW.user_id;
  DELETE FROM app.staff_line_accounts s WHERE s.org_id=NEW.org_id AND s.user_id=NEW.user_id;
 EXCEPTION WHEN OTHERS THEN NULL; END;
 RETURN NULL;
END $$;
CREATE TRIGGER staff_line_member_left AFTER UPDATE OF status ON public.org_members
 FOR EACH ROW WHEN (NEW.status IS DISTINCT FROM 'active' AND OLD.status IS DISTINCT FROM NEW.status) EXECUTE FUNCTION app.staff_line_member_left();

-- Daily.
CREATE FUNCTION app.staff_line_purge() RETURNS void
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
 DELETE FROM app.staff_line_flows f WHERE f.expires_at<=clock_timestamp();
 DELETE FROM app.staff_line_accounts s WHERE NOT EXISTS (SELECT 1 FROM public.org_members m WHERE m.org_id=s.org_id AND m.user_id=s.user_id AND m.status::text='active')
$$;

-- Which button does the card get that goes to this group now? Written down before the card is sent, and each time the account is added.
CREATE FUNCTION app.owner_group_tappable(p_token_hash text) RETURNS boolean
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
 UPDATE app.owner_group_invites i SET tap_token=CASE WHEN app.staff_line_on() THEN i.token_hash END,shown_at=NULL WHERE i.token_hash=p_token_hash RETURNING i.tap_token IS NOT NULL
$$;

-- Somebody tapped the button in a group that waits: our own sentence stands there in their name. NULL = nothing waits here for a tap.
-- tell = started, the notice is due; card = not recognised, or not clearly one company: the way to our page, the same for everybody, at most once in ten minutes;
-- silent = shown just now. joined = when the account came, in LINE's milliseconds: the button is made from it again.
CREATE FUNCTION app.owner_group_tap(p_channel uuid,p_group_hash text,p_identity_hash text,p_at timestamptz) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE i app.owner_group_invites; v_orgs uuid[]:='{}'; v_users uuid[]; v_id uuid;
BEGIN
 PERFORM app.owner_group_lock(p_group_hash);
 SELECT x.* INTO i FROM app.owner_group_invites x WHERE x.line_channel_id=p_channel AND x.group_hash=p_group_hash AND x.expires_at>clock_timestamp() AND x.joined_at<=p_at FOR UPDATE;
 IF i.token_hash IS NULL OR i.tap_token IS DISTINCT FROM i.token_hash OR app.staff_line_on() IS NOT TRUE OR app.owner_group_startable(p_channel) IS NOT TRUE THEN RETURN NULL; END IF;
 SELECT array_agg(DISTINCT s.user_id) INTO v_users FROM app.staff_line_accounts s
  WHERE s.identity_hash=p_identity_hash AND app.staff_line_may(s.org_id,s.user_id) AND app.staff_line_channel(s.org_id)=p_channel;
 -- All companies of the person count, also one where they haven't connected: the group may be meant for that one.
 IF cardinality(v_users)=1 THEN v_orgs:=app.staff_line_orgs(v_users[1]); END IF;
 IF cardinality(v_orgs)=1 AND i.shown_name IS NOT NULL THEN
  DELETE FROM app.owner_group_invites x WHERE x.token_hash=i.token_hash;
  INSERT INTO app.owner_groups(org_id,line_channel_id,group_hash,token_hash,joined_at,shown_name) VALUES(v_orgs[1],i.line_channel_id,i.group_hash,i.token_hash,i.joined_at,i.shown_name) RETURNING id INTO v_id;
  INSERT INTO public.audit_log(org_id,actor_user_id,actor_role,table_name,row_id,action,event_type,new_row)
   VALUES(v_orgs[1],v_users[1],'app','owner_groups',v_id::text,'insert','owner_group_started','{"by":"line"}');
  RETURN '{"do":"tell","round":0}';
 END IF;
 IF i.shown_at>clock_timestamp()-interval '10 minutes' THEN RETURN '{"do":"silent"}'; END IF;
 UPDATE app.owner_group_invites x SET shown_at=clock_timestamp() WHERE x.token_hash=i.token_hash;
 RETURN jsonb_build_object('do','card','joined',round(extract(epoch FROM i.joined_at)*1000));
END $$;

-- As before for a group in use. For any other group the answer now also says whether its words may be looked at at all. NULL = go on as if there were no
-- owners' groups: it is a tenants' group, or a code for one waits and may be posted here. silent and unknown = nobody has set this group up: no text is looked at, and
-- the server's log says only that.
-- look = a button waits here: name = LINE's name for the group is missing, tap = our own sentence starts it, text = a tenants' code waits.
CREATE OR REPLACE FUNCTION app.owner_group_heard(p_channel uuid,p_group_hash text,p_identity_hash text,p_at timestamptz,p_version text,p_policies text[]) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE g app.owner_groups; i app.owner_group_invites; v_code boolean;
BEGIN
 g:=app.owner_group_of(p_channel,p_group_hash);
 IF g.id IS NULL THEN
  v_code:=EXISTS (SELECT 1 FROM app.helper_group_setups s WHERE s.line_channel_id=p_channel AND s.used_at IS NULL AND s.ended_at IS NULL AND s.expires_at>clock_timestamp());
  SELECT x.* INTO i FROM app.owner_group_invites x WHERE x.line_channel_id=p_channel AND x.group_hash=p_group_hash AND x.expires_at>clock_timestamp();
  IF i.token_hash IS NOT NULL AND app.owner_group_startable(p_channel) THEN
   RETURN jsonb_build_object('do','look','name',i.shown_name IS NULL,'tap',i.tap_token IS NOT DISTINCT FROM i.token_hash AND app.staff_line_on(),'text',v_code); END IF;
  RETURN CASE WHEN v_code OR EXISTS (SELECT 1 FROM app.helper_group_setups s WHERE s.line_channel_id=p_channel AND s.group_hash=p_group_hash AND s.ended_at IS NULL) THEN NULL ELSE '{"do":"silent","unknown":true}'::jsonb END;
 END IF;
 IF app.owner_group_silent(g.id) IS NOT NULL THEN RETURN '{"do":"silent"}'; END IF;
 -- The message that brings the notice isn't read either.
 IF g.told_version IS DISTINCT FROM p_version THEN RETURN jsonb_build_object('do','tell','round',g.told_round); END IF;
 -- LINE's clock and ours are two clocks. Nothing written before the notice is read, however late LINE delivers it.
 IF p_at<g.told_at+interval '2 seconds' THEN RETURN '{"do":"silent"}'; END IF;
 IF app.owner_group_may_read(g.org_id,p_channel,p_identity_hash,p_policies) IS NOT TRUE THEN RETURN '{"do":"unread"}'; END IF;
 RETURN jsonb_build_object('do','read','groupId',g.id);
END $$;

DO $rights$
DECLARE f regprocedure;
BEGIN
 FOR f IN SELECT p.oid::regprocedure FROM pg_catalog.pg_proc p WHERE p.pronamespace='app'::regnamespace AND (p.proname ~ '^staff_line_' OR p.proname IN ('owner_group_tap','owner_group_tappable')) LOOP
  EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC,anon,authenticated,service_role',f);
 END LOOP;
END $rights$;
GRANT EXECUTE ON FUNCTION app.staff_line_on(), app.staff_line_claim(uuid,uuid,uuid,text,text), app.staff_line_save(uuid,text), app.staff_line_purge(),
 app.owner_group_tap(uuid,text,text,timestamptz), app.owner_group_tappable(text) TO service_role;
GRANT EXECUTE ON FUNCTION app.staff_line_status(uuid), app.staff_line_begin(uuid,uuid,text,text,text), app.staff_line_end(uuid) TO authenticated;
COMMIT;
