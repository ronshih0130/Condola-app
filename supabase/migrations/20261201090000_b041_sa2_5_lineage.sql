-- B-041 S-a2.5; PLT-34; PR-100 a/a; design r3 §3 (canonical owner and projections: method/owner/generation
-- lineage must survive MFA and session rotation), §4 "MFA lineage NIT is an activation blocker", §5, §8.2, §10
-- (MFA/session). The B-075 S2 gate. No flag, grant, data or outbound change; existing rows are never rewritten.
-- New (trigger functions only, no client EXECUTE):
--  * app.auth_challenge_lineage_guard on public.auth_challenges: a challenge's provenance (user, purpose, method,
--    owner, generation, flow) is fixed when it opens and immutable after. A LINE challenge must name a verified
--    LINE flow stamped with exactly that LINE proof lineage (owner and generation; an unstamped flow fails
--    closed) whose provider identity has the active owner of that principal at that generation; any other
--    method names no flow. Email sign-in challenges carry 'email'; no recorded method stays NULL.
--  * app.line_session_lineage_guard on app.b033_line_sessions: a NEW or retargeted LINE projection belongs to its
--    identity's principal; carries no Email/Google method; never sits on a session whose context is not a LINE
--    context of the same lineage; and, when the identity's provider hash has an owner row, must carry exactly
--    that active owner at its current generation (missing LINE lineage fails closed, P0033). No owner row: the
--    legacy NULL tuple (unchanged while owner adoption stays OFF, i.e. everywhere today).
-- Redefinitions (CREATE OR REPLACE from the newest merged body, changed ONLY by the marked B-041 S-a2.5 lines;
-- b041-sa2-5-lineage.test.ts proves it):
--  * app.b041_session_context_guard (from 20261130100000): a LINE context needs its LINE projection at the same
--    owner lineage; a non-LINE context never sits on a LINE projection.
--  * app.b033_liff_remember (from 20261130110000): the projection upsert carries the flow's proof lineage.
-- LOCK ORDER (S-a2.1-S-a2.3 headers): canonical provider lock -> org_members row -> principal -> owner row ->
-- target rows. The LINE guards take the canonical lock (waiting on INSERT, NOWAIT when the row is already held on
-- UPDATE) and every LINE writer already holds it, so they only re-enter it. CREATE TRIGGER takes SHARE ROW
-- EXCLUSIVE on public.auth_challenges and app.b033_line_sessions; one bounded lock_timeout covers the migration.
-- On contention, abort and retry later; never terminate blocking sessions.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';

CREATE FUNCTION app.auth_challenge_lineage_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE f record; o record;
BEGIN
 IF TG_OP='UPDATE' THEN
  IF ROW(NEW.user_id,NEW.purpose,NEW.b041_auth_method,NEW.b041_owner_id,NEW.b041_owner_generation,NEW.b041_flow_id)
    IS DISTINCT FROM ROW(OLD.user_id,OLD.purpose,OLD.b041_auth_method,OLD.b041_owner_id,OLD.b041_owner_generation,OLD.b041_flow_id)
  THEN RAISE EXCEPTION 'B041 challenge lineage immutable' USING ERRCODE='42501'; END IF;
  RETURN NEW;
 END IF;
 IF NEW.b041_auth_method IS DISTINCT FROM 'line' THEN
  IF NEW.b041_flow_id IS NOT NULL THEN RAISE EXCEPTION 'B041 challenge lineage' USING ERRCODE='42501'; END IF;
  RETURN NEW;
 END IF;
 -- The challenge carries the verified flow's OWN proof lineage, never one looked up from the current owner: an
 -- unstamped flow (NULL lineage) or one stamped at another owner or generation fails closed.
 SELECT verified_hash,kind,b041_auth_method,b041_owner_id,b041_owner_generation INTO f FROM app.b033_line_flows
  WHERE id=NEW.b041_flow_id;
 IF NOT FOUND OR f.verified_hash IS NULL OR f.kind='esign_identity' OR f.b041_auth_method IS DISTINCT FROM 'line'
   OR f.b041_owner_id IS NULL OR f.b041_owner_generation IS NULL
   OR f.b041_owner_id<>NEW.b041_owner_id OR f.b041_owner_generation<>NEW.b041_owner_generation THEN
  RAISE EXCEPTION 'identity_conflict' USING ERRCODE='P0033';
 END IF;
 PERFORM app.lock_line_owner('line',f.verified_hash);
 SELECT id,state,principal_snapshot,live_user_id,generation INTO o FROM app.line_identity_owners
  WHERE provider_namespace='line' AND provider_user_hash=f.verified_hash FOR SHARE;
 IF NOT FOUND OR o.id<>NEW.b041_owner_id OR o.state<>'active' OR o.principal_snapshot<>NEW.user_id
   OR o.live_user_id IS DISTINCT FROM NEW.user_id OR o.generation<>NEW.b041_owner_generation THEN
  RAISE EXCEPTION 'identity_conflict' USING ERRCODE='P0033';
 END IF;
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION app.auth_challenge_lineage_guard() FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER auth_challenge_lineage_guard BEFORE INSERT OR UPDATE ON public.auth_challenges
 FOR EACH ROW EXECUTE FUNCTION app.auth_challenge_lineage_guard();

