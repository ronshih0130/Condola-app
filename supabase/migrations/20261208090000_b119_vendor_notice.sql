-- Spec-Change: B-119 B4 / MGT-152-AC4, PLT-55-AC1 (vendor notice).
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';
-- Pin exact latest dollar-quoted prosrc bytes; CREATE OR REPLACE preserves existing ACLs.
DO $b119_preflight$
BEGIN
 -- 20261124160000_b120_handoff_notifications.sql
 IF (SELECT md5(p.prosrc) FROM pg_proc p WHERE p.oid='app.b120_emit(uuid,text,uuid,boolean)'::regprocedure)
  IS DISTINCT FROM '9a2ed63f950639a17a8b7da3de910886' THEN RAISE EXCEPTION 'B119 notice preflight: app.b120_emit changed' USING ERRCODE='23514'; END IF;
 -- 20261124160000_b120_handoff_notifications.sql
 IF (SELECT md5(p.prosrc) FROM pg_proc p WHERE p.oid='app.b120_recipient_current(uuid,uuid,boolean,boolean)'::regprocedure)
  IS DISTINCT FROM '230e005394e6c3079df66b717610cb79' THEN RAISE EXCEPTION 'B119 notice preflight: app.b120_recipient_current changed' USING ERRCODE='23514'; END IF;
 -- 20261128120000_line_one_liff.sql
 IF (SELECT md5(p.prosrc) FROM pg_proc p WHERE p.oid='app.b120_deliverable(uuid,uuid,boolean)'::regprocedure)
  IS DISTINCT FROM 'c4e9576019453372e04d3ccef2c18171' THEN RAISE EXCEPTION 'B119 notice preflight: app.b120_deliverable changed' USING ERRCODE='23514'; END IF;
 -- 20261128120000_line_one_liff.sql
 IF (SELECT md5(p.prosrc) FROM pg_proc p WHERE p.oid='app.b120_context(uuid,uuid,boolean)'::regprocedure)
  IS DISTINCT FROM '7d46baad62d545a92b75741e41bd6f3e' THEN RAISE EXCEPTION 'B119 notice preflight: app.b120_context changed' USING ERRCODE='23514'; END IF;
 -- 20261124160000_b120_handoff_notifications.sql
 IF (SELECT md5(p.prosrc) FROM pg_proc p WHERE p.oid='app.b120_bell_emit(uuid,uuid,boolean)'::regprocedure)
  IS DISTINCT FROM 'febbd4194cb66efe2ad25a214a74c286' THEN RAISE EXCEPTION 'B119 notice preflight: app.b120_bell_emit changed' USING ERRCODE='23514'; END IF;
 -- 20261124160000_b120_handoff_notifications.sql
 IF (SELECT md5(p.prosrc) FROM pg_proc p WHERE p.oid='app.b064_center_vendor_account(text,uuid,uuid,uuid)'::regprocedure)
  IS DISTINCT FROM '721a363b9792057c2cfdb06d5bf35c68' THEN RAISE EXCEPTION 'B119 notice preflight: app.b064_center_vendor_account changed' USING ERRCODE='23514'; END IF;
 -- 20261124160000_b120_handoff_notifications.sql
 IF (SELECT md5(p.prosrc) FROM pg_proc p WHERE p.oid='app.b120_bell_content(uuid,uuid[],text)'::regprocedure)
  IS DISTINCT FROM 'cbda2299b46f115626652d4a8d16220e' THEN RAISE EXCEPTION 'B119 notice preflight: app.b120_bell_content changed' USING ERRCODE='23514'; END IF;
END $b119_preflight$;

-- Exact prior CHECK shapes; temporary tables let PostgreSQL normalize casts and whitespace.
CREATE TEMP TABLE b119_expected_handoff(kind text,source_table text,ticket_id uuid) ON COMMIT DROP;
CREATE TEMP TABLE b119_expected_center(kind text,b010_event_id uuid,neutral_source_id uuid,ticket_id uuid,job_id uuid,esign_notice_id uuid,b120_event_id uuid) ON COMMIT DROP;
ALTER TABLE pg_temp.b119_expected_handoff ADD CONSTRAINT b120_handoff_events_kind_check CHECK(kind IN ('payment_confirmed','handover_published','repair_approval_requested',
 'payment_report_edited','payment_report_withdrawn','tenant_joined','dispatch_assigned','vendor_time_confirmed'));
