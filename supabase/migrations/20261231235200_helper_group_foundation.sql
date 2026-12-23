-- PLT-60-AC5, PLT-65-AC1 (one staging test, 2026-12-22): the LINE group helper's group link and urgent items.
-- No model, no push. Everything stays off until organizations.feature_flags.helper_group_test is true AND a row
-- has been prepared beforehand by operations. Production keeps no such row and the Worker refuses production.
-- LINE group ids, user ids and phrases are never stored: only keyed or domain-separated hashes. No message text.
-- Three new tables (RLS on, no policy, no direct grants) and new gateway functions. No existing object changes.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';

CREATE TABLE app.helper_group_setups (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
 lease_id uuid NOT NULL,
 line_channel_id uuid NOT NULL REFERENCES public.line_channels(id) ON DELETE CASCADE,
 line_identity_id uuid NOT NULL REFERENCES app.b033_line_identities(id) ON DELETE CASCADE,
 phrase_hash text NOT NULL UNIQUE CHECK (phrase_hash ~ '^[0-9a-f]{64}$'),
 failed_attempts smallint NOT NULL DEFAULT 0 CHECK (failed_attempts BETWEEN 0 AND 5),
 created_at timestamptz NOT NULL DEFAULT now(),
 expires_at timestamptz NOT NULL,
 used_at timestamptz,
 group_hash text CHECK (group_hash ~ '^[0-9a-f]{64}$'),
 ended_at timestamptz,
 -- When the join message was sent for this phrase.
 greeted_at timestamptz,
 FOREIGN KEY (org_id,lease_id) REFERENCES public.leases(org_id,id) ON DELETE CASCADE,
 CHECK (expires_at > created_at AND expires_at <= created_at + interval '31 days'),
 CHECK ((used_at IS NULL) = (group_hash IS NULL))
);
-- The agreed test is one LINE group. In the whole database: one waiting phrase, and one linked group.
CREATE UNIQUE INDEX helper_group_setups_waiting ON app.helper_group_setups((true)) WHERE used_at IS NULL AND ended_at IS NULL;
CREATE UNIQUE INDEX helper_group_setups_live ON app.helper_group_setups((true)) WHERE used_at IS NOT NULL AND ended_at IS NULL;
CREATE INDEX helper_group_setups_lease ON app.helper_group_setups(org_id,lease_id);
CREATE INDEX helper_group_setups_identity ON app.helper_group_setups(line_identity_id);
CREATE INDEX helper_group_setups_expiry ON app.helper_group_setups(expires_at);

CREATE TABLE app.helper_urgent_items (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
 lease_id uuid NOT NULL,
 setup_id uuid REFERENCES app.helper_group_setups(id) ON DELETE SET NULL,
 -- The fixed word that matched, from the approved list. Never the message.
 word text NOT NULL CHECK (word IN ('瓦斯','一氧化碳','爆炸','受傷','觸電','昏倒','沒有呼吸','漏電','起火','失火','著火','冒煙','燒焦','漏水')),
 created_at timestamptz NOT NULL DEFAULT now(),
 last_reported_at timestamptz NOT NULL DEFAULT now(),
 taken_at timestamptz,
 taken_by uuid REFERENCES auth.users(id),
 FOREIGN KEY (org_id,lease_id) REFERENCES public.leases(org_id,id) ON DELETE CASCADE,
 CHECK ((taken_at IS NULL) = (taken_by IS NULL))
);
-- The same word again while nobody has taken it over is the same item.
CREATE UNIQUE INDEX helper_urgent_items_waiting ON app.helper_urgent_items(org_id,lease_id,word) WHERE taken_at IS NULL;
CREATE INDEX helper_urgent_items_org ON app.helper_urgent_items(org_id,created_at DESC);
CREATE INDEX helper_urgent_items_setup ON app.helper_urgent_items(setup_id);

CREATE TABLE app.helper_urgent_events (
 line_channel_id uuid NOT NULL REFERENCES public.line_channels(id) ON DELETE CASCADE,
 event_hash text NOT NULL CHECK (event_hash ~ '^[0-9a-f]{64}$'),
 item_id uuid NOT NULL REFERENCES app.helper_urgent_items(id) ON DELETE CASCADE,
 created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY (line_channel_id,event_hash)
);
CREATE INDEX helper_urgent_events_item ON app.helper_urgent_events(item_id);
CREATE INDEX helper_urgent_events_age ON app.helper_urgent_events(created_at);

