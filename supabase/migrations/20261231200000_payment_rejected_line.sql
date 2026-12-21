-- TEN-53-AC7 / PLT-55-AC1, Ron 2026-12-13: tenant staff-rejection result via B120.
-- The stored rejected bill row supplies the approved sentence's month; no guessed month.
-- Keep the existing neutral bell and B037 quiet-source exclusions. No backfill or flag activation.
BEGIN;
SET LOCAL lock_timeout='5s';

DO $preflight$
BEGIN
 IF (SELECT md5(p.prosrc) FROM pg_catalog.pg_proc p WHERE p.oid='app.b120_emit(uuid,text,uuid,boolean)'::regprocedure)
   IS DISTINCT FROM '8b096ddd13f0d970a7405e2027879001' THEN
  RAISE EXCEPTION 'payment-rejected LINE preflight: app.b120_emit changed' USING ERRCODE='23514';
 END IF;
 IF (SELECT md5(p.prosrc) FROM pg_catalog.pg_proc p WHERE p.oid='app.b120_bell_emit(uuid,uuid,boolean)'::regprocedure)
   IS DISTINCT FROM '32bd1aa1647041536502a22cd2e3469b' THEN
  RAISE EXCEPTION 'payment-rejected LINE preflight: app.b120_bell_emit changed' USING ERRCODE='23514';
 END IF;
 IF (SELECT md5(p.prosrc) FROM pg_catalog.pg_proc p WHERE p.oid='app.b120_recipient_current(uuid,uuid,boolean,boolean)'::regprocedure)
   IS DISTINCT FROM '003ad4e11c155503e69d3250a87a2aa2' THEN
  RAISE EXCEPTION 'payment-rejected LINE preflight: app.b120_recipient_current changed' USING ERRCODE='23514';
 END IF;
 IF (SELECT md5(p.prosrc) FROM pg_catalog.pg_proc p WHERE p.oid='app.b120_deliverable(uuid,uuid,boolean)'::regprocedure)
   IS DISTINCT FROM 'd8b6188b9f64b36a57ed9d6de7895ff8' THEN
  RAISE EXCEPTION 'payment-rejected LINE preflight: app.b120_deliverable changed' USING ERRCODE='23514';
 END IF;
 IF (SELECT md5(p.prosrc) FROM pg_catalog.pg_proc p WHERE p.oid='app.b120_context(uuid,uuid,boolean)'::regprocedure)
   IS DISTINCT FROM 'c3a9b34f7bc27a9affdb200510fa16da' THEN
  RAISE EXCEPTION 'payment-rejected LINE preflight: app.b120_context changed' USING ERRCODE='23514';
 END IF;
 IF (SELECT md5(p.prosrc) FROM pg_catalog.pg_proc p WHERE p.oid='app.b120_source_hook()'::regprocedure)
   IS DISTINCT FROM '85cf0b4aeb272edab053f00e5d23c0ef' THEN
  RAISE EXCEPTION 'payment-rejected LINE preflight: app.b120_source_hook changed' USING ERRCODE='23514';
 END IF;
 IF (SELECT md5(p.prosrc) FROM pg_catalog.pg_proc p WHERE p.oid='app.b120_legacy_email_allowed(uuid,uuid,boolean)'::regprocedure)
   IS DISTINCT FROM '96b894796d8ff3629a821c6348674727' THEN
  RAISE EXCEPTION 'payment-rejected LINE preflight: app.b120_legacy_email_allowed changed' USING ERRCODE='23514';
 END IF;
END $preflight$;

ALTER TABLE app.b120_handoff_events DROP CONSTRAINT b120_handoff_events_kind_check;
ALTER TABLE app.b120_handoff_events ADD CONSTRAINT b120_handoff_events_kind_check CHECK(kind IN ('payment_confirmed','payment_rejected','handover_published','repair_approval_requested',
 'payment_report_edited','payment_report_withdrawn','tenant_joined','dispatch_assigned','vendor_time_confirmed','vendor_acceptance_recorded','report_version_recorded','vendor_case_reopened'));

CREATE OR REPLACE FUNCTION app.b120_emit(p_org uuid,p_source text,p_id uuid,p_env_v2 boolean) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE s record;k text;e uuid;l uuid;t uuid;u uuid;actor uuid;contact uuid;persona text;permission text;reopen_job uuid;
 dispatched public.repair_vendor_jobs; completion app.b097_completions; deferred_reopen boolean:=false;
