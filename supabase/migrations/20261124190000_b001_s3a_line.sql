-- B001 S3a-line slice 1. DESIGN-r2 §§4-9; PR-089 AUTH-1..7; integrator S-A resolution.
-- Residual trust: every withClient() code path and the runtime login (local/CI
-- superuser; production unverified) is trusted server code, as for existing DB guards.
-- Plain DML is fenced even for that superuser. Deliberately switching to the writer,
-- changing triggers/DDL, or a compromised trusted verifier is outside this boundary.
-- No bootstrap/login role attributes or membership are changed. All new controls OFF.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';
DO $pre$ BEGIN
  IF (SELECT md5(prosrc) FROM pg_proc WHERE oid='app.b033_selected_channel(uuid)'::regprocedure) IS DISTINCT FROM '9a0b85df0467959815ff16b3a76cd073' THEN RAISE EXCEPTION 'S3ALINE preflight: app.b033_selected_channel(uuid) changed'; END IF;
  IF (SELECT md5(prosrc) FROM pg_proc WHERE oid='app.b033_portal_enabled(uuid,text)'::regprocedure) IS DISTINCT FROM '671d999750c1a3f8270c2b3a8ab5cecf' THEN RAISE EXCEPTION 'S3ALINE preflight: app.b033_portal_enabled(uuid,text) changed'; END IF;
  IF (SELECT md5(prosrc) FROM pg_proc WHERE oid='app.b001s3a_esign_v3_signer()'::regprocedure) IS DISTINCT FROM '42dc3d94a4d65416627156d2bdb9ef7d' THEN RAISE EXCEPTION 'S3ALINE preflight: app.b001s3a_esign_v3_signer() changed'; END IF;
  IF (SELECT md5(prosrc) FROM pg_proc WHERE oid='public.esign_dispose_expired(boolean,integer)'::regprocedure) IS DISTINCT FROM '8d927f8618003ab9fb8dbfe7fc7ccea0' THEN RAISE EXCEPTION 'S3ALINE preflight: public.esign_dispose_expired(boolean,integer) changed'; END IF;
  IF (SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conrelid='app.b033_line_flows'::regclass
      AND conname='b033_line_flows_kind_check') IS DISTINCT FROM
      'CHECK ((kind = ANY (ARRAY[''login''::text, ''bind''::text, ''invite''::text, ''unlink''::text])))' THEN
    RAISE EXCEPTION 'S3ALINE preflight: flow kinds changed';
  END IF;
END $pre$;
DO $role$ BEGIN
 IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='b001s3line_writer') THEN
   CREATE ROLE b001s3line_writer NOLOGIN;
 ELSIF EXISTS(SELECT 1 FROM pg_roles WHERE rolname='b001s3line_writer'
   AND (rolcanlogin OR rolsuper OR rolcreaterole OR rolcreatedb OR rolbypassrls)) THEN
   RAISE EXCEPTION 'S3ALINE writer role has unexpected attributes';
 END IF;
END $role$;
-- PUBLIC cannot hold role membership in PostgreSQL. Refuse any unexpected public
-- pseudo-role membership and revoke every real API role; do not touch the runtime login.
REVOKE b001s3line_writer FROM service_role, authenticated, anon;
GRANT USAGE ON SCHEMA app, public, auth TO b001s3line_writer;
ALTER TABLE app.b033_line_flows OWNER TO b001s3line_writer;
ALTER TABLE app.b033_line_flows DROP CONSTRAINT b033_line_flows_kind_check;
ALTER TABLE app.b033_line_flows ADD CONSTRAINT b033_line_flows_kind_check
 CHECK(kind IN ('login','bind','invite','unlink','esign_identity'));