ALTER TABLE pg_temp.b119_expected_handoff ADD CONSTRAINT b120_handoff_events_source_table_check CHECK(source_table IN ('payments','handover_versions','b013_estimate_versions',
 'b117_report_changes','invitations','unit_bindings','repair_vendor_jobs','b088_time_responses'));
ALTER TABLE pg_temp.b119_expected_handoff ADD CONSTRAINT b120_handoff_events_check1 CHECK(kind NOT IN ('repair_approval_requested','dispatch_assigned','vendor_time_confirmed') OR ticket_id IS NOT NULL);
ALTER TABLE pg_temp.b119_expected_center ADD CONSTRAINT b028_center_events_kind_check CHECK(kind IN
 ('rent_due','rent_overdue','rent_manual','payment_confirmed','payment_rejected','payment_reversed','vendor_job_assigned',
 'esign_sign_requested','esign_signer_assigned','esign_objected','esign_identity_failed','esign_expired','esign_document_checked',
 'handover_published','repair_approval_requested','payment_report_edited','payment_report_withdrawn','tenant_joined','vendor_time_confirmed'));
ALTER TABLE pg_temp.b119_expected_center ADD CONSTRAINT b017_center_exact_source CHECK(
 (b120_event_id IS NULL AND (

 (kind NOT LIKE 'esign\_%' AND kind<>'vendor_job_assigned' AND b010_event_id IS NOT NULL AND neutral_source_id IS NULL AND ticket_id IS NULL AND job_id IS NULL AND esign_notice_id IS NULL)
 OR (kind='vendor_job_assigned' AND b010_event_id IS NULL AND neutral_source_id IS NULL AND ticket_id IS NOT NULL AND job_id IS NOT NULL AND esign_notice_id IS NULL)
 OR (kind NOT LIKE 'esign\_%' AND kind<>'vendor_job_assigned' AND b010_event_id IS NULL AND neutral_source_id IS NOT NULL AND ticket_id IS NULL AND job_id IS NULL AND esign_notice_id IS NULL)
 OR (kind LIKE 'esign\_%' AND esign_notice_id IS NOT NULL AND b010_event_id IS NULL AND neutral_source_id IS NULL AND ticket_id IS NULL AND job_id IS NULL)
)) OR (b120_event_id IS NOT NULL AND b010_event_id IS NULL AND neutral_source_id IS NULL AND esign_notice_id IS NULL
 AND ((kind IN ('vendor_job_assigned','vendor_time_confirmed') AND ticket_id IS NOT NULL AND job_id IS NOT NULL)
 OR (kind IN ('handover_published','repair_approval_requested','payment_report_edited','payment_report_withdrawn','tenant_joined') AND ticket_id IS NULL AND job_id IS NULL))));
DO $b119_constraints$
DECLARE actual_name text; expected text;
BEGIN
 IF (SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conrelid='app.b120_handoff_events'::regclass AND conname='b120_handoff_events_kind_check' AND convalidated)
 IS DISTINCT FROM (SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conrelid='pg_temp.b119_expected_handoff'::regclass AND conname='b120_handoff_events_kind_check')
 THEN RAISE EXCEPTION 'B119 notice preflight: b120_handoff_events_kind_check changed' USING ERRCODE='23514'; END IF;
 IF (SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conrelid='app.b120_handoff_events'::regclass AND conname='b120_handoff_events_source_table_check' AND convalidated)
 IS DISTINCT FROM (SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conrelid='pg_temp.b119_expected_handoff'::regclass AND conname='b120_handoff_events_source_table_check')
 THEN RAISE EXCEPTION 'B119 notice preflight: b120_handoff_events_source_table_check changed' USING ERRCODE='23514'; END IF;
 SELECT pg_get_constraintdef(oid) INTO expected FROM pg_constraint WHERE conrelid='pg_temp.b119_expected_handoff'::regclass AND conname='b120_handoff_events_check1';
 SELECT conname INTO STRICT actual_name FROM pg_constraint WHERE conrelid='app.b120_handoff_events'::regclass AND contype='c' AND convalidated AND pg_get_constraintdef(oid)=expected;
 IF (SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conrelid='app.b028_center_events'::regclass AND conname='b028_center_events_kind_check' AND convalidated)
 IS DISTINCT FROM (SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conrelid='pg_temp.b119_expected_center'::regclass AND conname='b028_center_events_kind_check')
 THEN RAISE EXCEPTION 'B119 notice preflight: b028_center_events_kind_check changed' USING ERRCODE='23514'; END IF;
 IF (SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conrelid='app.b028_center_events'::regclass AND conname='b017_center_exact_source' AND convalidated)
 IS DISTINCT FROM (SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conrelid='pg_temp.b119_expected_center'::regclass AND conname='b017_center_exact_source')
 THEN RAISE EXCEPTION 'B119 notice preflight: b017_center_exact_source changed' USING ERRCODE='23514'; END IF;
 EXECUTE format('ALTER TABLE app.b120_handoff_events DROP CONSTRAINT %I',actual_name);
