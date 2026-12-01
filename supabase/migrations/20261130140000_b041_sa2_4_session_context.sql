-- B-041 S-a2.4; PLT-34; PR-100 a/a; design r3 §5 (active role: persisted session claim plus
-- transaction-local GUC projection; read-only accessors; switcher endpoints; audit contract), §8.1, §10.
-- SHADOW MODE: three new read-only SECURITY DEFINER functions. NOTHING existing calls them and no RLS
-- helper, policy or RPC consults the session context yet (S-a2.7/S-a2.8 cut over). No existing
-- function, trigger, policy, grant, flag or row changes; no outbound.
-- New:
--  * app.b041_account_grants(p_user): the currently valid (persona, org) grants of one principal, from
--    the production validity predicates (design §5 "Existing cross-org users"): active, unpaused staff
--    membership of a live org (sandbox is reached through its live org, as resolveStaffOrg and
--    lineStaffContexts do); an unarchived tenant/owner contact (identity.ts resolvePortalOrg); an
--    unarchived vendor contact's own vendor account while vendor accounts are enabled for that org
--    (app.b033_contact_user). service_role EXECUTE only: it takes a principal argument.
--  * app.b041_session_context(): resolves the transaction-local app.session_id + app.context_revision
--    against app.session_contexts joined to public.auth_sessions and returns the context only when the
--    principal equals auth.uid(), the session is live, the context is unrevoked at that exact revision,
--    a LINE context's owner is active at its generation (a null generation is a mismatch), the latest
--    consent is current, the grant is still valid and any SET projection (app.active_org_id, app.env,
--    app.active_role) agrees. Anything missing, unset, malformed or mismatched returns no row (denial,
--    never unrestricted scope). A context carrying a unit or lease returns no row: S-a2.4 writes none
--    and validates no selection yet. SELECT only: no row lock, write, xid or cleanup; it works under
--    BEGIN READ ONLY. EXECUTE: authenticated and service_role; PUBLIC and anon revoked.
--  * app.b041_bearer_projection(p_token_hash): the live session of auth.uid() whose token hash is given and its
--    unrevoked context revision, for the Worker's transaction-local app.session_id/app.context_revision
--    projection in tx() and human svc. A definer so the projection also works when svc runs nested inside
--    an authenticated transaction; it returns only the caller's own session (user_id = auth.uid()).
--    SELECT only. EXECUTE: authenticated and service_role; PUBLIC and anon revoked.
-- Writers (Worker, same transaction as the session row; table owner connection as for
-- app.b033_line_sessions): every session mint site writes at most one context through the S-a2.2 guard;
-- the account switch rotates into a new session. app.session_contexts keeps no application-role grant.
-- Only CREATE FUNCTION/REVOKE/GRANT: no table lock beyond the catalog. One bounded lock_timeout.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';

