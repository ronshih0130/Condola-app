-- DR-1 AC4/AC6. Permission narrowing, NOT an add-only migration.
-- The flag seed is in 20261215090000. No persistent persona, role grant or flag activation.
BEGIN;
CREATE FUNCTION app.dual_role_tenant_enabled(p_org uuid) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE v jsonb; f jsonb; expiry text;
BEGIN
 SELECT s.value,o.feature_flags INTO v,f FROM public.organizations o
 JOIN public.platform_settings s ON s.key='dual_role_tenant_persona' WHERE o.id=p_org;
 IF v->'enabled' IS DISTINCT FROM 'true'::jsonb OR f->'dual_role_tenant_persona' IS DISTINCT FROM 'true'::jsonb
   OR jsonb_typeof(v->'allowed_org_ids') IS DISTINCT FROM 'array' THEN RETURN false; END IF;
 IF EXISTS(SELECT 1 FROM jsonb_array_elements(v->'allowed_org_ids') x
   WHERE jsonb_typeof(x)<>'string' OR x#>>'{}' !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')
   OR NOT (v->'allowed_org_ids' @> jsonb_build_array(p_org::text)) THEN RETURN false; END IF;
 expiry:=v->>'expires_at';
 IF expiry IS NULL OR expiry !~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$' THEN RETURN false; END IF;
 RETURN expiry::timestamptz>clock_timestamp();
EXCEPTION WHEN invalid_datetime_format OR datetime_field_overflow THEN RETURN false;
END $$;
REVOKE ALL ON FUNCTION app.dual_role_tenant_enabled(uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION app.dual_role_tenant_enabled(uuid) TO service_role;

-- Merely setting the marker can only remove access. Only the server's service connection projects it.
CREATE FUNCTION app.dual_role_tenant_request() RETURNS boolean
LANGUAGE sql STABLE SET search_path=pg_catalog,pg_temp AS $$
 SELECT coalesce(current_setting('app.dual_role_tenant',true),'')='true'
$$;
REVOKE ALL ON FUNCTION app.dual_role_tenant_request() FROM PUBLIC,anon;
GRANT EXECUTE ON FUNCTION app.dual_role_tenant_request() TO authenticated,service_role;

CREATE FUNCTION app.dual_role_tenant_project(p_hash text,p_org uuid,p_contact uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE s uuid; env text;
BEGIN
 SELECT a.id INTO s FROM public.auth_sessions a
 WHERE a.token_hash=p_hash AND a.user_id=auth.uid() AND a.revoked_at IS NULL AND a.expires_at>clock_timestamp();
 IF s IS NULL OR NOT app.dual_role_tenant_enabled(p_org) THEN RETURN false; END IF;
 SELECT o.environment::text INTO env FROM public.organizations o
 JOIN public.contacts c ON c.org_id=o.id
 JOIN public.org_members m ON m.org_id=o.id AND m.user_id=c.user_id
 WHERE o.id=p_org AND c.id=p_contact AND c.user_id=auth.uid() AND c.is_tenant AND c.archived_at IS NULL
   AND m.status='active' AND NOT app.b056_member_paused(m.org_id,m.user_id);
 IF env IS NULL THEN RETURN false; END IF;
 PERFORM set_config('app.dual_role_tenant','true',true),set_config('app.active_role','tenant',true),
   set_config('app.active_org_id',p_org::text,true),set_config('app.env',env,true),
   set_config('app.dual_role_contact',p_contact::text,true),set_config('app.session_id',s::text,true),
   set_config('app.context_revision','',true);
 -- B-041 is shadow mode. A stored staff context must not be returned for this request.
 -- app.b041_session_context already refuses an active_role mismatch. Do not rewrite its row/revision.
 RETURN true;
END $$;
REVOKE ALL ON FUNCTION app.dual_role_tenant_project(text,uuid,uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION app.dual_role_tenant_project(text,uuid,uuid) TO service_role;

-- A capability check for tenant-only SECURITY DEFINER gateways that historically reject all staff.
CREATE FUNCTION app.dual_role_tenant_current(p_org uuid,p_actor uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT app.dual_role_tenant_request() AND auth.uid() IS NOT NULL AND p_actor=auth.uid()
 AND current_setting('app.active_role',true)='tenant'
 AND current_setting('app.active_org_id',true)=p_org::text
 AND app.dual_role_tenant_enabled(p_org)
 AND EXISTS(SELECT 1 FROM public.contacts c JOIN public.org_members m ON m.org_id=c.org_id AND m.user_id=c.user_id
   JOIN public.auth_sessions a ON a.user_id=c.user_id AND a.id::text=current_setting('app.session_id',true)
   WHERE c.org_id=p_org AND c.user_id=p_actor AND c.id::text=current_setting('app.dual_role_contact',true)
     AND c.is_tenant AND c.archived_at IS NULL AND m.status='active' AND NOT app.b056_member_paused(m.org_id,m.user_id)
     AND a.revoked_at IS NULL AND a.expires_at>clock_timestamp())
$$;
REVOKE ALL ON FUNCTION app.dual_role_tenant_current(uuid,uuid) FROM PUBLIC,anon;
GRANT EXECUTE ON FUNCTION app.dual_role_tenant_current(uuid,uuid) TO authenticated,service_role;

-- Admission proof for a tenant-kind session that carries no projected persona (auth.uid() only).
-- Flag OFF for p_org: today's behaviour, admitted unchanged (a mixed-role tenant Session is legacy).
-- Flag ON: the caller must not be staff of p_org or of its live org, so a dual-role user whose persona
-- was not projected can never run tenant code with staff authority. It proves nothing else: contact,
-- session revocation and expiry stay with the legacy tenant code, in its legacy order. status='active'
-- includes members paused by B-056, so a paused staff member cannot fall back to tenant-only authority.
CREATE FUNCTION app.dual_role_tenant_only(p_org uuid,p_actor uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT auth.uid() IS NOT NULL AND p_actor=auth.uid()
 AND NOT app.dual_role_tenant_request()
 AND (NOT app.dual_role_tenant_enabled(p_org) OR NOT EXISTS (SELECT 1 FROM public.org_members m
   WHERE m.user_id=p_actor AND m.status='active'
     AND (m.org_id=p_org OR m.org_id=(SELECT o.live_org_id FROM public.organizations o WHERE o.id=p_org))))
$$;
REVOKE ALL ON FUNCTION app.dual_role_tenant_only(uuid,uuid) FROM PUBLIC,anon;
GRANT EXECUTE ON FUNCTION app.dual_role_tenant_only(uuid,uuid) TO authenticated,service_role;

-- Existing helpers keep their ACLs via CREATE OR REPLACE; only new functions get ACL statements.
-- Membership helpers remain byte-for-byte the prior definition outside an attenuated request.
CREATE OR REPLACE FUNCTION app.is_member(p_org uuid)
 RETURNS boolean
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  active text := nullif(current_setting('app.active_org_id', true), '');
  env_name text := nullif(current_setting('app.env', true), '');
  org_env text;
  live_id uuid;
BEGIN
  IF app.dual_role_tenant_request() THEN RETURN false; END IF;
  SELECT environment::text, live_org_id INTO org_env, live_id FROM organizations WHERE id = p_org;
  IF org_env IS NULL THEN
    RETURN false;
  END IF;
  IF org_env = 'sandbox' THEN
    IF active IS NULL OR active <> p_org::text OR env_name IS DISTINCT FROM 'sandbox' THEN
      RETURN false;
    END IF;
    RETURN EXISTS (
      SELECT 1 FROM org_members m
       WHERE m.user_id = auth.uid() AND m.status = 'active' AND NOT app.b056_member_paused(m.org_id, m.user_id)
         AND (m.org_id = p_org OR m.org_id = live_id)
    );
  END IF;
  IF active IS NOT NULL AND active <> p_org::text THEN
    RETURN false;
  END IF;
  IF env_name = 'sandbox' THEN
    RETURN false;
  END IF;
  RETURN EXISTS (
    SELECT 1 FROM org_members m
     WHERE m.org_id = p_org AND m.user_id = auth.uid() AND m.status = 'active' AND NOT app.b056_member_paused(m.org_id, m.user_id)
  );
END $function$
;


CREATE OR REPLACE FUNCTION app.my_contact_ids() RETURNS SETOF uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT id FROM contacts WHERE user_id = auth.uid() AND archived_at IS NULL AND (NOT app.dual_role_tenant_request() OR (is_tenant AND org_id::text=current_setting('app.active_org_id',true)))
$$;

CREATE OR REPLACE FUNCTION app.is_my_contact(p_contact uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM contacts WHERE id = p_contact AND user_id = auth.uid() AND archived_at IS NULL AND (NOT app.dual_role_tenant_request() OR (is_tenant AND org_id::text=current_setting('app.active_org_id',true))))
$$;

CREATE OR REPLACE FUNCTION app.is_lease_tenant(p_lease uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM lease_parties lp JOIN contacts c ON c.id = lp.contact_id
                  WHERE lp.lease_id = p_lease AND c.user_id = auth.uid() AND (NOT app.dual_role_tenant_request() OR (c.is_tenant AND c.archived_at IS NULL AND c.org_id::text=current_setting('app.active_org_id',true))) AND c.archived_at IS NULL)
$$;

CREATE OR REPLACE FUNCTION app.is_property_owner(p_property uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT NOT app.dual_role_tenant_request() AND EXISTS (SELECT 1 FROM property_owners po JOIN contacts c ON c.id = po.owner_contact_id
                  WHERE po.property_id = p_property AND c.user_id = auth.uid()
                    AND (po.effective_to IS NULL OR po.effective_to > current_date))
$$;

CREATE OR REPLACE FUNCTION app.tenant_of_property(p_property uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM leases l JOIN lease_parties lp ON lp.lease_id = l.id JOIN contacts c ON c.id = lp.contact_id
                  WHERE l.property_id = p_property AND c.user_id = auth.uid() AND (NOT app.dual_role_tenant_request() OR (c.is_tenant AND c.archived_at IS NULL AND c.org_id::text=current_setting('app.active_org_id',true)))
                    AND l.status IN ('pending_signature','active','ended'))
$$;

CREATE OR REPLACE FUNCTION app.in_thread(p_thread uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM thread_participants tp JOIN contacts c ON c.id = tp.contact_id
                  WHERE tp.thread_id = p_thread AND c.user_id = auth.uid() AND (NOT app.dual_role_tenant_request() OR (c.is_tenant AND c.archived_at IS NULL AND c.org_id::text=current_setting('app.active_org_id',true))) AND tp.left_at IS NULL)
      OR EXISTS (SELECT 1 FROM message_threads t WHERE t.id = p_thread AND t.kind = 'announcement'
                  AND app.tenant_of_property(t.property_id))
$$;

-- Defense in depth: even self/other portal policies cannot cross the selected org.
-- Only client-visible tables need a floor. Private no-policy stores must stay policy-free.
DO $$ DECLARE r record;
BEGIN
 FOR r IN SELECT n.nspname,c.relname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
 JOIN pg_attribute a ON a.attrelid=c.oid AND a.attname='org_id' AND NOT a.attisdropped
 WHERE n.nspname IN ('public','app') AND c.relkind='r' AND c.relrowsecurity
 AND EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid=c.oid AND p.polpermissive
   AND (0::oid=ANY(p.polroles) OR 'authenticated'::regrole::oid=ANY(p.polroles))) LOOP
  EXECUTE format('CREATE POLICY dual_role_org_floor ON %I.%I AS RESTRICTIVE TO authenticated
   USING (NOT app.dual_role_tenant_request() OR org_id::text=current_setting(''app.active_org_id'',true))
   WITH CHECK (NOT app.dual_role_tenant_request() OR org_id::text=current_setting(''app.active_org_id'',true))',r.nspname,r.relname);
 END LOOP;
END $$;
CREATE POLICY dual_role_member_floor ON public.org_members AS RESTRICTIVE TO authenticated
 USING (NOT app.dual_role_tenant_request()) WITH CHECK (NOT app.dual_role_tenant_request());
CREATE POLICY dual_role_profile_floor ON public.profiles AS RESTRICTIVE TO authenticated
 USING (NOT app.dual_role_tenant_request() OR id=auth.uid())
 WITH CHECK (NOT app.dual_role_tenant_request() OR id=auth.uid());
CREATE POLICY dual_role_organization_floor ON public.organizations AS RESTRICTIVE TO authenticated
 USING (NOT app.dual_role_tenant_request() OR id::text=current_setting('app.active_org_id',true))
 WITH CHECK (NOT app.dual_role_tenant_request() OR id::text=current_setting('app.active_org_id',true));
-- B-086 and its B-089/B-071 tenant callers keep every lease-party check.
CREATE OR REPLACE FUNCTION app.b086_tenant(p_org uuid,p_lease uuid,p_actor uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT (app.dual_role_tenant_current(p_org,p_actor) OR NOT EXISTS(SELECT 1 FROM public.org_members m JOIN public.organizations o ON o.id=m.org_id WHERE m.user_id=p_actor AND m.status='active' AND o.environment='live'))
 AND EXISTS(SELECT 1 FROM public.leases l JOIN public.lease_parties lp ON lp.org_id=l.org_id AND lp.lease_id=l.id
 JOIN public.contacts c ON c.org_id=lp.org_id AND c.id=lp.contact_id
 WHERE l.org_id=p_org AND l.id=p_lease AND lp.role IN ('primary','co_tenant','occupant')
 AND c.user_id=p_actor AND c.is_tenant AND c.archived_at IS NULL)
$$;
-- The lease picker is a definer behind a security-invoker view; pin its own result too.
CREATE OR REPLACE FUNCTION app.my_tenant_leases()
RETURNS TABLE (lease_id uuid, org_id uuid, firm_name text, property_name text, address_display text,
               unit_label text, room_label text, lease_status lease_status, start_date date, end_date date,
               thread_id uuid, context_prefix text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT l.id, l.org_id, o.name, p.name, p.address_display, u.label, r.label, l.status, l.start_date, l.end_date,
         t.id, app.lease_context_prefix(l.id)
    FROM contacts c
    JOIN lease_parties lp ON lp.contact_id = c.id
    JOIN leases l ON l.id = lp.lease_id AND l.status IN ('pending_signature','active')
    JOIN organizations o ON o.id = l.org_id
    JOIN properties p ON p.id = l.property_id
    JOIN units u ON u.id = l.unit_id
    LEFT JOIN rooms r ON r.id = l.target_room_id
    LEFT JOIN message_threads t ON t.lease_id = l.id AND t.kind = 'lease'
   WHERE c.user_id = auth.uid() AND c.archived_at IS NULL
     AND (NOT app.dual_role_tenant_request() OR (c.is_tenant AND l.org_id::text=current_setting('app.active_org_id',true)))
   ORDER BY o.name, p.name, u.label, r.label
$$;
-- q9-impact R4/R6: the common INSERT boundary covers generic row triggers,
-- SECURITY DEFINER gateways, explicit SQL audits and writeAudit/recordAudit.
-- Do not use current_user: a definer's owner is not the acting persona.
-- Outside a marked tenant request, preserve NEW byte-for-byte (including flag OFF).
CREATE FUNCTION app.dual_role_audit_persona() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 IF app.dual_role_tenant_request() AND app.dual_role_tenant_current(NEW.org_id,NEW.actor_user_id) THEN
   NEW.actor_role:='tenant';
 END IF;
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION app.dual_role_audit_persona() FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER dual_role_audit_persona BEFORE INSERT ON public.audit_log
 FOR EACH ROW EXECUTE FUNCTION app.dual_role_audit_persona();

COMMIT;