END $b119_constraints$;
ALTER TABLE app.b120_handoff_events DROP CONSTRAINT b120_handoff_events_kind_check;
ALTER TABLE app.b120_handoff_events ADD CONSTRAINT b120_handoff_events_kind_check CHECK(kind IN ('payment_confirmed','handover_published','repair_approval_requested',
 'payment_report_edited','payment_report_withdrawn','tenant_joined','dispatch_assigned','vendor_time_confirmed','vendor_acceptance_recorded'));
ALTER TABLE app.b120_handoff_events DROP CONSTRAINT b120_handoff_events_source_table_check;
ALTER TABLE app.b120_handoff_events ADD CONSTRAINT b120_handoff_events_source_table_check CHECK(source_table IN ('payments','handover_versions','b013_estimate_versions',
 'b117_report_changes','invitations','unit_bindings','repair_vendor_jobs','b088_time_responses','b119_vendor_acceptance_events'));
ALTER TABLE app.b120_handoff_events ADD CONSTRAINT b120_handoff_events_check1 CHECK(kind NOT IN ('repair_approval_requested','dispatch_assigned','vendor_time_confirmed','vendor_acceptance_recorded') OR ticket_id IS NOT NULL);
ALTER TABLE app.b028_center_events DROP CONSTRAINT b028_center_events_kind_check;
ALTER TABLE app.b028_center_events ADD CONSTRAINT b028_center_events_kind_check CHECK(kind IN
 ('rent_due','rent_overdue','rent_manual','payment_confirmed','payment_rejected','payment_reversed','vendor_job_assigned',
 'esign_sign_requested','esign_signer_assigned','esign_objected','esign_identity_failed','esign_expired','esign_document_checked',
 'handover_published','repair_approval_requested','payment_report_edited','payment_report_withdrawn','tenant_joined','vendor_time_confirmed','vendor_acceptance_recorded'));
ALTER TABLE app.b028_center_events DROP CONSTRAINT b017_center_exact_source;
ALTER TABLE app.b028_center_events ADD CONSTRAINT b017_center_exact_source CHECK(
 (b120_event_id IS NULL AND (

 (kind NOT LIKE 'esign\_%' AND kind<>'vendor_job_assigned' AND b010_event_id IS NOT NULL AND neutral_source_id IS NULL AND ticket_id IS NULL AND job_id IS NULL AND esign_notice_id IS NULL)
 OR (kind='vendor_job_assigned' AND b010_event_id IS NULL AND neutral_source_id IS NULL AND ticket_id IS NOT NULL AND job_id IS NOT NULL AND esign_notice_id IS NULL)
 OR (kind NOT LIKE 'esign\_%' AND kind<>'vendor_job_assigned' AND b010_event_id IS NULL AND neutral_source_id IS NOT NULL AND ticket_id IS NULL AND job_id IS NULL AND esign_notice_id IS NULL)
 OR (kind LIKE 'esign\_%' AND esign_notice_id IS NOT NULL AND b010_event_id IS NULL AND neutral_source_id IS NULL AND ticket_id IS NULL AND job_id IS NULL)
)) OR (b120_event_id IS NOT NULL AND b010_event_id IS NULL AND neutral_source_id IS NULL AND esign_notice_id IS NULL
 AND ((kind IN ('vendor_job_assigned','vendor_time_confirmed','vendor_acceptance_recorded') AND ticket_id IS NOT NULL AND job_id IS NOT NULL)
 OR (kind IN ('handover_published','repair_approval_requested','payment_report_edited','payment_report_withdrawn','tenant_joined') AND ticket_id IS NULL AND job_id IS NULL))));

