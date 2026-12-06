-- B-135(b): append-only owner settings and property overrides.
BEGIN;
SET LOCAL lock_timeout='5s';

CREATE TABLE app.b135_owner_custodian_versions (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 org_id uuid NOT NULL,
 owner_contact_id uuid NOT NULL,
 custodian text NOT NULL CHECK (custodian IN ('owner','company')),
 effective_at timestamptz NOT NULL DEFAULT now(),
 recorded_by uuid NOT NULL,
 request_id uuid NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE (org_id, request_id),
 FOREIGN KEY (org_id, owner_contact_id) REFERENCES public.contacts(org_id, id)
);
CREATE INDEX b135_owner_custodian_lookup_idx ON app.b135_owner_custodian_versions
 (org_id, owner_contact_id, effective_at DESC, created_at DESC, id DESC);

CREATE TABLE app.b135_property_custodian_versions (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 org_id uuid NOT NULL,
 property_id uuid NOT NULL,
 custodian text CHECK (custodian IN ('owner','company')),
 effective_at timestamptz NOT NULL DEFAULT now(),
 recorded_by uuid NOT NULL,
 request_id uuid NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE (org_id, request_id),
 FOREIGN KEY (org_id, property_id) REFERENCES public.properties(org_id, id)
);
CREATE INDEX b135_property_custodian_lookup_idx ON app.b135_property_custodian_versions
 (org_id, property_id, effective_at DESC, created_at DESC, id DESC);

CREATE FUNCTION app.b135_custodian_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 RAISE EXCEPTION 'Custodian history is append-only' USING ERRCODE='23514';
END $$;

CREATE TRIGGER custodian_guard BEFORE UPDATE OR DELETE ON app.b135_owner_custodian_versions
 FOR EACH ROW EXECUTE FUNCTION app.b135_custodian_guard();
CREATE TRIGGER custodian_truncate BEFORE TRUNCATE ON app.b135_owner_custodian_versions
 FOR EACH STATEMENT EXECUTE FUNCTION app.b135_custodian_guard();

CREATE TRIGGER custodian_guard BEFORE UPDATE OR DELETE ON app.b135_property_custodian_versions
 FOR EACH ROW EXECUTE FUNCTION app.b135_custodian_guard();
CREATE TRIGGER custodian_truncate BEFORE TRUNCATE ON app.b135_property_custodian_versions
 FOR EACH STATEMENT EXECUTE FUNCTION app.b135_custodian_guard();

CREATE FUNCTION app.b135_owner_custodian_record(
 p_org_id uuid, p_owner_contact_id uuid, p_custodian text, p_actor uuid, p_request_id uuid
) RETURNS jsonb LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
DECLARE
 v_row app.b135_owner_custodian_versions%ROWTYPE;
 v_at timestamptz;
BEGIN
 IF NOT EXISTS (SELECT 1 FROM public.contacts t WHERE t.org_id=p_org_id AND t.id=p_owner_contact_id AND t.is_owner) THEN
  RETURN jsonb_build_object('status','not_found');
 END IF;
 IF p_custodian IS NULL OR p_custodian NOT IN ('owner','company') THEN
  RETURN jsonb_build_object('status','invalid');
 END IF;
 -- Save-time order (CoS Q2): serialize per target, then stamp a strictly increasing clock time.
 PERFORM pg_advisory_xact_lock(hashtextextended('b135b/owner/'||p_org_id||'/'||p_owner_contact_id,0));
 SELECT greatest(clock_timestamp(),coalesce(max(v.effective_at)+interval '1 microsecond','-infinity'::timestamptz)) INTO v_at
 FROM app.b135_owner_custodian_versions v WHERE v.org_id=p_org_id AND v.owner_contact_id=p_owner_contact_id;
 INSERT INTO app.b135_owner_custodian_versions(org_id,owner_contact_id,custodian,effective_at,recorded_by,request_id,created_at)
 VALUES(p_org_id,p_owner_contact_id,p_custodian,v_at,p_actor,p_request_id,v_at)
 ON CONFLICT (org_id,request_id) DO NOTHING RETURNING * INTO v_row;
 IF FOUND THEN
  RETURN jsonb_build_object('status','ok','version_id',v_row.id,'effective_at',v_row.effective_at);
 END IF;
 -- A separate statement sees the winning committed row after a concurrent insert.
 SELECT * INTO STRICT v_row FROM app.b135_owner_custodian_versions v
 WHERE v.org_id=p_org_id AND v.request_id=p_request_id;
 IF v_row.owner_contact_id IS DISTINCT FROM p_owner_contact_id
    OR v_row.custodian IS DISTINCT FROM p_custodian
    OR v_row.recorded_by IS DISTINCT FROM p_actor THEN
  RETURN jsonb_build_object('status','conflict');
 END IF;
 RETURN jsonb_build_object('status','ok','version_id',v_row.id,'effective_at',v_row.effective_at,'replayed',true);