CREATE FUNCTION app.b041_account_grants(p_user uuid)
RETURNS TABLE(active_role text, org_id uuid, environment text, member_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT 'staff'::text, m.org_id, o.environment::text, m.id
   FROM public.org_members m JOIN public.organizations o ON o.id=m.org_id
  WHERE m.user_id=p_user AND o.environment='live'
    AND m.status = 'active' AND NOT app.b056_member_paused(m.org_id, m.user_id)
 UNION
 SELECT x.persona, c.org_id, o.environment::text, NULL::uuid
   FROM public.contacts c JOIN public.organizations o ON o.id=c.org_id
  CROSS JOIN LATERAL (VALUES ('tenant'::text, c.is_tenant), ('owner'::text, c.is_owner)) x(persona, held)
  WHERE c.user_id=p_user AND c.archived_at IS NULL AND x.held
 UNION
 SELECT 'vendor'::text, a.org_id, o.environment::text, NULL::uuid
   FROM app.b026_vendor_accounts a
   JOIN public.contacts c ON c.org_id=a.org_id AND c.id=a.contact_id
   JOIN public.organizations o ON o.id=a.org_id
  WHERE a.user_id=p_user AND c.archived_at IS NULL AND c.is_vendor AND app.b026_accounts_enabled(a.org_id)
$$;
REVOKE ALL ON FUNCTION app.b041_account_grants(uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b041_account_grants(uuid) TO service_role;

CREATE FUNCTION app.b041_session_context()
RETURNS TABLE(session_id uuid, user_id uuid, active_role text, org_id uuid, environment text,
 member_id uuid, revision bigint, auth_method text)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
 v_sid text := current_setting('app.session_id', true);
 v_rev text := current_setting('app.context_revision', true);
 v_org text := nullif(current_setting('app.active_org_id', true), '');
 v_env text := nullif(current_setting('app.env', true), '');
 v_role text := nullif(current_setting('app.active_role', true), '');
 v_uid uuid;
 c app.session_contexts;
BEGIN
 IF v_sid IS NULL OR v_sid !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
   OR v_rev IS NULL OR v_rev !~ '^[1-9][0-9]{0,17}$' THEN
  RETURN;
 END IF;
 v_uid := auth.uid();
 IF v_uid IS NULL THEN RETURN; END IF;
 SELECT x.* INTO c FROM app.session_contexts x JOIN public.auth_sessions s ON s.id=x.session_id
  WHERE x.session_id=v_sid::uuid AND x.user_id=v_uid AND s.user_id=v_uid
    AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp()
    AND x.revoked_at IS NULL AND x.revision=v_rev::bigint;
 IF NOT FOUND THEN RETURN; END IF;
 IF c.unit_id IS NOT NULL OR c.lease_id IS NOT NULL THEN RETURN; END IF;
 IF c.auth_method='line' AND (c.owner_id IS NULL OR c.owner_generation IS NULL OR NOT EXISTS (
     SELECT 1 FROM app.line_identity_owners o WHERE o.id=c.owner_id AND o.state='active'
      AND o.principal_snapshot=v_uid AND o.live_user_id=v_uid AND o.generation=c.owner_generation)) THEN
  RETURN;
 END IF;
 IF NOT EXISTS (SELECT 1 FROM (SELECT k.terms_version, k.privacy_version FROM public.consents k
     WHERE k.user_id=v_uid ORDER BY k.recorded_at DESC, k.id DESC LIMIT 1) latest
   WHERE latest.terms_version ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' AND latest.privacy_version ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
     AND latest.terms_version>='2026-10-22' AND latest.privacy_version>='2026-10-22') THEN
  RETURN;
 END IF;
 IF NOT EXISTS (SELECT 1 FROM app.b041_account_grants(v_uid) g WHERE g.active_role=c.active_role
     AND g.org_id=c.org_id AND g.environment=c.environment AND g.member_id IS NOT DISTINCT FROM c.member_id) THEN
  RETURN;
 END IF;
 IF (v_org IS NOT NULL AND v_org<>c.org_id::text) OR (v_env IS NOT NULL AND v_env<>c.environment)
   OR (v_role IS NOT NULL AND v_role<>c.active_role) THEN
  RETURN;
 END IF;
 RETURN QUERY SELECT c.session_id, c.user_id, c.active_role, c.org_id, c.environment, c.member_id, c.revision, c.auth_method;
END $$;
REVOKE ALL ON FUNCTION app.b041_session_context() FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b041_session_context() TO authenticated, service_role;

CREATE FUNCTION app.b041_bearer_projection(p_token_hash text)
RETURNS TABLE(session_id uuid, revision bigint)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT s.id, c.revision
   FROM public.auth_sessions s
   LEFT JOIN app.session_contexts c ON c.session_id=s.id AND c.revoked_at IS NULL
  WHERE s.token_hash=p_token_hash AND s.user_id=auth.uid()
    AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp()
$$;
REVOKE ALL ON FUNCTION app.b041_bearer_projection(text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b041_bearer_projection(text) TO authenticated, service_role;

COMMIT;