CREATE OR REPLACE FUNCTION app.b120_emit(p_org uuid,p_source text,p_id uuid,p_env_v2 boolean) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app AS $$
DECLARE s record;k text;e uuid;l uuid;t uuid;u uuid;actor uuid;contact uuid;persona text;permission text;
BEGIN
 IF app.b120_brand(p_org,p_env_v2) IS NOT TRUE OR NOT
  (app.b120_enabled(p_org,p_env_v2) OR app.b120_flag(p_org,'notification_center_v2')) THEN RETURN NULL; END IF;
 IF p_source='payments' THEN
  SELECT * INTO s FROM public.payments WHERE org_id=p_org AND id=p_id AND status='confirmed';
  IF NOT FOUND THEN RETURN NULL; END IF;
  k:='payment_confirmed';l:=s.lease_id;contact:=s.payer_contact_id;persona:='tenant';actor:=auth.uid();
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
 INSERT INTO app.b120_handoff_events(org_id,kind,source_table,source_id,actor_id,lease_id,ticket_id,unit_id)
 VALUES(p_org,k,p_source,p_id,actor,l,t,u) ON CONFLICT DO NOTHING RETURNING id INTO e;
 IF e IS NULL THEN RETURN NULL; END IF; -- replay never adds newly authorized recipients
 IF persona='staff' THEN
  INSERT INTO app.b120_handoff_recipients(org_id,event_id,persona,member_id,member_org_id,principal_id,preference_key)
  SELECT p_org,e,'staff',m.member_id,(SELECT om.org_id FROM public.org_members om WHERE om.id=m.member_id),m.user_id,'handoff_result' FROM app.b120_staff(p_org,permission,t) m
  WHERE m.user_id IS DISTINCT FROM actor ON CONFLICT DO NOTHING;
 ELSE
  INSERT INTO app.b120_handoff_recipients(org_id,event_id,persona,contact_id,principal_id,preference_key)
  SELECT DISTINCT ON(coalesce(app.b033_contact_user(c.org_id,c.id,persona),c.id)) p_org,e,persona,c.id,app.b033_contact_user(c.org_id,c.id,persona),
   CASE WHEN k IN ('payment_confirmed','vendor_time_confirmed','vendor_acceptance_recorded') THEN 'handoff_result' ELSE 'handoff_action' END
  FROM public.contacts c WHERE c.org_id=p_org AND c.archived_at IS NULL AND (actor IS NULL OR app.b033_contact_user(c.org_id,c.id,persona) IS DISTINCT FROM actor)
  AND ((persona='vendor' AND c.is_vendor AND c.id=contact) OR (persona='owner' AND c.is_owner AND c.id=contact) OR (persona='tenant' AND c.is_tenant
   AND (contact IS NULL OR c.id=contact) AND EXISTS(SELECT 1 FROM public.lease_parties lp WHERE lp.org_id=p_org
    AND lp.lease_id=l AND lp.contact_id=c.id AND lp.role IN ('primary','co_tenant'))))
  ORDER BY coalesce(app.b033_contact_user(c.org_id,c.id,persona),c.id),c.id ON CONFLICT DO NOTHING;
 END IF;
 INSERT INTO app.b120_handoff_deliveries(org_id,recipient_id)
 SELECT p_org,r.id FROM app.b120_handoff_recipients r WHERE r.event_id=e AND app.b120_enabled(p_org,p_env_v2);
 PERFORM app.b120_bell_emit(p_org,e,p_env_v2);
 RETURN e;
END $$;

CREATE OR REPLACE FUNCTION app.b120_recipient_current(p_org uuid,p_recipient uuid,p_env_v2 boolean,p_outbound boolean) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app AS $$
DECLARE r app.b120_handoff_recipients;e app.b120_handoff_events;c public.contacts;permission text;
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
  IF NOT FOUND OR app.b033_contact_user(c.org_id,c.id,r.persona) IS DISTINCT FROM r.principal_id THEN RETURN false; END IF;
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
 ELSIF e.kind IN ('payment_report_edited','payment_report_withdrawn') THEN
  RETURN EXISTS(SELECT 1 FROM app.b117_report_changes x WHERE x.org_id=p_org AND x.payment_id=e.source_id AND x.actor_id=e.actor_id);
 ELSIF e.kind='tenant_joined' THEN
  RETURN CASE WHEN e.source_table='invitations' THEN EXISTS(SELECT 1 FROM public.invitations i WHERE i.org_id=p_org AND i.id=e.source_id AND i.status='accepted' AND i.accepted_by=e.actor_id)
  ELSE EXISTS(SELECT 1 FROM app.unit_bindings b WHERE b.org_id=p_org AND b.id=e.source_id AND b.status IN ('pending','lease_linked') AND b.user_id=e.actor_id) END;
 END IF;
 RETURN false;