END $$;

CREATE FUNCTION app.b135_property_custodian_record(
 p_org_id uuid, p_property_id uuid, p_custodian text, p_actor uuid, p_request_id uuid
) RETURNS jsonb LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
DECLARE
 v_row app.b135_property_custodian_versions%ROWTYPE;
 v_at timestamptz;
BEGIN
 IF NOT EXISTS (SELECT 1 FROM public.properties t WHERE t.org_id=p_org_id AND t.id=p_property_id) THEN
  RETURN jsonb_build_object('status','not_found');
 END IF;
 IF p_custodian IS NOT NULL AND p_custodian NOT IN ('owner','company') THEN
  RETURN jsonb_build_object('status','invalid');
 END IF;
 -- Save-time order (CoS Q2): serialize per target, then stamp a strictly increasing clock time.
 PERFORM pg_advisory_xact_lock(hashtextextended('b135b/property/'||p_org_id||'/'||p_property_id,0));
 SELECT greatest(clock_timestamp(),coalesce(max(v.effective_at)+interval '1 microsecond','-infinity'::timestamptz)) INTO v_at
 FROM app.b135_property_custodian_versions v WHERE v.org_id=p_org_id AND v.property_id=p_property_id;
 INSERT INTO app.b135_property_custodian_versions(org_id,property_id,custodian,effective_at,recorded_by,request_id,created_at)
 VALUES(p_org_id,p_property_id,p_custodian,v_at,p_actor,p_request_id,v_at)
 ON CONFLICT (org_id,request_id) DO NOTHING RETURNING * INTO v_row;
 IF FOUND THEN
  RETURN jsonb_build_object('status','ok','version_id',v_row.id,'effective_at',v_row.effective_at);
 END IF;
 -- A separate statement sees the winning committed row after a concurrent insert.
 SELECT * INTO STRICT v_row FROM app.b135_property_custodian_versions v
 WHERE v.org_id=p_org_id AND v.request_id=p_request_id;
 IF v_row.property_id IS DISTINCT FROM p_property_id
    OR v_row.custodian IS DISTINCT FROM p_custodian
    OR v_row.recorded_by IS DISTINCT FROM p_actor THEN
  RETURN jsonb_build_object('status','conflict');
 END IF;
 RETURN jsonb_build_object('status','ok','version_id',v_row.id,'effective_at',v_row.effective_at,'replayed',true);
END $$;

CREATE FUNCTION app.b135_resolve_custodian(p_org_id uuid, p_property_id uuid, p_at timestamptz)
RETURNS TABLE(custodian text, source text, version_id uuid)
LANGUAGE plpgsql STABLE SET search_path=pg_catalog,pg_temp AS $$
DECLARE
 v_property app.b135_property_custodian_versions%ROWTYPE;
 v_owner app.b135_owner_custodian_versions%ROWTYPE;
 v_primary uuid[];