BEGIN
 IF app.b120_brand(p_org,p_env_v2) IS NOT TRUE OR NOT
  (app.b120_enabled(p_org,p_env_v2) OR app.b120_flag(p_org,'notification_center_v2')) THEN RETURN NULL; END IF;
 IF p_source='payments' THEN
  SELECT * INTO s FROM public.payments WHERE org_id=p_org AND id=p_id AND (status='confirmed' OR (status='rejected' AND rejected_row_invoice_id IS NOT NULL));
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF s.status='rejected' AND (s.payer_contact_id IS NULL OR NOT app.b120_flag(p_org,'payment_results_v2')
   OR NOT app.b120_enabled(p_org,p_env_v2)) THEN RETURN NULL; END IF;
  k:=CASE WHEN s.status='rejected' THEN 'payment_rejected' ELSE 'payment_confirmed' END;l:=s.lease_id;contact:=s.payer_contact_id;persona:='tenant';actor:=auth.uid();
 ELSIF p_source='handover_versions' THEN
  SELECT * INTO s FROM app.handover_versions WHERE org_id=p_org AND id=p_id;
  IF NOT FOUND THEN RETURN NULL; END IF;
  k:='handover_published';l:=s.lease_id;actor:=s.created_by;persona:='tenant';
 ELSIF p_source='b013_estimate_versions' THEN
  SELECT * INTO s FROM app.b013_estimate_versions WHERE org_id=p_org AND id=p_id AND requires_owner_decision;
  IF NOT FOUND THEN RETURN NULL; END IF;
  k:='repair_approval_requested';t:=s.ticket_id;contact:=s.designated_contact_id;actor:=s.submitted_by;persona:='owner';
 ELSIF p_source='b117_report_changes' THEN
  SELECT c.*,p.lease_id INTO s FROM app.b117_report_changes c JOIN public.payments p ON p.org_id=c.org_id AND p.id=c.payment_id
  WHERE c.org_id=p_org AND c.payment_id=p_id;
  IF NOT FOUND THEN RETURN NULL; END IF;
  k:=CASE s.kind WHEN 'edit' THEN 'payment_report_edited' ELSE 'payment_report_withdrawn' END;
  l:=s.lease_id;actor:=s.actor_id;persona:='staff';permission:='pay.record';
 ELSIF p_source='repair_vendor_jobs' THEN
  SELECT j.* INTO s FROM public.repair_vendor_jobs j JOIN public.maintenance_tickets t ON t.org_id=j.org_id AND t.id=j.ticket_id
  WHERE j.org_id=p_org AND j.id=p_id AND j.active AND j.revoked_at IS NULL AND j.expires_at>clock_timestamp()
   AND j.scope='case_collaboration' AND j.sharing_approved_at IS NOT NULL AND j.vendor_contact_id=t.assigned_vendor_contact_id;
  IF NOT FOUND THEN RETURN NULL; END IF;
  k:='dispatch_assigned';t:=s.ticket_id;contact:=s.vendor_contact_id;persona:='vendor';actor:=auth.uid();
 ELSIF p_source='b097_completions' THEN
  SELECT c.ticket_id,c.reopened_by,j.id AS job_id,j.vendor_contact_id INTO s
  FROM app.b097_completions c
  JOIN public.maintenance_tickets mt ON mt.org_id=c.org_id AND mt.id=c.ticket_id
  JOIN public.repair_vendor_jobs j ON j.org_id=mt.org_id AND j.ticket_id=mt.id AND j.id=c.vendor_job_id
   AND j.vendor_contact_id=mt.assigned_vendor_contact_id
  JOIN public.contacts vc ON vc.org_id=j.org_id AND vc.id=j.vendor_contact_id
  WHERE c.org_id=p_org AND c.id=p_id AND c.reopened_at IS NOT NULL AND c.reopened_by=auth.uid()
   AND mt.status='in_progress' AND j.active AND j.revoked_at IS NULL AND j.expires_at>clock_timestamp()
   AND j.scope='case_collaboration' AND j.sharing_approved_at IS NOT NULL AND vc.is_vendor AND vc.archived_at IS NULL;
  IF NOT FOUND THEN RETURN NULL; END IF;
  k:='vendor_case_reopened';t:=s.ticket_id;contact:=s.vendor_contact_id;persona:='vendor';actor:=s.reopened_by;reopen_job:=s.job_id;
 ELSIF p_source='rm_reopen_dispatch' THEN
  IF NOT app.b120_flag(p_org,'notification_center_v2') OR NOT app.b105_enabled(p_org,p_env_v2)
   OR auth.uid() IS NULL THEN RETURN NULL; END IF;
  SELECT j.* INTO dispatched
  FROM public.repair_vendor_jobs j
  JOIN public.maintenance_tickets mt ON mt.org_id=j.org_id AND mt.id=j.ticket_id
  JOIN public.contacts vc ON vc.org_id=j.org_id AND vc.id=j.vendor_contact_id
  WHERE j.org_id=p_org AND j.id=p_id AND j.created_by=auth.uid()
   AND j.vendor_contact_id=mt.assigned_vendor_contact_id AND mt.status NOT IN ('closed','cancelled')
   AND j.active AND j.revoked_at IS NULL AND j.expires_at>clock_timestamp() AND j.scope='case_collaboration'
   AND vc.is_vendor AND vc.archived_at IS NULL;
  IF NOT FOUND THEN RETURN NULL; END IF;
  completion:=app.rm_reopen_for_job(dispatched);
  IF completion.id IS NULL OR completion.vendor_job_id=dispatched.id THEN RETURN NULL; END IF;
  -- Share approval still gates the current recipient read. The event identity
  -- is the original completion, so a later dispatch cannot add another bell.
  p_source:='b097_completions';p_id:=completion.id;deferred_reopen:=true;
  k:='vendor_case_reopened';t:=dispatched.ticket_id;contact:=dispatched.vendor_contact_id;
  persona:='vendor';actor:=completion.reopened_by;reopen_job:=dispatched.id;
 ELSIF p_source='b088_time_responses' THEN
  SELECT r.*,j.vendor_contact_id INTO s FROM app.b088_time_responses r
  JOIN app.b013_repair_appointments a ON a.org_id=r.org_id AND a.id=r.appointment_id
  JOIN public.repair_vendor_jobs j ON j.org_id=a.org_id AND j.id=a.repair_vendor_job_id
  WHERE r.org_id=p_org AND r.id=p_id AND r.response='accepted';
  IF NOT FOUND THEN RETURN NULL; END IF;
  k:='vendor_time_confirmed';t:=s.ticket_id;contact:=s.vendor_contact_id;persona:='vendor';actor:=s.actor_user_id;
 ELSIF p_source='b119_vendor_acceptance_events' THEN
  SELECT * INTO s FROM app.b119_vendor_acceptance_events WHERE org_id=p_org AND id=p_id AND kind='staff_proxy_accepted';
  IF NOT FOUND THEN RETURN NULL; END IF;
  k:='vendor_acceptance_recorded';t:=s.ticket_id;contact:=s.vendor_contact_id;persona:='vendor';actor:=s.actor_user_id;
 ELSIF p_source='owner_statements' THEN
  -- J7 step 5: version 1 of an owner report, when it is issued.
  SELECT * INTO s FROM public.owner_statements WHERE org_id=p_org AND id=p_id AND status='issued';
  IF NOT FOUND THEN RETURN NULL; END IF;
  k:='report_version_recorded';contact:=s.owner_contact_id;persona:='owner';actor:=s.issued_by;
 ELSIF p_source='b014_statement_versions' THEN
  -- J7 step 5: a regenerated version (2+) of an issued owner report.
  SELECT v.actor_user_id,st.owner_contact_id INTO s FROM app.b014_statement_versions v
  JOIN public.owner_statements st ON st.org_id=v.org_id AND st.id=v.statement_id
  WHERE v.org_id=p_org AND v.id=p_id AND v.version_no>=2 AND st.status='issued';
  IF NOT FOUND THEN RETURN NULL; END IF;
  k:='report_version_recorded';contact:=s.owner_contact_id;persona:='owner';actor:=s.actor_user_id;
 ELSIF p_source='invitations' THEN
  SELECT * INTO s FROM public.invitations WHERE org_id=p_org AND id=p_id AND kind='tenant' AND status='accepted';
  IF NOT FOUND THEN RETURN NULL; END IF;
  k:='tenant_joined';actor:=s.accepted_by;persona:='staff';permission:='leases.edit';
 ELSIF p_source='unit_bindings' THEN
  SELECT * INTO s FROM app.unit_bindings WHERE org_id=p_org AND id=p_id AND status IN ('pending','lease_linked');
  IF NOT FOUND THEN RETURN NULL; END IF;
  k:='tenant_joined';actor:=s.user_id;u:=s.unit_id;l:=s.lease_id;persona:='staff';permission:='leases.edit';
 ELSE RETURN NULL; -- NOT BUILT / needs-copy sources are deliberately unregistered.
 END IF;
 INSERT INTO app.b120_handoff_events(org_id,kind,source_table,source_id,actor_id,lease_id,ticket_id,unit_id,reopen_job_id)
 VALUES(p_org,k,p_source,p_id,actor,l,t,u,reopen_job) ON CONFLICT DO NOTHING RETURNING id INTO e;
 IF e IS NULL THEN RETURN NULL; END IF; -- replay never adds newly authorized recipients
 IF persona='staff' THEN
  INSERT INTO app.b120_handoff_recipients(org_id,event_id,persona,member_id,member_org_id,principal_id,preference_key)
  SELECT p_org,e,'staff',m.member_id,(SELECT om.org_id FROM public.org_members om WHERE om.id=m.member_id),m.user_id,'handoff_result' FROM app.b120_staff(p_org,permission,t) m
  WHERE m.user_id IS DISTINCT FROM actor ON CONFLICT DO NOTHING;
 ELSE
  INSERT INTO app.b120_handoff_recipients(org_id,event_id,persona,contact_id,principal_id,preference_key)
  SELECT DISTINCT ON(coalesce(app.b033_contact_user(c.org_id,c.id,persona),c.id)) p_org,e,persona,c.id,app.b033_contact_user(c.org_id,c.id,persona),
   CASE WHEN k IN ('payment_confirmed','payment_rejected','vendor_time_confirmed','vendor_acceptance_recorded','report_version_recorded') THEN 'handoff_result' ELSE 'handoff_action' END
  FROM public.contacts c WHERE c.org_id=p_org AND c.archived_at IS NULL AND (actor IS NULL OR app.b033_contact_user(c.org_id,c.id,persona) IS DISTINCT FROM actor)
  AND ((persona='vendor' AND c.is_vendor AND c.id=contact) OR (persona='owner' AND c.is_owner AND c.id=contact) OR (persona='tenant' AND c.is_tenant
   AND (contact IS NULL OR c.id=contact) AND EXISTS(SELECT 1 FROM public.lease_parties lp WHERE lp.org_id=p_org
    AND lp.lease_id=l AND lp.contact_id=c.id AND lp.role IN ('primary','co_tenant'))))
  ORDER BY coalesce(app.b033_contact_user(c.org_id,c.id,persona),c.id),c.id ON CONFLICT DO NOTHING;
 END IF;
 INSERT INTO app.b120_handoff_deliveries(org_id,recipient_id)
 SELECT p_org,r.id FROM app.b120_handoff_recipients r WHERE r.event_id=e AND app.b120_enabled(p_org,p_env_v2)
  AND NOT deferred_reopen
  AND k<>'report_version_recorded'; -- J7 step 5: bell-only, never LINE or Email (not a PLT-55-AC1 row)
 PERFORM app.b120_bell_emit(p_org,e,p_env_v2);
 RETURN e;
