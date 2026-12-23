-- TEN-52, MGT-176 (CoS, 2026-12-22): who sees the payment account depends on the lease, not on its first and last day.
-- A tenant of the lease sees it while the lease is active, and after the lease has ended as long as a bill of that lease
-- is open. The deposit and the first rent are due before move-in. Who is a tenant of the lease, which account is shown
-- and the entry in app.payee_access_log are unchanged. Ownership and grants stay with CREATE OR REPLACE.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- The one rule for every tenant read of the account. Callers have already matched the person to the lease and locked it.
CREATE FUNCTION app.payee_lease_readable(p_org uuid,p_lease uuid,p_status public.lease_status) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT coalesce(p_status = 'active' OR (p_status IN ('ended','terminated') AND EXISTS (
    SELECT 1 FROM public.invoices i WHERE i.org_id = p_org AND i.lease_id = p_lease
      AND i.status IN ('open','partially_paid') AND i.balance_minor > 0)), false)
$$;
REVOKE ALL ON FUNCTION app.payee_lease_readable(uuid,uuid,public.lease_status) FROM PUBLIC, anon, authenticated, service_role;

DO $patch$
DECLARE fn regprocedure; body text; amended text;
BEGIN
  fn := 'app.m176_gateway_internal(uuid,uuid,text,uuid,text,text,text,uuid,jsonb,uuid)'::regprocedure;
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> '6cce24b1f5afa8615de10f12e3f14157' THEN RAISE EXCEPTION 'payee lease dates preflight: m176_gateway_internal changed'; END IF;
  amended := replace(body, $sql$l.status='active' AND l.start_date<=current_date
     AND (l.end_date IS NULL OR l.end_date>=current_date)
     AND c.user_id=actor$sql$,
    $sql$app.payee_lease_readable(l.org_id,l.id,l.status)
     AND c.user_id=actor$sql$);
  IF md5(amended) <> '93913443551fb6a90efead23c7654255' THEN RAISE EXCEPTION 'payee lease dates: m176_gateway_internal patch failed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);

  fn := 'app.payee_gateway(uuid,uuid,uuid,text,uuid,text,uuid,jsonb)'::regprocedure;
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> '3d510823ec97959a902b37fa3fa2c929' THEN RAISE EXCEPTION 'payee lease dates preflight: payee_gateway changed'; END IF;
  -- Payee details off: the last five digits follow the same rule.
  amended := replace(body, $sql$            IF app.m176_enabled(p_org) THEN
              IF v_lease.status <> 'active' OR v_lease.start_date>current_date
                OR (v_lease.end_date IS NOT NULL AND v_lease.end_date<current_date) THEN
                v_reason:='forbidden';
              ELSE
                SELECT$sql$,
    $sql$            IF NOT app.payee_lease_readable(p_org,p_target,v_lease.status) THEN
              v_reason:='forbidden';
            ELSIF app.m176_enabled(p_org) THEN
                SELECT$sql$);
  amended := replace(amended, $sql$                  AND b.id=coalesce(v_lease.payee_bank_account_id,app.m176_default(p_org));
              END IF;
            ELSE$sql$,
    $sql$                  AND b.id=coalesce(v_lease.payee_bank_account_id,app.m176_default(p_org));
            ELSE$sql$);
  -- Payee details on: the account.
  amended := replace(amended, $sql$    IF v_lease.id IS NULL OR v_lease.status <> 'active'
      OR v_lease.start_date > current_date OR (v_lease.end_date IS NOT NULL AND v_lease.end_date < current_date)
      OR NOT FOUND THEN$sql$,
    $sql$    IF NOT FOUND OR v_lease.id IS NULL OR NOT app.payee_lease_readable(p_org,v_lease.id,v_lease.status) THEN$sql$);
  IF md5(amended) <> 'e8f367d5902a96d2ac6d694fb237ee21' THEN RAISE EXCEPTION 'payee lease dates: payee_gateway patch failed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
END $patch$;

COMMIT;
