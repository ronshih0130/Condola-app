-- Round 24 TEN-60-AC8/AC11, OWN-37-AC4. Unmerged migration; no flags are enabled.
-- Fail closed if the shared claim body has drifted from its last migration.
DO $preflight$
BEGIN
  IF (SELECT md5(prosrc) FROM pg_proc WHERE oid='app.b028_delivery_claim(uuid,text,integer,integer)'::regprocedure)
      IS DISTINCT FROM '1ad4526c3f7a09c5e68df6a52dd957ba' THEN
    RAISE EXCEPTION 'B001-S3a-mail preflight: b028_delivery_claim changed';
  END IF;
END $preflight$;

-- sign_by is already the exclusive midnight after the org-local signing date (S3a-30day).
ALTER TABLE public.invitations ADD COLUMN signing_version_id uuid REFERENCES public.esign_versions(id);
CREATE INDEX invitations_signing_version_idx ON public.invitations(signing_version_id)
  WHERE signing_version_id IS NOT NULL;

-- A durable reference survives pendingSigners removal. Existing invitation RLS still applies.
CREATE FUNCTION app.b001s3a_signing_invite_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='2s' AS $$
DECLARE v record;
BEGIN
  IF TG_OP='UPDATE' AND OLD.signing_version_id IS NOT NULL
     AND NEW.signing_version_id IS DISTINCT FROM OLD.signing_version_id THEN
    RAISE EXCEPTION 'Signing invitation binding is immutable' USING ERRCODE='23514';
  END IF;
  -- issuePortalInvite rotates (also on a missing token) by revoking first. Refuse that
  -- transaction while any open version references this invitation; later steps stay usable.
  IF TG_OP='UPDATE' AND OLD.status='pending' AND NEW.status='revoked' THEN
    PERFORM 1 FROM public.esign_versions ev JOIN public.esign_cases ec ON ec.id=ev.case_id
      WHERE ec.org_id=OLD.org_id AND ev.state->>'v3'='true'
        AND ev.status IN ('sent','partially_signed') AND coalesce(ev.state->>'halted','')=''
        AND ev.sign_by>clock_timestamp()
        AND EXISTS (SELECT 1 FROM jsonb_array_elements(coalesce(ev.state->'pendingSigners','[]'::jsonb)) p
          WHERE p->>'invitationId'=OLD.id::text AND p->>'contactId'=OLD.contact_id::text
            AND p->>'role'=OLD.kind::text)
      FOR SHARE OF ev;
    IF FOUND THEN
      RAISE EXCEPTION 'Signing invitation cannot rotate while signing is open' USING ERRCODE='23514';
    END IF;
  END IF;
  IF NEW.signing_version_id IS NULL THEN RETURN NEW; END IF;
  -- Bound lock wait; a concurrent signing transition may finish before this guard reads it.
  SELECT ev.*, ec.org_id, ec.lease_id INTO v FROM public.esign_versions ev
    JOIN public.esign_cases ec ON ec.id=ev.case_id
    WHERE ev.id=NEW.signing_version_id AND ec.org_id=NEW.org_id FOR SHARE OF ev;
  IF NOT FOUND OR v.state->>'v3' IS DISTINCT FROM 'true' OR v.sign_by IS NULL
     OR NEW.kind NOT IN ('tenant','owner') OR (NEW.kind='tenant' AND NEW.lease_id IS DISTINCT FROM v.lease_id) THEN
    RAISE EXCEPTION 'Invalid signing invitation' USING ERRCODE='23514';
  END IF;
  IF TG_OP='INSERT' OR OLD.signing_version_id IS NULL THEN
    IF NOT EXISTS (SELECT 1 FROM jsonb_array_elements(v.state->'pendingSigners') p
        WHERE p->>'invitationId'=NEW.id::text AND p->>'contactId'=NEW.contact_id::text AND p->>'role'=NEW.kind::text)
       OR v.status NOT IN ('sent','partially_signed') OR coalesce(v.state->>'halted','')<>''
       OR v.sign_by<=clock_timestamp() THEN
      RAISE EXCEPTION 'Invalid signing invitation' USING ERRCODE='23514';
    END IF;
  ELSIF (NEW.org_id,NEW.contact_id,NEW.kind,NEW.lease_id,NEW.code_hash) IS DISTINCT FROM
        (OLD.org_id,OLD.contact_id,OLD.kind,OLD.lease_id,OLD.code_hash) THEN
    RAISE EXCEPTION 'Signing invitation identity is immutable' USING ERRCODE='23514';
  END IF;
  NEW.expires_at := v.sign_by;
  IF NEW.status='accepted' AND (v.status NOT IN ('sent','partially_signed')
      OR coalesce(v.state->>'halted','')<>'' OR v.sign_by<=clock_timestamp()) THEN
    RAISE EXCEPTION 'Signing invitation expired' USING ERRCODE='23514';
  END IF;
  IF NEW.status='pending' AND (v.status NOT IN ('sent','partially_signed')
      OR coalesce(v.state->>'halted','')<>'' OR v.sign_by<=clock_timestamp()) THEN
    NEW.status := 'revoked';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION app.b001s3a_signing_invite_guard() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER b001s3a_signing_invite_guard BEFORE INSERT OR UPDATE ON public.invitations
  FOR EACH ROW EXECUTE FUNCTION app.b001s3a_signing_invite_guard();

