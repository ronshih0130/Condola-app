-- PLT-77-AC3: when a wrong join as an owner is cancelled, no bank account that login added is shown to tenants any
-- more, on any lease, and staff choose an account again. The row, its number and every earlier choice stay.
-- Replaced function and origin: app.m176_resolve: 20261227090000_mgt176_payee_s1.sql:84
BEGIN;
SET LOCAL lock_timeout = '5s';

DO $preflight$
BEGIN
  IF (SELECT md5(p.prosrc) FROM pg_catalog.pg_proc p WHERE p.oid = 'app.m176_resolve(uuid,uuid,date)'::regprocedure)
    IS DISTINCT FROM '3382d47783b9754a6fe3b42ad51c5c32' THEN
    RAISE EXCEPTION 'PLT-77 preflight: app.m176_resolve changed' USING ERRCODE = '23514';
  END IF;
END $preflight$;

-- The account stays chosen where it was chosen, and the tenant's read finds nothing there: no other account may take
-- its place by itself. An account the login added before it joined, as this company's staff, is the company's own work.
-- The caller holds the contact, so an account the owner is adding now is either committed and seen here, or refused.
CREATE FUNCTION app.plt77_withdraw_accounts(p_org uuid, p_contact uuid, p_user uuid, p_cancellation uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET lock_timeout = '3s' AS $$
DECLARE v_joined timestamptz;
BEGIN
  SELECT coalesce(j.joined_at, '-infinity') INTO STRICT v_joined FROM app.plt77_join_cancellations x
    JOIN app.plt77_contact_joins j ON j.id = x.join_id
   WHERE x.org_id = p_org AND x.id = p_cancellation AND x.contact_id = p_contact AND x.user_id = p_user;
  UPDATE public.bank_accounts b SET show_to_tenants = false, updated_at = now()
   WHERE b.org_id = p_org AND b.owner_contact_id = p_contact AND b.show_to_tenants
     AND EXISTS (SELECT 1 FROM public.audit_log a WHERE a.table_name = 'bank_accounts' AND a.row_id = b.id::text
       AND a.action = 'insert' AND a.actor_user_id = p_user AND a.occurred_at >= v_joined);
END;
$$;
REVOKE ALL ON FUNCTION app.plt77_withdraw_accounts(uuid,uuid,uuid,uuid) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION app.plt77_detach_effects(p_org uuid, p_contact uuid, p_user uuid, p_cancellation uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM app.plt77_withdraw_accounts(p_org, p_contact, p_user, p_cancellation);
  PERFORM app.plt77_end_visits(p_org, p_contact, p_user, p_cancellation);
  PERFORM app.plt77_drop_notices(p_org, p_contact, p_user, p_cancellation);
END;
$$;
REVOKE ALL ON FUNCTION app.plt77_detach_effects(uuid,uuid,uuid,uuid) FROM PUBLIC, anon, authenticated, service_role;

-- Same signature, owner, grants and body as 20261227090000, except the last condition: after a cancelled join, an
-- owner's pick of an account that is not shown stays the current choice, unusable, until staff save a newer one.
CREATE OR REPLACE FUNCTION app.m176_resolve(p_org uuid,p_property uuid,p_day date)
RETURNS app.m176_selections LANGUAGE plpgsql STABLE SET search_path=pg_catalog,pg_temp AS $$
DECLARE s app.m176_selections; pick app.m176_selections; owners uuid[]; chosen uuid; decision_version bigint;
BEGIN
 owners:=app.m176_owners(p_org,p_property,p_day);
 s:=app.m176_selection(p_org,'property',p_property);
 decision_version:=s.id;
 IF s.mode IS NULL OR s.mode='inherit' THEN
   IF cardinality(owners)<>1 THEN RETURN NULL; END IF;
   s:=app.m176_selection(p_org,'owner',owners[1]);
   -- An unset single owner's decision is the company default, not an
   -- unresolved selection. Keep the explicit inherit decision's version.
   IF s.mode IS NULL THEN
     s.mode:='company';
     s.id:=decision_version;
   END IF;
 END IF;
 IF s.mode='owner' THEN
   SELECT b.owner_contact_id INTO chosen FROM public.bank_accounts b
   WHERE b.org_id=p_org AND b.id=s.account_id AND b.owner_contact_id=ANY(owners);
   IF chosen IS NULL THEN RETURN NULL; END IF;
   -- Owner choices are not mode overrides. A newer staff decision wins;
   -- dormant owner picks remain in the append-only history.
   SELECT h.* INTO pick FROM app.m176_selections h JOIN public.bank_accounts b
     ON b.org_id=h.org_id AND b.id=h.account_id
   WHERE h.org_id=p_org AND h.kind='property' AND h.target_id=p_property AND h.actor_role='owner'
     AND h.id>greatest(s.id,decision_version) AND b.owner_contact_id=chosen
     AND b.archived_at IS NULL AND (b.show_to_tenants OR EXISTS (SELECT 1 FROM app.plt77_join_cancellations x
       WHERE x.org_id=p_org AND x.contact_id=chosen AND x.user_id=h.actor_id))
   ORDER BY h.id DESC LIMIT 1;
   IF FOUND THEN RETURN pick; END IF;
 END IF;
 RETURN s;
END $$;
REVOKE ALL ON FUNCTION app.m176_resolve(uuid,uuid,date) FROM PUBLIC,anon,authenticated,service_role;

-- For the contact's page: the properties where this owner's account is chosen and can no longer be used. Callers admit
-- staff first.
CREATE FUNCTION app.plt77_payees_to_choose(p_org uuid, p_contact uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT coalesce(jsonb_agg(jsonb_build_object('propertyId', p.id, 'name', p.name) ORDER BY p.name, p.id), '[]'::jsonb)
  FROM public.properties p CROSS JOIN LATERAL app.m176_resolve(p_org, p.id, current_date) s
  JOIN public.bank_accounts b ON b.org_id = p_org AND b.id = s.account_id AND b.owner_contact_id = p_contact AND NOT b.show_to_tenants
  WHERE p.org_id = p_org AND p.archived_at IS NULL AND s.mode = 'owner' AND app.m176_enabled(p_org)
$$;
REVOKE ALL ON FUNCTION app.plt77_payees_to_choose(uuid,uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION app.plt77_payees_to_choose(uuid,uuid) TO service_role;
COMMIT;
