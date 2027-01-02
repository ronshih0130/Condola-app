-- PLT-60: a LINE group of owners, started with one press. The account joins and shows a button; an admin or manager opens our page with it, signs in
-- and starts the group for their company. This file has the waiting button, the group, its notice and whose words may be read there. It answers nothing.
-- Off until platform_settings.owner_group and the company's flag owner_group are both on, and line_group_leave too; no row is seeded.
-- LINE's group and user numbers and the button's token are never stored, only keyed or domain-separated hashes. No text of a message. The group's name is
-- kept while it waits or is in use; LINE may name a group after the people in it.
-- Two new tables (RLS on, no policy, no direct grants), new functions, one new trigger, and a new body for app.line_group_set_up.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';

-- The account was added to a group and nobody has started it yet. One for each group; it knows no company. Gone after 24 hours.
CREATE TABLE app.owner_group_invites (
 line_channel_id uuid NOT NULL REFERENCES public.line_channels(id) ON DELETE CASCADE,
 group_hash text NOT NULL CHECK (group_hash ~ '^[0-9a-f]{64}$'),
 -- Of the token in the button. Everybody in the group sees the button, so it names the group and nobody in it.
 token_hash text NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
 -- LINE's own time, like every event it is compared with.
 joined_at timestamptz NOT NULL,
 expires_at timestamptz NOT NULL DEFAULT clock_timestamp()+interval '24 hours',
 -- What LINE calls the group. Without it nobody could check on the page, so there is no start.
 shown_name text CHECK (char_length(shown_name) BETWEEN 1 AND 100),
 PRIMARY KEY (line_channel_id,group_hash)
);

CREATE TABLE app.owner_groups (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
 line_channel_id uuid NOT NULL REFERENCES public.line_channels(id) ON DELETE CASCADE,
 group_hash text NOT NULL CHECK (group_hash ~ '^[0-9a-f]{64}$'),
 -- Kept, so that a second press after a lost answer finds the group it started.
 token_hash text NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
 joined_at timestamptz NOT NULL,
 -- For the company's own list, as long as the group is in use.
 shown_name text CHECK (char_length(shown_name) BETWEEN 1 AND 100),
 started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 told_version text,
 told_at timestamptz,
 -- Goes up when somebody joins: a notice composed before that doesn't count as told.
 told_round integer NOT NULL DEFAULT 0,
 ended_at timestamptz,
 ended_why text CHECK (ended_why IN ('removed','staff')),
 CHECK ((told_version IS NULL)=(told_at IS NULL)),
 CHECK ((ended_at IS NULL)=(ended_why IS NULL)),
 CHECK ((ended_at IS NULL)=(shown_name IS NOT NULL))
);
CREATE UNIQUE INDEX owner_groups_tied ON app.owner_groups(line_channel_id,group_hash) WHERE ended_at IS NULL;
CREATE INDEX owner_groups_org ON app.owner_groups(org_id,started_at DESC);
CREATE INDEX owner_groups_ended ON app.owner_groups(ended_at) WHERE ended_at IS NOT NULL;

ALTER TABLE app.owner_group_invites ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.owner_groups ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON app.owner_group_invites, app.owner_groups FROM PUBLIC,anon,authenticated,service_role;