BEGIN
 IF p_at IS NULL THEN RAISE EXCEPTION 'b135 resolve: time required' USING ERRCODE='22004'; END IF;
 SELECT * INTO v_property FROM app.b135_property_custodian_versions v
 WHERE v.org_id=p_org_id AND v.property_id=p_property_id AND v.effective_at<=p_at
 ORDER BY v.effective_at DESC, v.created_at DESC, v.id DESC LIMIT 1;
 IF v_property.custodian IS NOT NULL THEN
  RETURN QUERY SELECT v_property.custodian,'property'::text,v_property.id;
  RETURN;
 END IF;

 -- Ownership dates use the organization-local day and an exclusive end date.
 SELECT array_agg(po.owner_contact_id) INTO v_primary
 FROM public.property_owners po JOIN public.organizations o ON o.id=po.org_id
 WHERE po.org_id=p_org_id AND po.property_id=p_property_id AND po.is_primary=true
   AND po.effective_from<=(p_at AT TIME ZONE o.timezone)::date
   AND (po.effective_to IS NULL OR po.effective_to>(p_at AT TIME ZONE o.timezone)::date);
 IF cardinality(v_primary)=1 THEN
  SELECT * INTO v_owner FROM app.b135_owner_custodian_versions v
  WHERE v.org_id=p_org_id AND v.owner_contact_id=v_primary[1] AND v.effective_at<=p_at
  ORDER BY v.effective_at DESC, v.created_at DESC, v.id DESC LIMIT 1;
  IF FOUND THEN
   RETURN QUERY SELECT v_owner.custodian,'owner'::text,v_owner.id;
   RETURN;
  END IF;
 END IF;
 RETURN QUERY SELECT NULL::text,'missing'::text,NULL::uuid;
END $$;