END $$;

CREATE OR REPLACE FUNCTION app.b120_deliverable(p_org uuid,p_recipient uuid,p_env_v2 boolean) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,app AS $$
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
 IF locale IS DISTINCT FROM 'zh-TW' THEN RETURN false; END IF;
 IF e.kind='payment_confirmed' THEN
  SELECT p.amount_minor,p.currency,min(i.period_start) AS period_start,
   count(DISTINCT to_char(i.period_start,'YYYY-MM')) AS months INTO s
   FROM public.payments p JOIN public.payment_allocations a ON a.org_id=p.org_id AND a.payment_id=p.id
   JOIN public.invoices i ON i.org_id=a.org_id AND i.id=a.invoice_id
   WHERE p.org_id=p_org AND p.id=e.source_id AND a.amount_minor>0 GROUP BY p.id,p.amount_minor,p.currency;
  IF NOT FOUND OR s.currency<>'TWD' OR s.period_start IS NULL OR s.months<>1
   OR s.amount_minor::text !~ '^[0-9]{1,20}$' THEN RETURN false; END IF;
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
 IF email IS NOT NULL AND app.b028_delivery_enabled(p_org) THEN RETURN true; END IF;
 IF r.persona='staff' OR NOT app.b033_push_enabled(p_org) OR NOT app.b033_portal_enabled(p_org,r.persona)
  OR (e.kind='payment_confirmed' AND NOT app.b120_flag(p_org,'line_rent_push'))
  OR (e.kind IN ('repair_approval_requested','vendor_time_confirmed','vendor_acceptance_recorded') AND NOT app.b120_flag(p_org,'line_repair_push'))
  OR (r.persona='vendor' AND NOT app.b120_flag(p_org,'line_dispatch_push')) THEN RETURN false; END IF;
 channel:=app.b033_selected_channel(p_org);
 RETURN EXISTS(SELECT 1 FROM public.line_account_links al JOIN public.line_channels ch ON ch.id=al.line_channel_id
  WHERE al.org_id=p_org AND al.contact_id=r.contact_id AND al.line_channel_id=channel AND al.persona=r.persona
   AND al.status='linked' AND al.unlinked_at IS NULL AND al.is_friend AND al.notification_opt_in
   AND nullif((SELECT cfg.liff_id FROM app.b033_liff_entry_config(p_org,r.persona) cfg),'') IS NOT NULL);
END $$;

CREATE OR REPLACE FUNCTION app.b120_context(p_org uuid,p_recipient uuid,p_env_v2 boolean) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app AS $$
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
 AND (e.kind<>'payment_confirmed' OR app.b120_flag(p_org,'line_rent_push'))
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

CREATE OR REPLACE FUNCTION app.b120_bell_emit(p_org uuid,p_event uuid,p_env_v2 boolean) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app AS $$
DECLARE e app.b120_handoff_events; v_recipient app.b120_handoff_recipients; ce uuid;j uuid;
BEGIN
 IF app.b120_brand(p_org,p_env_v2) IS NOT TRUE OR NOT app.b120_flag(p_org,'handoff_notifications_v3')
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

CREATE OR REPLACE FUNCTION app.b064_center_vendor_account(p_session_hash text,p_org uuid,p_mark uuid DEFAULT NULL,p_cursor uuid DEFAULT NULL)
RETURNS TABLE(recipient_id uuid,kind text,occurred_at timestamptz,read_at timestamptz,continuation uuid,place text,unit_label text,org_timezone text,
 dest_kind text,dest_ref uuid,dest_lease uuid,dest_unit uuid,dest_room uuid,dest_property uuid,dest_month text)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,public,app AS $$