ALTER TABLE app.b033_line_flows
 ADD COLUMN esign_session_id uuid REFERENCES public.auth_sessions(id),
 ADD COLUMN esign_case_id uuid REFERENCES public.esign_cases(id),
 ADD COLUMN esign_version_id uuid REFERENCES public.esign_versions(id),
 ADD COLUMN esign_signer_id uuid,
 ADD COLUMN esign_identity_id uuid REFERENCES app.b033_line_identities(id),
 ADD COLUMN esign_callback_claimed_at timestamptz,
 ADD COLUMN esign_auth_time timestamptz,
 ADD COLUMN esign_channel_config text,
 ADD COLUMN esign_evidence_used_at timestamptz,
 ADD COLUMN esign_outcome text,
 ADD COLUMN esign_reason_code text,
 ADD CONSTRAINT s3line_signer_fk FOREIGN KEY(esign_version_id,esign_signer_id)
   REFERENCES public.esign_signers(version_id,id),
 ADD CONSTRAINT s3line_shape CHECK (
   CASE WHEN kind='esign_identity' THEN
     esign_session_id IS NOT NULL AND esign_case_id IS NOT NULL AND esign_version_id IS NOT NULL
     AND esign_signer_id IS NOT NULL AND esign_identity_id IS NOT NULL
     AND esign_channel_config IS NOT NULL
     AND user_id IS NOT NULL AND user_id=esign_signer_id AND org_id IS NOT NULL
     AND persona IN ('tenant','owner') AND browser_hash ~ '^[0-9a-f]{64}$'
     AND csrf_hash ~ '^[0-9a-f]{64}$' AND pkce_hash ~ '^[0-9a-f]{64}$'
     AND browser_hash IS NOT NULL AND csrf_hash IS NOT NULL AND pkce_hash IS NOT NULL
     AND oauth_started_at IS NOT NULL AND expires_at>oauth_started_at
     AND expires_at<=oauth_started_at+interval '5 minutes'
     AND invitation_id IS NULL AND invitation_hash IS NULL AND contact_id IS NULL AND attempts=0
     AND return_path IS NOT NULL
     AND (esign_callback_claimed_at IS NULL OR esign_callback_claimed_at>=oauth_started_at)
     AND ((verified_hash IS NULL AND verified_at IS NULL AND esign_auth_time IS NULL)
       OR (verified_hash ~ '^[0-9a-f]{64}$' AND verified_hash IS NOT NULL AND verified_at IS NOT NULL
         AND esign_auth_time IS NOT NULL AND esign_callback_claimed_at IS NOT NULL
         AND verified_at>=esign_callback_claimed_at AND esign_auth_time>=oauth_started_at-interval '30 seconds'))
     AND (esign_outcome IS NULL OR esign_outcome='success')
     AND ((esign_evidence_used_at IS NULL AND esign_outcome IS NULL)
       OR (esign_evidence_used_at IS NOT NULL AND esign_outcome='success' AND esign_outcome IS NOT NULL
         AND verified_at IS NOT NULL AND esign_evidence_used_at>=verified_at
         AND consumed_at=esign_evidence_used_at AND consumed_at IS NOT NULL AND esign_reason_code IS NULL))
     AND (consumed_at IS NULL OR (esign_callback_claimed_at IS NOT NULL AND consumed_at>=esign_callback_claimed_at
       AND (esign_outcome='success' OR esign_reason_code IS NOT NULL)))
     AND (esign_reason_code IS NULL OR esign_reason_code IN ('cancelled','wrong_account','invalid_proof','expired','changed','unavailable','retry'))
   ELSE esign_channel_config IS NULL AND esign_session_id IS NULL AND esign_case_id IS NULL AND esign_version_id IS NULL
     AND esign_signer_id IS NULL AND esign_identity_id IS NULL AND esign_callback_claimed_at IS NULL
     AND esign_auth_time IS NULL AND esign_evidence_used_at IS NULL AND esign_outcome IS NULL AND esign_reason_code IS NULL
   END IS TRUE);
