-- MGT-169 / TEN-53-AC7, CoS 2026-12-09: quiet rejection under payment_results_v2.
-- Use the existing B-010 source metadata (no schema/flag change). A quiet source
-- is never eligible for B-037 discovery or claim, including after a brand rollback.
-- Ordinary payment result emission is unchanged; no rows are changed at migration time.
BEGIN;
SET LOCAL lock_timeout='2s';

-- Prevent an intervening migration from being silently overwritten.
DO $$
BEGIN
  IF (SELECT encode(sha256(convert_to(prosrc,'UTF8')),'hex') FROM pg_catalog.pg_proc
      WHERE oid='app.b037_pending(timestamptz,integer)'::regprocedure) IS DISTINCT FROM 'c3530ac242266448d76f17a2e1a5c00617deb75c39d190bde60df3848b979894'
    OR (SELECT encode(sha256(convert_to(prosrc,'UTF8')),'hex') FROM pg_catalog.pg_proc
      WHERE oid='app.b037_claim(uuid,uuid,timestamptz)'::regprocedure) IS DISTINCT FROM '6773bb7c8edaf2f6f415e84552377e327d7e4fd74db3382b7c81541e06fd6062' THEN
    RAISE EXCEPTION 'MGT-169 B-037 preimage changed' USING ERRCODE='23514';
  END IF;
END $$;

-- Narrow authenticated gateway: the same actor, session, lease and transition
-- requirement that authorize the ordinary emitter. Only a fresh rejected
-- transition of the pinned org can emit this in-app-only result. Never mutate
-- or reclassify an existing source, and never emit any other kind.
CREATE FUNCTION app.b010_emit_quiet_rejection(p_org uuid,p_payment uuid) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
  v_requirement app.b010_payment_requirements;
  v_event uuid;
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
      AND ctx.role IN ('admin','manager','accountant')) THEN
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

  UPDATE app.b010_payment_requirements SET event_id=v_event
    WHERE tx_id=txid_current() AND org_id=p_org AND payment_id=p_payment
      AND kind='payment_rejected' AND actor_id=auth.uid();
  RETURN v_event;
