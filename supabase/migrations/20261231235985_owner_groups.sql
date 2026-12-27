-- PLT-60: a LINE group of owners. Staff name every owner who sits in it, tie it with a one-time code, confirm it by its name in LINE, and see why
-- the helper is silent there. This file has the group, its people and its pause. It reads no message and answers nothing about a report.
-- Off until platform_settings.owner_group and the company's flag owner_group are both on; no row is seeded.
-- LINE's group and user numbers and the code are never stored, only keyed or domain-separated hashes. No text of a message.
-- Four new tables (RLS on, no policy, no direct grants), new functions, one new trigger, and a new body for app.line_group_set_up.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';

CREATE TABLE app.owner_groups (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
 line_channel_id uuid NOT NULL REFERENCES public.line_channels(id) ON DELETE CASCADE,
 code_hash text NOT NULL UNIQUE CHECK (code_hash ~ '^[0-9a-f]{64}$'),
 code_expires_at timestamptz NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(),
 group_hash text CHECK (group_hash ~ '^[0-9a-f]{64}$'),
 tied_at timestamptz,
 -- What LINE calls the group and how many are in it. Only until staff have said whether it is the right one.
 shown_name text CHECK (char_length(shown_name) <= 100),
 shown_members integer CHECK (shown_members >= 0),
 confirmed_at timestamptz,
 told_version text,
 told_at timestamptz,
 -- Goes up when somebody joins: a notice composed before that doesn't count as told.
 told_round integer NOT NULL DEFAULT 0,
 ended_at timestamptz,
 ended_why text CHECK (ended_why IN ('replaced','refused','unanswered','removed','staff')),
 UNIQUE (id,org_id),
 CHECK ((group_hash IS NULL)=(tied_at IS NULL)),
 CHECK (confirmed_at IS NULL OR tied_at IS NOT NULL),
 CHECK ((told_version IS NULL)=(told_at IS NULL)),
 CHECK ((ended_at IS NULL)=(ended_why IS NULL)),
 CHECK ((shown_name IS NULL AND shown_members IS NULL) OR (tied_at IS NOT NULL AND confirmed_at IS NULL AND ended_at IS NULL))
);
CREATE UNIQUE INDEX owner_groups_tied ON app.owner_groups(line_channel_id,group_hash) WHERE group_hash IS NOT NULL AND ended_at IS NULL;
CREATE UNIQUE INDEX owner_groups_waiting ON app.owner_groups(org_id) WHERE tied_at IS NULL AND ended_at IS NULL;
CREATE INDEX owner_groups_org ON app.owner_groups(org_id,created_at DESC);
CREATE INDEX owner_groups_ended ON app.owner_groups(ended_at) WHERE ended_at IS NOT NULL;

-- Every owner staff have named for this group, also those without LINE or an account. A row stays when the person is taken off, because the
-- group is silent until they have left. A deleted contact leaves an empty row: nobody can say any more who that was, so the group stays silent.
CREATE TABLE app.owner_group_owners (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 group_id uuid NOT NULL,
 org_id uuid NOT NULL,
 contact_id uuid,
 added_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 removed_at timestamptz,
 FOREIGN KEY (group_id,org_id) REFERENCES app.owner_groups(id,org_id) ON DELETE CASCADE,
 FOREIGN KEY (org_id,contact_id) REFERENCES public.contacts(org_id,id) ON DELETE SET NULL (contact_id)
);
CREATE UNIQUE INDEX owner_group_owners_listed ON app.owner_group_owners(group_id,contact_id) WHERE removed_at IS NULL;
CREATE INDEX owner_group_owners_group ON app.owner_group_owners(group_id,org_id);
CREATE INDEX owner_group_owners_contact ON app.owner_group_owners(org_id,contact_id);

-- People connected to this company in LINE who were in the group: one row for each LINE account and contact. Who that was is kept from the moment
-- they were seen, so cancelling a connection later doesn't make the group speak while they still read along. An empty contact = deleted since.
-- Both times are LINE's own, so the order in which we handle them doesn't matter.
CREATE TABLE app.owner_group_people (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 group_id uuid NOT NULL,
 org_id uuid NOT NULL,
 contact_id uuid,
 identity_id uuid REFERENCES app.b033_line_identities(id) ON DELETE SET NULL,
 seen_at timestamptz NOT NULL DEFAULT '-infinity',
 left_at timestamptz NOT NULL DEFAULT '-infinity',
 UNIQUE (group_id,identity_id,contact_id),
 FOREIGN KEY (group_id,org_id) REFERENCES app.owner_groups(id,org_id) ON DELETE CASCADE,
 FOREIGN KEY (org_id,contact_id) REFERENCES public.contacts(org_id,id) ON DELETE SET NULL (contact_id)
);
CREATE INDEX owner_group_people_group ON app.owner_group_people(group_id,org_id);
CREATE INDEX owner_group_people_contact ON app.owner_group_people(org_id,contact_id);
CREATE INDEX owner_group_people_identity ON app.owner_group_people(identity_id);

