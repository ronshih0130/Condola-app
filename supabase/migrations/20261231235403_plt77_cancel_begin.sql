-- PLT-77-AC2/AC3/AC8: the first half of a cancelled join when a signing is open. In one transaction the
-- server calls app.plt77_cancel_begin, voids every signing it returns, then calls app.plt77_detach_contact.
-- This holds every lock the whole step needs, in signing order (company, lease, case, version,
-- invitation, contact), so a signature, a new signing, an invitation or a join either finished before it
-- and changes the version below, or waits and finds the join already cancelled.
BEGIN;
SET LOCAL lock_timeout = '5s';

-- Refusals: 42501 not this company's administrator, or practice mode; P0078 notFound or changed.
-- replayed: this same request already cancelled the join, so there is nothing left to void.
CREATE FUNCTION app.plt77_cancel_begin(p_org uuid, p_live uuid, p_env text, p_session uuid,
  p_contact uuid, p_version text, p_request uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET lock_timeout = '3s' AS $$
DECLARE v_actor uuid; v_open jsonb;
BEGIN
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'Retry transaction' USING ERRCODE = '40001';
  END IF;
  v_actor := app.b135b_admit_admin(p_org, p_live, p_env, p_session);
  IF p_env <> 'live' THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE = '42501'; END IF;
  PERFORM public.b017_authorize(p_org, v_actor, p_session, 'leases.edit', false);

  PERFORM 1 FROM public.leases l WHERE l.org_id = p_org
    AND l.id IN (SELECT h.lease_id FROM app.plt77_contact_leases(p_org, p_contact) h
      UNION SELECT o.lease_id FROM app.plt77_open_signings(p_org, p_contact) o)
    AND l.status IN ('draft','pending_signature','active') ORDER BY l.id FOR UPDATE;
  PERFORM 1 FROM public.esign_cases c WHERE c.org_id = p_org
    AND c.id IN (SELECT o.case_id FROM app.plt77_open_signings(p_org, p_contact) o) ORDER BY c.id FOR UPDATE;
  PERFORM 1 FROM public.esign_versions v WHERE v.id IN (SELECT o.version_id FROM app.plt77_open_signings(p_org, p_contact) o)
    ORDER BY v.id FOR UPDATE;
  PERFORM pg_advisory_xact_lock(50052, hashtext('portal-invite:' || p_contact::text));
  PERFORM 1 FROM public.invitations i WHERE i.org_id = p_org AND i.status = 'pending'
    AND ((i.contact_id = p_contact AND i.kind IN ('owner','tenant'))
      OR i.signing_version_id IN (SELECT o.version_id FROM app.plt77_open_signings(p_org, p_contact) o))
    ORDER BY i.id FOR UPDATE;
  PERFORM 1 FROM public.contacts c WHERE c.org_id = p_org AND c.id = p_contact AND (c.is_owner OR c.is_tenant) FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'notFound' USING ERRCODE = 'P0078'; END IF;

  -- app.plt77_detach_contact checks that the repeated request is really the same one.
  IF EXISTS (SELECT 1 FROM app.plt77_join_cancellations x WHERE x.org_id = p_org AND x.request_id = p_request) THEN
    RETURN jsonb_build_object('replayed', true, 'signings', '[]'::jsonb);
  END IF;
  IF p_version IS NULL OR app.plt77_join_version(p_org, p_contact) IS DISTINCT FROM p_version THEN
    RAISE EXCEPTION 'changed' USING ERRCODE = 'P0078';
  END IF;
  SELECT coalesce(jsonb_agg(jsonb_build_object('caseId', o.case_id, 'versionId', o.version_id)
      ORDER BY o.lease_id, o.case_id, o.version_id), '[]'::jsonb)
    INTO v_open FROM app.plt77_open_signings(p_org, p_contact) o;
  RETURN jsonb_build_object('replayed', false, 'signings', v_open);
END;
$$;
REVOKE ALL ON FUNCTION app.plt77_cancel_begin(uuid,uuid,text,uuid,uuid,text,uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION app.plt77_cancel_begin(uuid,uuid,text,uuid,uuid,text,uuid) TO service_role;
COMMIT;