END $$;
REVOKE ALL ON FUNCTION app.b010_emit_quiet_rejection(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b010_emit_quiet_rejection(uuid,uuid) TO authenticated;

-- Latest B-136 discovery and claim bodies, preserving all existing filters and
-- behavior (including NULL legacy source metadata). Exclude quiet events before
-- even marking them evaluated: no claim, notification or fallback can exist.
CREATE OR REPLACE FUNCTION app.b037_pending(p_instant timestamptz,p_limit int DEFAULT 200) RETURNS TABLE(org_id uuid,event_id uuid)
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT e.org_id,e.id FROM app.b010_source_events e JOIN public.organizations o ON o.id=e.org_id
 WHERE p_instant IS NOT NULL AND p_limit BETWEEN 1 AND 200 AND o.environment='live'
  AND e.kind IN ('rent_due','rent_overdue','payment_confirmed','payment_rejected')
  AND e.source IS DISTINCT FROM 'payment_result_in_app_only'
  AND NOT EXISTS(SELECT 1 FROM unnest(ARRAY['line_platform','line_push','notification_delivery_v2','line_rent_push']) k(key)
   WHERE NOT EXISTS(SELECT 1 FROM public.platform_settings f WHERE f.key=k.key
    AND (o.feature_flags->k.key='true'::jsonb) IS TRUE AND (f.value->'enabled'='true'::jsonb) IS TRUE
    AND (jsonb_typeof(f.value->'allowed_org_ids')='array') IS TRUE
    AND (f.value->'allowed_org_ids' @> jsonb_build_array(o.id::text)) IS TRUE))
  AND CASE WHEN e.kind IN ('rent_due','rent_overdue') THEN
    EXISTS(SELECT 1 FROM pg_catalog.pg_timezone_names z WHERE z.name=o.timezone)
    AND e.local_date=(p_instant AT TIME ZONE (SELECT z.name FROM pg_catalog.pg_timezone_names z WHERE z.name=o.timezone))::date
   -- Bounded look-back: claims/marks are the cursor, so a missed run is caught up for 7 days.
   ELSE e.created_at>p_instant-interval '7 days' AND e.created_at<=p_instant+interval '1 day' END
  AND app.b136_owned_event(e.org_id,e.id) IS NOT TRUE
  AND NOT EXISTS(SELECT 1 FROM app.b037_rent_push_claims c WHERE c.org_id=e.org_id AND c.event_id=e.id)
  AND NOT EXISTS(SELECT 1 FROM app.b037_event_marks m WHERE m.org_id=e.org_id AND m.event_id=e.id)
 ORDER BY e.created_at,e.org_id,e.id LIMIT p_limit
$$;
REVOKE ALL ON FUNCTION app.b037_pending(timestamptz,int) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b037_pending(timestamptz,int) TO service_role;

CREATE OR REPLACE FUNCTION app.b037_claim(p_org uuid,p_event uuid,p_instant timestamptz)
RETURNS TABLE(claim_id uuid,notification_id uuid,recipient_contact_id uuid,state text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='2s' AS $$
DECLARE e app.b010_source_events%ROWTYPE; v_offset int:=0; v_reason text;
BEGIN
 IF p_org IS NULL OR p_event IS NULL OR p_instant IS NULL THEN RAISE EXCEPTION 'Invalid claim' USING ERRCODE='22023'; END IF;
 IF app.b037_enabled(p_org) IS NOT TRUE THEN RETURN; END IF;
 SELECT * INTO e FROM app.b010_source_events s WHERE s.id=p_event AND s.org_id=p_org
  AND s.kind IN ('rent_due','rent_overdue','payment_confirmed','payment_rejected')
  AND s.source IS DISTINCT FROM 'payment_result_in_app_only';
 IF NOT FOUND THEN RETURN; END IF;
 IF app.b136_owned_event(p_org,p_event) IS TRUE THEN RETURN; END IF;
 -- Committed events only: the producing transaction itself cannot claim.
 IF EXISTS(SELECT 1 FROM app.b010_source_events s WHERE s.id=p_event
   AND s.xmin=pg_catalog.xid(pg_catalog.pg_current_xact_id_if_assigned())) THEN
  RAISE EXCEPTION 'Source event not committed' USING ERRCODE='55000';
 END IF;
 -- Same order as B-010: lease, then invoice FOR UPDATE (serializes with legacy email_log claims).
 PERFORM 1 FROM public.leases l WHERE l.id=e.lease_id AND l.org_id=p_org FOR SHARE;
 IF e.invoice_id IS NOT NULL THEN PERFORM 1 FROM public.invoices i WHERE i.id=e.invoice_id AND i.org_id=p_org FOR UPDATE; END IF;
 IF e.payment_id IS NOT NULL THEN PERFORM 1 FROM public.payments p WHERE p.id=e.payment_id AND p.org_id=p_org FOR SHARE; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('b037:'||p_event::text,37));
 v_reason:=app.b037_event_reason(p_org,p_event,p_instant);
 IF v_reason='eligible' THEN
  IF e.invoice_id IS NOT NULL THEN
   SELECT e.local_date-i.due_date INTO v_offset FROM public.invoices i WHERE i.id=e.invoice_id AND i.org_id=p_org;
  END IF;
  INSERT INTO public.notifications(org_id,event_type,template_key,recipient_user_id,recipient_contact_id,lease_id,locale,
    payload,related_table,related_id,scheduled_for,dedupe_key)
  SELECT p_org,e.kind,'line.'||e.kind||'.v1',r.user_id,r.id,e.lease_id,CASE WHEN r.locale='en' THEN 'en' ELSE 'zh-TW' END,
    jsonb_build_object('source','b037','version',1,'offset',v_offset),
    CASE WHEN e.invoice_id IS NULL THEN 'payments' ELSE 'invoices' END,coalesce(e.invoice_id,e.payment_id),clock_timestamp(),
    'b037:'||p_event::text||':v1:'||r.id::text||':'||v_offset::text
  FROM (SELECT DISTINCT ct.id,ct.user_id,ct.locale FROM public.lease_parties lp
    JOIN public.contacts ct ON ct.id=lp.contact_id AND ct.org_id=lp.org_id
    WHERE lp.org_id=p_org AND lp.lease_id=e.lease_id AND lp.role IN ('primary','co_tenant')) r
  WHERE app.b037_recipient_reason(p_org,p_event,r.id)='eligible'
  ON CONFLICT (org_id,dedupe_key) DO NOTHING;
  INSERT INTO app.b037_rent_push_claims(org_id,event_id,kind,version,recipient_contact_id,reminder_offset,lease_id,notification_id)
  SELECT p_org,p_event,e.kind,1,n.recipient_contact_id,v_offset,e.lease_id,n.id FROM public.notifications n
  WHERE n.org_id=p_org AND n.dedupe_key='b037:'||p_event::text||':v1:'||n.recipient_contact_id::text||':'||v_offset::text
  ON CONFLICT DO NOTHING;
 END IF;
 IF NOT EXISTS(SELECT 1 FROM app.b037_rent_push_claims c WHERE c.org_id=p_org AND c.event_id=p_event) THEN
  INSERT INTO app.b037_event_marks(org_id,event_id,reason)
  VALUES(p_org,p_event,CASE WHEN v_reason='eligible' THEN 'no_recipient' ELSE v_reason END) ON CONFLICT DO NOTHING;
 END IF;
 RETURN QUERY SELECT c.claim_id,c.notification_id,c.recipient_contact_id,c.state FROM app.b037_rent_push_claims c
  WHERE c.org_id=p_org AND c.event_id=p_event ORDER BY c.recipient_contact_id;
END $$;
REVOKE ALL ON FUNCTION app.b037_claim(uuid,uuid,timestamptz) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b037_claim(uuid,uuid,timestamptz) TO service_role;

COMMIT;