CREATE FUNCTION app.line_session_lineage_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE ident record; o record;
BEGIN
 IF TG_OP='UPDATE' AND ROW(NEW.session_id,NEW.identity_id,NEW.b041_auth_method,NEW.b041_owner_id,NEW.b041_owner_generation)
   IS NOT DISTINCT FROM ROW(OLD.session_id,OLD.identity_id,OLD.b041_auth_method,OLD.b041_owner_id,OLD.b041_owner_generation) THEN
  RETURN NEW; -- a flow-only refresh of an unchanged projection (b033_liff_remember on a reused LINE session)
 END IF;
 IF NEW.b041_auth_method IS NOT NULL AND NEW.b041_auth_method<>'line' THEN
  RAISE EXCEPTION 'identity_conflict' USING ERRCODE='P0033';
 END IF;
 SELECT provider_user_hash,user_id INTO ident FROM app.b033_line_identities WHERE id=NEW.identity_id;
 IF NOT FOUND THEN RETURN NEW; END IF; -- the foreign key rejects it
 IF NOT EXISTS (SELECT 1 FROM public.auth_sessions s WHERE s.id=NEW.session_id AND s.user_id=ident.user_id) THEN
  RAISE EXCEPTION 'identity_conflict' USING ERRCODE='P0033';
 END IF;
 -- No Email (or other non-LINE) session ever becomes a LINE login: its context forbids the projection.
 IF EXISTS (SELECT 1 FROM app.session_contexts x WHERE x.session_id=NEW.session_id AND (x.auth_method<>'line'
     OR x.owner_id IS DISTINCT FROM NEW.b041_owner_id OR x.owner_generation IS DISTINCT FROM NEW.b041_owner_generation)) THEN
  RAISE EXCEPTION 'identity_conflict' USING ERRCODE='P0033';
 END IF;
 IF TG_OP='INSERT' THEN
  PERFORM app.lock_line_owner('line',ident.provider_user_hash);
  SELECT id,state,principal_snapshot,live_user_id,generation INTO o FROM app.line_identity_owners
   WHERE provider_namespace='line' AND provider_user_hash=ident.provider_user_hash FOR SHARE;
 ELSE
  IF NOT pg_try_advisory_xact_lock(app.line_owner_lock_key('line',ident.provider_user_hash)) THEN
   RAISE EXCEPTION 'B041 line session lock busy' USING ERRCODE='55P03';
  END IF;
  SELECT id,state,principal_snapshot,live_user_id,generation INTO o FROM app.line_identity_owners
   WHERE provider_namespace='line' AND provider_user_hash=ident.provider_user_hash FOR SHARE NOWAIT;
 END IF;
 IF FOUND THEN
  IF NEW.b041_auth_method IS DISTINCT FROM 'line' OR NEW.b041_owner_id IS DISTINCT FROM o.id OR o.state<>'active'
    OR o.principal_snapshot<>ident.user_id OR o.live_user_id IS DISTINCT FROM ident.user_id
    OR NEW.b041_owner_generation IS DISTINCT FROM o.generation THEN
   RAISE EXCEPTION 'identity_conflict' USING ERRCODE='P0033';
  END IF;
 ELSIF NEW.b041_owner_id IS NOT NULL THEN
  RAISE EXCEPTION 'identity_conflict' USING ERRCODE='P0033'; -- an owner of another provider hash
 END IF;
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION app.line_session_lineage_guard() FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER line_session_lineage_guard BEFORE INSERT OR UPDATE ON app.b033_line_sessions
 FOR EACH ROW EXECUTE FUNCTION app.line_session_lineage_guard();

