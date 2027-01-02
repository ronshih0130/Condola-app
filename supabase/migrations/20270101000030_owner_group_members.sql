-- PLT-60: whose homes a group of owners is about, and an end that the owner sets. One owner the helper knows is enough, and whoever calls the helper by @ may ask.
-- The helper knows an owner in the group when they write or join, or when LINE says so: the server asks LINE about people it already knows, one by one,
-- and keeps only yes or no and when. Nobody it doesn't know is noted. A connected tenant or vendor in the group is noted the same way.
-- An owner stops it with one sentence in the group or one press on their page. It holds for this LINE group, also when it is started again; only they take it back.
-- This file says whose homes; no function here gives a home's state to anybody. Off with platform_settings.owner_group.
-- LINE's numbers are never stored in the clear here. Two new tables (RLS on, no policy, no direct grants), one new column, new functions, and new bodies for
-- app.owner_group_heard, app.owner_group_finish and app.owner_group_list.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';

-- Somebody connected to this company in LINE, and one group: when LINE last showed them in it and out of it, by LINE's clock. In = the first is later.
CREATE TABLE app.owner_group_people (
 group_id uuid NOT NULL REFERENCES app.owner_groups(id) ON DELETE CASCADE,
 identity_id uuid NOT NULL REFERENCES app.b033_line_identities(id) ON DELETE CASCADE,
 seen_at timestamptz NOT NULL DEFAULT '-infinity',
 left_at timestamptz NOT NULL DEFAULT '-infinity',
 -- When LINE last answered our question about them.
 asked_at timestamptz,
 -- LINE has said yes about them at least once, so a later no means that they left. Without it a no can also mean that LINE doesn't tell.
 confirmed boolean NOT NULL DEFAULT false,
 PRIMARY KEY (group_id,identity_id)
);
CREATE INDEX owner_group_people_identity ON app.owner_group_people(identity_id);
-- The owner's end. By LINE's group, not by our row of it: that one is new after every start.
CREATE TABLE app.owner_group_stops (
 org_id uuid NOT NULL,
 contact_id uuid NOT NULL,
 -- Whose end it is. The company may enter the same person anew and connect them to that contact; the end still counts.
 user_id uuid REFERENCES auth.users(id) ON DELETE SET NULL,
 line_channel_id uuid NOT NULL REFERENCES public.line_channels(id) ON DELETE CASCADE,
 group_hash text NOT NULL CHECK (group_hash ~ '^[0-9a-f]{64}$'),
 stopped_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 -- true = somebody in the group asked for the end whom we couldn't recognise, and it may have been this owner. It holds like an end until the manager has asked them, or they say otherwise themselves.
 -- Only owners the company added itself get one (20270101000050).
 asked boolean NOT NULL DEFAULT false,
 PRIMARY KEY (contact_id,line_channel_id,group_hash),
 FOREIGN KEY (org_id,contact_id) REFERENCES public.contacts(org_id,id) ON DELETE CASCADE
);
CREATE INDEX owner_group_stops_org ON app.owner_group_stops(org_id,contact_id);
CREATE INDEX owner_group_stops_group ON app.owner_group_stops(line_channel_id,group_hash);
ALTER TABLE app.owner_group_people ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.owner_group_stops ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON app.owner_group_people, app.owner_group_stops FROM PUBLIC,anon,authenticated,service_role;
-- For the company's page: whoever it was, somebody joined.
ALTER TABLE app.owner_groups ADD COLUMN people_joined_at timestamptz;

-- Private. THE ONE CHECK of an owner's connection: the contacts of this company that this LINE account is connected to as an owner with a home there today.
CREATE FUNCTION app.owner_group_owner_of(p_org uuid,p_channel uuid,p_identity uuid) RETURNS SETOF uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT c.id FROM app.b033_line_identities i
  JOIN public.line_account_links k ON k.org_id=p_org AND k.login_identity_id=i.id AND k.line_channel_id=i.line_channel_id AND k.persona='owner'
   AND k.status::text='linked' AND k.unlinked_at IS NULL AND k.identity_verified_at IS NOT NULL
  JOIN public.contacts c ON c.org_id=k.org_id AND c.id=k.contact_id AND c.user_id=i.user_id
 WHERE i.id=p_identity AND i.line_channel_id=p_channel AND i.status='linked' AND i.unlinked_at IS NULL AND app.owner_group_owner_now(p_org,c.id)
  AND NOT EXISTS (SELECT 1 FROM app.line_identity_owners x WHERE x.provider_namespace='line' AND x.provider_user_hash=i.provider_user_hash
   AND (x.state IS DISTINCT FROM 'active' OR x.live_user_id IS DISTINCT FROM i.user_id))
