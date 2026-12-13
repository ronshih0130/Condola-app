-- MGT-120-AC9/10: the existing collector table is private, and the existing
-- collector function requires a writable confirmation context. The drawer
-- must read in a read-only transaction. Keep all table grants unchanged.
BEGIN;
CREATE FUNCTION app.b010_f1_allowed(p_org uuid, p_env text)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
 SELECT EXISTS (
   SELECT 1 FROM public.organizations o
   JOIN public.platform_settings f ON f.key='payment_results_v2'
   WHERE o.id=p_org AND o.environment::text=p_env
     AND p_org::text=current_setting('app.active_org_id',true)
     AND p_env=current_setting('app.env',true)
     AND app.has_role(p_org,'{admin,manager,accountant}'::public.org_role[])
     AND coalesce('pay.record'=ANY(app.b017_effective(coalesce(o.live_org_id,o.id),auth.uid())),false)
     AND o.feature_flags->'payment_results_v2'='true'::jsonb
     AND f.value->'enabled'='true'::jsonb
     AND jsonb_typeof(f.value->'allowed_org_ids')='array'
     AND f.value->'allowed_org_ids' @> jsonb_build_array(o.id::text)
 );
$$;
REVOKE ALL ON FUNCTION app.b010_f1_allowed(uuid,text) FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION app.b010_f1_panel_owner(p_org uuid,p_env text,p_payment uuid)
RETURNS TABLE(owner_name text, owner_contact_id uuid) LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
 SELECT c.display_name,c.id
 FROM public.payments p
 JOIN app.b010_lease_collectors lc ON lc.org_id=p.org_id AND lc.lease_id=p.lease_id AND lc.collector='owner'
 JOIN public.contacts c ON c.org_id=lc.org_id AND c.id=lc.owner_contact_id
 WHERE p.org_id=p_org AND p.id=p_payment AND p.source='tenant_portal'
   AND app.b010_f1_allowed(p_org,p_env);
$$;
REVOKE ALL ON FUNCTION app.b010_f1_panel_owner(uuid,text,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b010_f1_panel_owner(uuid,text,uuid) TO authenticated;

-- Capture the role at confirmation time rather than attributing a historical
-- confirmation to the actor's later role. Old evidence is not backfilled.
ALTER TABLE app.b010_payment_confirmations ADD COLUMN actor_role text
 CHECK (actor_role IN ('admin','manager','accountant','owner'));
CREATE FUNCTION app.b010_f1_capture_role()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
 SELECT ctx.role INTO NEW.actor_role
 FROM app.b010_payment_contexts ctx JOIN public.payments p
 ON p.org_id=ctx.org_id AND p.lease_id=ctx.lease_id
 WHERE p.org_id=NEW.org_id AND p.id=NEW.payment_id
 AND ctx.tx_id=txid_current() AND ctx.actor_id=NEW.actor_user_id
 AND ctx.role IN ('admin','manager','accountant','owner')
 ORDER BY ctx.session_id LIMIT 1;
 RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION app.b010_f1_capture_role() FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER b010_f1_capture_role BEFORE INSERT ON app.b010_payment_confirmations
 FOR EACH ROW EXECUTE FUNCTION app.b010_f1_capture_role();

CREATE FUNCTION app.b010_f1_proxy_audit(p_org uuid,p_env text,p_leases uuid[],p_month date,p_done uuid)
RETURNS TABLE(payment_id uuid,lease_id uuid,owner_name text,actor_id uuid,actor_role text,actor_name text,confirmed_at timestamptz,allocated boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
 SELECT p.id,p.lease_id,c.display_name,a.actor_user_id,a.actor_role,pr.display_name,a.created_at,
   EXISTS (SELECT 1 FROM public.payment_allocations pa JOIN public.invoices i ON i.org_id=pa.org_id AND i.id=pa.invoice_id
      WHERE pa.org_id=p_org AND pa.payment_id=p.id AND i.lease_id=p.lease_id
        AND i.period_start>=p_month AND i.period_start<p_month+interval '1 month'
        AND i.status NOT IN ('draft','void','written_off')) AS allocated
 FROM app.b010_payment_confirmations a
 JOIN public.payments p ON p.org_id=a.org_id AND p.id=a.payment_id
 JOIN public.contacts c ON c.org_id=a.org_id AND c.id=a.on_behalf_of_owner_contact_id
 LEFT JOIN public.profiles pr ON pr.id=a.actor_user_id
 WHERE a.org_id=p_org AND p.status='confirmed' AND a.confirmed_via='staff_proxy'
   AND app.b010_f1_allowed(p_org,p_env)
   AND ((p.lease_id=ANY(p_leases) AND EXISTS (
       SELECT 1 FROM public.payment_allocations pa JOIN public.invoices i ON i.org_id=pa.org_id AND i.id=pa.invoice_id
       WHERE pa.org_id=p_org AND pa.payment_id=p.id AND i.lease_id=p.lease_id
         AND i.period_start>=p_month AND i.period_start<p_month+interval '1 month'
         AND i.status NOT IN ('draft','void','written_off')))
     OR (p.id=p_done AND a.actor_user_id=auth.uid()))
 ORDER BY a.created_at DESC,p.id;
$$;
REVOKE ALL ON FUNCTION app.b010_f1_proxy_audit(uuid,text,uuid[],date,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b010_f1_proxy_audit(uuid,text,uuid[],date,uuid) TO authenticated;
COMMIT;
