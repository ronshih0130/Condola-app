-- 1124b #326: restrict 3.0 signing metadata to the existing server readers.
-- Forward-only: the original S3a migration remains immutable.
-- Core S3a predecessors use explicit column allowlists, not table SELECT.
-- Remove an accidental table-level grant without disturbing existing column grants.
REVOKE SELECT ON public.esign_versions, public.esign_signers FROM PUBLIC, anon, authenticated;
REVOKE SELECT (signing_pair, sign_by) ON public.esign_versions FROM PUBLIC, anon, authenticated;
REVOKE SELECT (identity_method) ON public.esign_signers FROM PUBLIC, anon, authenticated;

-- Both company signers and portal contacts are legitimate callers of the
-- existing service-role reader. Return identity facts only when the user has
-- a current association with the requested organization.
CREATE OR REPLACE FUNCTION app.b001s3a_signer_facts(p_org uuid, p_user uuid)
RETURNS TABLE (login_email text, line_linked boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT (SELECT lower(u.email::text) FROM auth.users u WHERE u.id = p_user AND u.email IS NOT NULL
            AND lower(u.email::text) !~ '^portal-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}@demo\.condola\.local$'),
         app.b001s3a_line_linked(p_org, p_user)
   WHERE EXISTS (
     SELECT 1 FROM public.org_members m
      WHERE m.org_id = p_org AND m.user_id = p_user AND m.status = 'active'
   ) OR EXISTS (
     SELECT 1 FROM public.contacts c
      WHERE c.org_id = p_org AND c.user_id = p_user AND c.archived_at IS NULL
   )
$$;
-- Preserve exactly the existing service-only reader ACL and owner-only private helper.
REVOKE ALL ON FUNCTION app.b001s3a_signer_facts(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION app.b001s3a_signer_facts(uuid, uuid) TO service_role;
REVOKE ALL ON FUNCTION app.b001s3a_line_linked(uuid, uuid) FROM PUBLIC, anon, authenticated, service_role;