CREATE FUNCTION app.b001s3a_sync_signing_invites() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE p jsonb; v_org uuid; v_lease uuid; v_count integer;
BEGIN
  IF NEW.state->>'v3' IS DISTINCT FROM 'true' THEN RETURN NEW; END IF;
  SELECT ec.org_id,ec.lease_id INTO STRICT v_org,v_lease FROM public.esign_cases ec WHERE ec.id=NEW.case_id;
  IF NEW.status IN ('sent','partially_signed') AND coalesce(NEW.state->>'halted','')=''
      AND NEW.sign_by>clock_timestamp() THEN
    FOR p IN SELECT value FROM jsonb_array_elements(NEW.state->'pendingSigners') LOOP
      UPDATE public.invitations i SET signing_version_id=NEW.id,expires_at=NEW.sign_by
        WHERE i.id::text=p->>'invitationId' AND i.org_id=v_org AND i.contact_id::text=p->>'contactId'
          AND i.kind::text=p->>'role' AND (i.kind='owner' OR i.lease_id=v_lease)
          AND i.status='pending' AND (i.signing_version_id IS NULL OR i.signing_version_id=NEW.id);
      GET DIAGNOSTICS v_count = ROW_COUNT;
      -- Accepted invitees stay in pendingSigners until their first consent/object action.
      IF v_count=0 AND NOT EXISTS(SELECT 1 FROM public.invitations i WHERE i.id::text=p->>'invitationId'
          AND i.org_id=v_org AND i.contact_id::text=p->>'contactId' AND i.kind::text=p->>'role'
          AND i.signing_version_id=NEW.id AND i.status='accepted') THEN
        RAISE EXCEPTION 'Signing invitation unavailable' USING ERRCODE='23514';
      END IF;
    END LOOP;
  ELSE
    UPDATE public.invitations SET status='revoked' WHERE org_id=v_org AND signing_version_id=NEW.id AND status='pending';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION app.b001s3a_sync_signing_invites() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER b001s3a_sync_signing_invites AFTER INSERT OR UPDATE ON public.esign_versions
  FOR EACH ROW EXECUTE FUNCTION app.b001s3a_sync_signing_invites();