ALTER TABLE app.helper_group_setups ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.helper_urgent_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.helper_urgent_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON app.helper_group_setups, app.helper_urgent_items, app.helper_urgent_events FROM PUBLIC,anon,authenticated,service_role;

-- Private. The company switch; JSON true only.
CREATE FUNCTION app.helper_group_enabled(p_org uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT coalesce((SELECT o.feature_flags->'helper_group_test'='true'::jsonb FROM public.organizations o WHERE o.id=p_org),false)
$$;

-- Private. The lease may have a group at all: company switch, this company's active channel, active and signed lease.
CREATE FUNCTION app.helper_group_lease_ok(p_org uuid,p_lease uuid,p_channel uuid) RETURNS boolean
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT coalesce(app.helper_group_enabled(p_org) AND app.b137_channel_active(p_org,p_channel)
  AND app.b001s3b_lease_signed(p_org,p_lease)
  AND EXISTS (SELECT 1 FROM public.leases l WHERE l.org_id=p_org AND l.id=p_lease AND l.status::text='active'),false)
$$;

-- Private. The tenant contact on this lease who joined with exactly this LINE identity; NULL otherwise.
CREATE FUNCTION app.helper_group_tenant(p_org uuid,p_lease uuid,p_channel uuid,p_identity uuid) RETURNS uuid
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT c.id FROM app.b033_line_identities i
  JOIN public.line_account_links k ON k.login_identity_id=i.id AND k.line_channel_id=i.line_channel_id AND k.org_id=p_org
   AND k.status::text='linked' AND k.unlinked_at IS NULL AND k.identity_verified_at IS NOT NULL
  JOIN public.contacts c ON c.org_id=p_org AND c.id=k.contact_id AND c.user_id=i.user_id AND c.is_tenant AND c.archived_at IS NULL
  JOIN public.lease_parties p ON p.org_id=p_org AND p.lease_id=p_lease AND p.contact_id=c.id AND p.role::text IN ('primary','co_tenant')
  WHERE i.id=p_identity AND i.line_channel_id=p_channel AND i.persona='tenant' AND i.status='linked' AND i.unlinked_at IS NULL
  ORDER BY c.id LIMIT 1
$$;

-- Operations only (scripts/helper-group-prepare.mjs): the one waiting phrase, for one lease and one LINE identity.
-- Refused while any group of any company is linked ('helper_live').
CREATE FUNCTION app.helper_group_prepare(p_org uuid,p_lease uuid,p_channel uuid,p_identity uuid,p_phrase_hash text,p_expires timestamptz)
RETURNS uuid LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE v_id uuid;
BEGIN
 IF p_expires IS NULL OR p_expires<=now() OR p_expires>now()+interval '31 days' THEN
  RAISE EXCEPTION 'helper_expiry' USING ERRCODE='22023'; END IF;
 PERFORM 1 FROM public.organizations o WHERE o.id=p_org FOR SHARE;
 PERFORM 1 FROM public.leases l WHERE l.org_id=p_org AND l.id=p_lease FOR SHARE;
 IF NOT app.helper_group_lease_ok(p_org,p_lease,p_channel) THEN RAISE EXCEPTION 'helper_lease' USING ERRCODE='22023'; END IF;
 IF app.helper_group_tenant(p_org,p_lease,p_channel,p_identity) IS NULL THEN RAISE EXCEPTION 'helper_tenant' USING ERRCODE='22023'; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('condola:helper-group-setup',0));
 -- A newer phrase replaces the unused one. This waits for a phrase being used right now, so the check after it sees that link.
 UPDATE app.helper_group_setups s SET ended_at=now() WHERE s.used_at IS NULL AND s.ended_at IS NULL;
 IF EXISTS (SELECT 1 FROM app.helper_group_setups s WHERE s.used_at IS NOT NULL AND s.ended_at IS NULL AND s.expires_at>clock_timestamp()) THEN
  RAISE EXCEPTION 'helper_live' USING ERRCODE='22023'; END IF;
 INSERT INTO app.helper_group_setups(org_id,lease_id,line_channel_id,line_identity_id,phrase_hash,expires_at)
  VALUES(p_org,p_lease,p_channel,p_identity,p_phrase_hash,p_expires) RETURNING id INTO v_id;
 INSERT INTO public.audit_log(org_id,actor_role,table_name,row_id,action,event_type,new_row)
  VALUES(p_org,'app','helper_group_setups',v_id::text,'insert','helper_group_prepared',jsonb_build_object('lease_id',p_lease,'expires_at',p_expires));
 RETURN v_id;