END $$;
REVOKE ALL ON FUNCTION app.b120_emit(uuid,text,uuid,boolean) FROM PUBLIC,anon,authenticated,service_role;

CREATE OR REPLACE FUNCTION app.b120_bell_emit(p_org uuid,p_event uuid,p_env_v2 boolean) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE e app.b120_handoff_events; v_recipient app.b120_handoff_recipients; ce uuid;j uuid;
BEGIN
 IF app.b120_brand(p_org,p_env_v2) IS NOT TRUE
 OR NOT app.b120_flag(p_org,'notification_center_v2') THEN RETURN; END IF;
 SELECT * INTO e FROM app.b120_handoff_events WHERE org_id=p_org AND id=p_event AND created_tx_id=txid_current();
 IF NOT FOUND OR e.kind IN ('payment_confirmed','payment_rejected') THEN RETURN; END IF;
 IF e.kind='dispatch_assigned' THEN
  j:=e.source_id;
 ELSIF e.kind='vendor_case_reopened' THEN
  j:=e.reopen_job_id;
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
REVOKE ALL ON FUNCTION app.b120_bell_emit(uuid,uuid,boolean) FROM PUBLIC,anon,authenticated,service_role;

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
  IF e.kind='vendor_case_reopened' AND v_principal IS DISTINCT FROM r.principal_id THEN
   -- A previously unclaimed contact may follow only its original job into the B064 center.
   IF (p_outbound IS FALSE AND r.persona='vendor' AND r.principal_id IS NULL
    AND e.source_table='b097_completions' AND v_principal IS NOT NULL AND v_principal IS DISTINCT FROM e.actor_id
    AND app.b064_vendor_job_ok(p_org,v_principal,e.reopen_job_id)) IS NOT TRUE THEN RETURN false; END IF;
  ELSIF v_principal IS DISTINCT FROM r.principal_id THEN
   -- A dispatch is addressed to the vendor contact even before B026 account claim.
   -- Only its in-app bell can follow the subsequent authorized link to the SAME job.
   -- Never adopt a replacement for an already snapshotted user, or retarget delivery.
   IF (p_outbound IS FALSE AND r.persona='vendor' AND r.principal_id IS NULL
    AND e.kind='dispatch_assigned' AND e.source_table='repair_vendor_jobs'
    AND v_principal IS NOT NULL AND v_principal IS DISTINCT FROM e.actor_id
    AND app.b064_vendor_job_ok(p_org,v_principal,e.source_id)) IS NOT TRUE THEN RETURN false; END IF;
  END IF;
  IF p_outbound AND EXISTS(SELECT 1 FROM app.b120_handoff_preferences p WHERE p.org_id=p_org AND p.persona=r.persona
   AND p.contact_id=r.contact_id
   AND NOT CASE r.preference_key WHEN 'handoff_action' THEN p.handoff_action ELSE p.handoff_result END) THEN RETURN false; END IF;
  IF r.persona='tenant' AND (NOT c.is_tenant OR NOT EXISTS(SELECT 1 FROM public.lease_parties lp WHERE lp.org_id=p_org
   AND lp.lease_id=e.lease_id AND lp.contact_id=c.id AND lp.role IN ('primary','co_tenant'))) THEN RETURN false; END IF;
 END IF;
 IF e.kind='payment_confirmed' THEN
  RETURN app.b120_flag(p_org,'payment_results_v2') AND EXISTS(SELECT 1 FROM public.payments p WHERE p.org_id=p_org AND p.id=e.source_id AND p.status='confirmed' AND p.payer_contact_id=r.contact_id);
 ELSIF e.kind='payment_rejected' THEN
  RETURN app.b120_flag(p_org,'payment_results_v2') AND EXISTS(
   SELECT 1 FROM public.payments p WHERE p.org_id=p_org AND p.id=e.source_id
    AND p.status='rejected' AND p.payer_contact_id=r.contact_id AND p.rejected_row_invoice_id IS NOT NULL);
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
 ELSIF e.kind='vendor_case_reopened' THEN
  RETURN r.persona='vendor' AND c.is_vendor AND app.vendor_dispatch_enabled(p_org)
   AND EXISTS(SELECT 1 FROM public.repair_vendor_jobs j
    JOIN public.maintenance_tickets t ON t.org_id=j.org_id AND t.id=j.ticket_id
    WHERE j.org_id=p_org AND j.ticket_id=e.ticket_id AND j.id=e.reopen_job_id AND j.vendor_contact_id=r.contact_id
     AND j.active AND j.revoked_at IS NULL AND j.expires_at>clock_timestamp() AND j.sharing_approved_at IS NOT NULL
     AND j.scope='case_collaboration' AND t.assigned_vendor_contact_id=r.contact_id AND t.status NOT IN ('closed','cancelled'));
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

