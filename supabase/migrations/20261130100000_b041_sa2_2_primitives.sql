-- B-041 S-a2.2; PLT-34; PR-100 a/a; design r3 §3 (one lock and DB ownership
-- enforcement), §5 (session context), §8.2, §9 (S-a2 gates), §10 (ownership/lifecycle).
-- INERT: nothing existing calls what this adds and existing behaviour is unchanged.
-- No caller or existing-function change, no data change beyond two disabled flag
-- rows, no outbound. The two guarded tables are empty everywhere and no production
-- code writes them yet.
-- New:
--  * flags multi_login_context / multi_login_methods, seeded disabled with an
--    empty allowlist (ON CONFLICT DO NOTHING); nothing reads them yet.
--  * app.lock_line_owner: the ONE canonical provider/hash lock (transaction
--    advisory lock, versioned length-delimited key, fixed seed 41; seeds 0, 33,
--    34, 37, 38 and 101 are already in use).
--  * app.require_active_line_owner: defined, NOT called anywhere yet.
--  * write guards on app.staff_line_bindings and app.session_contexts.
-- LOCK ORDER: canonical owner lock first, then the org_members row, then the
-- principal (app.b041_lock_principal), then the owner row, then the target
-- binding/context row. Member-before-principal is S-a2.1's binding rule
-- (20261130090000 header) for every S-a2 writer; suspension then reaches the
-- binding/context rows last (its cleanup DELETE/UPDATE).
-- ROW-HELD RULE: a BEFORE UPDATE guard already holds its target row when it runs,
-- so it NEVER waits: every lock it takes (canonical, member, principal, owner) is
-- NOWAIT and raises 55P03 at once (whole-transaction retry; never swallowed).
-- Writers that UPDATE a binding or context must take canonical -> member ->
-- principal themselves BEFORE the UPDATE; the guard then only re-enters locks the
-- transaction holds. INSERT guards hold no row first and may wait in this order.
-- CREATE TRIGGER takes SHARE ROW EXCLUSIVE on the two empty app tables and the
-- flag INSERT takes ROW EXCLUSIVE on public.platform_settings; one bounded
-- transaction-wide lock_timeout covers them. On contention, abort and retry the
-- whole migration later; never terminate blocking sessions.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';

INSERT INTO public.platform_settings(key,value) VALUES
 ('multi_login_context','{"enabled":false,"allowed_org_ids":[]}'),
 ('multi_login_methods','{"enabled":false,"allowed_org_ids":[]}')
 ON CONFLICT(key) DO NOTHING;

-- Canonical provider identity lock (§3). No org or channel component: two
-- channels of one provider identity serialize even before an owner row exists.
-- Key v1 = hashtextextended('b041-line-owner/v1/' || len(provider) || ':' || provider
-- || '/' || len(hash) || ':' || hash, 41). One key function for the waiting lock and
-- the guards' NOWAIT form, so the two can never diverge.
CREATE FUNCTION app.line_owner_lock_key(p_provider text, p_hash text) RETURNS bigint
LANGUAGE plpgsql IMMUTABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 IF p_provider IS NULL OR length(p_provider)=0 OR p_hash IS NULL OR p_hash !~ '^[0-9a-f]{64}$' THEN
  RAISE EXCEPTION 'invalid_request' USING ERRCODE='22023';
 END IF;
 RETURN hashtextextended('b041-line-owner/v1/'||length(p_provider)::text||':'||p_provider||'/'||length(p_hash)::text||':'||p_hash, 41);