END $$;

-- The join message goes out once per prepared phrase, and only while that phrase is waiting and no group is linked. LINE's
-- join event does not say who added the helper; a group is linked only by the phrase, typed in it by the expected identity.
CREATE FUNCTION app.helper_group_join_ready(p_channel uuid) RETURNS boolean
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
 WITH u AS (UPDATE app.helper_group_setups s SET greeted_at=clock_timestamp() WHERE s.line_channel_id=p_channel AND s.used_at IS NULL
   AND s.ended_at IS NULL AND s.greeted_at IS NULL AND s.expires_at>clock_timestamp() AND s.failed_attempts<5
   AND app.helper_group_lease_ok(s.org_id,s.lease_id,p_channel)
   AND NOT EXISTS (SELECT 1 FROM app.helper_group_setups x WHERE x.used_at IS NOT NULL AND x.ended_at IS NULL AND x.expires_at>clock_timestamp())
   RETURNING 1)
 SELECT EXISTS (SELECT 1 FROM u)
$$;

-- One phrase, one LINE identity, one group, once. Returns a code only; the caller answers 'linked' and nothing else.
-- Attempts are counted only for the expected identity: nobody else can ever succeed, and nobody else can use them up.
CREATE FUNCTION app.helper_group_redeem(p_channel uuid,p_group_hash text,p_identity_hash text,p_phrase_hash text) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE v_identity uuid; s app.helper_group_setups;
BEGIN
 IF p_group_hash IS NULL OR p_group_hash !~ '^[0-9a-f]{64}$' OR p_phrase_hash IS NULL OR p_phrase_hash !~ '^[0-9a-f]{64}$' THEN RETURN 'invalid'; END IF;
 SELECT i.id INTO v_identity FROM app.b033_line_identities i WHERE i.line_channel_id=p_channel AND i.provider_user_hash=p_identity_hash;
 IF v_identity IS NULL THEN RETURN 'other_identity'; END IF;
 SELECT x.* INTO s FROM app.helper_group_setups x WHERE x.line_channel_id=p_channel AND x.line_identity_id=v_identity
  AND x.used_at IS NULL AND x.ended_at IS NULL;
 IF s.id IS NULL THEN
  RETURN CASE WHEN EXISTS (SELECT 1 FROM app.helper_group_setups x WHERE x.phrase_hash=p_phrase_hash AND x.used_at IS NOT NULL)
   THEN 'used' ELSE 'other_identity' END;
 END IF;
 -- Lock order: organization, lease, setup. Then everything is read again under the locks.
 PERFORM 1 FROM public.organizations o WHERE o.id=s.org_id FOR SHARE;
 PERFORM 1 FROM public.leases l WHERE l.org_id=s.org_id AND l.id=s.lease_id FOR SHARE;
 SELECT x.* INTO s FROM app.helper_group_setups x WHERE x.id=s.id FOR UPDATE;
 IF s.id IS NULL OR s.used_at IS NOT NULL OR s.ended_at IS NOT NULL THEN RETURN 'used'; END IF;
 IF s.expires_at<=clock_timestamp() THEN RETURN 'expired'; END IF;
 IF s.failed_attempts>=5 THEN RETURN 'locked'; END IF;
 IF s.phrase_hash IS DISTINCT FROM p_phrase_hash THEN
  UPDATE app.helper_group_setups x SET failed_attempts=x.failed_attempts+1 WHERE x.id=s.id;
  RETURN 'wrong';
 END IF;
 IF NOT app.helper_group_lease_ok(s.org_id,s.lease_id,p_channel) THEN RETURN 'lease_not_ready'; END IF;
 IF app.helper_group_tenant(s.org_id,s.lease_id,p_channel,v_identity) IS NULL THEN RETURN 'tenant_not_joined'; END IF;
 -- A link that already ran out must not block a new one. Any other linked group does (helper_group_setups_live).
 UPDATE app.helper_group_setups x SET ended_at=now() WHERE x.used_at IS NOT NULL AND x.ended_at IS NULL AND x.expires_at<=clock_timestamp();
 BEGIN
  UPDATE app.helper_group_setups x SET used_at=now(),group_hash=p_group_hash WHERE x.id=s.id;
 EXCEPTION WHEN unique_violation THEN RETURN 'already_linked';
 END;
 INSERT INTO public.audit_log(org_id,actor_role,table_name,row_id,action,event_type,new_row)
  VALUES(s.org_id,'app','helper_group_setups',s.id::text,'update','helper_group_linked',jsonb_build_object('lease_id',s.lease_id));
 RETURN 'linked';