$$;

-- Private. Has this owner ended it for this LINE group? The end is the person's: it counts for this contact, and for a new one that the company enters for them later.
CREATE FUNCTION app.owner_group_ended_by(p_channel uuid,p_group_hash text,p_org uuid,p_contact uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT EXISTS (SELECT 1 FROM app.owner_group_stops s JOIN public.contacts c ON c.org_id=s.org_id AND c.id=p_contact
  WHERE s.org_id=p_org AND s.line_channel_id=p_channel AND s.group_hash=p_group_hash AND (s.contact_id=c.id OR s.user_id=c.user_id))
$$;

-- Private. The owners the helper knows in this group now, without those who stopped it. fresh = LINE has shown them there within a day.
CREATE FUNCTION app.owner_group_linked(p_group uuid) RETURNS TABLE(contact_id uuid,fresh boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT o.id,bool_or(p.seen_at>clock_timestamp()-interval '1 day') FROM app.owner_groups g JOIN app.owner_group_people p ON p.group_id=g.id AND p.seen_at>p.left_at
  CROSS JOIN LATERAL app.owner_group_owner_of(g.org_id,g.line_channel_id,p.identity_id) AS o(id)
 WHERE g.id=p_group AND g.ended_at IS NULL
  AND NOT app.owner_group_ended_by(g.line_channel_id,g.group_hash,g.org_id,o.id)
 GROUP BY o.id
$$;

-- Private. THE ONE PLACE that says whose homes a group shows: the homes these owners have today, worked out anew each time. A home with several owners is out as
-- soon as one of them stopped it. Not fresh = nothing may be said about it before LINE has been asked again.
CREATE FUNCTION app.owner_group_homes(p_group uuid) RETURNS TABLE(property_id uuid,fresh boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT po.property_id,bool_or(l.fresh) FROM app.owner_groups g JOIN public.organizations o ON o.id=g.org_id CROSS JOIN LATERAL (SELECT (now() AT TIME ZONE o.timezone)::date AS day) t
  CROSS JOIN LATERAL app.owner_group_linked(g.id) l
  JOIN public.property_owners po ON po.org_id=g.org_id AND po.owner_contact_id=l.contact_id AND po.effective_from<=t.day AND (po.effective_to IS NULL OR po.effective_to>t.day)
  JOIN public.properties p ON p.org_id=po.org_id AND p.id=po.property_id AND p.archived_at IS NULL
 WHERE g.id=p_group AND NOT EXISTS (SELECT 1 FROM public.property_owners x WHERE x.org_id=g.org_id AND x.property_id=po.property_id
   AND x.effective_from<=t.day AND (x.effective_to IS NULL OR x.effective_to>t.day) AND app.owner_group_ended_by(g.line_channel_id,g.group_hash,g.org_id,x.owner_contact_id))
 GROUP BY po.property_id
$$;

-- Private. Admins, managers and other staff of this company, however their LINE account is connected.
CREATE FUNCTION app.owner_group_is_staff(p_org uuid,p_identity_hash text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT app.helper_is_staff(p_org,p_identity_hash) OR EXISTS (SELECT 1 FROM app.staff_line_accounts s JOIN public.org_members m ON m.org_id=s.org_id AND m.user_id=s.user_id AND m.status::text='active'
  WHERE s.org_id=p_org AND s.identity_hash=p_identity_hash)
$$;

-- Private. Does this link make its person a tenant or a vendor of the company today? A tenant who disconnected still is one while their lease runs, a vendor until the company
-- cancels the connection. A former tenant who is still connected counts, too.
CREATE FUNCTION app.owner_group_outsider(p_link uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT EXISTS (SELECT 1 FROM public.line_account_links k WHERE k.id=p_link AND (
  (k.persona='tenant' AND (k.status::text='linked' OR EXISTS (SELECT 1 FROM public.lease_parties x JOIN public.leases l ON l.org_id=x.org_id AND l.id=x.lease_id
    WHERE x.org_id=k.org_id AND x.contact_id=k.contact_id AND l.status::text IN ('pending_signature','active'))))
  OR (k.persona='vendor' AND NOT app.ven33_cancelled(k.id))))
$$;

-- Private. Is somebody in the group who must not read about these homes? A tenant or a vendor of this company with this LINE account.
-- One person can be two things: staff never count, and an owner of this company counts only when they rent a home in this group that isn't theirs.
CREATE FUNCTION app.owner_group_others(p_group uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT EXISTS (SELECT 1 FROM app.owner_groups g JOIN app.owner_group_people p ON p.group_id=g.id AND p.seen_at>p.left_at JOIN app.b033_line_identities i ON i.id=p.identity_id
  JOIN public.organizations o ON o.id=g.org_id CROSS JOIN LATERAL (SELECT (now() AT TIME ZONE o.timezone)::date AS day) t
  WHERE g.id=p_group AND NOT app.owner_group_is_staff(g.org_id,i.provider_user_hash) AND (
   (NOT EXISTS (SELECT 1 FROM app.owner_group_owner_of(g.org_id,g.line_channel_id,i.id))
    AND EXISTS (SELECT 1 FROM public.line_account_links k WHERE k.org_id=g.org_id AND k.login_identity_id=i.id AND app.owner_group_outsider(k.id)))
   OR EXISTS (SELECT 1 FROM app.owner_group_homes(g.id) h JOIN public.leases l ON l.org_id=g.org_id AND l.property_id=h.property_id AND l.status::text IN ('pending_signature','active')
     JOIN public.lease_parties x ON x.org_id=l.org_id AND x.lease_id=l.id JOIN public.contacts c ON c.org_id=x.org_id AND c.id=x.contact_id AND c.user_id=i.user_id
     WHERE NOT EXISTS (SELECT 1 FROM public.property_owners po JOIN public.contacts oc ON oc.org_id=po.org_id AND oc.id=po.owner_contact_id AND oc.user_id=i.user_id
      WHERE po.org_id=g.org_id AND po.property_id=h.property_id AND po.effective_from<=t.day AND (po.effective_to IS NULL OR po.effective_to>t.day)))))
$$;

-- Private. One LINE account was in the group at p_at, or left it. Only somebody who is or was connected to this company is noted. A late or repeated event is older and changes nothing,
-- and one from before the account came into the group belongs to an earlier start.
CREATE FUNCTION app.owner_group_note(p_group uuid,p_identity_hash text,p_left boolean,p_at timestamptz) RETURNS void
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 INSERT INTO app.owner_group_people AS x (group_id,identity_id,seen_at,left_at)
  SELECT g.id,i.id,CASE WHEN p_left THEN '-infinity' ELSE p_at END,CASE WHEN p_left THEN p_at ELSE '-infinity' END
  FROM app.owner_groups g JOIN app.b033_line_identities i ON i.line_channel_id=g.line_channel_id AND i.provider_user_hash=p_identity_hash
  WHERE g.id=p_group AND g.ended_at IS NULL AND p_at>=g.joined_at AND EXISTS (SELECT 1 FROM public.line_account_links k WHERE k.org_id=g.org_id AND k.login_identity_id=i.id)
 ON CONFLICT (group_id,identity_id) DO UPDATE SET seen_at=greatest(x.seen_at,excluded.seen_at),left_at=greatest(x.left_at,excluded.left_at)
$$;

-- Whom LINE should be asked about for this group now: at most 60 at a time, each at most once a day, and only once the notice stands there.
-- needed = nothing may be said about a home before LINE has answered: somebody counted as being in the group, a tenant of a home that is shown, or a vendor of the company.
-- Otherwise an owner of the company who may be in it. Whoever stopped it isn't asked about. Somebody whose number we don't have, or who has blocked our account, can't be asked about:
-- they are like a tenant who never connected, and count from the first moment they write or join.
CREATE FUNCTION app.owner_group_to_ask(p_channel uuid,p_group_hash text,p_version text) RETURNS TABLE(group_id uuid,identity_id uuid,needed boolean,recipient_id text,provider_user_hash text,line_provider_id text)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
 WITH g AS (SELECT x.* FROM app.owner_groups x WHERE x.line_channel_id=p_channel AND x.group_hash=p_group_hash AND x.ended_at IS NULL AND x.told_version=p_version AND app.owner_group_silent(x.id) IS NULL),
 wanted AS (
  SELECT p.identity_id AS id,true AS needed FROM g JOIN app.owner_group_people p ON p.group_id=g.id AND p.seen_at>p.left_at
   WHERE EXISTS (SELECT 1 FROM app.owner_group_owner_of(g.org_id,g.line_channel_id,p.identity_id) AS o(id) WHERE o.id IN (SELECT l.contact_id FROM app.owner_group_linked(g.id) l))
    OR EXISTS (SELECT 1 FROM public.line_account_links k WHERE k.org_id=g.org_id AND k.login_identity_id=p.identity_id AND app.owner_group_outsider(k.id))
  UNION ALL
  SELECT k.login_identity_id,true FROM g JOIN public.line_account_links k ON k.org_id=g.org_id AND k.line_channel_id=g.line_channel_id AND k.persona='vendor' AND k.status::text='linked'
   WHERE NOT EXISTS (SELECT 1 FROM app.owner_group_owner_of(g.org_id,g.line_channel_id,k.login_identity_id))
  UNION ALL
  SELECT k.login_identity_id,true FROM g CROSS JOIN LATERAL app.owner_group_homes(g.id) h JOIN public.leases l ON l.org_id=g.org_id AND l.property_id=h.property_id AND l.status::text IN ('pending_signature','active')
   JOIN public.lease_parties x ON x.org_id=l.org_id AND x.lease_id=l.id JOIN public.contacts c ON c.org_id=x.org_id AND c.id=x.contact_id
   -- By the person: who rents here may be connected as something else, as an owner for example.
   JOIN public.line_account_links k ON k.org_id=x.org_id AND k.line_channel_id=g.line_channel_id JOIN app.b033_line_identities i ON i.id=k.login_identity_id
   WHERE (k.contact_id=c.id OR i.user_id=c.user_id) AND NOT EXISTS (SELECT 1 FROM public.property_owners po JOIN public.contacts oc ON oc.org_id=po.org_id AND oc.id=po.owner_contact_id AND oc.user_id=i.user_id
    JOIN public.organizations o ON o.id=po.org_id WHERE po.org_id=g.org_id AND po.property_id=h.property_id AND po.effective_from<=(now() AT TIME ZONE o.timezone)::date AND (po.effective_to IS NULL OR po.effective_to>(now() AT TIME ZONE o.timezone)::date))
  UNION ALL
  SELECT k.login_identity_id,false FROM g JOIN public.line_account_links k ON k.org_id=g.org_id AND k.line_channel_id=g.line_channel_id AND k.persona='owner' AND k.status::text='linked'
   WHERE app.owner_group_owner_now(g.org_id,k.contact_id) AND NOT app.owner_group_ended_by(g.line_channel_id,g.group_hash,g.org_id,k.contact_id)),
 each AS (SELECT w.id,bool_or(w.needed) AS needed FROM wanted w WHERE w.id IS NOT NULL GROUP BY w.id)
 SELECT g.id,e.id,e.needed,r.recipient_id,r.provider_user_hash,ch.line_provider_id FROM g CROSS JOIN each e JOIN public.line_channels ch ON ch.id=g.line_channel_id
  CROSS JOIN LATERAL (SELECT b.* FROM app.b137_line_recipients b WHERE b.identity_id=e.id AND b.provider_id=ch.line_provider_id AND app.b137_binding_active(b.link_id,b.identity_id,b.provider_user_hash) ORDER BY b.link_id LIMIT 1) r
 WHERE NOT EXISTS (SELECT 1 FROM app.owner_group_people p WHERE p.group_id=g.id AND p.identity_id=e.id AND greatest(p.seen_at,p.left_at,p.asked_at)>clock_timestamp()-interval '1 day')
 -- In no fixed order: numbers that can't be read must not stand in front of the others for ever.
 ORDER BY e.needed DESC,random() LIMIT 60
$$;

-- What LINE answered, asked at p_at by our clock. Two seconds earlier by LINE's, so that an event of the same moment counts more than the answer.
-- A no about a tenant or vendor whom only an event has shown here changes nothing: LINE also says it about somebody it doesn't tell about. They go with LINE's event, or when staff end the group.
CREATE FUNCTION app.owner_group_asked(p_group uuid,p_in uuid[],p_out uuid[],p_at timestamptz) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
BEGIN
 PERFORM 1 FROM app.owner_groups g WHERE g.id=p_group AND g.ended_at IS NULL FOR UPDATE;
 IF NOT FOUND THEN RETURN; END IF;
 INSERT INTO app.owner_group_people AS x (group_id,identity_id,seen_at,left_at,asked_at,confirmed)
  SELECT g.id,i.id,CASE WHEN a.inside THEN p_at-interval '2 seconds' ELSE '-infinity' END,CASE WHEN a.inside THEN '-infinity' ELSE p_at-interval '2 seconds' END,p_at,a.inside
  FROM app.owner_groups g CROSS JOIN LATERAL (SELECT u AS id,true AS inside FROM unnest(p_in) u UNION ALL SELECT u,false FROM unnest(p_out) u WHERE u<>ALL(coalesce(p_in,'{}'))) a
   JOIN app.b033_line_identities i ON i.id=a.id AND i.line_channel_id=g.line_channel_id
  WHERE g.id=p_group AND EXISTS (SELECT 1 FROM public.line_account_links k WHERE k.org_id=g.org_id AND k.login_identity_id=i.id)
 ON CONFLICT (group_id,identity_id) DO UPDATE SET seen_at=greatest(x.seen_at,excluded.seen_at),asked_at=greatest(x.asked_at,excluded.asked_at),confirmed=x.confirmed OR excluded.confirmed,
   left_at=CASE WHEN excluded.confirmed OR x.confirmed OR x.seen_at='-infinity' OR NOT EXISTS (SELECT 1 FROM public.line_account_links k JOIN app.owner_groups g ON g.id=x.group_id AND g.org_id=k.org_id
    WHERE k.login_identity_id=x.identity_id AND app.owner_group_outsider(k.id)) THEN greatest(x.left_at,excluded.left_at) ELSE x.left_at END;
END $$;

-- Private. Is this person's message compared with the one sentence that ends answers?
CREATE FUNCTION app.owner_group_can_stop(p_group uuid,p_identity_hash text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT EXISTS (SELECT 1 FROM app.owner_groups g JOIN app.b033_line_identities i ON i.line_channel_id=g.line_channel_id AND i.provider_user_hash=p_identity_hash
  CROSS JOIN LATERAL app.owner_group_owner_of(g.org_id,g.line_channel_id,i.id) WHERE g.id=p_group)
$$;

-- As before, and whoever is connected to the company and writes after the notice is noted as being in the group. stop = this person is an owner here: their message is
-- compared with the one sentence that ends the answers about their homes, whatever else may or may not be done with it.
-- Whoever calls the helper by @ may be read, connected or not, once the policy in force says so; an empty list = nobody. The caller looks only at a message that LINE marked as a call.
-- The first four notices say that only connected owners are read, and an app that still shows one of them also reads messages without a call. So after a way back to it the older rule holds.
CREATE OR REPLACE FUNCTION app.owner_group_heard(p_channel uuid,p_group_hash text,p_identity_hash text,p_at timestamptz,p_version text,p_policies text[]) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE g app.owner_groups; i app.owner_group_invites; v_code boolean; v_stop jsonb;
BEGIN
 g:=app.owner_group_of(p_channel,p_group_hash);
 IF g.id IS NULL THEN
  v_code:=EXISTS (SELECT 1 FROM app.helper_group_setups s WHERE s.line_channel_id=p_channel AND s.used_at IS NULL AND s.ended_at IS NULL AND s.expires_at>clock_timestamp());
  SELECT x.* INTO i FROM app.owner_group_invites x WHERE x.line_channel_id=p_channel AND x.group_hash=p_group_hash AND x.expires_at>clock_timestamp();
  IF i.token_hash IS NOT NULL AND app.owner_group_startable(p_channel) THEN
   RETURN jsonb_build_object('do','look','name',i.shown_name IS NULL,'tap',i.tap_token IS NOT DISTINCT FROM i.token_hash AND app.staff_line_on(),'text',v_code); END IF;
  RETURN CASE WHEN v_code OR EXISTS (SELECT 1 FROM app.helper_group_setups s WHERE s.line_channel_id=p_channel AND s.group_hash=p_group_hash AND s.ended_at IS NULL) THEN NULL ELSE '{"do":"silent","unknown":true}'::jsonb END;
 END IF;
 v_stop:=CASE WHEN app.owner_group_can_stop(g.id,p_identity_hash) THEN '{"stop":true}'::jsonb ELSE '{}'::jsonb END;
 IF app.owner_group_silent(g.id) IS NOT NULL THEN RETURN '{"do":"silent"}'::jsonb||v_stop; END IF;
 -- The message that brings the notice isn't read either.
 IF g.told_version IS DISTINCT FROM p_version THEN RETURN jsonb_build_object('do','tell','round',g.told_round)||v_stop; END IF;
 -- LINE's clock and ours are two clocks. Nothing written before the notice is read, however late LINE delivers it.
 IF p_at<g.told_at+interval '2 seconds' THEN RETURN '{"do":"silent"}'::jsonb||v_stop; END IF;
 PERFORM app.owner_group_note(g.id,p_identity_hash,false,p_at);
 IF (CASE WHEN p_version IN ('owner-group-notice-1','owner-group-notice-2','owner-group-notice-3','owner-group-notice-4') THEN app.owner_group_may_read(g.org_id,p_channel,p_identity_hash,p_policies)
  ELSE coalesce(cardinality(p_policies),0)>0 END) IS NOT TRUE THEN RETURN '{"do":"unread"}'::jsonb||v_stop; END IF;
 RETURN jsonb_build_object('do','read','groupId',g.id)||v_stop;
END $$;

-- People joined or left. NULL = not an owners' group. After joining the notice is due again (app.owner_group_joined, which an older app still calls by itself).
CREATE FUNCTION app.owner_group_moved(p_channel uuid,p_group_hash text,p_people text[],p_left boolean,p_at timestamptz) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE g app.owner_groups:=app.owner_group_of(p_channel,p_group_hash); v_hash text;
BEGIN
 IF g.id IS NULL THEN RETURN NULL; END IF;
 FOREACH v_hash IN ARRAY coalesce(p_people,'{}') LOOP PERFORM app.owner_group_note(g.id,v_hash,p_left,p_at); END LOOP;
 IF p_left THEN RETURN '{"do":"silent"}'; END IF;
 UPDATE app.owner_groups x SET people_joined_at=greatest(x.people_joined_at,p_at) WHERE x.id=g.id;
 RETURN app.owner_group_joined(p_channel,p_group_hash);
END $$;

-- Private. An owner's end in one LINE group, or its return. False = nothing had to change.
CREATE FUNCTION app.owner_group_stop(p_group uuid,p_contact uuid,p_stop boolean,p_user uuid,p_by text) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE g app.owner_groups;
BEGIN
 SELECT x.* INTO g FROM app.owner_groups x JOIN public.contacts c ON c.org_id=x.org_id AND c.id=p_contact WHERE x.id=p_group;
 IF g.id IS NULL THEN RETURN false; END IF;
 IF p_stop THEN INSERT INTO app.owner_group_stops AS s (org_id,contact_id,user_id,line_channel_id,group_hash) VALUES(g.org_id,p_contact,p_user,g.line_channel_id,g.group_hash) ON CONFLICT (contact_id,line_channel_id,group_hash) DO UPDATE SET asked=false,user_id=excluded.user_id,stopped_at=clock_timestamp() WHERE s.asked;
 ELSE DELETE FROM app.owner_group_stops s WHERE s.org_id=g.org_id AND (s.contact_id=p_contact OR s.user_id=p_user) AND s.line_channel_id=g.line_channel_id AND s.group_hash=g.group_hash; END IF;
 IF NOT FOUND THEN RETURN false; END IF;
 INSERT INTO public.audit_log(org_id,actor_user_id,actor_role,table_name,row_id,action,event_type,new_row)
  VALUES(g.org_id,p_user,CASE WHEN p_by='line' THEN 'app' ELSE 'authenticated' END,'owner_groups',g.id::text,'update',CASE WHEN p_stop THEN 'owner_group_owner_stopped' ELSE 'owner_group_owner_resumed' END,jsonb_build_object('contact',p_contact,'by',p_by));
 RETURN true;
END $$;

-- The owner wrote the one sentence in the group. stopped = it is so, now or already; NULL = nothing was. It takes the group's row first, like every answer.
CREATE FUNCTION app.owner_group_stop_said(p_channel uuid,p_group_hash text,p_identity_hash text) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE g app.owner_groups:=app.owner_group_of(p_channel,p_group_hash); r record; v_any boolean:=false;
BEGIN
 IF g.id IS NULL THEN RETURN NULL; END IF;
 FOR r IN SELECT o.id,i.user_id FROM app.b033_line_identities i CROSS JOIN LATERAL app.owner_group_owner_of(g.org_id,p_channel,i.id) AS o(id) WHERE i.line_channel_id=p_channel AND i.provider_user_hash=p_identity_hash LOOP
  PERFORM app.owner_group_stop(g.id,r.id,true,r.user_id,'line'); v_any:=true;
 END LOOP;
 RETURN CASE WHEN v_any THEN 'stopped' END;
END $$;

-- The signed-in owner's page: the groups of the company they are working in where the helper knows them, with their homes that are shown there, or where they stopped it. Also while the helper is silent there, so that
-- it can be ended before it speaks again, and for an owner whose home is shown because of somebody who owns it with them.
-- The group's name only while they are known to be in it: it may be a new one since they left.
CREATE FUNCTION app.owner_group_own() RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE uid uuid:=auth.uid(); v_org uuid:=nullif(current_setting('app.active_org_id',true),'')::uuid;
BEGIN
 IF uid IS NULL OR v_org IS NULL OR current_setting('app.env',true) IS DISTINCT FROM 'live' THEN RETURN '[]'; END IF;
 RETURN coalesce((SELECT jsonb_agg(jsonb_build_object('id',g.id,'name',CASE WHEN x.inside THEN g.shown_name END,'stopped',x.stopped,'homes',h.names) ORDER BY g.started_at,g.id)
  FROM app.owner_groups g
   CROSS JOIN LATERAL (SELECT coalesce(bool_or(app.owner_group_ended_by(g.line_channel_id,g.group_hash,g.org_id,c.id)),false) AS stopped,
     EXISTS (SELECT 1 FROM app.owner_group_people p JOIN app.b033_line_identities i ON i.id=p.identity_id AND i.user_id=uid AND i.status='linked' WHERE p.group_id=g.id AND p.seen_at>p.left_at) AS inside
    FROM public.contacts c WHERE c.org_id=g.org_id AND c.user_id=uid AND c.is_owner AND c.archived_at IS NULL) x
   CROSS JOIN LATERAL (SELECT coalesce(jsonb_agg(p.name ORDER BY p.name,p.id),'[]'::jsonb) AS names FROM public.properties p WHERE p.org_id=g.org_id AND p.id IN (SELECT o.property_id FROM app.owner_group_homes(g.id) o)
     AND EXISTS (SELECT 1 FROM public.property_owners po JOIN public.contacts c ON c.org_id=po.org_id AND c.id=po.owner_contact_id JOIN public.organizations o ON o.id=po.org_id WHERE po.org_id=p.org_id AND po.property_id=p.id
      AND c.user_id=uid AND c.is_owner AND c.archived_at IS NULL AND po.effective_from<=(now() AT TIME ZONE o.timezone)::date AND (po.effective_to IS NULL OR po.effective_to>(now() AT TIME ZONE o.timezone)::date))) h
  WHERE g.org_id=v_org AND g.ended_at IS NULL AND (x.stopped OR h.names<>'[]'::jsonb)),'[]'::jsonb);
END $$;

-- One press there. True = it is now as asked. False = this group isn't on their page any more.
CREATE FUNCTION app.owner_group_own_save(p_group uuid,p_stop boolean) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE v_contact uuid;
BEGIN
 IF p_stop IS NULL THEN RETURN false; END IF;
 PERFORM 1 FROM app.owner_groups g WHERE g.id=p_group AND g.ended_at IS NULL AND g.org_id::text=current_setting('app.active_org_id',true) FOR UPDATE;
 IF NOT FOUND OR NOT EXISTS (SELECT 1 FROM jsonb_array_elements(app.owner_group_own()) x WHERE x->>'id'=p_group::text) THEN RETURN false; END IF;
 FOR v_contact IN SELECT c.id FROM public.contacts c WHERE c.org_id::text=current_setting('app.active_org_id',true) AND c.user_id=auth.uid() AND c.is_owner AND c.archived_at IS NULL LOOP
  PERFORM app.owner_group_stop(p_group,v_contact,p_stop,auth.uid(),'page');
 END LOOP;
 RETURN true;
END $$;

-- As before, and what was kept about people goes at once. An owner's end stays.
CREATE OR REPLACE FUNCTION app.owner_group_finish(p_group uuid,p_why text) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE g app.owner_groups; uid uuid:=auth.uid();
BEGIN
 UPDATE app.owner_groups x SET ended_at=clock_timestamp(),ended_why=p_why,shown_name=NULL WHERE x.id=p_group AND x.ended_at IS NULL RETURNING x.* INTO g;
 IF g.id IS NULL THEN RETURN; END IF;
 DELETE FROM app.owner_group_people p WHERE p.group_id=g.id;
 INSERT INTO public.audit_log(org_id,actor_user_id,actor_role,table_name,row_id,action,event_type,new_row)
  VALUES(g.org_id,uid,CASE WHEN uid IS NULL THEN 'app' ELSE 'authenticated' END,'owner_groups',g.id::text,'update','owner_group_ended',jsonb_build_object('why',p_why));
END $$;

-- As before, and whom the helper knows there: the owners with how many homes are shown for them, whether a tenant or vendor holds the answers back, and when somebody last joined.
CREATE OR REPLACE FUNCTION app.owner_group_list(p_org uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 PERFORM app.owner_group_may(p_org);
 RETURN coalesce((SELECT jsonb_agg(jsonb_build_object('id',g.id,'name',g.shown_name,'startedAt',g.started_at,'silent',app.owner_group_silent(g.id),'others',app.owner_group_others(g.id),'joinedAt',g.people_joined_at,
   'owners',(SELECT coalesce(jsonb_agg(jsonb_build_object('name',c.display_name,'homes',(SELECT count(DISTINCT h.property_id) FROM app.owner_group_homes(g.id) h JOIN public.property_owners po ON po.org_id=g.org_id AND po.property_id=h.property_id AND po.owner_contact_id=c.id
     JOIN public.organizations o ON o.id=g.org_id WHERE po.effective_from<=(now() AT TIME ZONE o.timezone)::date AND (po.effective_to IS NULL OR po.effective_to>(now() AT TIME ZONE o.timezone)::date))) ORDER BY c.display_name,c.id),'[]'::jsonb)
     FROM app.owner_group_linked(g.id) l JOIN public.contacts c ON c.org_id=g.org_id AND c.id=l.contact_id)) ORDER BY g.started_at DESC,g.id)
  FROM app.owner_groups g WHERE g.org_id=p_org AND g.ended_at IS NULL),'[]'::jsonb);
END $$;

REVOKE ALL ON FUNCTION app.owner_group_owner_of(uuid,uuid,uuid), app.owner_group_ended_by(uuid,text,uuid,uuid), app.owner_group_outsider(uuid), app.owner_group_linked(uuid), app.owner_group_homes(uuid), app.owner_group_is_staff(uuid,text), app.owner_group_others(uuid), app.owner_group_can_stop(uuid,text), app.owner_group_note(uuid,text,boolean,timestamptz),
 app.owner_group_to_ask(uuid,text,text), app.owner_group_asked(uuid,uuid[],uuid[],timestamptz), app.owner_group_moved(uuid,text,text[],boolean,timestamptz), app.owner_group_stop(uuid,uuid,boolean,uuid,text), app.owner_group_stop_said(uuid,text,text),
 app.owner_group_own(), app.owner_group_own_save(uuid,boolean) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.owner_group_to_ask(uuid,text,text), app.owner_group_asked(uuid,uuid[],uuid[],timestamptz), app.owner_group_moved(uuid,text,text[],boolean,timestamptz), app.owner_group_stop_said(uuid,text,text) TO service_role;
GRANT EXECUTE ON FUNCTION app.owner_group_own(), app.owner_group_own_save(uuid,boolean) TO authenticated;
COMMIT;
