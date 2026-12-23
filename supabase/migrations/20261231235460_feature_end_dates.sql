-- Room invitation resending, the payee setting, owner payment confirmation and owner payment reminders end when their own
-- switch or setting says so. Each function also carried a fixed end date (2027-02-01) that no setting could move.
-- Everything else in the functions is unchanged; ownership and grants stay with CREATE OR REPLACE. No setting is written.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $pre$
DECLARE f record;
BEGIN
  FOR f IN SELECT * FROM (VALUES
    ('app.b005_resend_claim(uuid,uuid,uuid,integer)','45279bc7fa94ba9e29f4cb028864175d'),
    ('app.m176_enabled(uuid)','2e732d4d384141018cb31146ea6cf275'),
    ('app.b062_enabled(uuid)','e972701cd1c5b928879505d189916727'),
    ('app.owner_payment_reminders_enabled(uuid)','6f2936d151913138bdcf5ff746f84a13')
  ) AS expected(signature,hash) LOOP
    IF (SELECT md5(prosrc) FROM pg_proc WHERE oid=to_regprocedure(f.signature)) IS DISTINCT FROM f.hash THEN
      RAISE EXCEPTION 'feature end dates preflight: % changed', f.signature; END IF;
  END LOOP;
END $pre$;

CREATE OR REPLACE FUNCTION app.b005_resend_claim(p_org uuid,p_source uuid,p_request uuid,p_timeout_ms integer DEFAULT 2000)
RETURNS TABLE(status text,claimed boolean,deadline_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app AS $$
DECLARE
  v_actor uuid := auth.uid();
  v_inv public.invitations%ROWTYPE;
  v_prev app.b005_resend_requests%ROWTYPE;
  v_digest text;
  v_generation bigint;
  v_deadline timestamptz;
  v_cotenant boolean := false;
BEGIN
  IF v_actor IS NULL OR NOT app.has_role(p_org,'{admin,manager}')
    OR p_org::text IS DISTINCT FROM current_setting('app.active_org_id',true) THEN
    RETURN QUERY SELECT 'unavailable'::text,false,NULL::timestamptz; RETURN;
  END IF;
  IF NOT app.b005_resend_enabled(p_org) THEN
    RETURN QUERY SELECT 'disabled'::text,false,NULL::timestamptz; RETURN;
  END IF;
  IF p_request IS NULL OR p_source IS NULL OR p_timeout_ms IS NULL OR p_timeout_ms NOT BETWEEN 1 AND 30000 THEN
    RETURN QUERY SELECT 'conflict'::text,false,NULL::timestamptz; RETURN;
  END IF;
  -- Pin the strict organization opt-in through the resend claim transaction.
  SELECT coalesce(o.feature_flags->'cotenant_portal_invite'='true'::jsonb,false)
    INTO v_cotenant FROM public.organizations o WHERE o.id=p_org FOR SHARE;
  PERFORM pg_advisory_xact_lock(hashtextextended('b005:request:'||p_org::text||v_actor::text||p_request::text,0));
  PERFORM pg_advisory_xact_lock(hashtextextended('b005:source:'||p_org::text||p_source::text,0));
  SELECT * INTO v_inv FROM public.invitations i WHERE i.id=p_source AND i.org_id=p_org AND i.kind IN ('owner','tenant');
  SELECT * INTO v_prev FROM app.b005_resend_requests r WHERE r.org_id=p_org AND r.actor_id=v_actor AND r.request_id=p_request FOR UPDATE;
  IF v_prev.request_id IS NOT NULL AND v_prev.source_id <> p_source THEN
    RETURN QUERY SELECT 'conflict'::text,false,NULL::timestamptz; RETURN;
  END IF;
  IF v_inv.id IS NULL THEN
    RETURN QUERY SELECT 'unavailable'::text,false,NULL::timestamptz; RETURN;
  END IF;
  IF v_inv.kind='tenant' AND v_cotenant IS NOT TRUE AND EXISTS (
    SELECT 1 FROM public.lease_parties lp WHERE lp.org_id=p_org AND lp.lease_id=v_inv.lease_id
      AND lp.contact_id=v_inv.contact_id AND lp.role='co_tenant'
  ) AND NOT EXISTS (
    SELECT 1 FROM public.lease_parties lp WHERE lp.org_id=p_org AND lp.lease_id=v_inv.lease_id
      AND lp.contact_id=v_inv.contact_id AND lp.role='primary'
  ) THEN
    RETURN QUERY SELECT 'unavailable'::text,false,NULL::timestamptz; RETURN;
  END IF;
  v_generation := floor(extract(epoch FROM v_inv.created_at)*1000)::bigint;
  IF v_inv.kind='tenant' AND v_inv.lease_id IS NULL THEN
    v_digest := encode(sha256(convert_to(jsonb_build_array(v_inv.kind,v_inv.contact_id,v_inv.lease_id,
      v_inv.email,v_inv.phone_e164,v_inv.code_hash,v_inv.expires_at,v_inv.target_room_id,v_inv.target_unit_id)::text,'UTF8')),'hex');
  ELSE
  v_digest := encode(sha256(convert_to(jsonb_build_array(v_inv.kind,v_inv.contact_id,v_inv.lease_id,
    v_inv.email,v_inv.phone_e164,v_inv.code_hash,v_inv.expires_at)::text,'UTF8')),'hex');
  END IF;
  IF v_prev.request_id IS NOT NULL THEN
    IF v_prev.generation <> v_generation OR v_prev.payload_digest <> v_digest THEN
      RETURN QUERY SELECT 'conflict'::text,false,NULL::timestamptz; RETURN;
    END IF;
    IF v_prev.status='processing' AND v_prev.deadline_at <= clock_timestamp() THEN
      UPDATE app.b005_resend_requests r SET status='unknown',updated_at=clock_timestamp()
      WHERE r.org_id=p_org AND r.actor_id=v_actor AND r.request_id=p_request;
      v_prev.status := 'unknown';
    END IF;
    RETURN QUERY SELECT v_prev.status,false,v_prev.deadline_at; RETURN;
  END IF;
  -- Accepted links and completed contact associations are never reset.
  IF v_inv.status='accepted' OR EXISTS (
    SELECT 1 FROM public.contacts c JOIN auth.users u ON u.id=c.user_id
    WHERE c.org_id=p_org AND c.id=v_inv.contact_id
      AND nullif(btrim(u.encrypted_password),'') IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM public.invitations i WHERE i.org_id=p_org AND i.contact_id=c.id
        AND i.kind IN ('owner','tenant') AND i.status='pending' AND i.expires_at>clock_timestamp())
  ) THEN
    RETURN QUERY SELECT 'already_connected'::text,false,NULL::timestamptz; RETURN;
  END IF;
  IF v_inv.status<>'pending' OR v_inv.expires_at<=clock_timestamp() OR NOT EXISTS (
    SELECT 1 FROM public.contacts c WHERE c.id=v_inv.contact_id AND c.org_id=p_org AND c.archived_at IS NULL
      AND ((v_inv.kind='owner' AND c.is_owner) OR (v_inv.kind='tenant' AND c.is_tenant AND (
        (v_inv.lease_id IS NOT NULL AND EXISTS (
        SELECT 1 FROM public.lease_parties lp WHERE lp.org_id=p_org AND lp.lease_id=v_inv.lease_id
          AND lp.contact_id=c.id AND (lp.role='primary' OR (lp.role='co_tenant' AND v_cotenant IS TRUE))))
        OR (v_inv.lease_id IS NULL AND EXISTS (
          SELECT 1 FROM public.organizations ro CROSS JOIN public.platform_settings rs
          WHERE ro.id=p_org AND rs.key='room_invite_v1'
            AND ro.feature_flags->'room_invite_v1'='true'::jsonb
            AND rs.value->'enabled'='true'::jsonb
            AND jsonb_typeof(rs.value->'allowed_org_ids')='array'
            AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(
              CASE WHEN jsonb_typeof(rs.value->'allowed_org_ids')='array' THEN rs.value->'allowed_org_ids' ELSE '[]'::jsonb END
            ) item WHERE jsonb_typeof(item)<>'string' OR trim(both '"' from item::text) !~* '^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$')
            AND rs.value->'allowed_org_ids' @> jsonb_build_array(ro.id::text)
        ) AND EXISTS (
          SELECT 1 FROM public.units u JOIN public.properties p ON p.org_id=u.org_id AND p.id=u.property_id
          LEFT JOIN public.rooms r ON r.org_id=u.org_id AND r.unit_id=u.id AND r.id=v_inv.target_room_id
          WHERE u.org_id=p_org AND u.archived_at IS NULL AND p.archived_at IS NULL
            AND ((u.id=v_inv.target_unit_id AND u.rental_mode='whole_unit')
              OR (r.id IS NOT NULL AND r.archived_at IS NULL AND u.rental_mode='by_room'))
            AND NOT EXISTS (
              SELECT 1 FROM public.leases l WHERE l.org_id=p_org AND l.status NOT IN ('ended','terminated','cancelled')
                AND (l.target_room_id=v_inv.target_room_id OR l.target_unit_id=u.id
                  OR (u.rental_mode='whole_unit' AND l.unit_id=u.id))
            )
        ))
      )))
  ) THEN
    RETURN QUERY SELECT 'unavailable'::text,false,NULL::timestamptz; RETURN;
  END IF;
  IF EXISTS (SELECT 1 FROM app.b005_resend_requests r WHERE r.org_id=p_org AND r.source_id=p_source AND r.status<>'rejected') THEN
    RETURN QUERY SELECT 'conflict'::text,false,NULL::timestamptz; RETURN;
  END IF;
  v_deadline := clock_timestamp()+make_interval(secs=>p_timeout_ms/1000.0);
  INSERT INTO app.b005_resend_requests(org_id,actor_id,request_id,source_id,generation,payload_digest,status,deadline_at)
  VALUES(p_org,v_actor,p_request,p_source,v_generation,v_digest,'processing',v_deadline);
  RETURN QUERY SELECT 'processing'::text,true,v_deadline;
