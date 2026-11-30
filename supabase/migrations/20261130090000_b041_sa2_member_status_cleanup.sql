-- B-041 S-a2.1; PLT-34 MGT-154-AC5; PR-100 a/a; design r3 §8.2 (r3.1 amendment), §6/§10.
-- Member-status cleanup only: no flags, no data change (cleanup tables are empty
-- everywhere), no outbound. Both broad session revokes (auth.ts suspend branch and
-- public.b017_change_member) stay until S-a2.9.
-- New: app.b041_lock_principal (service-only) and the BEFORE UPDATE OF status
-- trigger on public.org_members. The trigger fires only on a real transition into
-- suspended/removed (r3.1): reactivation, role-only and no-op status writes never
-- take the principal lock. It locks auth.users FOR UPDATE with a bounded 3s
-- lock_timeout (not NOWAIT), then deletes the org's staff binding, consumes its
-- open staff flows and revokes only that member's staff-context sessions.
-- LOCK ORDER (binding for every later S-a2 writer): a status transition, or any
-- writer touching both an org_members row and the principal, takes the MEMBER ROW
-- FIRST, THEN the principal (auth.users FOR UPDATE), i.e. this trigger's order.
-- Never take app.b041_lock_principal before the member row: a direct status UPDATE
-- holds the member row and then waits here for the principal, so principal-first
-- callers form a deadlock cycle. Governed callers lock the member row (native) or
-- org/member rows in SQL (B-017) and let this trigger take the principal.
-- CREATE TRIGGER takes SHARE ROW EXCLUSIVE on public.org_members; one bounded
-- transaction-wide lock_timeout covers it. On contention, abort and retry the
-- whole migration later; never terminate blocking sessions.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';

-- Principal-authority lock (design §3), used by the trigger below and later slices.
-- Callers that also lock an org_members row must take that row first (see header).
CREATE FUNCTION app.b041_lock_principal(p_user uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
BEGIN PERFORM 1 FROM auth.users WHERE id=p_user FOR UPDATE; END $$;
REVOKE ALL ON FUNCTION app.b041_lock_principal(uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b041_lock_principal(uuid) TO service_role;

CREATE FUNCTION app.b041_member_status_cleanup() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
BEGIN
 IF OLD.status IS NOT DISTINCT FROM NEW.status OR NEW.status::text NOT IN ('suspended','removed') THEN RETURN NEW; END IF;
 PERFORM app.b041_lock_principal(NEW.user_id);
 DELETE FROM app.staff_line_bindings WHERE org_id=NEW.org_id AND member_id=NEW.id;
 UPDATE app.b033_line_flows SET consumed_at=now()
  WHERE staff_org_id=NEW.org_id AND staff_member_id=NEW.id AND consumed_at IS NULL;
 WITH invalidated AS (
  UPDATE app.session_contexts SET revoked_at=now(), revision=revision+1
   WHERE org_id=NEW.org_id AND member_id=NEW.id AND user_id=NEW.user_id AND active_role='staff' AND revoked_at IS NULL
  RETURNING session_id)
 UPDATE public.auth_sessions SET revoked_at=coalesce(revoked_at,now()) WHERE id IN (SELECT session_id FROM invalidated);
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION app.b041_member_status_cleanup() FROM PUBLIC,anon,authenticated,service_role;
-- Name order places this BEFORE row trigger after b017_member_admission and
-- before trg_org_members_updated_at / unit_line_staff_tenant_guard.
CREATE TRIGGER b041_member_status_cleanup BEFORE UPDATE OF status ON public.org_members FOR EACH ROW
 WHEN (OLD.status IS DISTINCT FROM NEW.status AND NEW.status IN ('suspended','removed'))
 EXECUTE FUNCTION app.b041_member_status_cleanup();

COMMIT;