CREATE INDEX s3line_evidence ON app.b033_line_flows(esign_version_id,esign_signer_id) WHERE kind='esign_identity';
REVOKE INSERT,UPDATE,TRUNCATE ON app.b033_line_flows FROM PUBLIC,anon,authenticated,service_role;
GRANT INSERT(id,flow_hash,kind,line_channel_id,persona,state_hash,nonce_hash,expires_at,consumed_at,
 org_id,contact_id,invitation_id,invitation_hash,user_id,browser_hash,csrf_hash,pkce_hash,oauth_started_at,
 verified_hash,verified_at,attempts,return_path),
 UPDATE(id,flow_hash,kind,line_channel_id,persona,state_hash,nonce_hash,expires_at,consumed_at,
 org_id,contact_id,invitation_id,invitation_hash,user_id,browser_hash,csrf_hash,pkce_hash,oauth_started_at,
 verified_hash,verified_at,attempts,return_path) ON app.b033_line_flows TO service_role;

CREATE FUNCTION app.b001s3line_fence() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 IF TG_OP='TRUNCATE' THEN RAISE EXCEPTION 'S3ALINE evidence cannot be truncated' USING ERRCODE='42501'; END IF;
 IF (TG_OP<>'INSERT' AND OLD.kind='esign_identity') OR (TG_OP<>'DELETE' AND NEW.kind='esign_identity') THEN
   IF current_user<>'b001s3line_writer' THEN RAISE EXCEPTION 'S3ALINE protected evidence' USING ERRCODE='42501'; END IF;
   IF TG_OP='UPDATE' AND (to_jsonb(NEW)-ARRAY['esign_callback_claimed_at','verified_hash','verified_at','esign_auth_time',
      'esign_evidence_used_at','esign_outcome','esign_reason_code','consumed_at']) IS DISTINCT FROM
     (to_jsonb(OLD)-ARRAY['esign_callback_claimed_at','verified_hash','verified_at','esign_auth_time',
      'esign_evidence_used_at','esign_outcome','esign_reason_code','consumed_at']) THEN
     RAISE EXCEPTION 'S3ALINE immutable bindings' USING ERRCODE='42501';
   END IF;
 END IF;
 RETURN coalesce(NEW,OLD);
END $$;
CREATE TRIGGER s3line_fence BEFORE INSERT OR UPDATE OR DELETE ON app.b033_line_flows
 FOR EACH ROW EXECUTE FUNCTION app.b001s3line_fence();
CREATE TRIGGER s3line_no_truncate BEFORE TRUNCATE ON app.b033_line_flows
 FOR EACH STATEMENT EXECUTE FUNCTION app.b001s3line_fence();

INSERT INTO public.platform_settings(key,value) VALUES
 ('esign_line_identity','{"enabled":false,"allowed_org_ids":[]}') ON CONFLICT(key) DO NOTHING;
