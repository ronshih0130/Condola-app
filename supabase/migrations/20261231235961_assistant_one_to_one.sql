-- PLT-60: which one-to-one messages in LINE the assistant may answer, and what its AI may cost there and on the report form.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';

-- The assistant's switches name the accounts that may try it. Everybody signed in reads the other settings, only the server these.
CREATE POLICY assistant_settings_private ON public.platform_settings AS RESTRICTIVE
 FOR SELECT TO authenticated USING (key <> ALL (ARRAY['assistant_one_to_one','assistant_form']));

CREATE FUNCTION app.assistant_one_to_one(p_channel uuid,p_identity_hash text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE
 v_setting jsonb; v_user uuid; v_org uuid; v_companies integer; v_personas text[];
 v_threads boolean; v_elsewhere boolean; v_global jsonb; v_flags jsonb;
BEGIN
 SELECT value INTO v_setting FROM public.platform_settings WHERE key='assistant_one_to_one';
 IF v_setting->'enabled' IS DISTINCT FROM 'true'::jsonb
  OR jsonb_typeof(v_setting->'allowed_identity_ids') IS DISTINCT FROM 'array'
  OR jsonb_typeof(v_setting->'allowed_org_ids') IS DISTINCT FROM 'array' THEN RETURN NULL; END IF;

 -- Test the whole binding set before projecting a single company.
 SELECT b.user_id,count(DISTINCT b.org_id),(array_agg(b.org_id))[1],array_agg(DISTINCT b.persona ORDER BY b.persona)
 INTO v_user,v_companies,v_org,v_personas
 FROM app.b033_liff_bound(p_channel,p_identity_hash) b
 LEFT JOIN public.organizations o ON o.id=b.org_id
 GROUP BY b.user_id
 HAVING bool_and(v_setting->'allowed_identity_ids' ? b.identity_id::text
  AND v_setting->'allowed_org_ids' ? b.org_id::text
  AND (o.feature_flags->'assistant_one_to_one'='true'::jsonb) IS TRUE);
 IF NOT FOUND THEN RETURN NULL; END IF;
 -- b033_liff_bound leaves out a company whose LINE is switched off. It counts here, or two would look like one.
 IF EXISTS (SELECT 1 FROM app.b033_line_identities i JOIN public.line_account_links k ON k.login_identity_id=i.id
   WHERE i.line_channel_id=p_channel AND i.provider_user_hash=p_identity_hash AND k.status='linked' AND k.unlinked_at IS NULL
    AND NOT EXISTS (SELECT 1 FROM app.b033_liff_bound(p_channel,p_identity_hash) b WHERE b.org_id=k.org_id AND b.persona=k.persona)) THEN RETURN NULL; END IF;

 -- NULL = no box to name: no lease that runs now. Otherwise every lease /t/messages could open counts, as app.my_tenant_leases lists them.
 IF v_companies=1 AND v_personas=ARRAY['tenant'] AND EXISTS (
  SELECT 1 FROM public.contacts c JOIN public.lease_parties p ON p.org_id=c.org_id AND p.contact_id=c.id
  JOIN public.leases l ON l.org_id=p.org_id AND l.id=p.lease_id JOIN public.organizations o ON o.id=l.org_id
  WHERE c.org_id=v_org AND c.user_id=v_user AND c.archived_at IS NULL AND c.is_tenant
   AND p.role IN ('primary','co_tenant','occupant') AND l.status='active' AND l.term @> (now() AT TIME ZONE o.timezone)::date) THEN
  SELECT bool_and(t.id IS NOT NULL),bool_or(t.id IS NULL AND l.org_id<>v_org) INTO v_threads,v_elsewhere
  FROM public.contacts c JOIN public.lease_parties p ON p.org_id=c.org_id AND p.contact_id=c.id
  JOIN public.leases l ON l.org_id=p.org_id AND l.id=p.lease_id
  LEFT JOIN public.message_threads t ON t.org_id=l.org_id AND t.lease_id=l.id AND t.kind='lease'
  WHERE c.user_id=v_user AND c.archived_at IS NULL AND l.status IN ('active','pending_signature');
  -- A lease in another company without a conversation: nobody here can say whether one may be started there.
  IF v_elsewhere THEN v_threads:=NULL; END IF;
  IF v_threads IS FALSE THEN
   SELECT jsonb_build_object('enabled',s.value->'enabled','allowed_org_ids',
     CASE WHEN jsonb_typeof(s.value->'allowed_org_ids')='array' AND s.value->'allowed_org_ids' ? v_org::text
      THEN jsonb_build_array(v_org) ELSE '[]'::jsonb END),
    jsonb_build_object('tenant_thread_create',o.feature_flags->'tenant_thread_create')
   INTO v_global,v_flags FROM public.organizations o LEFT JOIN public.platform_settings s ON s.key='tenant_thread_create'
   WHERE o.id=v_org;
  END IF;
 END IF;
 RETURN jsonb_build_object(
  'locale',(SELECT locale FROM public.profiles WHERE id=v_user),
  'consent',(SELECT jsonb_build_object('accepted_at',accepted_at,'terms_version',terms_version,'privacy_version',privacy_version,'source',source)
    FROM public.consents WHERE user_id=v_user ORDER BY recorded_at DESC,id DESC LIMIT 1),
  'liffId',(SELECT liff_id FROM public.line_channels WHERE id=p_channel AND mode='platform_default' AND is_active AND tenant_config_verified_at IS NOT NULL),
  'personas',v_personas,'companies',v_companies,'allThreads',v_threads,
  'orgId',CASE WHEN v_threads IS FALSE THEN v_org END,'threadGlobal',v_global,'threadFlags',v_flags);
END $$;
REVOKE ALL ON FUNCTION app.assistant_one_to_one(uuid,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.assistant_one_to_one(uuid,text) TO service_role;

ALTER TABLE app.helper_ai_calls DROP CONSTRAINT helper_ai_calls_purpose_check,
 ADD CONSTRAINT helper_ai_calls_purpose_check CHECK (purpose IN ('group','check','direct','form'));

CREATE OR REPLACE FUNCTION app.helper_ai_reserve(p_purpose text,p_nano bigint) RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE v_id uuid;
BEGIN
 IF p_purpose IS NULL OR p_purpose NOT IN ('group','check','direct','form') OR p_nano IS NULL OR p_nano<=0 THEN
  RAISE EXCEPTION 'helper_ai_reserve' USING ERRCODE='22023'; END IF;
 IF p_purpose IN ('group','check') AND NOT EXISTS (SELECT 1 FROM app.helper_group_setups s WHERE s.ended_at IS NULL AND s.expires_at>clock_timestamp()
   AND (s.used_at IS NOT NULL OR p_purpose='check') AND app.helper_group_lease_ok(s.org_id,s.lease_id,s.line_channel_id)) THEN RETURN NULL; END IF;
 -- One at a time, so two calls together cannot pass the cap.
 PERFORM pg_advisory_xact_lock(hashtextextended('condola:helper-ai-spend',0));
 IF (SELECT coalesce(sum(coalesce(c.cost_nano,c.reserved_nano)),0) FROM app.helper_ai_calls c)+p_nano>1000000000 THEN RETURN NULL; END IF;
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
COMMIT;