-- Existing open 3.0 signings also get the exact expiry; an already expired generic link is revived
-- only if its token still exists. Missing tokens require a fresh signing, never a guessed credential.
UPDATE public.invitations i SET signing_version_id=v.id,expires_at=v.sign_by
  FROM public.esign_versions v JOIN public.esign_cases ec ON ec.id=v.case_id,
       LATERAL jsonb_array_elements(coalesce(v.state->'pendingSigners','[]'::jsonb)) p
  WHERE ec.org_id=i.org_id AND v.state->>'v3'='true' AND v.status IN ('sent','partially_signed')
    AND coalesce(v.state->>'halted','')='' AND v.sign_by>clock_timestamp()
    AND p->>'invitationId'=i.id::text AND p->>'contactId'=i.contact_id::text AND p->>'role'=i.kind::text
    AND (i.kind='owner' OR i.lease_id=ec.lease_id) AND i.status='pending'
    AND EXISTS(SELECT 1 FROM public.portal_invite_secrets s WHERE s.invitation_id=i.id);

-- Previously terminal signings cannot leave a still-live generic seven-day invitation behind.
UPDATE public.invitations i SET status='revoked'
  WHERE i.status='pending' AND EXISTS (
    SELECT 1 FROM public.esign_versions v JOIN public.esign_cases ec ON ec.id=v.case_id,
      LATERAL jsonb_array_elements(coalesce(v.state->'pendingSigners','[]'::jsonb)) p
    WHERE ec.org_id=i.org_id AND v.state->>'v3'='true' AND p->>'invitationId'=i.id::text
      AND p->>'contactId'=i.contact_id::text AND p->>'role'=i.kind::text
      AND (v.status NOT IN ('sent','partially_signed','draft') OR coalesce(v.state->>'halted','')<>''
        OR v.sign_by<=clock_timestamp()))
    AND NOT EXISTS (
      SELECT 1 FROM public.esign_versions open_v JOIN public.esign_cases open_c ON open_c.id=open_v.case_id,
        LATERAL jsonb_array_elements(coalesce(open_v.state->'pendingSigners','[]'::jsonb)) p
      WHERE open_c.org_id=i.org_id AND open_v.state->>'v3'='true'
        AND open_v.status IN ('sent','partially_signed') AND coalesce(open_v.state->>'halted','')=''
        AND open_v.sign_by>clock_timestamp() AND p->>'invitationId'=i.id::text
        AND p->>'contactId'=i.contact_id::text AND p->>'role'=i.kind::text);

-- Suppress already queued generic invite events too. All inputs are scoped to the service's org.
-- Bound terminal invites remain suppressed: never send a generic invitation for a dead signing link.
CREATE FUNCTION app.b001s3a_generic_invite_suppressed(p_org uuid,p_source_kind text,p_source_id uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.invitations i WHERE i.org_id=p_org AND (
      (p_source_kind='invitation' AND i.id=p_source_id) OR
      (p_source_kind='b028_event' AND EXISTS(SELECT 1 FROM app.b028_notification_events e
        WHERE e.id=p_source_id AND e.org_id=p_org AND e.kind='invite_issued'
          AND e.source_table='invitations' AND e.source_id=i.id)))
      AND (i.signing_version_id IS NOT NULL OR EXISTS (
        SELECT 1 FROM public.esign_versions v JOIN public.esign_cases ec ON ec.id=v.case_id
        WHERE ec.org_id=i.org_id AND v.state->>'v3'='true' AND v.status IN ('sent','partially_signed')
          AND coalesce(v.state->>'halted','')='' AND v.sign_by>clock_timestamp()
          AND EXISTS(SELECT 1 FROM jsonb_array_elements(coalesce(v.state->'pendingSigners','[]'::jsonb)) p
            WHERE p->>'invitationId'=i.id::text AND p->>'contactId'=i.contact_id::text)))
  )