END $$;
REVOKE ALL ON FUNCTION app.line_owner_lock_key(text,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.line_owner_lock_key(text,text) TO service_role;
CREATE FUNCTION app.lock_line_owner(p_provider text, p_hash text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
BEGIN PERFORM pg_advisory_xact_lock(app.line_owner_lock_key(p_provider,p_hash)); END $$;
REVOKE ALL ON FUNCTION app.lock_line_owner(text,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.lock_line_owner(text,text) TO service_role;

-- Exact principal, active state and proof generation under the canonical lock.
-- One opaque P0033 identity_conflict for every ownership/lifecycle mismatch.
CREATE FUNCTION app.require_active_line_owner(p_provider text, p_hash text, p_user uuid, p_generation bigint) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE o app.line_identity_owners;
BEGIN
 PERFORM app.lock_line_owner(p_provider,p_hash);
 SELECT * INTO o FROM app.line_identity_owners
  WHERE provider_namespace=p_provider AND provider_user_hash=p_hash FOR SHARE;
 IF NOT FOUND OR p_user IS NULL OR p_generation IS NULL OR o.state<>'active'
   OR o.principal_snapshot<>p_user OR o.live_user_id IS DISTINCT FROM p_user OR o.generation<>p_generation THEN
  RAISE EXCEPTION 'identity_conflict' USING ERRCODE='P0033';
 END IF;
 RETURN o.id;
END $$;
REVOKE ALL ON FUNCTION app.require_active_line_owner(text,text,uuid,bigint) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.require_active_line_owner(text,text,uuid,bigint) TO service_role;

-- staff_line_bindings: org/member/user consistency with org_members, active member
-- only, active canonical owner of the same principal. Scope (org, member) is
-- immutable. Order: canonical lock, member row FOR SHARE, principal, owner row.
-- INSERT waits (bounded 3s); UPDATE holds the binding row already, so NOWAIT only.
CREATE FUNCTION app.b041_staff_binding_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE m record; o record; locked record;
BEGIN
 IF TG_OP='UPDATE' AND (NEW.org_id,NEW.member_id) IS DISTINCT FROM (OLD.org_id,OLD.member_id) THEN
  RAISE EXCEPTION 'B041 binding scope immutable' USING ERRCODE='42501';
 END IF;
 SELECT provider_namespace,provider_user_hash INTO o FROM app.line_identity_owners WHERE id=NEW.owner_id;
 IF NOT FOUND THEN RAISE EXCEPTION 'identity_conflict' USING ERRCODE='P0033'; END IF;
 IF TG_OP='INSERT' THEN
  PERFORM app.lock_line_owner(o.provider_namespace,o.provider_user_hash);
  SELECT user_id,status::text AS status INTO m FROM public.org_members
   WHERE org_id=NEW.org_id AND id=NEW.member_id FOR SHARE;
 ELSE
  IF NOT pg_try_advisory_xact_lock(app.line_owner_lock_key(o.provider_namespace,o.provider_user_hash)) THEN
   RAISE EXCEPTION 'B041 binding lock busy' USING ERRCODE='55P03';
  END IF;
  SELECT user_id,status::text AS status INTO m FROM public.org_members
   WHERE org_id=NEW.org_id AND id=NEW.member_id FOR SHARE NOWAIT;
 END IF;
 IF NOT FOUND OR m.user_id<>NEW.user_id OR m.status<>'active' THEN
  RAISE EXCEPTION 'B041 binding member' USING ERRCODE='42501';
 END IF;
 IF TG_OP='INSERT' THEN
  PERFORM app.b041_lock_principal(NEW.user_id);
  SELECT provider_namespace,provider_user_hash,principal_snapshot,live_user_id,state INTO locked
   FROM app.line_identity_owners WHERE id=NEW.owner_id FOR SHARE;
 ELSE
  PERFORM 1 FROM auth.users WHERE id=NEW.user_id FOR UPDATE NOWAIT;
  SELECT provider_namespace,provider_user_hash,principal_snapshot,live_user_id,state INTO locked
   FROM app.line_identity_owners WHERE id=NEW.owner_id FOR SHARE NOWAIT;
 END IF;
 IF NOT FOUND OR locked.state<>'active' OR locked.principal_snapshot<>NEW.user_id
   OR locked.live_user_id IS DISTINCT FROM NEW.user_id
   OR (locked.provider_namespace,locked.provider_user_hash) IS DISTINCT FROM (o.provider_namespace,o.provider_user_hash) THEN
  RAISE EXCEPTION 'identity_conflict' USING ERRCODE='P0033';
 END IF;
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION app.b041_staff_binding_guard() FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER b041_staff_binding_guard BEFORE INSERT OR UPDATE ON app.staff_line_bindings
 FOR EACH ROW EXECUTE FUNCTION app.b041_staff_binding_guard();

-- session_contexts (§5): scope is fixed at creation; a switch rotates into a new
-- session. INSERT requires the principal's live session, the org's environment,
-- an active same-user membership for staff (member row FOR SHARE), no unit/lease
-- for staff or vendor, unit/lease in the same org (and the lease on that unit),
-- and for LINE an active owner of the same principal at the stated generation.
-- UPDATE: a revoked context is immutable; scope columns never change; revision
-- strictly increases; a non-revoking update re-checks the staff membership with
-- NOWAIT, because the context row is already held (never row -> member waits).
CREATE FUNCTION app.b041_session_context_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE m record;
BEGIN
 IF TG_OP='UPDATE' THEN
  IF OLD.revoked_at IS NOT NULL THEN RAISE EXCEPTION 'B041 context revoked' USING ERRCODE='42501'; END IF;
  IF (NEW.session_id,NEW.user_id,NEW.active_role,NEW.org_id,NEW.environment,NEW.member_id,NEW.unit_id,NEW.lease_id,
      NEW.auth_method,NEW.owner_id,NEW.owner_generation,NEW.created_at)
    IS DISTINCT FROM (OLD.session_id,OLD.user_id,OLD.active_role,OLD.org_id,OLD.environment,OLD.member_id,OLD.unit_id,OLD.lease_id,
      OLD.auth_method,OLD.owner_id,OLD.owner_generation,OLD.created_at)
  THEN RAISE EXCEPTION 'B041 context scope immutable' USING ERRCODE='42501'; END IF;
  IF NEW.revision<=OLD.revision THEN RAISE EXCEPTION 'B041 context revision' USING ERRCODE='42501'; END IF;
  IF NEW.revoked_at IS NOT NULL THEN RETURN NEW; END IF;
 ELSE
  IF NOT EXISTS (SELECT 1 FROM public.auth_sessions s WHERE s.id=NEW.session_id AND s.user_id=NEW.user_id
      AND s.revoked_at IS NULL AND s.expires_at>now()) OR NEW.revoked_at IS NOT NULL
  THEN RAISE EXCEPTION 'B041 context session' USING ERRCODE='42501'; END IF;
  IF NOT EXISTS (SELECT 1 FROM public.organizations o WHERE o.id=NEW.org_id AND o.environment::text=NEW.environment)
  THEN RAISE EXCEPTION 'B041 context environment' USING ERRCODE='42501'; END IF;
  IF NEW.active_role IN ('staff','vendor') AND (NEW.unit_id IS NOT NULL OR NEW.lease_id IS NOT NULL)
  THEN RAISE EXCEPTION 'B041 context selection' USING ERRCODE='42501'; END IF;
  IF NEW.unit_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.units u WHERE u.id=NEW.unit_id AND u.org_id=NEW.org_id)
  THEN RAISE EXCEPTION 'B041 context selection' USING ERRCODE='42501'; END IF;
  IF NEW.lease_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.leases l WHERE l.id=NEW.lease_id AND l.org_id=NEW.org_id
      AND (NEW.unit_id IS NULL OR l.unit_id=NEW.unit_id))
  THEN RAISE EXCEPTION 'B041 context selection' USING ERRCODE='42501'; END IF;
  IF NEW.auth_method='line' AND NOT EXISTS (SELECT 1 FROM app.line_identity_owners o WHERE o.id=NEW.owner_id
      AND o.state='active' AND o.principal_snapshot=NEW.user_id AND o.live_user_id=NEW.user_id AND o.generation=NEW.owner_generation)
  THEN RAISE EXCEPTION 'identity_conflict' USING ERRCODE='P0033'; END IF;
 END IF;
 IF NEW.active_role='staff' AND TG_OP='INSERT' THEN
  SELECT user_id,status::text AS status INTO m FROM public.org_members
   WHERE org_id=NEW.org_id AND id=NEW.member_id FOR SHARE;
 ELSIF NEW.active_role='staff' THEN
  SELECT user_id,status::text AS status INTO m FROM public.org_members
   WHERE org_id=NEW.org_id AND id=NEW.member_id FOR SHARE NOWAIT;
 END IF;
 IF NEW.active_role='staff' THEN
  IF NOT FOUND OR m.user_id<>NEW.user_id OR m.status<>'active' THEN
   RAISE EXCEPTION 'B041 context member' USING ERRCODE='42501';
  END IF;
 END IF;
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION app.b041_session_context_guard() FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER b041_session_context_guard BEFORE INSERT OR UPDATE ON app.session_contexts
 FOR EACH ROW EXECUTE FUNCTION app.b041_session_context_guard();

COMMIT;
