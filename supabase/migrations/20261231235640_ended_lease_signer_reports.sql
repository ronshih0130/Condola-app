-- TEN-64, TEN-59-AC1 (hub 04-journeys/user-stories.md; CoS, 2026-12-23): on a lease that has ended or was terminated, the
-- people who signed it, its main tenant and co-tenants, report a payment, with or without a screenshot, and change their
-- report. Anybody else on that lease gets one refusal, the same whether or not an amount is open, because who signed is
-- decided before a bill is read. The main tenant, a co-tenant or an occupant can withdraw a report of their own that waits,
-- also when nothing is owed any more; a guarantor can't, on a running lease either. Leases that are active or waiting for
-- signatures are unchanged.
--
-- Changed functions, each compared by MD5 before the change (owner, grants and settings stay):
--   app.tenant_lease_reportable, app.b117_change_report: 20261231235495_ended_lease_reports.sql
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- The same rule as src/server/ended-lease-signer.ts.
CREATE FUNCTION app.ended_lease_signer(p_org uuid,p_lease uuid,p_actor uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM public.lease_parties lp JOIN public.contacts c ON c.org_id = lp.org_id AND c.id = lp.contact_id
    WHERE lp.org_id = p_org AND lp.lease_id = p_lease AND lp.role IN ('primary','co_tenant')
      AND c.user_id = p_actor AND c.is_tenant AND c.archived_at IS NULL)
$$;
REVOKE ALL ON FUNCTION app.ended_lease_signer(uuid,uuid,uuid) FROM PUBLIC, anon, authenticated, service_role;

DO $patch$
DECLARE r record; fn regprocedure; body text; amended text;
BEGIN
  FOR r IN SELECT * FROM (VALUES
    -- Every caller has checked that auth.uid() is the person asking.
    ('app.tenant_lease_reportable(uuid,uuid,public.lease_status)', '3a3c32e58c70a272a3ba90921d056be7',
      $sql$OR app.payee_lease_readable(p_org,p_lease,p_status), false)$sql$,
      $sql$OR (app.ended_lease_signer(p_org,p_lease,auth.uid()) AND app.payee_lease_readable(p_org,p_lease,p_status)), false)$sql$, 'af8f3e353a49b27cbc78c13f31375afd'),
    ('app.b117_change_report(uuid,uuid,text,uuid,uuid,uuid,text,bigint,date,text,text,boolean,uuid)', '680fae22105be6eaeae526e10e5f9636',
      $sql$(l.status = 'ended' OR app.tenant_lease_reportable(l.org_id,l.id,l.status))$sql$,
      $sql$(l.status IN ('active','pending_signature') OR (l.status IN ('ended','terminated')
       AND (p_kind = 'withdraw' OR app.ended_lease_signer(l.org_id,l.id,v_actor))))$sql$, 'aa7b2cf379be6840063c7e6bb9a744fe')
  ) AS v(signature, before_md5, old_text, new_text, after_md5) LOOP
    fn := r.signature::regprocedure;
    SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
    IF md5(body) <> r.before_md5 THEN RAISE EXCEPTION 'ended lease signers preflight: % changed', r.signature; END IF;
    amended := replace(body, r.old_text, r.new_text);
    IF md5(amended) <> r.after_md5 THEN RAISE EXCEPTION 'ended lease signers: % patch failed', r.signature; END IF;
    EXECUTE replace(pg_get_functiondef(fn), body, amended);
  END LOOP;
END $patch$;

COMMIT;