$$;
REVOKE ALL ON FUNCTION app.b001s3a_generic_invite_suppressed(uuid,text,uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION app.b001s3a_generic_invite_suppressed(uuid,text,uuid) TO service_role;

-- Preserve the existing claim lease/retry/stale-admission rules; add email-only signing suppression.
CREATE OR REPLACE FUNCTION app.b028_delivery_claim(p_org uuid,p_channel text,p_limit integer,p_ttl_seconds integer)
RETURNS TABLE(attempt_id uuid,token text,source_kind text,source_id uuid,recipient_key text,attempt integer)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app SET lock_timeout='2s' AS $$
DECLARE v_row app.b028_delivery_attempts%ROWTYPE; v_token text; v_on timestamptz;
BEGIN
  IF app.b028_delivery_enabled(p_org) IS NOT TRUE THEN RETURN; END IF;
  IF p_channel IS NULL OR p_channel NOT IN ('email','line') OR p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100
    OR p_ttl_seconds IS NULL OR p_ttl_seconds NOT BETWEEN 1 AND 3600 THEN
    RAISE EXCEPTION 'Invalid delivery claim' USING ERRCODE='22023';
  END IF;
  SELECT max(t.became_on_at) INTO v_on FROM app.b028_delivery_on_transitions t WHERE t.org_id=p_org;
  IF v_on IS NOT NULL THEN
    UPDATE app.b028_delivery_attempts SET status='failed',claim_token_hash=NULL,claim_expires_at=NULL,
      failure_code='stale_admission',updated_at=clock_timestamp()
      WHERE id IN (SELECT a.id FROM app.b028_delivery_attempts a
        LEFT JOIN app.b028_notification_events e ON e.org_id=a.org_id AND e.id=a.source_id
        WHERE a.org_id=p_org AND a.channel=p_channel AND a.source_kind='b028_event'
          AND coalesce(e.admitted_at,a.created_at)<v_on
          AND (a.status='queued' OR (a.status='claimed' AND a.claim_expires_at<=clock_timestamp()))
        FOR UPDATE OF a SKIP LOCKED);
  END IF;
  -- B-120: expired started Email is unknown, never another provider call.
  UPDATE app.b028_delivery_attempts x SET status='unknown',failure_code='b120_started_expired',
   claim_token_hash=NULL,claim_expires_at=NULL,updated_at=clock_timestamp()
   WHERE x.org_id=p_org AND x.source_kind='b120_handoff' AND x.status='claimed'
   AND x.claim_expires_at<=clock_timestamp() AND x.b120_provider_started_at IS NOT NULL;
  FOR v_row IN SELECT a.* FROM app.b028_delivery_attempts a
    WHERE a.org_id=p_org AND a.channel=p_channel
      AND NOT (p_channel='email' AND app.b001s3a_generic_invite_suppressed(p_org,a.source_kind,a.source_id))
      AND (a.source_kind<>'b120_handoff' OR (a.b120_provider_started_at IS NULL
       AND app.b120_authorized(p_org,a.source_id,current_setting('app.b120_env_v2',true)='true')))
      AND NOT (a.source_kind='line_notification' AND app.b120_legacy_allowed(p_org) IS NOT TRUE
       AND app.b120_legacy_notification(p_org,a.source_id))
      AND (a.status='queued' OR (a.status='claimed' AND a.claim_expires_at<=clock_timestamp()))
    ORDER BY a.created_at,a.id LIMIT p_limit FOR UPDATE OF a SKIP LOCKED
  LOOP
    IF v_row.attempt>=5 THEN
      UPDATE app.b028_delivery_attempts SET status='failed',claim_token_hash=NULL,claim_expires_at=NULL,
        failure_code='claim_expired',updated_at=clock_timestamp() WHERE id=v_row.id;
      CONTINUE;
    END IF;
    v_token:=encode(public.gen_random_bytes(32),'hex');
    UPDATE app.b028_delivery_attempts SET status='claimed',attempt=v_row.attempt+1,
      claim_token_hash=encode(public.digest(v_token,'sha256'),'hex'),
      claim_expires_at=clock_timestamp()+make_interval(secs=>p_ttl_seconds),
      provider_ref=NULL,failure_code=NULL,updated_at=clock_timestamp() WHERE id=v_row.id;
    RETURN QUERY SELECT v_row.id,v_token,v_row.source_kind,v_row.source_id,v_row.recipient_key,v_row.attempt+1;
  END LOOP;
END $$;
REVOKE ALL ON FUNCTION app.b028_delivery_claim(uuid,text,integer,integer) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b028_delivery_claim(uuid,text,integer,integer) TO service_role;