CREATE OR REPLACE FUNCTION app.b120_deliverable(p_org uuid,p_recipient uuid,p_env_v2 boolean) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE r app.b120_handoff_recipients;e app.b120_handoff_events;s record;
 locale text;email text;company text;required text[]:='{}';channel uuid;
BEGIN
 IF NOT app.b120_authorized(p_org,p_recipient,p_env_v2) THEN RETURN false; END IF;
 IF NOT EXISTS(SELECT 1 FROM app.b120_handoff_deliveries d WHERE d.org_id=p_org AND d.recipient_id=p_recipient
  AND d.status IN ('pending','email','sent')) THEN RETURN false; END IF;
 SELECT * INTO r FROM app.b120_handoff_recipients WHERE org_id=p_org AND id=p_recipient;
 SELECT * INTO e FROM app.b120_handoff_events WHERE org_id=p_org AND id=r.event_id;
 SELECT name INTO company FROM public.organizations WHERE id=p_org;
 IF r.persona='staff' THEN
  SELECT coalesce(p.locale,'zh-TW'),coalesce(nullif(u.email,''),nullif(p.email,'')) INTO locale,email
   FROM auth.users u LEFT JOIN public.profiles p ON p.id=u.id WHERE u.id=r.principal_id;
 ELSE
  SELECT coalesce(c.locale,'zh-TW'),nullif(c.email,'') INTO locale,email FROM public.contacts c WHERE c.org_id=p_org AND c.id=r.contact_id;
 END IF;
 IF locale IS DISTINCT FROM 'zh-TW' AND NOT (locale IS NOT DISTINCT FROM 'en' AND r.persona='tenant'
  AND e.kind IN ('payment_confirmed','payment_rejected')) THEN RETURN false; END IF;
 IF e.kind='payment_confirmed' THEN
  SELECT p.amount_minor,p.currency,min(i.period_start) AS period_start,
   count(DISTINCT to_char(i.period_start,'YYYY-MM')) AS months INTO s
   FROM public.payments p JOIN public.payment_allocations a ON a.org_id=p.org_id AND a.payment_id=p.id
   JOIN public.invoices i ON i.org_id=a.org_id AND i.id=a.invoice_id
   WHERE p.org_id=p_org AND p.id=e.source_id AND a.amount_minor>0 GROUP BY p.id,p.amount_minor,p.currency;
  IF NOT FOUND OR s.currency<>'TWD' OR s.period_start IS NULL OR s.months<>1
   OR s.amount_minor::text !~ '^[0-9]{1,20}$' THEN RETURN false; END IF;
  required:=ARRAY[company];
 ELSIF e.kind='payment_rejected' THEN
  SELECT i.period_start INTO s FROM public.payments p
  JOIN public.invoices i ON i.org_id=p.org_id AND i.id=p.rejected_row_invoice_id AND i.lease_id=p.lease_id
  WHERE p.org_id=p_org AND p.id=e.source_id AND p.status='rejected';
  IF NOT FOUND OR s.period_start IS NULL THEN RETURN false; END IF;
  required:=ARRAY[company];
 ELSIF e.kind='handover_published' THEN
  SELECT h.phase INTO s FROM app.handover_versions v JOIN app.handover_records h ON h.org_id=v.org_id AND h.id=v.record_id WHERE v.org_id=p_org AND v.id=e.source_id;
  IF NOT FOUND OR s.phase NOT IN ('move_in','move_out') THEN RETURN false; END IF;
  required:=ARRAY[company,s.phase];
 ELSIF e.kind='repair_approval_requested' THEN
  SELECT v.amount_minor,v.currency,p.name AS property,t.title INTO s FROM app.b013_estimate_versions v
   JOIN public.properties p ON p.org_id=v.org_id AND p.id=v.property_id
   JOIN public.maintenance_tickets t ON t.org_id=v.org_id AND t.id=v.ticket_id WHERE v.org_id=p_org AND v.id=e.source_id;
  IF NOT FOUND OR s.currency<>'TWD' OR s.amount_minor::text !~ '^[0-9]{1,20}$' THEN RETURN false; END IF;
  required:=ARRAY[s.property,s.title];
 ELSIF e.kind IN ('dispatch_assigned','vendor_time_confirmed','vendor_acceptance_recorded') THEN
  SELECT secret.token,p.address_display,p.timezone INTO s FROM public.repair_vendor_jobs j
   JOIN public.repair_vendor_secrets secret ON secret.job_id=j.id
   JOIN public.maintenance_tickets t ON t.org_id=j.org_id AND t.id=j.ticket_id
   JOIN public.properties p ON p.org_id=t.org_id AND p.id=t.property_id
   WHERE j.org_id=p_org AND j.ticket_id=e.ticket_id AND j.vendor_contact_id=r.contact_id AND j.active AND j.revoked_at IS NULL
    AND j.expires_at>clock_timestamp() AND j.scope='case_collaboration' AND j.sharing_approved_at IS NOT NULL
    AND t.assigned_vendor_contact_id=r.contact_id AND t.status NOT IN ('closed','cancelled')
    AND ((e.kind='dispatch_assigned' AND j.id=e.source_id) OR (e.kind='vendor_time_confirmed' AND EXISTS(
     SELECT 1 FROM app.b088_time_responses tr JOIN app.b013_repair_appointments a ON a.org_id=tr.org_id AND a.id=tr.appointment_id
     WHERE tr.org_id=p_org AND tr.id=e.source_id AND tr.response='accepted' AND a.repair_vendor_job_id=j.id))
    OR (e.kind='vendor_acceptance_recorded' AND EXISTS(SELECT 1 FROM app.b119_vendor_acceptance_events a
    JOIN app.b105_vendor_job_decisions d ON d.org_id=a.org_id AND d.vendor_job_id=a.vendor_job_id AND d.ticket_id=a.ticket_id
    WHERE a.org_id=p_org AND a.id=e.source_id AND a.kind='staff_proxy_accepted' AND a.vendor_job_id=j.id
     AND a.ticket_id=j.ticket_id AND a.vendor_contact_id=r.contact_id
     AND d.decision='accepted' AND d.acceptance_origin='staff_proxy' AND d.superseded_at IS NULL AND d.proxy_event_id=a.id)));
  IF NOT FOUND OR nullif(s.token,'') IS NULL OR s.token ~ '[\\#[:cntrl:]]' THEN RETURN false; END IF;
  IF e.kind='dispatch_assigned' THEN required:=ARRAY[company];
  ELSIF e.kind='vendor_acceptance_recorded' THEN
   -- The case label rides in the Email (B-129); it gets the same required/control check (Gemini B4 NIT 4).
   SELECT ARRAY[company,to_char(a.recorded_at AT TIME ZONE s.timezone,'YYYY-MM-DD'),t.title] INTO required
    FROM app.b119_vendor_acceptance_events a JOIN public.maintenance_tickets t ON t.org_id=a.org_id AND t.id=a.ticket_id
    WHERE a.org_id=p_org AND a.id=e.source_id;
  ELSE
   SELECT ARRAY[to_char(a.proposed_start AT TIME ZONE s.timezone,'YYYY-MM-DD'),
    to_char(a.proposed_start AT TIME ZONE s.timezone,'HH24:MI'),s.address_display] INTO required
    FROM app.b088_time_responses tr JOIN app.b013_repair_appointments a ON a.org_id=tr.org_id AND a.id=tr.appointment_id
    WHERE tr.org_id=p_org AND tr.id=e.source_id;
  END IF;
 ELSIF e.kind='vendor_case_reopened' THEN
  SELECT ARRAY[company,v.reopened_date,v.case_title] INTO required
   FROM app.rm_reopen_bell_vars(p_org,e.source_id) v
   JOIN public.repair_vendor_jobs j ON j.org_id=p_org AND j.ticket_id=e.ticket_id AND j.id=e.reopen_job_id
   JOIN public.repair_vendor_secrets secret ON secret.job_id=j.id
   WHERE nullif(secret.token,'') IS NOT NULL AND secret.token !~ '[\\#[:cntrl:]]';
  IF NOT FOUND THEN RETURN false; END IF;
 ELSIF e.kind='tenant_joined' THEN
  IF e.source_table='invitations' THEN
   SELECT c.display_name AS name,c.id INTO s FROM public.invitations i JOIN public.contacts c ON c.org_id=i.org_id AND c.id=i.contact_id WHERE i.org_id=p_org AND i.id=e.source_id;
  ELSE
   SELECT coalesce(c.display_name,b.entered_name,b.display_name) AS name,c.id INTO s FROM app.unit_bindings b
    LEFT JOIN public.contacts c ON c.org_id=b.org_id AND c.id=b.contact_id WHERE b.org_id=p_org AND b.id=e.source_id;
  END IF;
  IF NOT FOUND OR s.id IS NULL THEN RETURN false; END IF;
  required:=ARRAY[s.name];
 ELSIF e.kind IN ('payment_report_edited','payment_report_withdrawn') THEN
  IF NOT EXISTS(SELECT 1 FROM public.payments p WHERE p.org_id=p_org AND p.id=e.source_id AND p.paid_on IS NOT NULL) THEN RETURN false; END IF;
 ELSE RETURN false;
 END IF;
 -- Same required-value/control-character rule as renderB120Copy; no guessed copy.
 IF required IS NULL OR EXISTS(SELECT 1 FROM unnest(required) v WHERE nullif(v,'') IS NULL OR v ~ '[\x01-\x1f]') THEN RETURN false; END IF;
 IF locale='zh-TW' AND email IS NOT NULL AND app.b028_delivery_enabled(p_org) THEN RETURN true; END IF;
 IF r.persona='staff' OR NOT app.b033_push_enabled(p_org) OR NOT app.b033_portal_enabled(p_org,r.persona)
  OR (e.kind IN ('payment_confirmed','payment_rejected') AND NOT app.b120_flag(p_org,'line_rent_push'))
  OR (e.kind IN ('repair_approval_requested','vendor_time_confirmed','vendor_acceptance_recorded') AND NOT app.b120_flag(p_org,'line_repair_push'))
  OR (r.persona='vendor' AND NOT app.b120_flag(p_org,'line_dispatch_push')) THEN RETURN false; END IF;
 channel:=app.b033_selected_channel(p_org);
 RETURN EXISTS(SELECT 1 FROM public.line_account_links al JOIN public.line_channels ch ON ch.id=al.line_channel_id
  WHERE al.org_id=p_org AND al.contact_id=r.contact_id AND al.line_channel_id=channel AND al.persona=r.persona
   AND al.status='linked' AND al.unlinked_at IS NULL AND al.is_friend AND al.notification_opt_in
   AND nullif((SELECT cfg.liff_id FROM app.b033_liff_entry_config(p_org,r.persona) cfg),'') IS NOT NULL);