-- Staff say on the page that a person has left. Needed when LINE's own event was missed, and for people LINE can't name to us.
CREATE TABLE app.owner_group_departures (
 group_id uuid NOT NULL,
 org_id uuid NOT NULL,
 contact_id uuid NOT NULL,
 said_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY (group_id,contact_id),
 FOREIGN KEY (group_id,org_id) REFERENCES app.owner_groups(id,org_id) ON DELETE CASCADE,
 FOREIGN KEY (org_id,contact_id) REFERENCES public.contacts(org_id,id) ON DELETE CASCADE
);
CREATE INDEX owner_group_departures_group ON app.owner_group_departures(group_id,org_id);
CREATE INDEX owner_group_departures_contact ON app.owner_group_departures(org_id,contact_id);

ALTER TABLE app.owner_groups ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.owner_group_owners ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.owner_group_people ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.owner_group_departures ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON app.owner_groups, app.owner_group_owners, app.owner_group_people, app.owner_group_departures FROM PUBLIC,anon,authenticated,service_role;

-- Private. Both switches, and a live company. Anything missing or odd is off.
CREATE FUNCTION app.owner_group_on(p_org uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT coalesce((SELECT o.environment::text='live' AND o.live_org_id IS NULL AND o.feature_flags->'owner_group'='true'::jsonb
   AND f.value->'enabled'='true'::jsonb AND jsonb_typeof(f.value->'allowed_org_ids')='array' AND f.value->'allowed_org_ids' ? o.id::text
  FROM public.organizations o JOIN public.platform_settings f ON f.key='owner_group' WHERE o.id=p_org),false)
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

-- Private. Does this person still count as being in the group? Yes until LINE or staff have said that they left, and yes again when something
-- newer shows them there: they write, they join, or staff put them on the list. A late or repeated event from LINE is older, so it changes nothing.
CREATE FUNCTION app.owner_group_present(p_group uuid,p_contact uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT NOT coalesce(d.said_at>greatest(o.added,p.seen),false) AND NOT coalesce(p.all_left,false)
 FROM (SELECT max(x.added_at) AS added FROM app.owner_group_owners x WHERE x.group_id=p_group AND x.contact_id=p_contact) o
  -- Somebody with two LINE accounts has left when both have.
  CROSS JOIN LATERAL (SELECT max(x.seen_at) AS seen,bool_and(x.left_at>x.seen_at AND (o.added IS NULL OR x.left_at>o.added)) AS all_left FROM app.owner_group_people x
   LEFT JOIN app.b033_line_identities i ON i.id=x.identity_id WHERE x.group_id=p_group AND (x.contact_id=p_contact OR i.user_id=(SELECT c.user_id FROM public.contacts c WHERE c.id=p_contact))) p
  LEFT JOIN app.owner_group_departures d ON d.group_id=p_group AND d.contact_id=p_contact
$$;

-- Private. Staff of this company, by their account or by their own LINE connection. p_user = the account behind a contact or a LINE account.
CREATE FUNCTION app.owner_group_is_staff(p_org uuid,p_user uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT EXISTS (SELECT 1 FROM public.org_members m WHERE m.org_id=p_org AND m.user_id=p_user AND m.status::text='active')
  OR EXISTS (SELECT 1 FROM app.b033_line_identities i WHERE i.user_id=p_user AND app.helper_is_staff(p_org,i.provider_user_hash))
$$;

-- Private. Who was seen in the group and is neither one of its owners nor staff, and hasn't left: they silence it. NULL = a contact deleted since.
-- One person can be two contacts, for example owner and vendor with one account: whoever is an owner of this group is one, whichever contact was seen.
CREATE FUNCTION app.owner_group_others(p_group uuid) RETURNS SETOF uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT DISTINCT p.contact_id FROM app.owner_group_people p LEFT JOIN app.b033_line_identities i ON i.id=p.identity_id LEFT JOIN public.contacts c ON c.org_id=p.org_id AND c.id=p.contact_id
 WHERE p.group_id=p_group AND CASE WHEN p.contact_id IS NULL THEN p.left_at<=p.seen_at ELSE app.owner_group_present(p.group_id,p.contact_id) END
  AND NOT EXISTS (SELECT 1 FROM app.owner_group_owners o LEFT JOIN public.contacts oc ON oc.org_id=o.org_id AND oc.id=o.contact_id
   WHERE o.group_id=p.group_id AND (o.contact_id=p.contact_id OR oc.user_id IN (i.user_id,c.user_id)))
  AND NOT app.owner_group_is_staff(p.org_id,i.user_id) AND NOT app.owner_group_is_staff(p.org_id,c.user_id)
$$;

-- Private. Why the helper says nothing in this group; NULL = it may speak. Asked again every time, nothing is remembered.
-- Two roles in one person count in this order: on the list, then staff, then somebody who silences the group.
CREATE FUNCTION app.owner_group_silent(p_group uuid) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT CASE
  WHEN g.ended_at IS NOT NULL OR g.tied_at IS NULL THEN 'not_tied'
  WHEN NOT app.owner_group_on(g.org_id) THEN 'off'
  WHEN NOT coalesce(app.b137_channel_active(g.org_id,g.line_channel_id),false) THEN 'channel'
  WHEN g.confirmed_at IS NULL THEN 'unconfirmed'
  WHEN EXISTS (SELECT 1 FROM app.owner_group_owners o WHERE o.group_id=g.id AND o.contact_id IS NULL) THEN 'deleted_person'
  -- Taken off the list, archived, or without a home by now, and still in the group.
  WHEN EXISTS (SELECT 1 FROM (SELECT o.contact_id,bool_or(o.removed_at IS NULL) AS listed FROM app.owner_group_owners o WHERE o.group_id=g.id GROUP BY o.contact_id) x
    WHERE NOT (x.listed AND app.owner_group_owner_now(g.org_id,x.contact_id)) AND NOT (NOT x.listed AND app.owner_group_is_staff(g.org_id,(SELECT c.user_id FROM public.contacts c WHERE c.org_id=g.org_id AND c.id=x.contact_id)))
     AND app.owner_group_present(g.id,x.contact_id)) THEN 'former_owner'
  WHEN EXISTS (SELECT 1 FROM app.owner_group_others(g.id)) THEN 'other_person'
  WHEN NOT EXISTS (SELECT 1 FROM app.owner_group_owners o WHERE o.group_id=g.id AND o.removed_at IS NULL AND app.owner_group_present(g.id,o.contact_id)) THEN 'no_owner'
 END FROM app.owner_groups g WHERE g.id=p_group
$$;

-- Private. The group that is tied now, locked for this event.
CREATE FUNCTION app.owner_group_of(p_channel uuid,p_group_hash text) RETURNS app.owner_groups
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT g.* FROM app.owner_groups g WHERE g.line_channel_id=p_channel AND g.group_hash=p_group_hash AND g.ended_at IS NULL FOR UPDATE
$$;

-- Private. The end: what was kept about people goes at once. Who ended it and when stays in the log.
CREATE FUNCTION app.owner_group_finish(p_group uuid,p_why text) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE g app.owner_groups; uid uuid:=auth.uid();
BEGIN
 UPDATE app.owner_groups x SET ended_at=clock_timestamp(),ended_why=p_why,shown_name=NULL,shown_members=NULL WHERE x.id=p_group AND x.ended_at IS NULL RETURNING x.* INTO g;
 IF g.id IS NULL THEN RETURN; END IF;
 DELETE FROM app.owner_group_people p WHERE p.group_id=g.id;
 DELETE FROM app.owner_group_departures d WHERE d.group_id=g.id;
 INSERT INTO public.audit_log(org_id,actor_user_id,actor_role,table_name,row_id,action,event_type,new_row)
  VALUES(g.org_id,uid,CASE WHEN uid IS NULL THEN 'app' ELSE 'authenticated' END,'owner_groups',g.id::text,'update','owner_group_ended',jsonb_build_object('why',p_why));
END $$;

-- Private. Somebody connected to this company in LINE was in the group, or left it. Nobody else is noted.
CREATE FUNCTION app.owner_group_note(p_group uuid,p_identity_hash text,p_left boolean,p_at timestamptz) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE v_seen timestamptz:=CASE WHEN p_left THEN '-infinity'::timestamptz ELSE p_at END; v_left timestamptz:=CASE WHEN p_left THEN p_at ELSE '-infinity'::timestamptz END;
BEGIN
 -- Known here already, also when the connection has been cancelled or the contact deleted since. The caller holds the group's row.
 UPDATE app.owner_group_people x SET seen_at=greatest(x.seen_at,v_seen),left_at=greatest(x.left_at,v_left)
  FROM app.owner_groups g JOIN app.b033_line_identities i ON i.line_channel_id=g.line_channel_id AND i.provider_user_hash=p_identity_hash
  WHERE g.id=p_group AND x.group_id=g.id AND x.identity_id=i.id;
 INSERT INTO app.owner_group_people(group_id,org_id,contact_id,identity_id,seen_at,left_at)
  SELECT g.id,g.org_id,k.contact_id,i.id,v_seen,v_left
  FROM app.owner_groups g JOIN app.b033_line_identities i ON i.line_channel_id=g.line_channel_id AND i.provider_user_hash=p_identity_hash AND i.status='linked' AND i.unlinked_at IS NULL
   JOIN public.line_account_links k ON k.org_id=g.org_id AND k.login_identity_id=i.id AND k.status::text='linked' AND k.unlinked_at IS NULL
  WHERE g.id=p_group AND g.ended_at IS NULL ON CONFLICT (group_id,identity_id,contact_id) DO NOTHING;
END $$;

-- Private. A tie nobody confirmed within a day is over, also when nobody wrote since: it must not keep a new code out.
CREATE FUNCTION app.owner_group_lapse(p_channel uuid,p_group_hash text) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE r record;
BEGIN
 FOR r IN SELECT g.id FROM app.owner_groups g WHERE g.line_channel_id=p_channel AND g.group_hash=p_group_hash AND g.ended_at IS NULL AND g.confirmed_at IS NULL
  AND g.tied_at<=clock_timestamp()-interval '24 hours' FOR UPDATE LOOP PERFORM app.owner_group_finish(r.id,'unanswered'); END LOOP;
END $$;

-- The code was posted in a group at p_at, by LINE's clock. NULL = not a code of an owners' group; the caller goes on with the tenants' phrase. Whoever posts it, only the code counts; they are noted like anybody who writes.
CREATE FUNCTION app.owner_group_tie(p_channel uuid,p_group_hash text,p_identity_hash text,p_code_hash text,p_at timestamptz) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE g app.owner_groups;
BEGIN
 IF p_group_hash IS NULL OR p_group_hash !~ '^[0-9a-f]{64}$' THEN RETURN NULL; END IF;
 IF NOT EXISTS (SELECT 1 FROM app.owner_groups x WHERE x.code_hash=p_code_hash AND x.line_channel_id=p_channel) THEN RETURN NULL; END IF;
 -- One LINE group, one tie, whichever kind.
 PERFORM pg_advisory_xact_lock(hashtextextended('condola:line-group-tie:' || p_group_hash,0));
 SELECT x.* INTO g FROM app.owner_groups x WHERE x.code_hash=p_code_hash AND x.line_channel_id=p_channel FOR UPDATE;
 IF g.id IS NULL OR g.ended_at IS NOT NULL THEN RETURN 'ended'; END IF;
 IF g.tied_at IS NOT NULL THEN RETURN 'used'; END IF;
 IF g.code_expires_at<=clock_timestamp() THEN RETURN 'expired'; END IF;
 IF NOT app.owner_group_on(g.org_id) OR app.b137_channel_active(g.org_id,p_channel) IS NOT TRUE THEN RETURN 'off'; END IF;
 PERFORM app.owner_group_lapse(p_channel,p_group_hash);
 IF EXISTS (SELECT 1 FROM app.owner_groups x WHERE x.line_channel_id=p_channel AND x.group_hash=p_group_hash AND x.ended_at IS NULL)
  OR EXISTS (SELECT 1 FROM app.helper_group_setups s WHERE s.line_channel_id=p_channel AND s.group_hash=p_group_hash AND s.ended_at IS NULL AND s.expires_at>clock_timestamp()) THEN RETURN 'already'; END IF;
 UPDATE app.owner_groups x SET group_hash=p_group_hash,tied_at=least(clock_timestamp(),p_at) WHERE x.id=g.id;
 PERFORM app.owner_group_note(g.id,p_identity_hash,false,p_at);
 INSERT INTO public.audit_log(org_id,actor_role,table_name,row_id,action,event_type) VALUES(g.org_id,'app','owner_groups',g.id::text,'update','owner_group_tied');
 RETURN 'tied';
END $$;

-- Private. The other direction: a tenants' group can't be tied to a LINE group that is an owners' group. app.helper_group_redeem answers 'already_linked'.
CREATE FUNCTION app.owner_group_not_twice() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 PERFORM pg_advisory_xact_lock(hashtextextended('condola:line-group-tie:' || NEW.group_hash,0));
 PERFORM app.owner_group_lapse(NEW.line_channel_id,NEW.group_hash);
 IF EXISTS (SELECT 1 FROM app.owner_groups g WHERE g.line_channel_id=NEW.line_channel_id AND g.group_hash=NEW.group_hash AND g.ended_at IS NULL) THEN
  RAISE EXCEPTION 'owner_group' USING ERRCODE='23505'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER helper_group_setups_not_twice BEFORE INSERT OR UPDATE OF group_hash ON app.helper_group_setups
 FOR EACH ROW WHEN (NEW.group_hash IS NOT NULL) EXECUTE FUNCTION app.owner_group_not_twice();

-- What LINE calls the group, for the page. Once, and only until staff have decided.
CREATE FUNCTION app.owner_group_shown(p_channel uuid,p_group_hash text,p_name text,p_members integer) RETURNS void
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
 UPDATE app.owner_groups g SET shown_name=left(btrim(p_name),100),shown_members=p_members
  WHERE g.line_channel_id=p_channel AND g.group_hash=p_group_hash AND g.ended_at IS NULL AND g.confirmed_at IS NULL AND g.shown_name IS NULL AND btrim(p_name)<>'' AND p_members>=0
$$;

-- Somebody wrote or sent something (p_identity_hash NULL = LINE didn't say who). NULL = not an owners' group. Otherwise what the caller may do:
-- look = ask LINE for the group's name, tell = the notice is due, read = this person's words may be read, silent = nothing.
CREATE FUNCTION app.owner_group_heard(p_channel uuid,p_group_hash text,p_identity_hash text,p_at timestamptz,p_version text,p_policies text[]) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE g app.owner_groups; v_contact uuid; v_user uuid;
BEGIN
 g:=app.owner_group_of(p_channel,p_group_hash);
 IF g.id IS NULL THEN RETURN NULL; END IF;
 IF g.confirmed_at IS NULL AND g.tied_at<=clock_timestamp()-interval '24 hours' THEN PERFORM app.owner_group_finish(g.id,'unanswered'); RETURN '{"do":"silent"}'; END IF;
 PERFORM app.owner_group_note(g.id,p_identity_hash,false,p_at);
 IF g.confirmed_at IS NULL AND g.shown_name IS NULL AND app.owner_group_on(g.org_id) THEN RETURN '{"do":"look"}'; END IF;
 IF app.owner_group_silent(g.id) IS NOT NULL THEN RETURN '{"do":"silent"}'; END IF;
 IF g.told_version IS DISTINCT FROM p_version THEN RETURN jsonb_build_object('do','tell','round',g.told_round); END IF;
 -- LINE's clock and ours are two clocks. Nothing written before the notice is read, however late LINE delivers it.
 IF p_at<g.told_at+interval '2 seconds' THEN RETURN '{"do":"silent"}'; END IF;
 SELECT c.id,c.user_id INTO v_contact,v_user FROM app.b033_line_identities i JOIN public.contacts c ON c.org_id=g.org_id AND c.user_id=i.user_id
  JOIN public.line_account_links k ON k.org_id=c.org_id AND k.contact_id=c.id AND k.login_identity_id=i.id AND k.status::text='linked' AND k.unlinked_at IS NULL AND k.identity_verified_at IS NOT NULL AND k.persona='owner'
  JOIN app.owner_group_owners o ON o.group_id=g.id AND o.contact_id=c.id AND o.removed_at IS NULL
  WHERE i.line_channel_id=p_channel AND i.provider_user_hash=p_identity_hash AND i.status='linked' AND i.unlinked_at IS NULL LIMIT 1;
 IF v_contact IS NULL OR NOT app.owner_group_owner_now(g.org_id,v_contact) THEN RETURN '{"do":"silent"}'; END IF;
 -- Their newest acceptance has to be of a policy that names groups and the AI.
 IF (SELECT s.privacy_version=ANY(p_policies) FROM public.consents s WHERE s.user_id=v_user ORDER BY s.recorded_at DESC,s.id DESC LIMIT 1) IS NOT TRUE THEN RETURN '{"do":"silent"}'; END IF;
 RETURN jsonb_build_object('do','read','groupId',g.id,'contactId',v_contact);
END $$;

-- People joined or left. NULL = not an owners' group. tell = the notice is due again, because somebody joined who hasn't seen it.
CREATE FUNCTION app.owner_group_moved(p_channel uuid,p_group_hash text,p_identities text[],p_left boolean,p_at timestamptz) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE g app.owner_groups; v_hash text;
BEGIN
 g:=app.owner_group_of(p_channel,p_group_hash);
 IF g.id IS NULL THEN RETURN NULL; END IF;
 FOREACH v_hash IN ARRAY coalesce(p_identities,'{}') LOOP PERFORM app.owner_group_note(g.id,v_hash,p_left,p_at); END LOOP;
 IF p_left THEN RETURN '{"do":"silent"}'; END IF;
 UPDATE app.owner_groups x SET told_version=NULL,told_at=NULL,told_round=x.told_round+1 WHERE x.id=g.id RETURNING x.* INTO g;
 IF app.owner_group_silent(g.id) IS NOT NULL THEN RETURN '{"do":"silent"}'; END IF;
 RETURN jsonb_build_object('do','tell','round',g.told_round);
END $$;

-- LINE accepted a reply with the notice. Counts only if nobody joined since it was composed.
CREATE FUNCTION app.owner_group_told(p_channel uuid,p_group_hash text,p_version text,p_round integer) RETURNS boolean
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
 WITH u AS (UPDATE app.owner_groups g SET told_version=p_version,told_at=clock_timestamp() WHERE g.line_channel_id=p_channel AND g.group_hash=p_group_hash
   AND g.ended_at IS NULL AND g.confirmed_at IS NOT NULL AND g.told_version IS DISTINCT FROM p_version AND g.told_round=p_round AND btrim(p_version)<>'' RETURNING 1)
 SELECT EXISTS (SELECT 1 FROM u)
$$;

-- The account was removed from the group. A repeated or late event doesn't end a newer tie; two seconds for a tie that has our clock's time.
CREATE FUNCTION app.owner_group_removed(p_channel uuid,p_group_hash text,p_at timestamptz) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE g app.owner_groups:=app.owner_group_of(p_channel,p_group_hash);
BEGIN
 IF g.id IS NOT NULL AND g.tied_at<=p_at+interval '2 seconds' THEN PERFORM app.owner_group_finish(g.id,'removed'); END IF;
END $$;

-- Daily. Codes nobody used and groups nobody confirmed end; ended groups go after 90 days.
CREATE FUNCTION app.owner_group_purge() RETURNS integer
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE r record; n integer;
BEGIN
 FOR r IN SELECT g.id FROM app.owner_groups g WHERE g.ended_at IS NULL AND g.confirmed_at IS NULL
   AND coalesce(g.tied_at+interval '24 hours',g.code_expires_at)<=clock_timestamp() ORDER BY g.id FOR UPDATE SKIP LOCKED LOOP PERFORM app.owner_group_finish(r.id,'unanswered'); END LOOP;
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
-- Private. One group of this company, locked. Another company's reads as missing.
CREATE FUNCTION app.owner_group_mine(p_org uuid,p_group uuid) RETURNS app.owner_groups
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT g.* FROM app.owner_groups g WHERE g.org_id=p_org AND g.id=p_group AND g.ended_at IS NULL FOR UPDATE
$$;

-- A new code for 15 minutes, with every owner who sits in the group. It replaces this company's unused one.
CREATE FUNCTION app.owner_group_code(p_org uuid,p_contacts uuid[],p_code_hash text) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE uid uuid:=app.owner_group_may(p_org); v_channel uuid; v_id uuid; v_old uuid; v_contacts uuid[];
BEGIN
 IF NOT app.owner_group_on(p_org) THEN RETURN 'off'; END IF;
 v_contacts:=ARRAY(SELECT DISTINCT x FROM unnest(p_contacts) x);
 IF cardinality(v_contacts) NOT BETWEEN 1 AND 20 OR EXISTS (SELECT 1 FROM unnest(v_contacts) x WHERE x IS NULL OR NOT app.owner_group_owner_now(p_org,x)) THEN RETURN 'owners'; END IF;
 PERFORM 1 FROM public.organizations o WHERE o.id=p_org FOR NO KEY UPDATE;
 SELECT ch.id INTO v_channel FROM public.line_channels ch WHERE app.b137_channel_active(p_org,ch.id) LIMIT 1;
 IF v_channel IS NULL THEN RETURN 'channel'; END IF;
 SELECT g.id INTO v_old FROM app.owner_groups g WHERE g.org_id=p_org AND g.tied_at IS NULL AND g.ended_at IS NULL FOR UPDATE;
 IF v_old IS NOT NULL THEN PERFORM app.owner_group_finish(v_old,'replaced'); END IF;
 INSERT INTO app.owner_groups(org_id,line_channel_id,code_hash,code_expires_at) VALUES(p_org,v_channel,p_code_hash,clock_timestamp()+interval '15 minutes') RETURNING id INTO v_id;
 INSERT INTO app.owner_group_owners(group_id,org_id,contact_id) SELECT v_id,p_org,x FROM unnest(v_contacts) x;
 INSERT INTO public.audit_log(org_id,actor_user_id,actor_role,table_name,row_id,action,event_type,new_row)
  VALUES(p_org,uid,'authenticated','owner_groups',v_id::text,'insert','owner_group_code',jsonb_build_object('owners',to_jsonb(v_contacts)));
 RETURN 'ok';
END $$;

-- 「就是這個群組」 or not. A yes needs the name on the page: without it nobody could have checked.
CREATE FUNCTION app.owner_group_decide(p_org uuid,p_group uuid,p_yes boolean) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE uid uuid:=app.owner_group_may(p_org); g app.owner_groups:=app.owner_group_mine(p_org,p_group);
BEGIN
 IF g.id IS NULL OR g.tied_at IS NULL OR g.tied_at<=clock_timestamp()-interval '24 hours' THEN RETURN 'missing'; END IF;
 IF g.confirmed_at IS NOT NULL THEN RETURN 'already'; END IF;
 IF p_yes IS NOT TRUE THEN PERFORM app.owner_group_finish(g.id,'refused'); RETURN 'ok'; END IF;
 IF g.shown_name IS NULL THEN RETURN 'no_name'; END IF;
 UPDATE app.owner_groups x SET confirmed_at=clock_timestamp(),shown_name=NULL,shown_members=NULL WHERE x.id=g.id;
 INSERT INTO public.audit_log(org_id,actor_user_id,actor_role,table_name,row_id,action,event_type) VALUES(p_org,uid,'authenticated','owner_groups',g.id::text,'update','owner_group_confirmed');
 RETURN 'ok';
END $$;

-- add = also sits in the group; remove = not an owner here any more, the group is silent until they have left; left = staff say that they have left.
CREATE FUNCTION app.owner_group_change(p_org uuid,p_group uuid,p_contact uuid,p_act text) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE uid uuid:=app.owner_group_may(p_org); g app.owner_groups:=app.owner_group_mine(p_org,p_group);
BEGIN
 IF g.id IS NULL THEN RETURN 'missing'; END IF;
 IF p_act='add' THEN
  IF NOT app.owner_group_owner_now(p_org,p_contact) THEN RETURN 'owners'; END IF;
  IF EXISTS (SELECT 1 FROM app.owner_group_owners o WHERE o.group_id=g.id AND o.contact_id=p_contact AND o.removed_at IS NULL) THEN RETURN 'already'; END IF;
  INSERT INTO app.owner_group_owners(group_id,org_id,contact_id) VALUES(g.id,p_org,p_contact);
 ELSIF p_act='remove' THEN
  UPDATE app.owner_group_owners o SET removed_at=clock_timestamp() WHERE o.group_id=g.id AND o.contact_id=p_contact AND o.removed_at IS NULL;
  IF NOT FOUND THEN RETURN 'already'; END IF;
 ELSIF p_act='left' THEN
  IF NOT EXISTS (SELECT 1 FROM app.owner_group_owners o WHERE o.group_id=g.id AND o.contact_id=p_contact) AND NOT EXISTS (SELECT 1 FROM app.owner_group_people p
    WHERE p.group_id=g.id AND p.contact_id=p_contact) THEN RETURN 'missing'; END IF;
  INSERT INTO app.owner_group_departures AS d (group_id,org_id,contact_id) VALUES(g.id,p_org,p_contact) ON CONFLICT (group_id,contact_id) DO UPDATE SET said_at=excluded.said_at;
 ELSE RETURN 'missing'; END IF;
 INSERT INTO public.audit_log(org_id,actor_user_id,actor_role,table_name,row_id,action,event_type,new_row)
  VALUES(p_org,uid,'authenticated','owner_groups',g.id::text,'update','owner_group_' || p_act,jsonb_build_object('contact',p_contact));
 RETURN 'ok';
END $$;

CREATE FUNCTION app.owner_group_end(p_org uuid,p_group uuid) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE g app.owner_groups;
BEGIN
 PERFORM app.owner_group_may(p_org);
 g:=app.owner_group_mine(p_org,p_group);
 IF g.id IS NULL THEN RETURN 'missing'; END IF;
 PERFORM app.owner_group_finish(g.id,'staff');
 RETURN 'ok';
END $$;

-- The page: this company's groups, who is on the list, who was seen, and why the helper is silent.
CREATE FUNCTION app.owner_group_list(p_org uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 PERFORM app.owner_group_may(p_org);
 RETURN coalesce((SELECT jsonb_agg(jsonb_build_object('id',g.id,'createdAt',g.created_at,'codeUntil',CASE WHEN g.tied_at IS NULL THEN g.code_expires_at END,'tiedAt',g.tied_at,
   'confirmedAt',g.confirmed_at,'name',g.shown_name,'members',g.shown_members,'told',g.told_at IS NOT NULL,'silent',CASE WHEN g.tied_at IS NOT NULL THEN app.owner_group_silent(g.id) END,
   'owners',(SELECT coalesce(jsonb_agg(jsonb_build_object('contactId',c.id,'name',c.display_name,'listed',x.listed,'ownerNow',app.owner_group_owner_now(p_org,c.id),
      'present',app.owner_group_present(g.id,c.id),'connected',EXISTS (SELECT 1 FROM public.line_account_links k JOIN app.b033_line_identities i ON i.id=k.login_identity_id AND i.line_channel_id=g.line_channel_id AND i.status='linked' AND i.unlinked_at IS NULL
       WHERE k.org_id=p_org AND k.contact_id=c.id AND k.persona='owner' AND k.status::text='linked' AND k.unlinked_at IS NULL AND k.identity_verified_at IS NOT NULL)) ORDER BY x.listed DESC,c.display_name,c.id),'[]'::jsonb)
     FROM (SELECT o.contact_id,bool_or(o.removed_at IS NULL) AS listed FROM app.owner_group_owners o WHERE o.group_id=g.id AND o.contact_id IS NOT NULL GROUP BY o.contact_id) x
      JOIN public.contacts c ON c.org_id=p_org AND c.id=x.contact_id),
   'others',(SELECT coalesce(jsonb_agg(jsonb_build_object('contactId',c.id,'name',c.display_name) ORDER BY c.display_name,c.id),'[]'::jsonb)
     FROM app.owner_group_others(g.id) x JOIN public.contacts c ON c.org_id=p_org AND c.id=x),
   'deletedOthers',EXISTS (SELECT 1 FROM app.owner_group_others(g.id) x WHERE x IS NULL))
   ORDER BY g.created_at DESC,g.id) FROM app.owner_groups g WHERE g.org_id=p_org AND g.ended_at IS NULL
    AND CASE WHEN g.confirmed_at IS NOT NULL THEN true WHEN g.tied_at IS NOT NULL THEN g.tied_at>clock_timestamp()-interval '24 hours' ELSE g.code_expires_at>clock_timestamp() END),'[]'::jsonb);
END $$;

-- An owners' group, and a waiting code for one, keep the account in the group too.
CREATE OR REPLACE FUNCTION app.line_group_set_up(p_channel uuid,p_group_hash text) RETURNS boolean
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT EXISTS (SELECT 1 FROM app.helper_group_setups s WHERE s.line_channel_id=p_channel AND s.ended_at IS NULL
  AND (s.group_hash=p_group_hash OR (s.used_at IS NULL AND s.expires_at>clock_timestamp())))
  OR EXISTS (SELECT 1 FROM app.owner_groups g WHERE g.line_channel_id=p_channel AND g.ended_at IS NULL
  AND (g.group_hash=p_group_hash OR (g.tied_at IS NULL AND g.code_expires_at>clock_timestamp())))
$$;

DO $rights$
DECLARE f regprocedure;
BEGIN
 FOR f IN SELECT p.oid::regprocedure FROM pg_catalog.pg_proc p WHERE p.pronamespace='app'::regnamespace AND p.proname ~ '^owner_group_' LOOP
  EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC,anon,authenticated,service_role',f);
 END LOOP;
END $rights$;
GRANT EXECUTE ON FUNCTION app.owner_group_tie(uuid,text,text,text,timestamptz), app.owner_group_shown(uuid,text,text,integer), app.owner_group_heard(uuid,text,text,timestamptz,text,text[]),
 app.owner_group_moved(uuid,text,text[],boolean,timestamptz), app.owner_group_told(uuid,text,text,integer), app.owner_group_removed(uuid,text,timestamptz), app.owner_group_purge() TO service_role;
GRANT EXECUTE ON FUNCTION app.owner_group_code(uuid,uuid[],text), app.owner_group_decide(uuid,uuid,boolean), app.owner_group_change(uuid,uuid,uuid,text), app.owner_group_end(uuid,uuid),
 app.owner_group_list(uuid) TO authenticated;
COMMIT;