-- Platform table lock also prevents insertion/deletion of a missing gate during a write.
CREATE FUNCTION app.b001s3line_gate(p_org uuid,p_persona text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 LOCK TABLE public.platform_settings IN SHARE MODE NOWAIT;
 PERFORM 1 FROM public.platform_settings ORDER BY key FOR SHARE NOWAIT;
 PERFORM 1 FROM public.organizations WHERE id=p_org FOR SHARE NOWAIT;
 RETURN coalesce(p_persona IN ('tenant','owner') AND app.org_brand_v3_effective(p_org)
   AND app.b033_portal_enabled(p_org,p_persona)
   AND EXISTS (SELECT 1 FROM public.line_channels ch WHERE ch.id=app.b033_selected_channel(p_org)
     AND ch.tenant_config_verified_at IS NOT NULL AND nullif(ch.login_channel_id,'') IS NOT NULL
     AND nullif(ch.login_channel_secret_ref,'') IS NOT NULL AND nullif(ch.line_provider_id,'') IS NOT NULL)
   AND EXISTS (
     SELECT 1 FROM public.organizations o JOIN public.platform_settings p ON p.key='esign_line_identity'
     WHERE o.id=p_org AND o.feature_flags->'esign'='true'::jsonb
       AND o.feature_flags->'esign_line_identity'='true'::jsonb
       AND p.value->'enabled'='true'::jsonb AND jsonb_typeof(p.value->'allowed_org_ids')='array'
       AND p.value->'allowed_org_ids' @> jsonb_build_array(p_org::text)),false);
END $$;
-- Called after signing locks by start/record/consume. All new cross-subsystem locks are NOWAIT.
-- This owner-only validator reads current authorization, never a caller-supplied persona mapping.
CREATE FUNCTION app.b001s3line_context(p_org uuid,p_user uuid,p_session uuid,p_case uuid,p_version uuid,p_persona text)
 RETURNS TABLE(identity_id uuid,channel_id uuid,subject_hash text,deadline timestamptz,return_path text,channel_config text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE v public.esign_versions; s public.esign_signers; ec public.esign_cases; ch public.line_channels; i app.b033_line_identities;
BEGIN
 IF NOT app.b001s3line_gate(p_org,p_persona) THEN RAISE EXCEPTION 'S3ALINE off' USING ERRCODE='42501'; END IF;
 SELECT * INTO STRICT ec FROM public.esign_cases WHERE id=p_case AND org_id=p_org FOR UPDATE NOWAIT;
 SELECT * INTO STRICT v FROM public.esign_versions WHERE id=p_version AND case_id=p_case FOR UPDATE NOWAIT;
 SELECT * INTO STRICT s FROM public.esign_signers WHERE version_id=p_version AND id=p_user FOR UPDATE NOWAIT;
 PERFORM 1 FROM public.auth_sessions WHERE id=p_session AND user_id=p_user AND revoked_at IS NULL
   AND expires_at>clock_timestamp() FOR SHARE NOWAIT;
 IF NOT FOUND OR auth.uid() IS DISTINCT FROM p_user OR s.party_role IS DISTINCT FROM p_persona
   OR p_persona NOT IN ('tenant','owner') OR v.state->>'v3' IS DISTINCT FROM 'true'
   OR v.status NOT IN ('sent','partially_signed') OR v.sign_by<=clock_timestamp()
   OR v.sign_by IS NULL OR coalesce(v.state->'halted','null'::jsonb)<>'null'::jsonb
   OR s.state->>'status' IS DISTINCT FROM 'pending_identity' OR s.signed_at IS NOT NULL
   OR NOT coalesce(s.state->'identityMethods' ? 'line',false)
   OR s.state->'consent' IS NULL OR app.b001s3a_staff_member(p_org,p_user)
   OR NOT EXISTS (
     SELECT 1 FROM app.b001s3a_current_tenants(ec.lease_id) t WHERE p_persona='tenant' AND t.user_id=p_user AND t.contact_id::text=s.state->>'contactId'
     UNION ALL SELECT 1 FROM app.b001s3a_current_owners(ec.lease_id) o WHERE p_persona='owner' AND o.user_id=p_user AND o.contact_id::text=s.state->>'contactId') THEN
   RAISE EXCEPTION 'S3ALINE changed' USING ERRCODE='42501';
 END IF;
 -- Freeze selection including platform-default insert/switch paths, without waiting on channel -> org writers.
 LOCK TABLE public.line_channels IN SHARE MODE NOWAIT;
 SELECT * INTO STRICT ch FROM public.line_channels WHERE id=app.b033_selected_channel(p_org) FOR SHARE NOWAIT;
 IF ch.tenant_config_verified_at IS NULL OR ch.login_channel_id IS NULL OR ch.login_channel_secret_ref IS NULL
   OR ch.line_provider_id IS NULL THEN RAISE EXCEPTION 'S3ALINE unavailable' USING ERRCODE='42501'; END IF;
 BEGIN
   SELECT * INTO STRICT i FROM app.b033_line_identities WHERE line_channel_id=ch.id AND user_id=p_user
     AND status='linked' AND unlinked_at IS NULL FOR SHARE NOWAIT;
 EXCEPTION
   WHEN no_data_found THEN RAISE EXCEPTION 'S3ALINE not linked' USING ERRCODE='42501';
   WHEN too_many_rows THEN RAISE EXCEPTION 'S3ALINE ambiguous identity' USING ERRCODE='42501';
 END;
 -- FK target auth.users must not wait behind account/revoke work.
 PERFORM 1 FROM auth.users WHERE id=p_user FOR KEY SHARE NOWAIT;
 RETURN QUERY SELECT i.id,ch.id,i.provider_user_hash,v.sign_by,
   CASE WHEN p_persona='tenant' THEN '/t/lease' ELSE '/o/leases/'||ec.lease_id::text||'/esign' END,
   md5(jsonb_build_array(ch.line_provider_id,ch.login_channel_id,ch.login_channel_secret_ref,ch.tenant_config_verified_at)::text);
END $$;

CREATE FUNCTION app.b001s3line_start(p_org uuid,p_user uuid,p_session uuid,p_case uuid,p_version uuid,p_persona text,
 p_handle text,p_browser text,p_csrf text,p_state text,p_nonce text,p_pkce text) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE x record; f uuid; t timestamptz;
BEGIN
 SELECT * INTO STRICT x FROM app.b001s3line_context(p_org,p_user,p_session,p_case,p_version,p_persona);
 t:=clock_timestamp();
 INSERT INTO app.b033_line_flows(kind,org_id,user_id,persona,line_channel_id,flow_hash,browser_hash,csrf_hash,state_hash,nonce_hash,pkce_hash,
 oauth_started_at,expires_at,return_path,esign_session_id,esign_case_id,esign_version_id,esign_signer_id,esign_identity_id,esign_channel_config)
 VALUES('esign_identity',p_org,p_user,p_persona,x.channel_id,p_handle,p_browser,p_csrf,p_state,p_nonce,p_pkce,t,
 least(t+interval '5 minutes',x.deadline),x.return_path,p_session,p_case,p_version,p_user,x.identity_id,x.channel_config) RETURNING id INTO f;
 RETURN f;
END $$;
CREATE FUNCTION app.b001s3line_claim(p_org uuid,p_user uuid,p_session uuid,p_persona text,p_handle text,p_browser text,p_csrf text,p_state text,p_pkce text)
 RETURNS app.b033_line_flows
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE f app.b033_line_flows;
BEGIN
 IF NOT app.b001s3line_gate(p_org,p_persona) THEN RAISE EXCEPTION 'S3ALINE off' USING ERRCODE='42501'; END IF;
 PERFORM app.b001s3line_session(p_user,p_session);
 SELECT * INTO STRICT f FROM app.b033_line_flows WHERE flow_hash=p_handle FOR UPDATE NOWAIT;
 IF f.expires_at<=clock_timestamp() THEN RAISE EXCEPTION 'S3ALINE expired' USING ERRCODE='42501'; END IF;
 IF f.kind<>'esign_identity' OR f.org_id IS DISTINCT FROM p_org OR f.user_id IS DISTINCT FROM p_user
   OR f.esign_session_id IS DISTINCT FROM p_session OR f.persona IS DISTINCT FROM p_persona
   OR f.browser_hash IS DISTINCT FROM p_browser OR f.csrf_hash IS DISTINCT FROM p_csrf
   OR f.state_hash IS DISTINCT FROM p_state OR f.pkce_hash IS DISTINCT FROM p_pkce
   OR f.consumed_at IS NOT NULL OR f.esign_callback_claimed_at IS NOT NULL OR f.expires_at<=clock_timestamp() THEN
   RAISE EXCEPTION 'S3ALINE invalid proof' USING ERRCODE='42501'; END IF;
 UPDATE app.b033_line_flows SET esign_callback_claimed_at=clock_timestamp() WHERE id=f.id RETURNING * INTO f;
 RETURN f;
END $$;
CREATE FUNCTION app.b001s3line_session(p_user uuid,p_session uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 PERFORM 1 FROM public.auth_sessions WHERE id=p_session AND user_id=p_user AND revoked_at IS NULL AND expires_at>clock_timestamp() FOR SHARE NOWAIT;
 IF NOT FOUND OR auth.uid() IS DISTINCT FROM p_user THEN RAISE EXCEPTION 'S3ALINE session' USING ERRCODE='42501'; END IF;
END $$;
CREATE FUNCTION app.b001s3line_record(p_flow uuid,p_org uuid,p_user uuid,p_session uuid,p_hash text,p_auth timestamptz,p_iat timestamptz)
 RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE f app.b033_line_flows; x record; t timestamptz;
BEGIN
 SELECT * INTO STRICT f FROM app.b033_line_flows WHERE id=p_flow;
 SELECT * INTO STRICT x FROM app.b001s3line_context(p_org,p_user,p_session,f.esign_case_id,f.esign_version_id,f.persona);
 SELECT * INTO STRICT f FROM app.b033_line_flows WHERE id=p_flow FOR UPDATE NOWAIT;
 t:=clock_timestamp();
 IF f.kind<>'esign_identity' OR f.org_id IS DISTINCT FROM p_org OR f.user_id IS DISTINCT FROM p_user
   OR f.esign_session_id IS DISTINCT FROM p_session OR f.esign_identity_id IS DISTINCT FROM x.identity_id
   OR f.esign_channel_config IS DISTINCT FROM x.channel_config
   OR f.line_channel_id IS DISTINCT FROM x.channel_id OR f.esign_callback_claimed_at IS NULL
   OR f.verified_at IS NOT NULL OR f.consumed_at IS NOT NULL OR f.expires_at<=t
   OR p_hash IS DISTINCT FROM x.subject_hash OR p_auth IS NULL OR p_iat IS NULL
   OR NOT isfinite(p_auth) OR NOT isfinite(p_iat) OR date_trunc('second',p_auth)<>p_auth
   OR p_auth<f.oauth_started_at-interval '30 seconds' OR p_auth>t+interval '30 seconds'
   OR p_auth<t-interval '300 seconds' OR p_auth>p_iat+interval '30 seconds' THEN
   RAISE EXCEPTION 'S3ALINE evidence refused' USING ERRCODE='42501'; END IF;
 UPDATE app.b033_line_flows SET verified_hash=p_hash,verified_at=t,esign_auth_time=p_auth WHERE id=p_flow;
END $$;
CREATE FUNCTION app.b001s3line_outcome(p_flow uuid,p_org uuid,p_user uuid,p_session uuid,p_reason text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE f app.b033_line_flows;
BEGIN
 SELECT * INTO STRICT f FROM app.b033_line_flows WHERE id=p_flow;
 IF NOT app.b001s3line_gate(p_org,f.persona) THEN RETURN; END IF;
 SELECT * INTO STRICT f FROM app.b033_line_flows WHERE id=p_flow FOR UPDATE NOWAIT;
 IF f.kind<>'esign_identity' OR f.org_id IS DISTINCT FROM p_org OR f.user_id IS DISTINCT FROM p_user
   OR auth.uid() IS DISTINCT FROM p_user OR f.esign_session_id IS DISTINCT FROM p_session
   OR f.esign_callback_claimed_at IS NULL OR f.consumed_at IS NOT NULL OR f.verified_at IS NOT NULL
   OR p_reason IS NULL OR p_reason NOT IN ('cancelled','wrong_account','invalid_proof','expired','changed','unavailable','retry') THEN
   RAISE EXCEPTION 'S3ALINE outcome refused' USING ERRCODE='42501'; END IF;
 UPDATE app.b033_line_flows SET consumed_at=clock_timestamp(),esign_reason_code=p_reason WHERE id=p_flow;
END $$;
CREATE FUNCTION app.b001s3line_consume(p_version uuid,p_user uuid) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE f app.b033_line_flows; x record; t timestamptz;
BEGIN
 SELECT * INTO STRICT f FROM app.b033_line_flows WHERE esign_version_id=p_version AND esign_signer_id=p_user
   AND kind='esign_identity' AND verified_at IS NOT NULL AND consumed_at IS NULL AND esign_evidence_used_at IS NULL;
 SELECT * INTO STRICT x FROM app.b001s3line_context(f.org_id,p_user,f.esign_session_id,f.esign_case_id,p_version,f.persona);
 SELECT * INTO STRICT f FROM app.b033_line_flows WHERE id=f.id FOR UPDATE NOWAIT;
 t:=clock_timestamp();
 IF f.expires_at<=t OR f.esign_auth_time<t-interval '300 seconds' OR f.consumed_at IS NOT NULL
   OR f.verified_hash IS DISTINCT FROM x.subject_hash OR f.esign_identity_id IS DISTINCT FROM x.identity_id
   OR f.esign_channel_config IS DISTINCT FROM x.channel_config
   OR f.line_channel_id IS DISTINCT FROM x.channel_id OR f.esign_callback_claimed_at IS NULL THEN
   RAISE EXCEPTION 'S3ALINE missing evidence' USING ERRCODE='42501'; END IF;
 UPDATE app.b033_line_flows SET consumed_at=t,esign_evidence_used_at=t,esign_outcome='success' WHERE id=f.id;
 RETURN f.id;
END $$;
-- Runs independently of existing SECURITY DEFINER child guards. No caller-controlled GUC provenance.
CREATE FUNCTION app.b001s3line_signer_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE v public.esign_versions; proof uuid;
BEGIN
 SELECT * INTO STRICT v FROM public.esign_versions WHERE id=NEW.version_id;
 IF v.state->>'v3' IS DISTINCT FROM 'true' THEN RETURN NEW; END IF;
 IF ((NEW.state->'identity' IS DISTINCT FROM OLD.state->'identity'
       OR NEW.identity_method IS DISTINCT FROM OLD.identity_method
       OR NEW.email_step_state IS DISTINCT FROM OLD.email_step_state OR NEW.email_step_at IS DISTINCT FROM OLD.email_step_at)
     AND (NEW.state->'identity'->>'method'='line' OR NEW.identity_method='line'))
   OR (NEW.email_step_state IS DISTINCT FROM OLD.email_step_state
       AND NEW.email_step_state IN ('completed','failed') AND NEW.state->'identity'->>'method' IS DISTINCT FROM 'email')
   OR (OLD.state->>'status'='pending_identity' AND NEW.state->>'status'='pending_review'
       AND NEW.state->'identity'->>'method' IS DISTINCT FROM 'email') THEN
   IF NEW.party_role NOT IN ('tenant','owner') OR OLD.state->>'status' IS DISTINCT FROM 'pending_identity'
     OR NEW.state->>'status' IS DISTINCT FROM 'pending_review'
     OR NEW.state->'identity'->>'result' IS DISTINCT FROM 'completed' OR NEW.email_step_state IS DISTINCT FROM 'completed'
     OR NEW.identity_method IS DISTINCT FROM 'line' OR NEW.email_step_at IS NULL
     OR (NEW.state->'identity'->>'at')::timestamptz IS DISTINCT FROM NEW.email_step_at THEN
     RAISE EXCEPTION 'S3ALINE success evidence required; failure evidence is not issued' USING ERRCODE='42501'; END IF;
   proof:=app.b001s3line_consume(NEW.version_id,NEW.id);
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER esign_signer_s3line_guard BEFORE UPDATE ON public.esign_signers
 FOR EACH ROW EXECUTE FUNCTION app.b001s3line_signer_guard();
CREATE FUNCTION app.b001s3line_version_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE e jsonb; prior jsonb; s public.esign_signers;
BEGIN
 IF NEW.state->>'v3' IS DISTINCT FROM 'true' THEN RETURN NEW; END IF;
 FOR e IN SELECT value FROM jsonb_array_elements(NEW.state->'signers') LOOP
   SELECT value INTO prior FROM jsonb_array_elements(OLD.state->'signers') WHERE value->>'id'=e->>'id';
   IF ((e->'identity' IS DISTINCT FROM prior->'identity') AND
      (e->'identity'->>'method'='line' OR prior->'identity'->>'method'='line'))
      OR (prior->>'status'='pending_identity' AND e->>'status'='pending_review'
          AND e->'identity'->>'method' IS DISTINCT FROM 'email') THEN
     SELECT * INTO STRICT s FROM public.esign_signers WHERE version_id=NEW.id AND id=(e->>'id')::uuid;
     IF e->'identity' IS DISTINCT FROM s.state->'identity' OR e->>'status' IS DISTINCT FROM s.state->>'status'
       OR s.identity_method IS DISTINCT FROM 'line' OR s.email_step_state IS DISTINCT FROM 'completed' THEN
       RAISE EXCEPTION 'S3ALINE version evidence required' USING ERRCODE='42501'; END IF;
   END IF;
 END LOOP;
 IF NEW.state->>'halted'='identity_failed' AND OLD.state->>'halted' IS DISTINCT FROM 'identity_failed'
   AND NOT EXISTS (SELECT 1 FROM public.esign_signers WHERE version_id=NEW.id
     AND state->'identity'->>'method'='email' AND state->'identity'->>'result'='failed'
     AND (state->'identity'->>'attempts')::int>=5) THEN
   RAISE EXCEPTION 'S3ALINE failure evidence required' USING ERRCODE='42501'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER esign_version_s3line_guard BEFORE UPDATE ON public.esign_versions
 FOR EACH ROW EXECUTE FUNCTION app.b001s3line_version_guard();

-- S-B: keep only existing disposal tombstone plus count; no hash, provider, session or token retention.
ALTER TABLE public.esign_disposals ADD COLUMN line_evidence_count integer NOT NULL DEFAULT 0;
CREATE FUNCTION app.b001s3line_purge(p_case uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 IF NOT app.b001s3line_disposal_allowed(p_case) THEN RAISE EXCEPTION 'S3ALINE disposal refused' USING ERRCODE='42501'; END IF;
 DELETE FROM app.b033_line_flows WHERE kind='esign_identity' AND esign_case_id=p_case;
END $$;
CREATE FUNCTION app.b001s3line_disposal_allowed(p_case uuid) RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT current_setting('esign.disposal',true)='on' AND EXISTS (
   SELECT 1 FROM public.esign_disposals WHERE case_id=p_case AND effective_retention<clock_timestamp())
$$;
DO $patch$ DECLARE d text; BEGIN
 d:=pg_get_functiondef('public.esign_dispose_expired(boolean,integer)'::regprocedure);
 IF position('    DELETE FROM public.esign_signers s' IN d)=0 THEN RAISE EXCEPTION 'S3ALINE disposal seam missing'; END IF;
 d:=replace(d,'case_id, org_id, lease_id, effective_retention, final_digests','case_id, org_id, lease_id, effective_retention, final_digests, line_evidence_count');
 d:=replace(d,'candidate.id, candidate.org_id, candidate.lease_id, horizon, final_hashes',
   'candidate.id, candidate.org_id, candidate.lease_id, horizon, final_hashes, (SELECT count(*) FROM app.b033_line_flows WHERE esign_case_id=candidate.id)');
 EXECUTE replace(d,'    DELETE FROM public.esign_signers s',
   '    PERFORM app.b001s3line_purge(candidate.id); -- S3ALINE AUTH-7, before signer FK deletion
    DELETE FROM public.esign_signers s');
END $patch$;

-- Pin all helper ACLs, including trigger functions. PUBLIC receives no EXECUTE or membership.
DO $acl$ DECLARE p record; BEGIN
 FOR p IN SELECT oid::regprocedure AS sig,proname FROM pg_proc WHERE pronamespace='app'::regnamespace
   AND proname LIKE 'b001s3line_%' LOOP
   EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC,anon,authenticated,service_role',p.sig);
   IF p.proname IN ('b001s3line_start','b001s3line_claim','b001s3line_record','b001s3line_outcome','b001s3line_consume','b001s3line_purge') THEN
     EXECUTE format('ALTER FUNCTION %s OWNER TO b001s3line_writer',p.sig);
     -- Trigger/disposal owner may invoke internal helpers, never service_role.
     EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO %I',p.sig,current_user);
   END IF;
   IF p.proname IN ('b001s3line_context','b001s3line_gate','b001s3line_session','b001s3line_disposal_allowed') THEN
     EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO b001s3line_writer',p.sig);
   END IF;
   IF p.proname IN ('b001s3line_gate','b001s3line_start','b001s3line_claim','b001s3line_record','b001s3line_outcome') THEN
     EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role',p.sig);
   END IF;
 END LOOP;
END $acl$;
COMMIT;
