-- A signing is read by its parties. An owner or tenant reads the versions they are a signer of while they are a
-- party of the lease or the home, and keeps what they signed once it is complete. Staff and the policies are as before.
-- Replaced functions and origin (the check below stops on any other body); signature, owner, grants and settings stay:
--   app.esign_can_read, app.esign_can_read_version: 20261231235401_plt77_detach_access.sql
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $preflight$
BEGIN
  IF (SELECT md5(p.prosrc) FROM pg_catalog.pg_proc p WHERE p.oid = 'app.esign_can_read(uuid)'::regprocedure)
    IS DISTINCT FROM '407b6823e0e35031b3630a374b3e4a6a' THEN
    RAISE EXCEPTION 'Signing readers preflight: app.esign_can_read changed' USING ERRCODE = '23514';
  END IF;
  IF (SELECT md5(p.prosrc) FROM pg_catalog.pg_proc p WHERE p.oid = 'app.esign_can_read_version(uuid)'::regprocedure)
    IS DISTINCT FROM '4449cf5ad5dbab71cd97b0318ef0cc8b' THEN
    RAISE EXCEPTION 'Signing readers preflight: app.esign_can_read_version changed' USING ERRCODE = '23514';
  END IF;
END $preflight$;

-- One signer row of one version. The join to the company is not cancelled, and the version is complete with this
-- signature, or the account's contact is a party today: tenant or co-tenant of the lease, or owner of the home by the
-- company's own date. p_contact is the contact a 3.0 signer row names; older rows name only the account.
-- The read rules ask this per row, so each table is reached by one key and the company is compared on the found row.
CREATE FUNCTION app.signing_signer_reads(p_org uuid, p_lease uuid, p_role text, p_contact text, p_user uuid,
  p_status text, p_signed_at timestamptz) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT NOT app.plt77_lease_lost(p_org, p_lease, p_user, p_role) AND (
    (p_status IN ('fully_signed', 'superseded') AND p_signed_at IS NOT NULL)
    OR EXISTS (
      SELECT 1 FROM (SELECT c.id, c.org_id FROM public.contacts c
          WHERE c.user_id = p_user AND c.archived_at IS NULL OFFSET 0) me
       WHERE me.org_id = p_org AND (p_contact IS NULL OR me.id::text = p_contact) AND CASE p_role
         WHEN 'tenant' THEN EXISTS (
           SELECT 1 FROM (SELECT lp.org_id, lp.role FROM public.lease_parties lp
               WHERE lp.lease_id = p_lease AND lp.contact_id = me.id OFFSET 0) t
            WHERE t.org_id = p_org AND t.role IN ('primary', 'co_tenant'))
         WHEN 'owner' THEN EXISTS (
           SELECT 1 FROM (SELECT l.org_id, l.property_id FROM public.leases l WHERE l.id = p_lease OFFSET 0) home
             CROSS JOIN LATERAL (SELECT (clock_timestamp() AT TIME ZONE o.timezone)::date AS today
               FROM public.organizations o WHERE o.id = p_org OFFSET 0) d
             CROSS JOIN LATERAL (SELECT po.org_id, po.effective_from, po.effective_to FROM public.property_owners po
               WHERE po.property_id = home.property_id AND po.owner_contact_id = me.id OFFSET 0) w
            WHERE home.org_id = p_org AND w.org_id = p_org
              AND w.effective_from <= d.today AND (w.effective_to IS NULL OR w.effective_to > d.today))
         ELSE false END))
$$;
REVOKE ALL ON FUNCTION app.signing_signer_reads(uuid,uuid,text,text,uuid,text,timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION app.signing_signer_reads(uuid,uuid,text,text,uuid,text,timestamptz) TO service_role;

CREATE OR REPLACE FUNCTION app.esign_can_read(p_case uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public'
AS $function$
  SELECT EXISTS (
    SELECT 1 FROM public.esign_cases c
    WHERE c.id = p_case AND app.esign_context_matches(c.org_id)
      AND (app.has_role(c.org_id, ARRAY['admin','manager']::public.org_role[]) OR EXISTS (
        SELECT 1 FROM public.esign_versions v
        CROSS JOIN LATERAL (SELECT x.id, x.party_role, x.state->>'contactId' AS contact, x.signed_at
          FROM public.esign_signers x WHERE x.version_id = v.id AND x.id = auth.uid() OFFSET 0) s
        WHERE v.case_id = c.id AND s.party_role IN ('owner','tenant')
          AND app.signing_signer_reads(c.org_id, c.lease_id, s.party_role, s.contact, s.id, v.status, s.signed_at)
      ))
  );
$function$;

CREATE OR REPLACE FUNCTION app.esign_can_read_version(p_version uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public'
AS $function$
  SELECT EXISTS (
    SELECT 1 FROM public.esign_versions v
    JOIN public.esign_cases c ON c.id = v.case_id
    WHERE v.id = p_version AND app.esign_context_matches(c.org_id)
      AND (app.esign_is_management(c.id) OR EXISTS (
        SELECT 1 FROM public.esign_signers s
        WHERE s.version_id = v.id AND s.id = auth.uid() AND s.party_role IN ('owner','tenant')
          AND app.signing_signer_reads(c.org_id, c.lease_id, s.party_role, s.state->>'contactId', s.id, v.status, s.signed_at)
      ))
  );
$function$;
COMMIT;
