-- OWN-38 AC1-AC9 / hub c6e07c92. Default OFF, current exact M176 collector.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';
INSERT INTO public.platform_settings(key,value) VALUES
 ('owner_proxy_confirm','{"enabled":false,"allowed_org_ids":[],"expires_at":"2027-02-01T07:59:59Z"}'::jsonb)
 ON CONFLICT(key) DO NOTHING;

CREATE FUNCTION app.b062_enabled(p_org uuid) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE v jsonb; f jsonb; expiry timestamptz;
BEGIN
 SELECT s.value,o.feature_flags INTO v,f FROM public.organizations o
 JOIN public.platform_settings s ON s.key='owner_proxy_confirm' WHERE o.id=p_org;
 IF NOT FOUND OR f->'owner_proxy_confirm' IS DISTINCT FROM 'true'::jsonb
 OR v->'enabled' IS DISTINCT FROM 'true'::jsonb OR jsonb_typeof(v->'allowed_org_ids') IS DISTINCT FROM 'array'
 OR NOT (v->'allowed_org_ids' @> jsonb_build_array(p_org::text))
 OR jsonb_typeof(v->'expires_at') IS DISTINCT FROM 'string'
 OR v->>'expires_at' !~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(Z|[+-]\d{2}:\d{2})$' THEN RETURN false; END IF;
 IF EXISTS (SELECT 1 FROM jsonb_array_elements(v->'allowed_org_ids') x WHERE jsonb_typeof(x)<>'string' OR x#>>'{}' !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$') THEN RETURN false; END IF;
 expiry := (v->>'expires_at')::timestamptz;
 RETURN expiry>clock_timestamp() AND clock_timestamp()<'2027-02-01T08:00:00Z'::timestamptz;
EXCEPTION WHEN OTHERS THEN RETURN false;
END $$;
REVOKE ALL ON FUNCTION app.b062_enabled(uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b062_enabled(uuid) TO service_role;


-- The entry gate is metadata only. Each SQL reader/writer independently
-- checks the dependency flags and the live owner session.
CREATE FUNCTION app.b062_ready(p_org uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT app.b062_enabled(p_org) AND app.m176_enabled(p_org) AND
   (SELECT count(*)=2 FROM public.organizations o JOIN public.platform_settings f
     ON f.key IN ('payment_results_v2','notification_center_v2')
     WHERE o.id=p_org AND o.feature_flags->f.key='true'::jsonb
       AND f.value->'enabled'='true'::jsonb AND jsonb_typeof(f.value->'allowed_org_ids')='array'
       AND f.value->'allowed_org_ids' @> jsonb_build_array(o.id::text))
$$;
REVOKE ALL ON FUNCTION app.b062_ready(uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b062_ready(uuid) TO service_role;

CREATE FUNCTION app.b062_owner_admitted(p_org uuid,p_env text,p_session uuid,p_live uuid DEFAULT NULL) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT p_org::text=current_setting('app.active_org_id',true) AND p_env=current_setting('app.env',true)
  AND app.b062_ready(p_org)
  AND EXISTS (SELECT 1 FROM public.organizations o JOIN public.auth_sessions s ON s.id=p_session
   JOIN public.organizations live ON live.id=coalesce(o.live_org_id,o.id) AND live.environment='live' AND live.live_org_id IS NULL
   WHERE o.id=p_org AND o.environment::text=p_env AND s.user_id=auth.uid()
    AND (p_live IS NULL OR live.id=p_live)
    AND ((o.environment='live' AND o.id=live.id AND o.live_org_id IS NULL)
      OR (o.environment='sandbox' AND o.live_org_id=live.id))
    AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp()
    AND NOT EXISTS (SELECT 1 FROM public.org_members m WHERE m.org_id=coalesce(o.live_org_id,o.id)
      AND m.user_id=s.user_id AND m.status='active'))
$$;
REVOKE ALL ON FUNCTION app.b062_owner_admitted(uuid,text,uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;

-- Read-only pending reports and invoice inputs. No contact info except the
-- exact selected collecting-contact identity used for the concurrency witness.
-- Ordered exactly as lockAllocationInvoices in domain.ts.
CREATE FUNCTION app.b062_pending_reports(p_org uuid,p_live uuid,p_env text,p_session uuid,p_payment uuid DEFAULT NULL)
RETURNS TABLE(report jsonb,invoices jsonb)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 IF p_live IS NULL OR app.b062_owner_admitted(p_org,p_env,p_session,p_live) IS NOT TRUE THEN
   RAISE EXCEPTION 'Payment result unavailable' USING ERRCODE='42501';
 END IF;
 RETURN QUERY
 SELECT jsonb_build_object('id',p.id,'propertyId',p.property_id,'property',pr.name,'leaseId',p.lease_id,
   'amountMinor',p.amount_minor::text,'currency',p.currency,'paidOn',p.paid_on::text,
   'last5',p.payer_account_last5,'updatedAt',p.updated_at::text,
   'collectorId',c.id,'accountId',l.payee_bank_account_id),
   coalesce((SELECT jsonb_agg(jsonb_build_object('id',i.id,'balance_minor',i.balance_minor::text,
     'period_start',i.period_start::text) ORDER BY i.due_date,i.created_at,i.id)
     FROM public.invoices i WHERE i.org_id=p.org_id AND i.lease_id=p.lease_id
       AND i.status IN ('open','partially_paid') AND i.balance_minor>0),'[]'::jsonb)
 FROM public.payments p
 JOIN public.leases l ON l.org_id=p.org_id AND l.id=p.lease_id AND l.property_id=p.property_id
 JOIN public.properties pr ON pr.org_id=p.org_id AND pr.id=p.property_id
 CROSS JOIN LATERAL app.m176_lease_collector(p.org_id,p.lease_id) lc
 JOIN public.contacts c ON c.org_id=p.org_id AND c.id=lc.owner_contact_id
 WHERE p.org_id=p_org AND p.status='submitted' AND p.source='tenant_portal'
   AND (p_payment IS NULL OR p.id=p_payment)
   AND lc.collector='owner' AND c.user_id=auth.uid() AND c.is_owner AND c.archived_at IS NULL
   AND pr.archived_at IS NULL
   AND EXISTS (SELECT 1 FROM public.property_owners po JOIN public.organizations o ON o.id=po.org_id
     WHERE po.org_id=p_org AND po.property_id=p.property_id AND po.owner_contact_id=c.id
       AND po.effective_from<=(clock_timestamp() AT TIME ZONE o.timezone)::date
       AND (po.effective_to IS NULL OR po.effective_to>(clock_timestamp() AT TIME ZONE o.timezone)::date))
 ORDER BY p.submitted_at,p.id;
END $$;
REVOKE ALL ON FUNCTION app.b062_pending_reports(uuid,uuid,text,uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b062_pending_reports(uuid,uuid,text,uuid,uuid) TO authenticated,service_role;

-- Lock item/dependency controls for the duration of a new owner decision,
-- then use the existing B-010/M176 authorization rather than a second authority.
CREATE FUNCTION app.b062_lock_decision(p_org uuid,p_live uuid,p_env text,p_session uuid,p_payment uuid) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE v_lease uuid;
BEGIN
 IF p_live IS NULL OR app.b062_owner_admitted(p_org,p_env,p_session,p_live) IS NOT TRUE THEN
   RAISE EXCEPTION 'Payment result unavailable' USING ERRCODE='42501';
 END IF;
 PERFORM 1 FROM public.platform_settings WHERE key IN
   ('owner_proxy_confirm','mgt176_payee_s1','payment_results_v2','notification_center_v2') ORDER BY key FOR SHARE;
 PERFORM 1 FROM public.organizations WHERE id=p_org FOR SHARE;
 PERFORM 1 FROM public.auth_sessions WHERE id=p_session AND user_id=auth.uid() FOR SHARE;
 IF p_live IS NULL OR app.b062_owner_admitted(p_org,p_env,p_session,p_live) IS NOT TRUE THEN
   RAISE EXCEPTION 'Payment result unavailable' USING ERRCODE='42501';
 END IF;
 v_lease:=app.b010_authorize_owner_payment_confirm(p_payment,p_org,p_env,p_session);
 -- The B-010 lock is SHARE. Pin this lease additionally for the new owner
 -- decision so a newly inserted eligible invoice cannot invalidate a preview
 -- between the locked invoice snapshot and its write. NOWAIT uses the
 -- existing bounded payment retry and fails without a financial mutation.
 IF v_lease IS NOT NULL THEN
   PERFORM 1 FROM public.leases WHERE org_id=p_org AND id=v_lease FOR UPDATE NOWAIT;
   IF NOT FOUND THEN RAISE EXCEPTION 'Payment result unavailable' USING ERRCODE='42501'; END IF;
 END IF;
 RETURN v_lease;
END $$;
REVOKE ALL ON FUNCTION app.b062_lock_decision(uuid,uuid,text,uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b062_lock_decision(uuid,uuid,text,uuid,uuid) TO authenticated;

CREATE TABLE app.b062_rejection_actors (
 org_id uuid NOT NULL,payment_id uuid NOT NULL,source_id uuid NOT NULL,
 actor_id uuid NOT NULL,actor_role text NOT NULL CHECK(actor_role IN ('admin','manager','accountant','owner')),
 PRIMARY KEY(org_id,payment_id),
 FOREIGN KEY(org_id,payment_id) REFERENCES public.payments(org_id,id),
 FOREIGN KEY(org_id,source_id) REFERENCES app.b010_source_events(org_id,id)
);
ALTER TABLE app.b062_rejection_actors ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON app.b062_rejection_actors FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION app.b062_rejection_immutable() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 RAISE EXCEPTION 'Payment result unavailable' USING ERRCODE='42501';
END $$;
REVOKE ALL ON FUNCTION app.b062_rejection_immutable() FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER b062_rejection_immutable BEFORE UPDATE OR DELETE ON app.b062_rejection_actors
 FOR EACH ROW EXECUTE FUNCTION app.b062_rejection_immutable();
CREATE TRIGGER b062_rejection_no_truncate BEFORE TRUNCATE ON app.b062_rejection_actors
 FOR EACH STATEMENT EXECUTE FUNCTION app.b062_rejection_immutable();

-- Staff-only, same-org projection; old rows are unknown and never inferred.
CREATE FUNCTION app.b062_rejected_actors(p_org uuid,p_env text,p_ids uuid[])
RETURNS TABLE(payment_id uuid,actor_role text,actor_name text)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 IF app.b062_enabled(p_org) IS NOT TRUE OR app.b010_f1_allowed(p_org,p_env) IS NOT TRUE THEN RETURN; END IF;
 RETURN QUERY SELECT a.payment_id,a.actor_role,pr.display_name
 FROM app.b062_rejection_actors a JOIN public.payments p ON p.org_id=a.org_id AND p.id=a.payment_id
 LEFT JOIN public.profiles pr ON pr.id=a.actor_id
 WHERE a.org_id=p_org AND a.payment_id=ANY(p_ids) AND p.status='rejected';
END $$;
REVOKE ALL ON FUNCTION app.b062_rejected_actors(uuid,text,uuid[]) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b062_rejected_actors(uuid,text,uuid[]) TO authenticated;

DO $$
BEGIN
 IF (SELECT encode(sha256(convert_to(prosrc,'UTF8')),'hex') FROM pg_catalog.pg_proc
     WHERE oid='app.b010_emit_quiet_rejection(uuid,uuid)'::regprocedure) IS DISTINCT FROM 'e1e6a58edb80e513f8a35df19327f584fe209901661db4331dc069250a001049' THEN
   RAISE EXCEPTION 'B062 quiet rejection preimage changed' USING ERRCODE='23514';
 END IF;
END $$;
CREATE OR REPLACE FUNCTION app.b010_emit_quiet_rejection(p_org uuid,p_payment uuid) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
  v_requirement app.b010_payment_requirements;
  v_event uuid;
  v_role text;
BEGIN
  IF p_org IS NULL OR current_setting('app.active_org_id',true) IS DISTINCT FROM p_org::text THEN
    RAISE EXCEPTION 'Payment result unavailable' USING ERRCODE='42501';
  END IF;
  SELECT * INTO v_requirement FROM app.b010_payment_requirements
    WHERE tx_id=txid_current() AND org_id=p_org AND payment_id=p_payment
      AND kind='payment_rejected' AND actor_id=auth.uid() AND event_id IS NULL;
  IF NOT FOUND OR NOT EXISTS (SELECT 1 FROM app.b010_payment_contexts ctx
    JOIN public.auth_sessions s ON s.id=ctx.session_id AND s.user_id=ctx.actor_id
    WHERE ctx.tx_id=txid_current() AND ctx.org_id=p_org AND ctx.lease_id=v_requirement.lease_id
      AND ctx.actor_id=auth.uid() AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp()
      AND (ctx.role IN ('admin','manager','accountant') OR
        (ctx.role='owner' AND app.b062_owner_admitted(p_org,current_setting('app.env',true),ctx.session_id)
          AND EXISTS (SELECT 1 FROM app.m176_lease_collector(p_org,ctx.lease_id) lc
            JOIN public.contacts c ON c.org_id=p_org AND c.id=lc.owner_contact_id
            JOIN public.leases l ON l.org_id=p_org AND l.id=ctx.lease_id
            JOIN public.properties pr ON pr.org_id=l.org_id AND pr.id=l.property_id
            JOIN public.property_owners po ON po.org_id=l.org_id AND po.property_id=l.property_id AND po.owner_contact_id=c.id
            JOIN public.organizations o ON o.id=l.org_id
            WHERE lc.collector='owner' AND c.user_id=auth.uid() AND c.is_owner AND c.archived_at IS NULL
              AND pr.archived_at IS NULL
              AND po.effective_from<=(clock_timestamp() AT TIME ZONE o.timezone)::date
              AND (po.effective_to IS NULL OR po.effective_to>(clock_timestamp() AT TIME ZONE o.timezone)::date))))) THEN
    RAISE EXCEPTION 'Payment result unavailable' USING ERRCODE='42501';
  END IF;

  -- No ON CONFLICT reuse, unlike the ordinary emitter: a second payment_rejected event for one payment needs
  -- rejected -> submitted, which payment_results_v2 refuses, so a 23505 here means a real fault (fail closed).
  INSERT INTO app.b010_source_events(
    org_id,lease_id,payment_id,kind,occurrence_key,actor_id,
    dedupe_key,source,triggered_by_user_id
  ) VALUES (
    v_requirement.org_id,v_requirement.lease_id,v_requirement.payment_id,
    v_requirement.kind,v_requirement.kind,v_requirement.actor_id,
    'payment:' || v_requirement.payment_id::text || ':' || v_requirement.kind,
    'payment_result_in_app_only',v_requirement.actor_id
  ) RETURNING id INTO v_event;

  -- Preserve legacy behavior when the new item is OFF. Capture only from the
  -- same validated context, never from a request parameter or today's role.
  IF app.b062_enabled(p_org) THEN
    SELECT ctx.role INTO STRICT v_role FROM app.b010_payment_contexts ctx
      WHERE ctx.tx_id=txid_current() AND ctx.org_id=p_org AND ctx.lease_id=v_requirement.lease_id
        AND ctx.actor_id=auth.uid();
    INSERT INTO app.b062_rejection_actors(org_id,payment_id,source_id,actor_id,actor_role)
      VALUES(p_org,p_payment,v_event,v_requirement.actor_id,v_role);
  END IF;
  UPDATE app.b010_payment_requirements SET event_id=v_event
    WHERE tx_id=txid_current() AND org_id=p_org AND payment_id=p_payment
      AND kind='payment_rejected' AND actor_id=auth.uid();
  RETURN v_event;
END $$;
REVOKE ALL ON FUNCTION app.b010_emit_quiet_rejection(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b010_emit_quiet_rejection(uuid,uuid) TO authenticated;


-- AC6: the existing B-010 emitter remains confirm-only for owners and is
-- unchanged. The new entry uses a private, transaction/payment-bound marker
-- in the already-cleaned B-010 context before the status update.
ALTER TABLE app.b010_payment_contexts ADD COLUMN b062_quiet_confirm_payment uuid;

CREATE FUNCTION app.b062_prepare_confirm(p_org uuid,p_live uuid,p_env text,p_session uuid,p_payment uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 IF p_live IS NULL OR app.b062_owner_admitted(p_org,p_env,p_session,p_live) IS NOT TRUE OR NOT EXISTS (
   SELECT 1 FROM app.b062_pending_reports(p_org,p_live,p_env,p_session,p_payment)
 ) THEN RAISE EXCEPTION 'Payment result unavailable' USING ERRCODE='42501'; END IF;
 UPDATE app.b010_payment_contexts ctx SET b062_quiet_confirm_payment=p_payment
 FROM public.payments p WHERE p.org_id=p_org AND p.id=p_payment AND p.status='submitted'
   AND ctx.tx_id=txid_current() AND ctx.org_id=p.org_id AND ctx.lease_id=p.lease_id
   AND ctx.actor_id=auth.uid() AND ctx.session_id=p_session AND ctx.role='owner';
 IF NOT FOUND THEN RAISE EXCEPTION 'Payment result unavailable' USING ERRCODE='42501'; END IF;
 -- The setting is a cheap hint only, never authority. The hook independently
 -- requires the private context with the exact transaction/actor/payment.
 PERFORM set_config('app.b062_quiet_confirm_payment',p_payment::text,true);
END $$;
REVOKE ALL ON FUNCTION app.b062_prepare_confirm(uuid,uuid,text,uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b062_prepare_confirm(uuid,uuid,text,uuid,uuid) TO service_role;

CREATE FUNCTION app.b062_emit_quiet_confirmation(p_org uuid,p_payment uuid) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE r app.b010_payment_requirements; e uuid;
BEGIN
 SELECT * INTO r FROM app.b010_payment_requirements
  WHERE tx_id=txid_current() AND org_id=p_org AND payment_id=p_payment AND kind='payment_confirmed'
   AND actor_id=auth.uid() AND event_id IS NULL;
 IF NOT FOUND OR NOT EXISTS (
  SELECT 1 FROM app.b010_payment_contexts ctx WHERE ctx.tx_id=txid_current()
   AND ctx.org_id=p_org AND ctx.lease_id=r.lease_id AND ctx.actor_id=auth.uid() AND ctx.role='owner'
   AND ctx.b062_quiet_confirm_payment=p_payment
   AND app.b062_owner_admitted(p_org,current_setting('app.env',true),ctx.session_id)
 ) THEN RAISE EXCEPTION 'Payment result unavailable' USING ERRCODE='42501'; END IF;
 INSERT INTO app.b010_source_events(org_id,lease_id,payment_id,kind,occurrence_key,actor_id,dedupe_key,source,triggered_by_user_id)
 VALUES(r.org_id,r.lease_id,r.payment_id,r.kind,r.kind,r.actor_id,
   'payment:'||r.payment_id::text||':'||r.kind,'payment_result_in_app_only',r.actor_id) RETURNING id INTO e;
 UPDATE app.b010_payment_requirements SET event_id=e
  WHERE tx_id=txid_current() AND org_id=p_org AND payment_id=p_payment AND kind=r.kind AND actor_id=auth.uid();
 RETURN e;
END $$;
REVOKE ALL ON FUNCTION app.b062_emit_quiet_confirmation(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b062_emit_quiet_confirmation(uuid,uuid) TO service_role;

-- Fail closed if the reserved B120-F1 migration changes this hook before
-- B062 lands; reconcile this exact preimage rather than overwriting its body.
DO $$
BEGIN
 IF (SELECT encode(sha256(convert_to(prosrc,'UTF8')),'hex') FROM pg_catalog.pg_proc
     WHERE oid='app.b120_source_hook()'::regprocedure) IS DISTINCT FROM '9648eaf3581bcae8a364a69325dabd2645a61d6b374a6ab1ba82f5c5de1e12ef' THEN
   RAISE EXCEPTION 'B062 B120 preimage changed' USING ERRCODE='23514';
 END IF;
END $$;
CREATE OR REPLACE FUNCTION app.b120_source_hook() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 -- OWN-38-AC6: only a payment-specific, admitted B-010 context can suppress
 -- the automatic handoff. No caller-controlled delivery setting.
 IF TG_TABLE_NAME='payments' THEN
   IF NEW.status='confirmed' AND current_setting('app.b062_quiet_confirm_payment',true)=NEW.id::text THEN
    IF EXISTS (
      SELECT 1 FROM app.b010_payment_contexts ctx
      WHERE ctx.tx_id=txid_current() AND ctx.org_id=NEW.org_id AND ctx.lease_id=NEW.lease_id
        AND ctx.actor_id=auth.uid() AND ctx.role='owner' AND ctx.b062_quiet_confirm_payment=NEW.id
   ) THEN RETURN NULL; END IF;
   END IF;
 END IF;
 -- Cheap read-only rejection before opening the source isolation savepoint (amendment 8).
 IF app.b120_brand(NEW.org_id,current_setting('app.b120_env_v2',true)='true') IS NOT TRUE
 OR NOT (app.b120_enabled(NEW.org_id,current_setting('app.b120_env_v2',true)='true')
  OR app.b120_flag(NEW.org_id,'notification_center_v2')) THEN RETURN NULL; END IF;
 BEGIN
  IF TG_TABLE_NAME='payments' THEN
   IF NEW.status='confirmed' AND (TG_OP='INSERT' OR OLD.status IS DISTINCT FROM NEW.status) THEN
    PERFORM app.b120_emit(NEW.org_id,TG_TABLE_NAME,NEW.id,current_setting('app.b120_env_v2',true)='true'); END IF;
  ELSIF TG_TABLE_NAME='repair_vendor_jobs' THEN
   IF NEW.sharing_approved_at IS NOT NULL AND (TG_OP='INSERT' OR OLD.sharing_approved_at IS NULL) THEN
    PERFORM app.b120_emit(NEW.org_id,TG_TABLE_NAME,NEW.id,current_setting('app.b120_env_v2',true)='true'); END IF;
  ELSIF TG_TABLE_NAME='invitations' THEN
   IF NEW.status='accepted' AND (TG_OP='INSERT' OR OLD.status IS DISTINCT FROM NEW.status) THEN
    PERFORM app.b120_emit(NEW.org_id,TG_TABLE_NAME,NEW.id,current_setting('app.b120_env_v2',true)='true'); END IF;
  ELSIF TG_TABLE_NAME='b117_report_changes' THEN
   PERFORM app.b120_emit(NEW.org_id,TG_TABLE_NAME,NEW.payment_id,current_setting('app.b120_env_v2',true)='true');
  ELSE
   PERFORM app.b120_emit(NEW.org_id,TG_TABLE_NAME,NEW.id,current_setting('app.b120_env_v2',true)='true');
  END IF;
 EXCEPTION WHEN query_canceled OR OTHERS THEN RAISE LOG 'b120_source_skip sqlstate=%',SQLSTATE;
 END;
 RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION app.b120_source_hook() FROM PUBLIC,anon,authenticated,service_role;
COMMIT;