END $$;

CREATE OR REPLACE FUNCTION app.m176_enabled(p_org uuid) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE v jsonb; f jsonb; expiry timestamptz;
BEGIN
 SELECT s.value,o.feature_flags INTO v,f FROM public.organizations o
 JOIN public.platform_settings s ON s.key='mgt176_payee_s1' WHERE o.id=p_org;
 IF NOT FOUND OR f->'mgt176_payee_s1' IS DISTINCT FROM 'true'::jsonb
 OR v->'enabled' IS DISTINCT FROM 'true'::jsonb OR jsonb_typeof(v->'allowed_org_ids') IS DISTINCT FROM 'array'
 OR NOT (v->'allowed_org_ids' @> jsonb_build_array(p_org::text))
 OR jsonb_typeof(v->'expires_at') IS DISTINCT FROM 'string'
 OR v->>'expires_at' !~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(Z|[+-]\d{2}:\d{2})$' THEN RETURN false; END IF;
 IF EXISTS (SELECT 1 FROM jsonb_array_elements(v->'allowed_org_ids') x WHERE jsonb_typeof(x)<>'string' OR x#>>'{}' !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$') THEN RETURN false; END IF;
 expiry := (v->>'expires_at')::timestamptz;
 RETURN expiry>clock_timestamp();
EXCEPTION WHEN OTHERS THEN RETURN false;
END $$;

CREATE OR REPLACE FUNCTION app.b062_enabled(p_org uuid) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE v jsonb; f jsonb; expiry timestamptz;
BEGIN
 SELECT s.value,o.feature_flags INTO v,f FROM public.organizations o
 JOIN public.platform_settings s ON s.key='owner_proxy_confirm' WHERE o.id=p_org;
 IF NOT FOUND OR f->'owner_proxy_confirm' IS DISTINCT FROM 'true'::jsonb
 OR v->'enabled' IS DISTINCT FROM 'true'::jsonb OR jsonb_typeof(v->'allowed_org_ids') IS DISTINCT FROM 'array'
 OR NOT (v->'allowed_org_ids' @> jsonb_build_array(p_org::text))
 OR jsonb_typeof(v->'expires_at') IS DISTINCT FROM 'string'
 OR v->>'expires_at' !~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(Z|[+-]\d{2}:\d{2})$' THEN RETURN false; END IF;
 IF EXISTS (SELECT 1 FROM jsonb_array_elements(v->'allowed_org_ids') x WHERE jsonb_typeof(x)<>'string' OR x#>>'{}' !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$') THEN RETURN false; END IF;
 expiry := (v->>'expires_at')::timestamptz;
 RETURN expiry>clock_timestamp();
EXCEPTION WHEN OTHERS THEN RETURN false;
END $$;

CREATE OR REPLACE FUNCTION app.owner_payment_reminders_enabled(p_org uuid) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE v jsonb; f jsonb;
BEGIN
 SELECT s.value,o.feature_flags INTO v,f FROM public.organizations o
 JOIN public.platform_settings s ON s.key='owner_payment_reminders' WHERE o.id=p_org;
 IF jsonb_typeof(v->'allowed_org_ids') IS DISTINCT FROM 'array'
    OR jsonb_typeof(v->'expires_at') IS DISTINCT FROM 'string'
    OR v->>'expires_at' !~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(Z|[+-]\d{2}:\d{2})$' THEN RETURN false; END IF;
 IF EXISTS (SELECT 1 FROM jsonb_array_elements(v->'allowed_org_ids') x
   WHERE jsonb_typeof(x)<>'string' OR x#>>'{}' !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$') THEN RETURN false; END IF;
 RETURN coalesce(f->'owner_payment_reminders'='true'::jsonb
   AND v->'enabled'='true'::jsonb
   AND jsonb_typeof(v->'allowed_org_ids')='array'
   AND v->'allowed_org_ids' @> jsonb_build_array(p_org::text)
   AND (v->>'expires_at')::timestamptz>clock_timestamp(),false);
EXCEPTION WHEN OTHERS THEN RETURN false;
END $$;

COMMIT;