-- Private. Both switches, and a live company. Anything missing or odd is off.
CREATE FUNCTION app.owner_group_on(p_org uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT coalesce((SELECT o.environment::text='live' AND o.live_org_id IS NULL AND o.feature_flags->'owner_group'='true'::jsonb
   AND f.value->'enabled'='true'::jsonb AND jsonb_typeof(f.value->'allowed_org_ids')='array' AND f.value->'allowed_org_ids' ? o.id::text
  FROM public.organizations o JOIN public.platform_settings f ON f.key='owner_group' WHERE o.id=p_org),false)
$$;

-- Private. May a group be started on this LINE account at all? Only on our shared one, and only while it leaves unknown groups by itself:
-- the button and the page both say so. A company's own account never leaves (app.line_group_to_leave).
CREATE FUNCTION app.owner_group_startable(p_channel uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT app.line_group_leave_on() AND EXISTS (SELECT 1 FROM public.line_channels c WHERE c.id=p_channel AND c.mode='platform_default' AND c.is_active)
  AND EXISTS (SELECT 1 FROM public.platform_settings f WHERE f.key='owner_group' AND f.value->'enabled'='true'::jsonb AND jsonb_typeof(f.value->'allowed_org_ids')='array' AND f.value->'allowed_org_ids'<>'[]'::jsonb)
$$;

-- Private. An owner of this company who has a home there today, by the company's own day.
CREATE FUNCTION app.owner_group_owner_now(p_org uuid,p_contact uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT EXISTS (SELECT 1 FROM public.contacts c JOIN public.organizations o ON o.id=c.org_id
  JOIN public.property_owners po ON po.org_id=c.org_id AND po.owner_contact_id=c.id
  JOIN public.properties p ON p.org_id=po.org_id AND p.id=po.property_id AND p.archived_at IS NULL
  WHERE c.org_id=p_org AND c.id=p_contact AND c.is_owner AND c.archived_at IS NULL
   AND po.effective_from<=(now() AT TIME ZONE o.timezone)::date AND (po.effective_to IS NULL OR po.effective_to>(now() AT TIME ZONE o.timezone)::date))
$$;

-- Private. Why the helper says nothing in this group; NULL = it may speak. Asked again every time, nothing is remembered.
CREATE FUNCTION app.owner_group_silent(p_group uuid) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT CASE WHEN g.ended_at IS NOT NULL THEN 'ended' WHEN NOT app.owner_group_on(g.org_id) THEN 'off'
  WHEN NOT coalesce(app.b137_channel_active(g.org_id,g.line_channel_id),false) THEN 'channel' END FROM app.owner_groups g WHERE g.id=p_group
$$;

-- Private. The group that is in use now, locked for this event.
CREATE FUNCTION app.owner_group_of(p_channel uuid,p_group_hash text) RETURNS app.owner_groups
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT g.* FROM app.owner_groups g WHERE g.line_channel_id=p_channel AND g.group_hash=p_group_hash AND g.ended_at IS NULL FOR UPDATE
$$;

-- Private. The end. Its name goes at once; who ended it and when stays in the log.
CREATE FUNCTION app.owner_group_finish(p_group uuid,p_why text) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE g app.owner_groups; uid uuid:=auth.uid();
BEGIN
 UPDATE app.owner_groups x SET ended_at=clock_timestamp(),ended_why=p_why,shown_name=NULL WHERE x.id=p_group AND x.ended_at IS NULL RETURNING x.* INTO g;
 IF g.id IS NULL THEN RETURN; END IF;
 INSERT INTO public.audit_log(org_id,actor_user_id,actor_role,table_name,row_id,action,event_type,new_row)
  VALUES(g.org_id,uid,CASE WHEN uid IS NULL THEN 'app' ELSE 'authenticated' END,'owner_groups',g.id::text,'update','owner_group_ended',jsonb_build_object('why',p_why));
END $$;

-- Private. One LINE group, one tie, whichever kind: everything that ties a group, and what LINE says about joining and leaving, takes this lock
-- first. Staff who stop a group only hold its row.
CREATE FUNCTION app.owner_group_lock(p_group_hash text) RETURNS void
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT pg_advisory_xact_lock(hashtextextended('condola:line-group-tie:' || p_group_hash,0))
$$;

-- The account was added to a group at p_at, by LINE's clock. True = show the button with this token. An older button of this group ends.
CREATE FUNCTION app.owner_group_invite(p_channel uuid,p_group_hash text,p_token_hash text,p_at timestamptz) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE g app.owner_groups;
BEGIN
 PERFORM app.owner_group_lock(p_group_hash);
 -- Added again, so it was out in between, also when LINE's word about that is late or lost: it starts anew.
 g:=app.owner_group_of(p_channel,p_group_hash);
 IF g.joined_at>=p_at THEN RETURN false; END IF;
 IF g.id IS NOT NULL THEN PERFORM app.owner_group_finish(g.id,'removed'); END IF;
 IF NOT app.owner_group_startable(p_channel) THEN RETURN false; END IF;
 -- A tenants' group, or a code for one is waiting and may be meant for this group.
 IF EXISTS (SELECT 1 FROM app.helper_group_setups s WHERE s.line_channel_id=p_channel AND s.ended_at IS NULL AND s.expires_at>clock_timestamp()
  AND (s.group_hash=p_group_hash OR s.used_at IS NULL)) THEN RETURN false; END IF;
 INSERT INTO app.owner_group_invites AS i (line_channel_id,group_hash,token_hash,joined_at) VALUES(p_channel,p_group_hash,p_token_hash,p_at)
  ON CONFLICT (line_channel_id,group_hash) DO UPDATE SET token_hash=excluded.token_hash,joined_at=excluded.joined_at,expires_at=excluded.expires_at,shown_name=NULL
   -- Asked again with the same token when our first answer was lost.
   WHERE i.joined_at<excluded.joined_at OR i.token_hash=excluded.token_hash;
 RETURN FOUND;
END $$;

-- What LINE calls the group, for the page. Once, and only while the button waits.
CREATE FUNCTION app.owner_group_named(p_channel uuid,p_group_hash text,p_name text) RETURNS void
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
 UPDATE app.owner_group_invites i SET shown_name=left(btrim(p_name),100) WHERE i.line_channel_id=p_channel AND i.group_hash=p_group_hash AND i.shown_name IS NULL AND btrim(p_name)<>''
$$;

-- Private. The other direction: a tenants' group can't be tied to a LINE group that is an owners' group. app.helper_group_redeem answers 'already_linked'.
-- A button that only waits gives way.
CREATE FUNCTION app.owner_group_not_twice() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 PERFORM app.owner_group_lock(NEW.group_hash);
 IF EXISTS (SELECT 1 FROM app.owner_groups g WHERE g.line_channel_id=NEW.line_channel_id AND g.group_hash=NEW.group_hash AND g.ended_at IS NULL) THEN
  RAISE EXCEPTION 'owner_group' USING ERRCODE='23505'; END IF;
 DELETE FROM app.owner_group_invites i WHERE i.line_channel_id=NEW.line_channel_id AND i.group_hash=NEW.group_hash;
 RETURN NEW;
END $$;
CREATE TRIGGER helper_group_setups_not_twice BEFORE INSERT OR UPDATE OF group_hash ON app.helper_group_setups
 FOR EACH ROW WHEN (NEW.group_hash IS NOT NULL) EXECUTE FUNCTION app.owner_group_not_twice();

-- Private. THE ONE PLACE that says whose words may be read: an owner of this company with a home there today, connected to LINE, whose newest
-- acceptance is of a policy that names groups and the AI. Everybody else's message is neither read nor kept.
CREATE FUNCTION app.owner_group_may_read(p_org uuid,p_channel uuid,p_identity_hash text,p_policies text[]) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT EXISTS (SELECT 1 FROM app.b033_line_identities i JOIN public.contacts c ON c.org_id=p_org AND c.user_id=i.user_id
  JOIN public.line_account_links k ON k.org_id=c.org_id AND k.contact_id=c.id AND k.login_identity_id=i.id AND k.status::text='linked' AND k.unlinked_at IS NULL AND k.identity_verified_at IS NOT NULL AND k.persona='owner'
  WHERE i.line_channel_id=p_channel AND i.provider_user_hash=p_identity_hash AND i.status='linked' AND i.unlinked_at IS NULL AND app.owner_group_owner_now(p_org,c.id)
   AND (SELECT s.privacy_version=ANY(p_policies) FROM public.consents s WHERE s.user_id=i.user_id ORDER BY s.recorded_at DESC,s.id DESC LIMIT 1))
$$;

-- Somebody wrote or sent something (p_identity_hash NULL = LINE didn't say who). NULL = not an owners' group. Otherwise what the caller may do:
-- look = the button waits without the group's name, tell = the notice is due, read = this person's words may be read, unread = the notice stands, but
-- this person's words aren't read, silent = nothing at all.
CREATE FUNCTION app.owner_group_heard(p_channel uuid,p_group_hash text,p_identity_hash text,p_at timestamptz,p_version text,p_policies text[]) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE g app.owner_groups;
BEGIN
 g:=app.owner_group_of(p_channel,p_group_hash);
 IF g.id IS NULL THEN
  RETURN (SELECT '{"do":"look"}'::jsonb FROM app.owner_group_invites i WHERE i.line_channel_id=p_channel AND i.group_hash=p_group_hash AND i.shown_name IS NULL AND i.expires_at>clock_timestamp() AND app.owner_group_startable(p_channel));
 END IF;
 IF app.owner_group_silent(g.id) IS NOT NULL THEN RETURN '{"do":"silent"}'; END IF;
 -- The message that brings the notice isn't read either.
 IF g.told_version IS DISTINCT FROM p_version THEN RETURN jsonb_build_object('do','tell','round',g.told_round); END IF;
 -- LINE's clock and ours are two clocks. Nothing written before the notice is read, however late LINE delivers it.
 IF p_at<g.told_at+interval '2 seconds' THEN RETURN '{"do":"silent"}'; END IF;
 IF app.owner_group_may_read(g.org_id,p_channel,p_identity_hash,p_policies) IS NOT TRUE THEN RETURN '{"do":"unread"}'; END IF;
 RETURN jsonb_build_object('do','read','groupId',g.id);
END $$;

-- People joined who haven't seen the notice, so it is due again. NULL = not an owners' group.
CREATE FUNCTION app.owner_group_joined(p_channel uuid,p_group_hash text) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE g app.owner_groups:=app.owner_group_of(p_channel,p_group_hash);
BEGIN
 IF g.id IS NULL THEN RETURN NULL; END IF;
 UPDATE app.owner_groups x SET told_version=NULL,told_at=NULL,told_round=x.told_round+1 WHERE x.id=g.id RETURNING x.* INTO g;
 IF app.owner_group_silent(g.id) IS NOT NULL THEN RETURN '{"do":"silent"}'; END IF;
 RETURN jsonb_build_object('do','tell','round',g.told_round);
END $$;

-- LINE accepted a reply with the notice. Counts only if nobody joined since it was composed.
CREATE FUNCTION app.owner_group_told(p_channel uuid,p_group_hash text,p_version text,p_round integer) RETURNS boolean
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
 WITH u AS (UPDATE app.owner_groups g SET told_version=p_version,told_at=clock_timestamp() WHERE g.line_channel_id=p_channel AND g.group_hash=p_group_hash
   AND g.ended_at IS NULL AND g.told_version IS DISTINCT FROM p_version AND g.told_round=p_round AND btrim(p_version)<>'' RETURNING 1)
 SELECT EXISTS (SELECT 1 FROM u)
$$;

-- The account was removed from the group at p_at. A repeated or late event is older than a newer joining and changes nothing.
CREATE FUNCTION app.owner_group_removed(p_channel uuid,p_group_hash text,p_at timestamptz) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE g app.owner_groups;
BEGIN
 PERFORM app.owner_group_lock(p_group_hash);
 DELETE FROM app.owner_group_invites i WHERE i.line_channel_id=p_channel AND i.group_hash=p_group_hash AND i.joined_at<=p_at;
 g:=app.owner_group_of(p_channel,p_group_hash);
 IF g.joined_at<=p_at THEN PERFORM app.owner_group_finish(g.id,'removed'); END IF;
END $$;

-- Daily. Buttons nobody used go; ended groups go after 90 days.
CREATE FUNCTION app.owner_group_purge() RETURNS integer
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE n integer;
BEGIN
 DELETE FROM app.owner_group_invites i WHERE i.expires_at<=clock_timestamp();
 DELETE FROM app.owner_groups g WHERE g.ended_at<now()-interval '90 days'; GET DIAGNOSTICS n=ROW_COUNT;
 RETURN n;
END $$;

-- Private. The signed-in person is admin or manager of this company, which is the one they are working in. Raises otherwise.
CREATE FUNCTION app.owner_group_may(p_org uuid) RETURNS uuid
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 IF auth.uid() IS NULL OR current_setting('app.active_org_id',true) IS DISTINCT FROM p_org::text OR current_setting('app.env',true) IS DISTINCT FROM 'live'
  OR app.has_role(p_org,ARRAY['admin','manager']::public.org_role[]) IS NOT TRUE THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 RETURN auth.uid();
END $$;

-- The page behind the button. NULL = this link doesn't work here, for whatever reason: too late, used, unknown, or not for this company.
-- name = what LINE calls the group (may be missing); started = this company started it with this very button.
CREATE FUNCTION app.owner_group_waiting(p_org uuid,p_token_hash text) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 PERFORM app.owner_group_may(p_org);
 RETURN coalesce((SELECT jsonb_build_object('name',g.shown_name,'started',true) FROM app.owner_groups g WHERE g.token_hash=p_token_hash AND g.org_id=p_org AND g.ended_at IS NULL),
  (SELECT jsonb_build_object('name',i.shown_name,'started',false) FROM app.owner_group_invites i WHERE i.token_hash=p_token_hash AND i.expires_at>clock_timestamp()
   AND app.owner_group_on(p_org) AND app.owner_group_startable(i.line_channel_id) AND app.b137_channel_active(p_org,i.line_channel_id)));
END $$;

-- 「啟用」. The group belongs to this company until it is stopped or the account is removed. A second press finds it started.
CREATE FUNCTION app.owner_group_start(p_org uuid,p_token_hash text) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE uid uuid:=app.owner_group_may(p_org); w jsonb; i app.owner_group_invites; v_id uuid;
BEGIN
 PERFORM app.owner_group_lock(x.group_hash) FROM app.owner_group_invites x WHERE x.token_hash=p_token_hash;
 w:=app.owner_group_waiting(p_org,p_token_hash);
 IF w IS NULL THEN RETURN 'gone'; END IF;
 IF w->'started'='true'::jsonb THEN RETURN 'ok'; END IF;
 IF w->>'name' IS NULL THEN RETURN 'no_name'; END IF;
 DELETE FROM app.owner_group_invites x WHERE x.token_hash=p_token_hash RETURNING x.* INTO i;
 IF i.token_hash IS NULL THEN RETURN 'gone'; END IF;
 INSERT INTO app.owner_groups(org_id,line_channel_id,group_hash,token_hash,joined_at,shown_name) VALUES(p_org,i.line_channel_id,i.group_hash,i.token_hash,i.joined_at,i.shown_name) RETURNING id INTO v_id;
 INSERT INTO public.audit_log(org_id,actor_user_id,actor_role,table_name,row_id,action,event_type) VALUES(p_org,uid,'authenticated','owner_groups',v_id::text,'insert','owner_group_started');
 RETURN 'ok';
END $$;

-- 「停止使用」. Another company's group reads as missing. The account leaves at the next event there (app.line_group_to_leave).
CREATE FUNCTION app.owner_group_end(p_org uuid,p_group uuid) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE v_id uuid;
BEGIN
 PERFORM app.owner_group_may(p_org);
 SELECT g.id INTO v_id FROM app.owner_groups g WHERE g.org_id=p_org AND g.id=p_group AND g.ended_at IS NULL FOR UPDATE;
 IF v_id IS NULL THEN RETURN 'missing'; END IF;
 PERFORM app.owner_group_finish(v_id,'staff');
 RETURN 'ok';
END $$;

-- The page: this company's groups, since when, and why the helper is silent.
CREATE FUNCTION app.owner_group_list(p_org uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 PERFORM app.owner_group_may(p_org);
 RETURN coalesce((SELECT jsonb_agg(jsonb_build_object('id',g.id,'name',g.shown_name,'startedAt',g.started_at,'silent',app.owner_group_silent(g.id)) ORDER BY g.started_at DESC,g.id)
  FROM app.owner_groups g WHERE g.org_id=p_org AND g.ended_at IS NULL),'[]'::jsonb);
END $$;

-- An owners' group, and a button that still waits in this group, keep the account there too.
CREATE OR REPLACE FUNCTION app.line_group_set_up(p_channel uuid,p_group_hash text) RETURNS boolean
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT EXISTS (SELECT 1 FROM app.helper_group_setups s WHERE s.line_channel_id=p_channel AND s.ended_at IS NULL
  AND (s.group_hash=p_group_hash OR (s.used_at IS NULL AND s.expires_at>clock_timestamp())))
  OR EXISTS (SELECT 1 FROM app.owner_groups g WHERE g.line_channel_id=p_channel AND g.group_hash=p_group_hash AND g.ended_at IS NULL)
  OR EXISTS (SELECT 1 FROM app.owner_group_invites i WHERE i.line_channel_id=p_channel AND i.group_hash=p_group_hash AND i.expires_at>clock_timestamp())
$$;

DO $rights$
DECLARE f regprocedure;
BEGIN
 FOR f IN SELECT p.oid::regprocedure FROM pg_catalog.pg_proc p WHERE p.pronamespace='app'::regnamespace AND p.proname ~ '^owner_group_' LOOP
  EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC,anon,authenticated,service_role',f);
 END LOOP;
END $rights$;
GRANT EXECUTE ON FUNCTION app.owner_group_invite(uuid,text,text,timestamptz), app.owner_group_named(uuid,text,text), app.owner_group_heard(uuid,text,text,timestamptz,text,text[]),
 app.owner_group_joined(uuid,text), app.owner_group_told(uuid,text,text,integer), app.owner_group_removed(uuid,text,timestamptz), app.owner_group_purge() TO service_role;
GRANT EXECUTE ON FUNCTION app.owner_group_waiting(uuid,text), app.owner_group_start(uuid,text), app.owner_group_end(uuid,uuid), app.owner_group_list(uuid) TO authenticated;
COMMIT;