-- Access layer
-- MGT-83-AC5: only an org admin changes the custodian; the command is service-only and checks the same session pins as B-011.
-- Flag b135b_custodian_settings (org feature_flags), default OFF; OFF writes nothing.
CREATE FUNCTION app.b135b_enabled(p_org uuid,p_live uuid,p_env text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT EXISTS (SELECT 1 FROM public.organizations o
  WHERE o.id=p_org AND o.environment::text=p_env AND coalesce(o.live_org_id,o.id)=p_live
   AND o.feature_flags->'b135b_custodian_settings'='true'::jsonb)
$$;

-- Admin admission: session pins, signed-in actor = session user, active unpaused admin, settings.edit authority.
CREATE FUNCTION app.b135b_admit_admin(p_org uuid,p_live uuid,p_env text,p_session uuid) RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE v_actor uuid; v_role text;
BEGIN
 PERFORM app.b011_scope(p_org,p_live,p_env);
 SELECT s.user_id INTO v_actor FROM public.auth_sessions s WHERE s.id=p_session;
 IF v_actor IS NULL OR v_actor IS DISTINCT FROM auth.uid() OR app.b056_member_paused(p_org,v_actor) THEN
  RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501';
 END IF;
 PERFORM 1 FROM public.auth_sessions s WHERE s.id=p_session FOR SHARE;
 PERFORM 1 FROM public.org_members m WHERE m.org_id=p_live AND m.user_id=v_actor FOR SHARE;
 v_role := app.b011_recheck(p_live,p_session,v_actor);
 IF v_role IS DISTINCT FROM 'admin' THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 PERFORM public.b017_authorize(p_org,v_actor,p_session,'settings.edit',false);
 RETURN v_actor;
END $$;

-- p_kind 'owner' (p_target = owner contact) or 'property' (p_target = property; p_custodian NULL = restore inheritance).
CREATE FUNCTION app.b135b_set_custodian(p_org uuid,p_live uuid,p_env text,p_session uuid,p_request uuid,
 p_kind text,p_target uuid,p_custodian text) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE v_actor uuid; v_answer jsonb;
BEGIN
 PERFORM app.b011_scope(p_org,p_live,p_env);
 IF NOT app.b135b_enabled(p_org,p_live,p_env) THEN RETURN '{"status":"disabled"}'::jsonb; END IF;
 PERFORM 1 FROM public.organizations WHERE id=p_org FOR SHARE;
 IF NOT app.b135b_enabled(p_org,p_live,p_env) THEN RETURN '{"status":"disabled"}'::jsonb; END IF;
 v_actor := app.b135b_admit_admin(p_org,p_live,p_env,p_session);
 IF p_request IS NULL OR p_target IS NULL OR p_kind IS NULL OR p_kind NOT IN ('owner','property') THEN
  RETURN '{"status":"invalid"}'::jsonb;
 END IF;
 -- One request id is one change, across both kinds.
 PERFORM pg_advisory_xact_lock(hashtextextended('b135b/request/'||p_org||'/'||p_request,0));
 IF (p_kind='owner' AND EXISTS (SELECT 1 FROM app.b135_property_custodian_versions v WHERE v.org_id=p_org AND v.request_id=p_request))
   OR (p_kind='property' AND EXISTS (SELECT 1 FROM app.b135_owner_custodian_versions v WHERE v.org_id=p_org AND v.request_id=p_request)) THEN
  RETURN '{"status":"conflict"}'::jsonb;
 END IF;
 IF p_kind='owner' THEN
  v_answer := app.b135_owner_custodian_record(p_org,p_target,p_custodian,v_actor,p_request);
 ELSE
  v_answer := app.b135_property_custodian_record(p_org,p_target,p_custodian,v_actor,p_request);
 END IF;
 IF v_answer->>'status'='ok' AND coalesce((v_answer->>'replayed')::boolean,false) IS FALSE THEN
  INSERT INTO public.audit_log(org_id,actor_user_id,actor_role,table_name,row_id,action,event_type,old_row,new_row,request_id,occurred_at)
  VALUES(p_org,v_actor,'admin',CASE p_kind WHEN 'owner' THEN 'b135_owner_custodian_versions' ELSE 'b135_property_custodian_versions' END,
   v_answer->>'version_id','insert','deposit_custodian_setting_changed',NULL,
   jsonb_build_object('kind',p_kind,'target',p_target,'custodian',p_custodian,'effectiveAt',v_answer->'effective_at'),
   p_request::text,clock_timestamp());
 END IF;
 -- Closing recheck: the session and admin membership still hold at write time.
 IF app.b011_recheck(p_live,p_session,v_actor) IS DISTINCT FROM 'admin' THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 RETURN v_answer;
END $$;

-- Read for the setting pages (MGT-83-AC1/AC5): admin, manager and accountant see the values; only admin may edit.
CREATE FUNCTION app.b135b_read_custodian(p_org uuid,p_live uuid,p_env text,p_session uuid,p_kind text,p_target uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE v_actor uuid; v_role text; v_owner app.b135_owner_custodian_versions%ROWTYPE; v_prop app.b135_property_custodian_versions%ROWTYPE;
 v_primary uuid[]; v_res record; v_owner_at app.b135_owner_custodian_versions%ROWTYPE; v_now timestamptz := clock_timestamp(); v_name text;
BEGIN
 PERFORM app.b011_scope(p_org,p_live,p_env);
 IF NOT app.b135b_enabled(p_org,p_live,p_env) THEN RETURN '{"status":"disabled"}'::jsonb; END IF;
 SELECT s.user_id INTO v_actor FROM public.auth_sessions s WHERE s.id=p_session;
 IF v_actor IS NULL OR v_actor IS DISTINCT FROM auth.uid() OR app.b056_member_paused(p_org,v_actor) THEN
  RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501';
 END IF;
 v_role := app.b011_recheck(p_live,p_session,v_actor);
 IF v_role IS NULL OR v_role NOT IN ('admin','manager','accountant') THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 PERFORM public.b017_authorize(p_org,v_actor,p_session,'props.view',false);
 IF p_target IS NULL THEN RETURN '{"status":"invalid"}'::jsonb; END IF;
 -- One time for the whole read, so the owner, override and resolved values agree (review R2).
 IF p_kind='owner' THEN
  SELECT c.display_name INTO v_name FROM public.contacts c WHERE c.org_id=p_org AND c.id=p_target AND c.is_owner;
  IF NOT FOUND THEN RETURN '{"status":"not_found"}'::jsonb; END IF;
  SELECT * INTO v_owner FROM app.b135_owner_custodian_versions v WHERE v.org_id=p_org AND v.owner_contact_id=p_target AND v.effective_at<=v_now
   ORDER BY v.effective_at DESC, v.created_at DESC, v.id DESC LIMIT 1;
  RETURN jsonb_build_object('status','ok','name',v_name,'canEdit',v_role='admin','custodian',v_owner.custodian,'effectiveAt',v_owner.effective_at);
 ELSIF p_kind='property' THEN
  SELECT x.name INTO v_name FROM public.properties x WHERE x.org_id=p_org AND x.id=p_target;
  IF NOT FOUND THEN RETURN '{"status":"not_found"}'::jsonb; END IF;
  SELECT * INTO v_prop FROM app.b135_property_custodian_versions v WHERE v.org_id=p_org AND v.property_id=p_target AND v.effective_at<=v_now
   ORDER BY v.effective_at DESC, v.created_at DESC, v.id DESC LIMIT 1;
  SELECT array_agg(po.owner_contact_id) INTO v_primary
  FROM public.property_owners po JOIN public.organizations o ON o.id=po.org_id
  WHERE po.org_id=p_org AND po.property_id=p_target AND po.is_primary=true
    AND po.effective_from<=(v_now AT TIME ZONE o.timezone)::date
    AND (po.effective_to IS NULL OR po.effective_to>(v_now AT TIME ZONE o.timezone)::date);
  IF cardinality(v_primary)=1 THEN
   SELECT * INTO v_owner_at FROM app.b135_owner_custodian_versions v WHERE v.org_id=p_org AND v.owner_contact_id=v_primary[1] AND v.effective_at<=v_now
    ORDER BY v.effective_at DESC, v.created_at DESC, v.id DESC LIMIT 1;
  END IF;
  SELECT * INTO v_res FROM app.b135_resolve_custodian(p_org,p_target,v_now);
  RETURN jsonb_build_object('status','ok','name',v_name,'canEdit',v_role='admin','override',v_prop.custodian,'overrideAt',CASE WHEN v_prop.custodian IS NOT NULL THEN v_prop.effective_at END,
   'ownerContactId',CASE WHEN cardinality(v_primary)=1 THEN v_primary[1] END,'ownerCustodian',v_owner_at.custodian,
   'resolved',v_res.custodian,'source',v_res.source);
 END IF;
 RETURN '{"status":"invalid"}'::jsonb;
END $$;

ALTER TABLE app.b135_owner_custodian_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.b135_property_custodian_versions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE app.b135_owner_custodian_versions, app.b135_property_custodian_versions FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION app.b135b_enabled(uuid,uuid,text), app.b135b_admit_admin(uuid,uuid,text,uuid),
 app.b135_owner_custodian_record(uuid,uuid,text,uuid,uuid), app.b135_property_custodian_record(uuid,uuid,text,uuid,uuid),
 app.b135_resolve_custodian(uuid,uuid,timestamptz), app.b135_custodian_guard() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION app.b135b_set_custodian(uuid,uuid,text,uuid,uuid,text,uuid,text), app.b135b_read_custodian(uuid,uuid,text,uuid,text,uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION app.b135b_set_custodian(uuid,uuid,text,uuid,uuid,text,uuid,text), app.b135b_read_custodian(uuid,uuid,text,uuid,text,uuid) TO service_role;
COMMIT;