#variable_conflict use_column
DECLARE ctx record; r record; v_tz text; v_read timestamptz; v_count integer:=0; v_scanned integer:=0; v_after_time timestamptz; v_after_id uuid;
 v_last_time timestamptz; v_last_id uuid; v_locked uuid[]:=ARRAY[]::uuid[]; v_ok uuid[]:=ARRAY[]::uuid[]; v_contact uuid; v_property uuid;
BEGIN
 SELECT * INTO ctx FROM app.b064_vendor_account_context(p_session_hash,p_org);
 IF ctx.actor_id IS NULL THEN RETURN; END IF;
 SELECT o.timezone INTO v_tz FROM public.organizations o WHERE o.id=p_org AND EXISTS(SELECT 1 FROM pg_timezone_names z WHERE z.name=o.timezone);
 DELETE FROM app.b064_center_cursors WHERE id IN (SELECT cur.id FROM app.b064_center_cursors cur WHERE cur.expires_at<=clock_timestamp() ORDER BY cur.expires_at,cur.id LIMIT 100 FOR UPDATE SKIP LOCKED);
 IF p_cursor IS NOT NULL THEN
  SELECT cur.after_time,cur.after_id INTO v_after_time,v_after_id FROM app.b064_center_cursors cur
   WHERE cur.id=p_cursor AND cur.org_id=p_org AND cur.actor_id=ctx.actor_id AND cur.session_id=ctx.session_id AND cur.expires_at>clock_timestamp();
  IF NOT FOUND THEN RAISE EXCEPTION 'Notification unavailable' USING ERRCODE='42501'; END IF;
 END IF;
 FOR r IN SELECT ent.id AS rid,e.id AS eid,e.kind AS ekind,e.occurred_at AS happened,e.ticket_id AS tid,e.job_id AS jid,ent.b120_recipient_id
   FROM app.b028_center_recipients ent JOIN app.b028_center_events e ON e.id=ent.event_id AND e.org_id=ent.org_id
   JOIN app.b026_vendor_job_accounts l ON l.job_id=ent.job_id AND l.org_id=ent.org_id
   WHERE ent.org_id=p_org AND ent.persona='vendor_job' AND e.kind IN ('vendor_job_assigned','vendor_time_confirmed','vendor_acceptance_recorded') AND e.job_id=ent.job_id AND e.ticket_id=ent.ticket_id
    AND l.user_id=ctx.actor_id AND (p_mark IS NULL OR ent.id=p_mark)
    AND (p_mark IS NOT NULL OR v_after_time IS NULL OR (e.occurred_at,ent.id)>(v_after_time,v_after_id))
   ORDER BY e.occurred_at,ent.id LIMIT 500
 LOOP
  v_scanned:=v_scanned+1; v_last_time:=r.happened; v_last_id:=r.rid;
  IF r.b120_recipient_id IS NOT NULL AND NOT app.b120_recipient_current(p_org,r.b120_recipient_id,current_setting('app.b120_env_v2',true)='true',false) THEN CONTINUE; END IF;
  IF NOT (r.jid = ANY(v_locked)) THEN
   -- Lock every row that authorizes this job, then re-read the predicate on the locked rows. NOWAIT: a busy
   -- row is 55P03 (busy), never a queued wait, so no lock-wait edge with the B-026 mutators.
   SELECT j.vendor_contact_id INTO v_contact FROM public.repair_vendor_jobs j WHERE j.id=r.jid AND j.org_id=p_org;
   PERFORM 1 FROM public.contacts c WHERE c.id=v_contact AND c.org_id=p_org FOR SHARE NOWAIT;
   PERFORM 1 FROM app.b026_vendor_accounts a WHERE a.org_id=p_org AND a.contact_id=v_contact AND a.user_id=ctx.actor_id FOR SHARE NOWAIT;
   PERFORM 1 FROM app.b026_vendor_job_accounts l WHERE l.job_id=r.jid AND l.org_id=p_org FOR SHARE NOWAIT;
   PERFORM 1 FROM public.maintenance_tickets t WHERE t.id=r.tid AND t.org_id=p_org FOR SHARE NOWAIT;
   PERFORM 1 FROM public.repair_vendor_jobs j WHERE j.id=r.jid AND j.org_id=p_org FOR SHARE NOWAIT;
   v_locked:=array_append(v_locked,r.jid);
   IF app.b064_vendor_job_ok(p_org,ctx.actor_id,r.jid) THEN v_ok:=array_append(v_ok,r.jid); END IF;
  END IF;
  IF NOT (r.jid = ANY(v_ok)) THEN CONTINUE; END IF;
  PERFORM 1 FROM app.b028_center_events e JOIN app.b028_center_recipients ent ON ent.event_id=e.id AND ent.org_id=e.org_id
   WHERE e.id=r.eid AND ent.id=r.rid FOR SHARE OF e,ent NOWAIT;
  IF NOT FOUND THEN RAISE EXCEPTION 'Notification unavailable' USING ERRCODE='42501'; END IF;
  IF p_mark IS NOT NULL THEN
   INSERT INTO app.b028_center_reads(org_id,recipient_id) VALUES(p_org,r.rid) ON CONFLICT DO NOTHING;
   INSERT INTO app.b064_vendor_account_marks(tx_id,org_id,recipient_id,actor_id,session_id,job_id)
    VALUES(txid_current(),p_org,r.rid,ctx.actor_id,ctx.session_id,r.jid) ON CONFLICT DO NOTHING;
  END IF;
  SELECT rd.read_at INTO v_read FROM app.b028_center_reads rd WHERE rd.org_id=p_org AND rd.recipient_id=r.rid;
  SELECT t.property_id INTO v_property FROM public.maintenance_tickets t WHERE t.org_id=p_org AND t.id=r.tid;
  recipient_id:=r.rid; kind:=r.ekind; occurred_at:=r.happened; read_at:=v_read; continuation:=NULL;
  SELECT p.name INTO place FROM public.properties p WHERE p.org_id=p_org AND p.id=v_property;
  unit_label:=NULL; org_timezone:=v_tz; dest_lease:=NULL; dest_unit:=NULL; dest_room:=NULL; dest_month:=NULL;
  IF p_mark IS NOT NULL THEN dest_kind:='repair'; dest_ref:=r.jid; dest_property:=v_property; ELSE dest_kind:=NULL; dest_ref:=NULL; dest_property:=NULL; END IF;
  RETURN NEXT;
  v_count:=v_count+1; IF v_count>=100 THEN EXIT; END IF;
 END LOOP;
 IF p_mark IS NULL AND (v_count>=100 OR v_scanned>=500) THEN
  INSERT INTO app.b064_center_cursors(org_id,actor_id,session_id,after_time,after_id) VALUES(p_org,ctx.actor_id,ctx.session_id,v_last_time,v_last_id) RETURNING id INTO continuation;
  recipient_id:=NULL; kind:=NULL; occurred_at:=NULL; read_at:=NULL; place:=NULL; unit_label:=NULL; org_timezone:=NULL;
  dest_kind:=NULL; dest_ref:=NULL; dest_lease:=NULL; dest_unit:=NULL; dest_room:=NULL; dest_property:=NULL; dest_month:=NULL;
  RETURN NEXT;
 END IF;