END $$;

-- What this group may do now, read again for every event. NULL = not a linked group: say nothing.
-- is_tenant is true only for the LINE identity that linked the group and is still that lease's tenant.
CREATE FUNCTION app.helper_group_context(p_channel uuid,p_group_hash text,p_identity_hash text) RETURNS jsonb
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT jsonb_build_object('setupId',s.id,'orgId',s.org_id,'company',o.name,'phone',coalesce(o.contact_phone,''),
  'isTenant',coalesce(i.provider_user_hash=p_identity_hash AND app.helper_group_tenant(s.org_id,s.lease_id,p_channel,i.id) IS NOT NULL,false))
 FROM app.helper_group_setups s JOIN public.organizations o ON o.id=s.org_id
  JOIN app.b033_line_identities i ON i.id=s.line_identity_id
 WHERE s.line_channel_id=p_channel AND s.group_hash=p_group_hash AND s.used_at IS NOT NULL AND s.ended_at IS NULL
  AND s.expires_at>clock_timestamp() AND app.helper_group_lease_ok(s.org_id,s.lease_id,p_channel)
$$;

-- Saves an urgent item. The same LINE event, however often it arrives, is one item.
CREATE FUNCTION app.helper_urgent_save(p_channel uuid,p_group_hash text,p_event_hash text,p_word text) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='10s' AS $$
DECLARE s app.helper_group_setups; v_item uuid; v_new boolean:=false;
BEGIN
 -- The setup row serializes every save of one group, so the checks below cannot race each other.
 SELECT x.* INTO s FROM app.helper_group_setups x WHERE x.line_channel_id=p_channel AND x.group_hash=p_group_hash
  AND x.used_at IS NOT NULL AND x.ended_at IS NULL AND x.expires_at>clock_timestamp() FOR UPDATE;
 IF s.id IS NULL OR NOT app.helper_group_lease_ok(s.org_id,s.lease_id,p_channel) THEN RETURN false; END IF;
 IF EXISTS (SELECT 1 FROM app.helper_urgent_events e WHERE e.line_channel_id=p_channel AND e.event_hash=p_event_hash) THEN RETURN true; END IF;
 UPDATE app.helper_urgent_items u SET last_reported_at=now()
  WHERE u.org_id=s.org_id AND u.lease_id=s.lease_id AND u.word=p_word AND u.taken_at IS NULL RETURNING u.id INTO v_item;
 IF v_item IS NULL THEN
  INSERT INTO app.helper_urgent_items(org_id,lease_id,setup_id,word) VALUES(s.org_id,s.lease_id,s.id,p_word) RETURNING id INTO v_item;
  v_new:=true;
 END IF;
 INSERT INTO app.helper_urgent_events(line_channel_id,event_hash,item_id) VALUES(p_channel,p_event_hash,v_item);
 IF v_new THEN
  INSERT INTO public.audit_log(org_id,actor_role,table_name,row_id,action,event_type,new_row)
   VALUES(s.org_id,'app','helper_urgent_items',v_item::text,'insert','helper_urgent_created',jsonb_build_object('lease_id',s.lease_id,'word',p_word));
 END IF;
 RETURN true;
END $$;

-- The helper was removed from the group: the link ends. Urgent items stay for the managers.
CREATE FUNCTION app.helper_group_left(p_channel uuid,p_group_hash text) RETURNS void
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
 UPDATE app.helper_group_setups s SET ended_at=now()
  WHERE s.line_channel_id=p_channel AND s.group_hash=p_group_hash AND s.used_at IS NOT NULL AND s.ended_at IS NULL
$$;

