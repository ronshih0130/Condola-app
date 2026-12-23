-- TEN-64-AC7 (CoS, 2026-12-22): the rent reminder Email's link names the lease of its bill, as the notification center's does.
-- One more key, `leaseId`, in what the mail is written from. Who gets the mail, when, its text, ownership and grants are
-- unchanged.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $patch$
DECLARE fn regprocedure := 'app.b136_email_start(uuid,uuid,text)'::regprocedure; body text; amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> '3c0c1ae845ad767c23e0a63ec08f84ca' THEN RAISE EXCEPTION 'reminder mail lease link preflight: b136_email_start changed'; END IF;
  amended := replace(body, $sql$'roomLabel',r.label)$sql$, $sql$'roomLabel',r.label,'leaseId',l.id::text)$sql$);
  IF md5(amended) <> 'f2f7e4881f73335d52cb75c3bba7f8ba' THEN RAISE EXCEPTION 'reminder mail lease link: b136_email_start patch failed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
END $patch$;

-- TEN-64-AC2: whether the payment account of an ended lease is the owner's, so that a row on 繳款 or 首頁 names who confirms
-- as the lease's own page does. A yes or no only, for the people that page shows the account to (app.payee_account_readable):
-- the account that app.payee_gateway would show, never its number, name or bank. Without a chosen account the company's own is
-- used, so the answer is no.
CREATE FUNCTION app.ended_lease_payee_is_owner(p_org uuid,p_lease uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.leases l
      JOIN public.organizations o ON o.id = l.org_id
      JOIN public.platform_settings f ON f.key = 'payee_details'
      JOIN public.bank_accounts b ON b.org_id = l.org_id AND b.id = l.payee_bank_account_id
      JOIN public.payee_account_numbers n ON n.org_id = b.org_id AND n.bank_account_id = b.id
     WHERE l.org_id = p_org AND l.id = p_lease AND l.status = 'ended'
       AND app.payee_account_readable(l.org_id,l.id,l.status,auth.uid())
       AND f.value->'enabled' = 'true'::jsonb AND jsonb_typeof(f.value->'allowed_org_ids') = 'array'
       AND f.value->'allowed_org_ids' ? p_org::text AND o.feature_flags->'payee_details' = 'true'::jsonb
       AND b.owner_contact_id IS NOT NULL AND b.archived_at IS NULL AND b.show_to_tenants
       AND (b.property_id IS NULL OR b.property_id = l.property_id) AND n.account_number IS NOT NULL)
$$;
REVOKE ALL ON FUNCTION app.ended_lease_payee_is_owner(uuid,uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION app.ended_lease_payee_is_owner(uuid,uuid) TO authenticated;

COMMIT;
