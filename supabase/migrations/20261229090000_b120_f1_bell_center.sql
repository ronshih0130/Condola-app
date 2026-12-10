-- B120-F1 / PLT-55-AC5, OWN-29 and J7.5: Design ruling 2026-12-09.
-- Bell admission depends on the effective center and existing brand check, not outbound.
-- Payment confirmation already has its B010/neutral center row; keep its duplicate guard.
-- b120_emit, b120_enabled, b120_pending and outbound eligibility are unchanged.
-- VEN-16: a dispatch admitted for a not-yet-claimed vendor contact remains openable
-- by its later authorized B026 account; it is not a new bell or outbound recipient.
-- Supersedes the header note in 20261209090000_j7_report_notice.sql that bells are gated by
-- handoff_notifications_v3: after this migration only LINE/Email handoff depends on v3.
-- No backfill: events admitted before this migration with center ON and v3 OFF keep no bell.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';
-- Pin the latest body (B119 vendor notice; J7 does not replace this helper).
DO $b120_f1_preflight$
BEGIN
 IF (SELECT md5(p.prosrc) FROM pg_proc p WHERE p.oid='app.b120_bell_emit(uuid,uuid,boolean)'::regprocedure)
  IS DISTINCT FROM '05ecaeeb66da4dc450e25ac38b13b0e9' THEN RAISE EXCEPTION 'B120-F1 preflight: app.b120_bell_emit changed' USING ERRCODE='23514'; END IF;
 IF (SELECT md5(p.prosrc) FROM pg_proc p WHERE p.oid='app.b120_recipient_current(uuid,uuid,boolean,boolean)'::regprocedure)
  IS DISTINCT FROM 'b5c9e8288bfba041fd3e428ef26ecdcc' THEN RAISE EXCEPTION 'B120-F1 preflight: app.b120_recipient_current changed' USING ERRCODE='23514'; END IF;
END $b120_f1_preflight$;

CREATE OR REPLACE FUNCTION app.b120_bell_emit(p_org uuid,p_event uuid,p_env_v2 boolean) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE e app.b120_handoff_events; v_recipient app.b120_handoff_recipients; ce uuid;j uuid;
BEGIN
 IF app.b120_brand(p_org,p_env_v2) IS NOT TRUE
 OR NOT app.b120_flag(p_org,'notification_center_v2') THEN RETURN; END IF;
 SELECT * INTO e FROM app.b120_handoff_events WHERE org_id=p_org AND id=p_event AND created_tx_id=txid_current();
 IF NOT FOUND OR e.kind='payment_confirmed' THEN RETURN; END IF;
 IF e.kind='dispatch_assigned' THEN
  j:=e.source_id;
 ELSIF e.kind='vendor_time_confirmed' THEN
  SELECT a.repair_vendor_job_id INTO j FROM app.b088_time_responses tr JOIN app.b013_repair_appointments a
   ON a.org_id=tr.org_id AND a.id=tr.appointment_id WHERE tr.org_id=p_org AND tr.id=e.source_id;
  IF j IS NULL THEN RETURN; END IF;
 ELSIF e.kind='vendor_acceptance_recorded' THEN
  SELECT vendor_job_id INTO j FROM app.b119_vendor_acceptance_events WHERE org_id=p_org AND id=e.source_id AND kind='staff_proxy_accepted';
  IF j IS NULL THEN RETURN; END IF;
 END IF;
 INSERT INTO app.b028_center_events(org_id,kind,occurred_at,b120_event_id,ticket_id,job_id,b120_dispatch_owned)
 VALUES(p_org,CASE WHEN e.kind='dispatch_assigned' THEN 'vendor_job_assigned' ELSE e.kind END,
  e.admitted_at,e.id,CASE WHEN j IS NOT NULL THEN e.ticket_id END,j,e.kind='dispatch_assigned')
 ON CONFLICT (org_id,b120_event_id) DO NOTHING RETURNING id INTO ce;
 IF ce IS NULL THEN RETURN; END IF;
 FOR v_recipient IN SELECT * FROM app.b120_handoff_recipients WHERE org_id=p_org AND event_id=e.id LOOP
  IF v_recipient.persona='vendor' THEN
   INSERT INTO app.b028_center_recipients(org_id,event_id,persona,ticket_id,job_id,b120_recipient_id)
    VALUES(p_org,ce,'vendor_job',e.ticket_id,j,v_recipient.id) ON CONFLICT DO NOTHING;
  ELSIF v_recipient.principal_id IS NOT NULL THEN
   INSERT INTO app.b028_center_recipients(org_id,event_id,persona,principal_user_id,member_id,contact_id,b120_recipient_id)
    VALUES(p_org,ce,v_recipient.persona,v_recipient.principal_id,v_recipient.member_id,v_recipient.contact_id,v_recipient.id) ON CONFLICT DO NOTHING;
  END IF;
 END LOOP;
