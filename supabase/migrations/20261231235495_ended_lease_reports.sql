-- TEN-59-AC1 (hub 04-journeys/user-stories.md; CoS, 2026-12-22): a bill that is still open after the lease has ended can
-- still be paid, so its tenant can report the payment, with or without a screenshot, change or withdraw that report, and
-- report again after a refusal. The rule for an ended lease is app.payee_lease_readable, the one that shows the account:
-- a bill of that lease is open. Leases that are active or waiting for signatures are unchanged; a draft or cancelled
-- lease takes no report. A report that is still waiting when the last bill has been paid another way can be withdrawn, as
-- on a running lease; more than what is owed can't be reported there either. Who the tenant is, the amounts, the locks, ownership and grants are unchanged.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

CREATE FUNCTION app.tenant_lease_reportable(p_org uuid,p_lease uuid,p_status public.lease_status) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT coalesce(p_status IN ('active','pending_signature') OR app.payee_lease_readable(p_org,p_lease,p_status), false)
$$;
REVOKE ALL ON FUNCTION app.tenant_lease_reportable(uuid,uuid,public.lease_status) FROM PUBLIC, anon, authenticated, service_role;

-- Who sees the payment account (CoS, 2026-12-22): the people who sign the lease, its main tenant and co-tenants, follow
-- app.payee_lease_readable. Everybody else on the lease (occupant, guarantor) sees it only while the lease is active and
-- today, in the property's calendar, is between its first and its last day. Paying and reporting don't depend on this.
CREATE FUNCTION app.payee_account_readable(p_org uuid,p_lease uuid,p_status public.lease_status,p_actor uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.lease_parties lp
      JOIN public.contacts c ON c.org_id = lp.org_id AND c.id = lp.contact_id
      JOIN public.leases l ON l.org_id = lp.org_id AND l.id = lp.lease_id
      JOIN public.properties p ON p.org_id = l.org_id AND p.id = l.property_id
     WHERE lp.org_id = p_org AND lp.lease_id = p_lease AND c.user_id = p_actor AND c.is_tenant AND c.archived_at IS NULL
       AND CASE WHEN lp.role IN ('primary','co_tenant') THEN app.payee_lease_readable(p_org,p_lease,p_status)
         ELSE p_status = 'active' AND l.start_date <= (now() AT TIME ZONE p.timezone)::date
           AND (l.end_date IS NULL OR l.end_date >= (now() AT TIME ZONE p.timezone)::date) END)
$$;
REVOKE ALL ON FUNCTION app.payee_account_readable(uuid,uuid,public.lease_status,uuid) FROM PUBLIC, anon, authenticated, service_role;

DO $patch$
DECLARE r record; fn regprocedure; body text; amended text;
BEGIN
  FOR r IN SELECT * FROM (VALUES
    ('app.b086_prepare(uuid,uuid,text,uuid,uuid,uuid,uuid,text,int,boolean)', '080524748d364e4dffeab450fc5d0dac',
      $sql$id=p_lease AND status IN ('active','pending_signature'))$sql$,
      $sql$id=p_lease AND app.tenant_lease_reportable(org_id,id,status))$sql$, 'd73f08b16ac5e218d4cd783030b52917'),
    ('app.b086_bytes(uuid,uuid,text,uuid,uuid,text,boolean)', '5ee3b92c9ef30f2993aebc939fbfa01d',
      $sql$id=i.lease_id AND status IN ('active','pending_signature'))$sql$,
      $sql$id=i.lease_id AND app.tenant_lease_reportable(org_id,id,status))$sql$, '8c8918b59f2ea417e34d90109dd9c913'),
    ('app.b086_submit(uuid,uuid,text,uuid,uuid,uuid,bigint,date,text,text,boolean)', '3ba8d5c2dff419de8e6b9a15151104ee',
      $sql$id=p_lease AND status IN ('active','pending_signature');$sql$,
      $sql$id=p_lease AND app.tenant_lease_reportable(org_id,id,status);$sql$, '64c7c161143adfc676d46cf66f85fb60'),
    ('app.b117_change_report(uuid,uuid,text,uuid,uuid,uuid,text,bigint,date,text,text,boolean,uuid)', '150e69b208061e151824032b83dc756a',
      $sql$l.status IN ('active','pending_signature')$sql$,
      $sql$(l.status = 'ended' OR app.tenant_lease_reportable(l.org_id,l.id,l.status))$sql$, '680fae22105be6eaeae526e10e5f9636'),
    ('app.f20_lease_due(uuid,uuid)', 'a35036fee1fec8f2358579fa2278d168',
      $sql$l.status IN ('active', 'pending_signature') AND bills$sql$,
      $sql$app.tenant_lease_reportable(l.org_id, l.id, l.status) AND bills$sql$, '2120d9e128562368e4b354443ad96da3')
  ) AS v(signature, before_md5, old_text, new_text, after_md5) LOOP
    fn := r.signature::regprocedure;
    SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
    IF md5(body) <> r.before_md5 THEN RAISE EXCEPTION 'ended lease reports preflight: % changed', r.signature; END IF;
    amended := replace(body, r.old_text, r.new_text);
    IF md5(amended) <> r.after_md5 THEN RAISE EXCEPTION 'ended lease reports: % patch failed', r.signature; END IF;
    EXECUTE replace(pg_get_functiondef(fn), body, amended);
  END LOOP;

  fn := 'app.m176_gateway_internal(uuid,uuid,text,uuid,text,text,text,uuid,jsonb,uuid)'::regprocedure;
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> '93913443551fb6a90efead23c7654255' THEN RAISE EXCEPTION 'payment account readers preflight: m176_gateway_internal changed'; END IF;
  amended := replace(body, 'app.payee_lease_readable(l.org_id,l.id,l.status)', 'app.payee_account_readable(l.org_id,l.id,l.status,actor)');
  IF md5(amended) <> '592c6b227a6ad8cadac82fc0f381b3d7' THEN RAISE EXCEPTION 'payment account readers: m176_gateway_internal patch failed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);

  fn := 'app.payee_gateway(uuid,uuid,uuid,text,uuid,text,uuid,jsonb)'::regprocedure;
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> 'e8f367d5902a96d2ac6d694fb237ee21' THEN RAISE EXCEPTION 'payment account readers preflight: payee_gateway changed'; END IF;
  amended := replace(replace(body, 'app.payee_lease_readable(p_org,p_target,v_lease.status)', 'app.payee_account_readable(p_org,p_target,v_lease.status,v_actor)'),
    'app.payee_lease_readable(p_org,v_lease.id,v_lease.status)', 'app.payee_account_readable(p_org,v_lease.id,v_lease.status,v_actor)');
  IF md5(amended) <> '34aba989758baad375f5cc02ef0312bf' THEN RAISE EXCEPTION 'payment account readers: payee_gateway patch failed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
END $patch$;

COMMIT;