-- b041_session_context_guard: rebuilt from 20261130100000_b041_sa2_2_primitives.sql
CREATE OR REPLACE FUNCTION app.b041_session_context_guard() RETURNS trigger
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
  -- B-041 S-a2.5: a LINE context sits on its LINE projection with the same proof lineage; no other method ever does.
  IF NEW.auth_method='line' AND NOT EXISTS (SELECT 1 FROM app.b033_line_sessions ls WHERE ls.session_id=NEW.session_id
      AND ls.b041_auth_method='line' AND ls.b041_owner_id=NEW.owner_id AND ls.b041_owner_generation=NEW.owner_generation)
  THEN RAISE EXCEPTION 'identity_conflict' USING ERRCODE='P0033'; END IF;
  IF NEW.auth_method<>'line' AND EXISTS (SELECT 1 FROM app.b033_line_sessions ls WHERE ls.session_id=NEW.session_id)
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

-- b033_liff_remember: rebuilt from 20261130110000_b041_sa2_3_line_writer_locks.sql
CREATE OR REPLACE FUNCTION app.b033_liff_remember(p_session_hash text,p_flow uuid,p_identity uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app SET lock_timeout='3s' SET statement_timeout='8s' AS $$
DECLARE v_flow app.b033_line_flows%ROWTYPE; v_session public.auth_sessions%ROWTYPE;
BEGIN
 SELECT f.* INTO v_flow FROM app.b033_line_flows f WHERE f.id=p_flow AND f.entry_unified AND f.kind<>'esign_identity';
 IF NOT FOUND OR v_flow.verified_hash IS NULL OR v_flow.expires_at<=clock_timestamp() THEN
  RAISE EXCEPTION 'not_found' USING ERRCODE='P0033'; END IF;
 -- B-041 S-a2.3: projection writer under the canonical provider/hash lock.
 PERFORM app.lock_line_owner('line',v_flow.verified_hash);
 SELECT s.* INTO v_session FROM public.auth_sessions s WHERE s.token_hash=p_session_hash
  AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp();
 IF NOT FOUND OR NOT EXISTS(SELECT 1 FROM app.b033_liff_bound(v_flow.line_channel_id,v_flow.verified_hash) ctx
  WHERE ctx.identity_id=p_identity AND ctx.user_id=v_session.user_id AND ctx.org_id=v_flow.org_id AND ctx.persona=v_flow.persona)
  OR (v_flow.entry_identity_id IS NOT NULL AND v_flow.entry_identity_id<>p_identity) THEN
  RAISE EXCEPTION 'not_found' USING ERRCODE='P0033'; END IF;
 -- B-041 S-a2.3: an adopted identity needs its exact active owner (no owner row: unchanged).
 PERFORM app.line_owner_gate('line',v_flow.verified_hash,v_session.user_id,v_flow.b041_owner_id,v_flow.b041_owner_generation);
 INSERT INTO app.b033_liff_preferences(identity_id,org_id,persona,show_switch)
 VALUES(p_identity,v_flow.org_id,v_flow.persona,v_flow.entry_show_switch)
 ON CONFLICT(identity_id) DO UPDATE SET org_id=excluded.org_id,persona=excluded.persona,
  show_switch=excluded.show_switch,updated_at=clock_timestamp();
 -- B-041 S-a2.5: the projection carries the flow's proof lineage (app.line_session_lineage_guard checks it).
 INSERT INTO app.b033_line_sessions(session_id,identity_id,flow_id,b041_auth_method,b041_owner_id,b041_owner_generation)
 VALUES(v_session.id,p_identity,p_flow,CASE WHEN v_flow.b041_owner_id IS NULL THEN NULL ELSE 'line' END,v_flow.b041_owner_id,
  CASE WHEN v_flow.b041_owner_id IS NULL THEN NULL ELSE v_flow.b041_owner_generation END)
 ON CONFLICT(session_id) DO UPDATE SET identity_id=excluded.identity_id,flow_id=excluded.flow_id,
  b041_auth_method=excluded.b041_auth_method,b041_owner_id=excluded.b041_owner_id,b041_owner_generation=excluded.b041_owner_generation;
END $$;

COMMIT;