-- Managers of this company only (auth.uid() through app.has_role, under the pinned company). Waiting first, then
-- what was taken over in the last day. Place only: no tenant name, no message.
CREATE FUNCTION app.helper_urgent_list(p_org uuid) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 IF current_setting('app.active_org_id',true) IS DISTINCT FROM p_org::text
  OR app.has_role(p_org,ARRAY['admin','manager']::public.org_role[]) IS NOT TRUE THEN
  RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 IF NOT app.helper_group_enabled(p_org) THEN RETURN '[]'::jsonb; END IF;
 RETURN coalesce((SELECT jsonb_agg(jsonb_build_object('id',x.id,'leaseId',x.lease_id,'word',x.word,'place',x.place,
    'since',x.created_at,'taken',x.taken_at IS NOT NULL) ORDER BY x.taken_at IS NOT NULL,x.created_at DESC,x.id)
  FROM (SELECT u.id,u.lease_id,u.word,u.created_at,u.taken_at,
     p.name || coalesce(' ' || un.label,'') || coalesce(' ' || r.label,'') AS place
    FROM app.helper_urgent_items u JOIN public.leases l ON l.org_id=u.org_id AND l.id=u.lease_id
     JOIN public.units un ON un.id=l.unit_id JOIN public.properties p ON p.id=un.property_id
     LEFT JOIN public.rooms r ON r.id=l.target_room_id
    WHERE u.org_id=p_org AND (u.taken_at IS NULL OR u.taken_at>now()-interval '1 day')
    ORDER BY u.taken_at IS NOT NULL,u.created_at DESC,u.id LIMIT 20) x),'[]'::jsonb);
END $$;

-- 「接手急件」. The first manager wins; the second gets 'already'. An item of another company reads as missing.
CREATE FUNCTION app.helper_urgent_take(p_org uuid,p_item uuid) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE u app.helper_urgent_items; uid uuid:=auth.uid();
BEGIN
 IF uid IS NULL OR current_setting('app.active_org_id',true) IS DISTINCT FROM p_org::text
  OR app.has_role(p_org,ARRAY['admin','manager']::public.org_role[]) IS NOT TRUE THEN
  RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 IF NOT app.helper_group_enabled(p_org) THEN RETURN 'missing'; END IF;
 SELECT x.* INTO u FROM app.helper_urgent_items x WHERE x.org_id=p_org AND x.id=p_item FOR UPDATE;
 IF u.id IS NULL THEN RETURN 'missing'; END IF;
 IF u.taken_at IS NOT NULL THEN RETURN 'already'; END IF;
 UPDATE app.helper_urgent_items x SET taken_at=now(),taken_by=uid WHERE x.id=u.id;
 INSERT INTO public.audit_log(org_id,actor_user_id,actor_role,table_name,row_id,action,event_type)
  VALUES(p_org,uid,'authenticated','helper_urgent_items',u.id::text,'update','helper_urgent_taken');
 RETURN 'taken';
END $$;

-- Daily, from the existing cron. Links go a week after they ran out; replay keys after 31 days. Urgent items stay.
CREATE FUNCTION app.helper_purge() RETURNS integer
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE a integer; b integer;
BEGIN
 DELETE FROM app.helper_group_setups s WHERE s.expires_at<now()-interval '7 days'; GET DIAGNOSTICS a=ROW_COUNT;
 DELETE FROM app.helper_urgent_events e WHERE e.created_at<now()-interval '31 days'; GET DIAGNOSTICS b=ROW_COUNT;
 RETURN a+b;
END $$;

REVOKE ALL ON FUNCTION app.helper_group_enabled(uuid), app.helper_group_lease_ok(uuid,uuid,uuid), app.helper_group_tenant(uuid,uuid,uuid,uuid),
 app.helper_group_prepare(uuid,uuid,uuid,uuid,text,timestamptz), app.helper_group_join_ready(uuid), app.helper_group_redeem(uuid,text,text,text),
 app.helper_group_context(uuid,text,text), app.helper_urgent_save(uuid,text,text,text), app.helper_group_left(uuid,text),
 app.helper_urgent_list(uuid), app.helper_urgent_take(uuid,uuid), app.helper_purge() FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.helper_group_prepare(uuid,uuid,uuid,uuid,text,timestamptz), app.helper_group_join_ready(uuid),
 app.helper_group_redeem(uuid,text,text,text), app.helper_group_context(uuid,text,text), app.helper_urgent_save(uuid,text,text,text),
 app.helper_group_left(uuid,text), app.helper_purge() TO service_role;
GRANT EXECUTE ON FUNCTION app.helper_urgent_list(uuid), app.helper_urgent_take(uuid,uuid) TO authenticated;
COMMIT;