END $$;
REVOKE ALL ON FUNCTION app.b120_deliverable(uuid,uuid,boolean) FROM PUBLIC,anon,authenticated,service_role;

CREATE OR REPLACE FUNCTION app.b120_context(p_org uuid,p_recipient uuid,p_env_v2 boolean) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE r app.b120_handoff_recipients;e app.b120_handoff_events;d app.b120_handoff_deliveries;
 s record;company text;locale text;email text;vars jsonb:='{}';dest text;channel uuid;link uuid;liff text;n uuid;
BEGIN
 IF NOT app.b120_authorized(p_org,p_recipient,p_env_v2) THEN RETURN NULL; END IF;
 IF NOT app.b120_deliverable(p_org,p_recipient,p_env_v2) THEN
  PERFORM app.b120_withhold(p_org,p_recipient,p_env_v2);RETURN NULL;
 END IF;
 SELECT * INTO r FROM app.b120_handoff_recipients WHERE org_id=p_org AND id=p_recipient;
 SELECT * INTO e FROM app.b120_handoff_events WHERE org_id=p_org AND id=r.event_id;
 SELECT * INTO d FROM app.b120_handoff_deliveries WHERE org_id=p_org AND recipient_id=p_recipient FOR UPDATE;
 IF NOT FOUND OR d.status NOT IN ('pending','email') THEN RETURN NULL; END IF;
 UPDATE app.b120_handoff_deliveries SET attempted_at=clock_timestamp() WHERE claim_id=d.claim_id;
 SELECT name INTO company FROM public.organizations WHERE id=p_org;
 IF r.persona='staff' THEN
  SELECT coalesce(p.locale,'zh-TW'),coalesce(nullif(u.email,''),nullif(p.email,'')) INTO locale,email
  FROM auth.users u LEFT JOIN public.profiles p ON p.id=u.id WHERE u.id=r.principal_id;
 ELSE
  SELECT coalesce(c.locale,'zh-TW'),nullif(c.email,'') INTO locale,email FROM public.contacts c WHERE c.org_id=p_org AND c.id=r.contact_id;
 END IF;
 -- CoS 2026-12-19: v1 handoff Email copy is zh-TW only, including LINE fallback and claim-time context.
 IF locale IS DISTINCT FROM 'zh-TW' THEN email:=NULL; END IF;
 IF e.kind='payment_confirmed' THEN
  -- Bill period, not the date the tenant happened to pay. A multi-month allocation
  -- cannot truthfully use this singular-month approved sentence and stays unsent.
  SELECT p.amount_minor,p.currency,min(i.period_start) AS period_start,
   count(DISTINCT to_char(i.period_start,'YYYY-MM')) AS months INTO s
  FROM public.payments p JOIN public.payment_allocations a ON a.org_id=p.org_id AND a.payment_id=p.id
  JOIN public.invoices i ON i.org_id=a.org_id AND i.id=a.invoice_id
  WHERE p.org_id=p_org AND p.id=e.source_id AND a.amount_minor>0
  GROUP BY p.id,p.amount_minor,p.currency;
  vars:=jsonb_build_object('month',extract(month FROM s.period_start)::text,'amount_minor',s.amount_minor::text);
  dest:='/t/pay?lease='||e.lease_id||'&payment='||e.source_id||'&month='||to_char(s.period_start,'YYYY-MM');
 ELSIF e.kind='payment_rejected' THEN
  SELECT i.period_start INTO s FROM public.payments p
  JOIN public.invoices i ON i.org_id=p.org_id AND i.id=p.rejected_row_invoice_id AND i.lease_id=p.lease_id
  WHERE p.org_id=p_org AND p.id=e.source_id AND p.status='rejected';
  IF NOT FOUND OR s.period_start IS NULL THEN RETURN NULL; END IF;
  vars:=jsonb_build_object('month',extract(month FROM s.period_start)::text);
  dest:='/t/pay?lease='||e.lease_id||'&payment='||e.source_id||'&month='||to_char(s.period_start,'YYYY-MM');
 ELSIF e.kind='handover_published' THEN
  SELECT h.phase INTO s FROM app.handover_versions v JOIN app.handover_records h ON h.org_id=v.org_id AND h.id=v.record_id WHERE v.org_id=p_org AND v.id=e.source_id;
  vars:=jsonb_build_object('phase',s.phase);
  dest:='/t/handover/'||e.lease_id||'?phase='||s.phase||'&version='||e.source_id;
 ELSIF e.kind='repair_approval_requested' THEN
  SELECT v.amount_minor,v.currency,p.name AS property,t.title,v.property_id INTO s FROM app.b013_estimate_versions v
  JOIN public.properties p ON p.org_id=v.org_id AND p.id=v.property_id
  JOIN public.maintenance_tickets t ON t.org_id=v.org_id AND t.id=v.ticket_id WHERE v.org_id=p_org AND v.id=e.source_id;
  vars:=jsonb_build_object('amount_minor',s.amount_minor::text,'property',s.property,'item',s.title);
  dest:='/o?property='||s.property_id||'&ticket='||e.ticket_id||'&version='||e.source_id;
 ELSIF e.kind IN ('dispatch_assigned','vendor_time_confirmed','vendor_acceptance_recorded') THEN
  SELECT j.id,secret.token,p.address_display,p.timezone INTO s FROM public.repair_vendor_jobs j
  JOIN public.repair_vendor_secrets secret ON secret.job_id=j.id
  JOIN public.maintenance_tickets t ON t.org_id=j.org_id AND t.id=j.ticket_id
  JOIN public.properties p ON p.org_id=t.org_id AND p.id=t.property_id
  WHERE j.org_id=p_org AND j.ticket_id=e.ticket_id AND j.vendor_contact_id=r.contact_id AND j.active AND j.revoked_at IS NULL
   AND j.expires_at>clock_timestamp() AND j.scope='case_collaboration' AND j.sharing_approved_at IS NOT NULL
   AND t.assigned_vendor_contact_id=r.contact_id AND t.status NOT IN ('closed','cancelled')
   AND ((e.kind='dispatch_assigned' AND j.id=e.source_id) OR (e.kind='vendor_time_confirmed' AND EXISTS(
    SELECT 1 FROM app.b088_time_responses tr JOIN app.b013_repair_appointments a ON a.org_id=tr.org_id AND a.id=tr.appointment_id
    WHERE tr.org_id=p_org AND tr.id=e.source_id AND tr.response='accepted' AND a.repair_vendor_job_id=j.id))
    OR (e.kind='vendor_acceptance_recorded' AND EXISTS(SELECT 1 FROM app.b119_vendor_acceptance_events a
    JOIN app.b105_vendor_job_decisions pd ON pd.org_id=a.org_id AND pd.vendor_job_id=a.vendor_job_id AND pd.ticket_id=a.ticket_id
    WHERE a.org_id=p_org AND a.id=e.source_id AND a.kind='staff_proxy_accepted' AND a.vendor_job_id=j.id
     AND a.ticket_id=j.ticket_id AND a.vendor_contact_id=r.contact_id
     AND pd.decision='accepted' AND pd.acceptance_origin='staff_proxy' AND pd.superseded_at IS NULL AND pd.proxy_event_id=a.id)));
  IF s.token IS NULL THEN dest:=NULL; ELSE dest:='/v/'||s.token; END IF;
  IF e.kind='vendor_time_confirmed' THEN
   SELECT jsonb_build_object('date',to_char(a.proposed_start AT TIME ZONE s.timezone,'YYYY-MM-DD'),
    'time',to_char(a.proposed_start AT TIME ZONE s.timezone,'HH24:MI'),'address',s.address_display) INTO vars
   FROM app.b088_time_responses tr JOIN app.b013_repair_appointments a ON a.org_id=tr.org_id AND a.id=tr.appointment_id
   WHERE tr.org_id=p_org AND tr.id=e.source_id;
  ELSIF e.kind='vendor_acceptance_recorded' THEN
   SELECT jsonb_build_object('date',to_char(a.recorded_at AT TIME ZONE s.timezone,'YYYY-MM-DD'),'case',t.title) INTO vars
    FROM app.b119_vendor_acceptance_events a JOIN public.maintenance_tickets t ON t.org_id=a.org_id AND t.id=a.ticket_id
    WHERE a.org_id=p_org AND a.id=e.source_id;
  END IF;
 ELSIF e.kind='vendor_case_reopened' THEN
  SELECT '/v/'||secret.token,jsonb_build_object('date',v.reopened_date,'case',v.case_title) INTO dest,vars
   FROM app.rm_reopen_bell_vars(p_org,e.source_id) v
   JOIN public.repair_vendor_jobs j ON j.org_id=p_org AND j.ticket_id=e.ticket_id AND j.id=e.reopen_job_id
   JOIN public.repair_vendor_secrets secret ON secret.job_id=j.id;
 ELSIF e.kind IN ('payment_report_edited','payment_report_withdrawn') THEN
  SELECT p.paid_on INTO s FROM public.payments p WHERE p.org_id=p_org AND p.id=e.source_id;
  dest:='/m/payments?month='||to_char(s.paid_on,'YYYY-MM')||'&tab=all&bill='||e.lease_id||'&payment='||e.source_id;
 ELSIF e.kind='tenant_joined' THEN
  IF e.source_table='invitations' THEN
   SELECT c.display_name AS name,c.id INTO s FROM public.invitations i JOIN public.contacts c ON c.org_id=i.org_id AND c.id=i.contact_id WHERE i.org_id=p_org AND i.id=e.source_id;
  ELSE
   SELECT coalesce(c.display_name,b.entered_name,b.display_name) AS name,c.id FROM app.unit_bindings b
   LEFT JOIN public.contacts c ON c.org_id=b.org_id AND c.id=b.contact_id WHERE b.org_id=p_org AND b.id=e.source_id INTO s;
  END IF;
  vars:=jsonb_build_object('tenant',s.name);dest:='/m/tenants/'||s.id;
 ELSE RETURN NULL;
 END IF;
 IF dest IS NULL THEN RETURN NULL; END IF;
 n:=d.notification_id;
 IF n IS NULL THEN
  INSERT INTO public.notifications(org_id,event_type,template_key,recipient_user_id,recipient_contact_id,lease_id,locale,payload,related_table,related_id,dedupe_key)
  VALUES(p_org,e.kind,'b120.'||e.kind,r.principal_id,r.contact_id,e.lease_id,locale,'{"source":"b120","policy":"v3"}',e.source_table,e.source_id,'b120:'||r.id)
  RETURNING id INTO n;
  UPDATE app.b120_handoff_deliveries SET notification_id=n WHERE claim_id=d.claim_id;
 END IF;
 IF r.persona<>'staff' AND app.b033_push_enabled(p_org) AND app.b033_portal_enabled(p_org,r.persona)
 AND (e.kind NOT IN ('payment_confirmed','payment_rejected') OR app.b120_flag(p_org,'line_rent_push'))
 AND (e.kind NOT IN ('repair_approval_requested','vendor_time_confirmed','vendor_acceptance_recorded') OR app.b120_flag(p_org,'line_repair_push'))
 AND (r.persona<>'vendor' OR app.b120_flag(p_org,'line_dispatch_push')) THEN
  channel:=app.b033_selected_channel(p_org);
  SELECT al.id INTO link FROM public.line_account_links al WHERE al.org_id=p_org AND al.contact_id=r.contact_id
   AND al.line_channel_id=channel AND al.persona=r.persona AND al.status='linked' AND al.unlinked_at IS NULL
   AND al.is_friend AND al.notification_opt_in ORDER BY al.linked_at DESC,al.id LIMIT 1;
  SELECT (SELECT cfg.liff_id FROM app.b033_liff_entry_config(p_org,r.persona) cfg) INTO liff FROM public.line_channels ch WHERE ch.id=channel;
 END IF;
 RETURN jsonb_build_object('kind',e.kind,'persona',r.persona,'contactId',r.contact_id,'claimId',d.claim_id,
 'notificationId',n,'channelId',channel,'linkId',link,'liffId',liff,'liffMode',CASE WHEN app.b033_unified_enabled(p_org) THEN 'unified' ELSE 'legacy' END,'email',email,'locale',locale,'company',company,'vars',vars,'destination',dest);