END $$;
-- This is an internal source-transaction helper, not a callable gateway.
REVOKE ALL ON FUNCTION app.b120_bell_emit(uuid,uuid,boolean) FROM PUBLIC,anon,authenticated,service_role;
-- Keep the J7 current-recipient reader and every source/actor/outbound check,
-- with only the VEN-16 late-account-claim exception above.
CREATE OR REPLACE FUNCTION app.b120_recipient_current(p_org uuid,p_recipient uuid,p_env_v2 boolean,p_outbound boolean) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE r app.b120_handoff_recipients;e app.b120_handoff_events;c public.contacts;permission text;v_principal uuid;
BEGIN
 IF (p_outbound AND NOT app.b120_enabled(p_org,p_env_v2)) OR app.b120_brand(p_org,p_env_v2) IS NOT TRUE THEN RETURN false; END IF;
 IF p_outbound AND NOT EXISTS(SELECT 1 FROM app.b120_handoff_deliveries d WHERE d.org_id=p_org AND d.recipient_id=p_recipient) THEN RETURN false; END IF;
 SELECT * INTO r FROM app.b120_handoff_recipients WHERE org_id=p_org AND id=p_recipient;
 IF NOT FOUND THEN RETURN false; END IF;
 SELECT * INTO e FROM app.b120_handoff_events WHERE org_id=p_org AND id=r.event_id;
 IF p_outbound AND e.admitted_at < (SELECT max(became_on_at) FROM app.b120_admission_epochs WHERE org_id=p_org) THEN RETURN false; END IF;
 IF e.actor_id IS NOT NULL AND r.principal_id=e.actor_id THEN RETURN false; END IF;
 IF r.persona='staff' THEN
  permission:=CASE WHEN e.kind='tenant_joined' THEN 'leases.edit' ELSE 'pay.record' END;
  IF NOT EXISTS(SELECT 1 FROM app.b120_staff(p_org,permission,e.ticket_id) s WHERE s.member_id=r.member_id AND s.user_id=r.principal_id)
  OR (p_outbound AND EXISTS(SELECT 1 FROM public.org_members m WHERE m.id=r.member_id AND m.email_prefs->r.preference_key='false'::jsonb))
  THEN RETURN false; END IF;
 ELSE
  SELECT * INTO c FROM public.contacts WHERE org_id=p_org AND id=r.contact_id AND archived_at IS NULL;
  IF NOT FOUND THEN RETURN false; END IF;
  v_principal:=app.b033_contact_user(c.org_id,c.id,r.persona);
  IF v_principal IS DISTINCT FROM r.principal_id THEN
   -- A dispatch is addressed to the vendor contact even before B026 account claim.
   -- Only its in-app bell can follow the subsequent authorized link to the SAME job.
   -- Never adopt a replacement for an already snapshotted user, or retarget delivery.
   IF (p_outbound IS FALSE AND r.persona='vendor' AND r.principal_id IS NULL
    AND e.kind='dispatch_assigned' AND e.source_table='repair_vendor_jobs'
    AND v_principal IS NOT NULL AND v_principal IS DISTINCT FROM e.actor_id
    AND app.b064_vendor_job_ok(p_org,v_principal,e.source_id)) IS NOT TRUE THEN RETURN false; END IF;
  END IF;
  IF p_outbound AND EXISTS(SELECT 1 FROM app.b120_handoff_preferences p WHERE p.org_id=p_org AND p.persona=r.persona
   AND (p.contact_id=r.contact_id OR (r.principal_id IS NOT NULL AND p.principal_id=r.principal_id))
   AND NOT CASE r.preference_key WHEN 'handoff_action' THEN p.handoff_action ELSE p.handoff_result END) THEN RETURN false; END IF;
  IF r.persona='tenant' AND (NOT c.is_tenant OR NOT EXISTS(SELECT 1 FROM public.lease_parties lp WHERE lp.org_id=p_org
   AND lp.lease_id=e.lease_id AND lp.contact_id=c.id AND lp.role IN ('primary','co_tenant'))) THEN RETURN false; END IF;
 END IF;
 IF e.kind='payment_confirmed' THEN
  RETURN app.b120_flag(p_org,'payment_results_v2') AND EXISTS(SELECT 1 FROM public.payments p WHERE p.org_id=p_org AND p.id=e.source_id AND p.status='confirmed' AND p.payer_contact_id=r.contact_id);
 ELSIF e.kind='handover_published' THEN
  RETURN app.b120_flag(p_org,'handover_records') AND EXISTS(SELECT 1 FROM app.handover_versions v
   WHERE v.org_id=p_org AND v.id=e.source_id AND NOT EXISTS(SELECT 1 FROM app.handover_versions n WHERE n.org_id=v.org_id AND n.record_id=v.record_id AND n.revision>v.revision));
 ELSIF e.kind='repair_approval_requested' THEN
  RETURN c.is_owner AND app.b120_flag(p_org,'repair_approvals') AND EXISTS(SELECT 1 FROM app.b013_estimate_versions v
   JOIN app.b013_estimate_heads h ON h.org_id=v.org_id AND h.ticket_id=v.ticket_id AND h.current_version_id=v.id
   JOIN public.property_owners po ON po.org_id=v.org_id AND po.id=v.designated_ownership_id AND po.owner_contact_id=r.contact_id
   WHERE v.org_id=p_org AND v.id=e.source_id AND v.designated_principal_id=r.principal_id AND v.requires_owner_decision
   AND po.effective_from <= (clock_timestamp() AT TIME ZONE (SELECT timezone FROM public.organizations WHERE id=p_org))::date
   AND (po.effective_to IS NULL OR po.effective_to > (clock_timestamp() AT TIME ZONE (SELECT timezone FROM public.organizations WHERE id=p_org))::date)
   AND NOT EXISTS(SELECT 1 FROM app.b013_estimate_decisions d WHERE d.org_id=v.org_id AND d.version_id=v.id));
 ELSIF e.kind IN ('dispatch_assigned','vendor_time_confirmed') THEN
  RETURN c.is_vendor AND app.vendor_dispatch_enabled(p_org)
   AND (e.kind<>'vendor_time_confirmed' OR app.b088_enabled(p_org,p_env_v2))
   AND EXISTS(SELECT 1 FROM public.repair_vendor_jobs j
   JOIN public.maintenance_tickets t ON t.org_id=j.org_id AND t.id=j.ticket_id
   WHERE j.org_id=p_org AND j.ticket_id=e.ticket_id AND j.vendor_contact_id=r.contact_id AND j.active
   AND j.revoked_at IS NULL AND j.expires_at>clock_timestamp() AND j.sharing_approved_at IS NOT NULL
   AND j.scope='case_collaboration' AND t.assigned_vendor_contact_id=r.contact_id AND t.status NOT IN ('closed','cancelled')
   AND ((e.kind='dispatch_assigned' AND j.id=e.source_id) OR EXISTS(SELECT 1 FROM app.b088_time_responses tr
    JOIN app.b013_repair_appointments a ON a.org_id=tr.org_id AND a.id=tr.appointment_id
    JOIN app.b013_estimate_heads h ON h.org_id=a.org_id AND h.ticket_id=a.ticket_id AND h.current_version_id=a.version_id
    WHERE tr.org_id=p_org AND tr.id=e.source_id AND tr.response='accepted' AND a.repair_vendor_job_id=j.id
    AND NOT EXISTS(SELECT 1 FROM app.b013_repair_appointments newer WHERE newer.org_id=a.org_id
     AND newer.ticket_id=a.ticket_id AND newer.event_kind='vendor_proposed' AND newer.occurred_at>a.occurred_at))));
 ELSIF e.kind='vendor_acceptance_recorded' THEN
  RETURN r.persona='vendor' AND c.is_vendor AND app.vendor_dispatch_enabled(p_org)
   AND EXISTS(SELECT 1 FROM public.repair_vendor_jobs j
   JOIN public.maintenance_tickets t ON t.org_id=j.org_id AND t.id=j.ticket_id
   WHERE j.org_id=p_org AND j.ticket_id=e.ticket_id AND j.vendor_contact_id=r.contact_id AND j.active
   AND j.revoked_at IS NULL AND j.expires_at>clock_timestamp() AND j.sharing_approved_at IS NOT NULL
   AND j.scope='case_collaboration' AND t.assigned_vendor_contact_id=r.contact_id AND t.status NOT IN ('closed','cancelled')
   AND EXISTS(SELECT 1 FROM app.b119_vendor_acceptance_events a
    JOIN app.b105_vendor_job_decisions d ON d.org_id=a.org_id AND d.vendor_job_id=a.vendor_job_id AND d.ticket_id=a.ticket_id
    WHERE a.org_id=p_org AND a.id=e.source_id AND a.kind='staff_proxy_accepted' AND a.vendor_job_id=j.id
     AND a.ticket_id=j.ticket_id AND a.vendor_contact_id=r.contact_id
     AND d.decision='accepted' AND d.acceptance_origin='staff_proxy' AND d.superseded_at IS NULL AND d.proxy_event_id=a.id));
 ELSIF e.kind='report_version_recorded' THEN
  -- J7 step 5: the report is still issued to this owner contact, and the owner still owns one of its properties.
  RETURN NOT p_outbound AND r.persona='owner' AND c.is_owner AND r.principal_id IS NOT NULL
   AND app.j7_report_property(p_org,app.j7_report_statement(p_org,e.source_table,e.source_id),r.contact_id) IS NOT NULL;
 ELSIF e.kind IN ('payment_report_edited','payment_report_withdrawn') THEN
  RETURN EXISTS(SELECT 1 FROM app.b117_report_changes x WHERE x.org_id=p_org AND x.payment_id=e.source_id AND x.actor_id=e.actor_id);
 ELSIF e.kind='tenant_joined' THEN
  RETURN CASE WHEN e.source_table='invitations' THEN EXISTS(SELECT 1 FROM public.invitations i WHERE i.org_id=p_org AND i.id=e.source_id AND i.status='accepted' AND i.accepted_by=e.actor_id)
  ELSE EXISTS(SELECT 1 FROM app.unit_bindings b WHERE b.org_id=p_org AND b.id=e.source_id AND b.status IN ('pending','lease_linked') AND b.user_id=e.actor_id) END;
 END IF;
 RETURN false;
END $$;
REVOKE ALL ON FUNCTION app.b120_recipient_current(uuid,uuid,boolean,boolean) FROM PUBLIC,anon,authenticated,service_role;
COMMIT;