END $$;

CREATE OR REPLACE FUNCTION app.b120_bell_content(p_org uuid,p_recipients uuid[],p_vendor_hash text DEFAULT NULL)
RETURNS TABLE(recipient_id uuid,context jsonb) LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app AS $$
DECLARE cr record;r app.b120_handoff_recipients;e app.b120_handoff_events;ctx record;vars jsonb;company text;locale text;
BEGIN
 IF NOT app.b120_flag(p_org,'notification_center_v2') OR cardinality(p_recipients)>100 THEN RETURN; END IF;
 IF p_vendor_hash IS NOT NULL THEN SELECT * INTO ctx FROM app.b064_vendor_account_context(p_vendor_hash,p_org); END IF;
 FOR cr IN SELECT ent.* FROM app.b028_center_recipients ent WHERE ent.org_id=p_org AND ent.id=ANY(p_recipients) AND ent.b120_recipient_id IS NOT NULL LOOP
  IF p_vendor_hash IS NULL THEN
   IF cr.principal_user_id IS DISTINCT FROM auth.uid() OR auth.uid() IS NULL THEN CONTINUE; END IF;
  ELSE
   IF ctx.actor_id IS NULL OR cr.persona<>'vendor_job' OR NOT app.b064_vendor_job_ok(p_org,ctx.actor_id,cr.job_id) THEN CONTINUE; END IF;
  END IF;
  IF NOT app.b120_recipient_current(p_org,cr.b120_recipient_id,current_setting('app.b120_env_v2',true)='true',false) THEN CONTINUE; END IF;
  SELECT * INTO r FROM app.b120_handoff_recipients WHERE org_id=p_org AND id=cr.b120_recipient_id;
  SELECT * INTO e FROM app.b120_handoff_events WHERE org_id=p_org AND id=r.event_id;
  SELECT name INTO company FROM public.organizations WHERE id=p_org;
  IF r.persona='staff' THEN SELECT coalesce(p.locale,'zh-TW') INTO locale FROM public.profiles p WHERE p.id=r.principal_id;
  ELSE SELECT coalesce(c.locale,'zh-TW') INTO locale FROM public.contacts c WHERE c.org_id=p_org AND c.id=r.contact_id; END IF;
  vars:='{}'::jsonb;
  IF e.kind='handover_published' THEN
   SELECT jsonb_build_object('phase',h.phase) INTO vars FROM app.handover_versions hv JOIN app.handover_records h
    ON h.org_id=hv.org_id AND h.id=hv.record_id WHERE hv.org_id=p_org AND hv.id=e.source_id;
  ELSIF e.kind='repair_approval_requested' THEN
   SELECT jsonb_build_object('amount_minor',v.amount_minor::text,'property',p.name,'item',t.title) INTO vars
    FROM app.b013_estimate_versions v JOIN public.properties p ON p.org_id=v.org_id AND p.id=v.property_id
    JOIN public.maintenance_tickets t ON t.org_id=v.org_id AND t.id=v.ticket_id WHERE v.org_id=p_org AND v.id=e.source_id AND v.currency='TWD';
  ELSIF e.kind='tenant_joined' THEN
   IF e.source_table='invitations' THEN
    SELECT jsonb_build_object('tenant',c.display_name) INTO vars FROM public.invitations i JOIN public.contacts c
     ON c.org_id=i.org_id AND c.id=i.contact_id WHERE i.org_id=p_org AND i.id=e.source_id;
   ELSE
    SELECT jsonb_build_object('tenant',coalesce(c.display_name,b.entered_name,b.display_name)) INTO vars FROM app.unit_bindings b
     LEFT JOIN public.contacts c ON c.org_id=b.org_id AND c.id=b.contact_id WHERE b.org_id=p_org AND b.id=e.source_id;
   END IF;
  ELSIF e.kind='vendor_time_confirmed' THEN
   SELECT jsonb_build_object('date',to_char(a.proposed_start AT TIME ZONE p.timezone,'YYYY-MM-DD'),
    'time',to_char(a.proposed_start AT TIME ZONE p.timezone,'HH24:MI'),'address',p.address_display) INTO vars
    FROM app.b088_time_responses tr JOIN app.b013_repair_appointments a ON a.org_id=tr.org_id AND a.id=tr.appointment_id
    JOIN public.maintenance_tickets t ON t.org_id=a.org_id AND t.id=a.ticket_id JOIN public.properties p ON p.org_id=t.org_id AND p.id=t.property_id
    WHERE tr.org_id=p_org AND tr.id=e.source_id;
  ELSIF e.kind='vendor_acceptance_recorded' THEN
   SELECT jsonb_build_object('date',to_char(a.recorded_at AT TIME ZONE p.timezone,'YYYY-MM-DD')) INTO vars
    FROM app.b119_vendor_acceptance_events a JOIN public.maintenance_tickets t ON t.org_id=a.org_id AND t.id=a.ticket_id
    JOIN public.properties p ON p.org_id=t.org_id AND p.id=t.property_id
    WHERE a.org_id=p_org AND a.id=e.source_id;
  END IF;
  recipient_id:=cr.id;context:=jsonb_build_object('kind',e.kind,'locale',coalesce(locale,'zh-TW'),'vars',coalesce(vars,'{}'::jsonb)||jsonb_build_object('company',company));RETURN NEXT;
 END LOOP;
END $$;

-- The source event precedes its B-105 decision in the same transaction. The
-- snapshot is emitted now; current delivery/read admission checks the effective decision.
CREATE TRIGGER b120_vendor_acceptance AFTER INSERT ON app.b119_vendor_acceptance_events
 FOR EACH ROW EXECUTE FUNCTION app.b120_source_hook();
COMMIT;