END $$;
REVOKE ALL ON FUNCTION app.b120_context(uuid,uuid,boolean) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b120_context(uuid,uuid,boolean) TO service_role;

-- CoS 2026-12-19: within the B-120 sending rollout, the recorded EN handoff recipient gets bell/approved LINE only.
-- Deny the competing legacy Email even if the handoff has no deliverable outbound channel.
CREATE OR REPLACE FUNCTION app.b120_legacy_email_allowed(p_org uuid,p_attempt uuid,p_env_v2 boolean) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT CASE WHEN a.source_kind='line_notification' AND NOT app.b120_notification_allowed(p_org,a.source_id) THEN false
 WHEN a.source_kind='b028_event' AND EXISTS(
 SELECT 1 FROM app.b028_notification_events e JOIN app.b028_notification_event_recipients r ON r.org_id=e.org_id AND r.event_id=e.id
 WHERE e.org_id=p_org AND e.id=a.source_id AND r.recipient_key=a.recipient_key AND r.persona<>'staff'
 AND e.kind<>'invite_issued' AND NOT app.b120_category_allowed(p_org,r.persona,r.contact_id,
 CASE WHEN e.kind IN ('rent_due','rent_overdue','rent_manual','handover_published','repair_approval_requested') THEN 'handoff_action'
 WHEN e.kind IN ('payment_confirmed','payment_rejected','payment_reversed','report_version_recorded') THEN 'handoff_result' END))
 THEN false
 WHEN a.source_kind='line_notification' AND app.b120_legacy_notification(p_org,a.source_id)
  THEN app.b120_brand(p_org,p_env_v2) IS FALSE
 WHEN a.source_kind='b028_event' AND a.channel='email' AND app.b120_enabled(p_org,p_env_v2) AND EXISTS(
   SELECT 1 FROM app.b028_notification_events ne JOIN app.b028_notification_event_recipients nr
    ON nr.org_id=ne.org_id AND nr.event_id=ne.id AND nr.recipient_key=a.recipient_key
   LEFT JOIN public.contacts ct ON ct.org_id=nr.org_id AND ct.id=nr.contact_id
   LEFT JOIN public.profiles pr ON pr.id=nr.principal_user_id
   WHERE ne.org_id=p_org AND ne.id=a.source_id AND coalesce(nr.locale,ct.locale,pr.locale,'zh-TW')='en'
    AND EXISTS(SELECT 1 FROM app.b120_handoff_events he JOIN app.b120_handoff_recipients hr
     ON hr.org_id=he.org_id AND hr.event_id=he.id
     WHERE he.org_id=ne.org_id AND he.kind=ne.kind AND he.source_id=ne.source_row_id
      AND he.source_table=ne.source_row_table AND hr.persona=nr.persona
      AND (hr.contact_id=nr.contact_id OR hr.member_id=nr.member_id)))
  THEN false
 WHEN a.source_kind='b028_event' AND app.b120_brand(p_org,p_env_v2) IS NOT FALSE THEN
  app.b120_brand(p_org,p_env_v2) IS TRUE AND NOT EXISTS(
   SELECT 1 FROM app.b028_notification_events ne JOIN app.b028_notification_event_recipients nr
    ON nr.org_id=ne.org_id AND nr.event_id=ne.id AND nr.recipient_key=a.recipient_key
   WHERE ne.org_id=p_org AND ne.id=a.source_id AND app.b120_enabled(p_org,p_env_v2)
    AND EXISTS(SELECT 1 FROM app.b120_handoff_events he JOIN app.b120_handoff_recipients hr
     ON hr.org_id=he.org_id AND hr.event_id=he.id
     WHERE he.org_id=ne.org_id AND he.kind=ne.kind AND he.source_id=ne.source_row_id
      AND he.source_table=ne.source_row_table AND hr.persona=nr.persona
      AND (hr.contact_id=nr.contact_id OR hr.member_id=nr.member_id)
      AND app.b120_deliverable(p_org,hr.id,p_env_v2)))
  -- B-059 scope tightening belongs only to the enabled B-120 rollout.
  AND NOT EXISTS(SELECT 1 FROM app.b028_notification_events ne JOIN app.b028_notification_event_recipients nr
    ON nr.org_id=ne.org_id AND nr.event_id=ne.id AND nr.recipient_key=a.recipient_key
   WHERE ne.org_id=p_org AND ne.id=a.source_id AND app.b120_enabled(p_org,p_env_v2)
    AND ne.kind='repair_decision_recorded' AND nr.persona='staff'
    AND NOT EXISTS(SELECT 1 FROM app.b120_staff(p_org,'tickets.update',ne.source_id) st
     WHERE st.member_id=nr.member_id AND st.user_id=nr.principal_user_id))
 ELSE true END
 FROM app.b028_delivery_attempts a WHERE a.org_id=p_org AND a.id=p_attempt
$$;
REVOKE ALL ON FUNCTION app.b120_legacy_email_allowed(uuid,uuid,boolean) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b120_legacy_email_allowed(uuid,uuid,boolean) TO service_role;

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
   IF (NEW.status='confirmed' AND (TG_OP='INSERT' OR OLD.status IS DISTINCT FROM NEW.status))
    OR (TG_OP='UPDATE' AND OLD.status='submitted' AND NEW.status='rejected'
     AND NEW.rejected_row_invoice_id IS NOT NULL
     AND app.b120_flag(NEW.org_id,'payment_results_v2')
     AND app.b120_enabled(NEW.org_id,current_setting('app.b120_env_v2',true)='true')
     AND EXISTS (SELECT 1 FROM app.b010_payment_contexts ctx
      WHERE ctx.tx_id=txid_current() AND ctx.org_id=NEW.org_id AND ctx.lease_id=NEW.lease_id
       AND ctx.actor_id=auth.uid() AND ctx.role IN ('admin','manager','accountant'))) THEN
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
