-- Spec-Change: J7 step 5 (OWN-29-AC1…AC5, MGT-26): the owner's bell row 「{month} 月月報已出／已更新」 when an
-- owner report is issued (version 1) or a new version is recorded (b014, version 2+). B-120 kind
-- report_version_recorded, bell only: no b120_handoff_deliveries row is ever created for it, so it is never
-- deliverable by LINE or Email (it is not a PLT-55-AC1 row). Gated like every B-120 bell row
-- (b120 brand + handoff_notifications_v3 + notification_center_v2); no flag changes here.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';
-- Pin exact latest dollar-quoted prosrc bytes; CREATE OR REPLACE preserves existing ACLs.
DO $j7_preflight$
BEGIN
 -- 20261208090000_b119_vendor_notice.sql
 IF (SELECT md5(p.prosrc) FROM pg_proc p WHERE p.oid='app.b120_emit(uuid,text,uuid,boolean)'::regprocedure)
  IS DISTINCT FROM 'b9735a2ca64fb9cf4c5888d547902cc1' THEN RAISE EXCEPTION 'J7 notice preflight: app.b120_emit changed' USING ERRCODE='23514'; END IF;
 -- 20261208090000_b119_vendor_notice.sql
 IF (SELECT md5(p.prosrc) FROM pg_proc p WHERE p.oid='app.b120_recipient_current(uuid,uuid,boolean,boolean)'::regprocedure)
  IS DISTINCT FROM '0ac33a434503e86d782df84307f117ae' THEN RAISE EXCEPTION 'J7 notice preflight: app.b120_recipient_current changed' USING ERRCODE='23514'; END IF;
 -- 20261208090000_b119_vendor_notice.sql
 IF (SELECT md5(p.prosrc) FROM pg_proc p WHERE p.oid='app.b120_bell_content(uuid,uuid[],text)'::regprocedure)
  IS DISTINCT FROM '57c6a7b2c3be71c2a54c89aa4919378a' THEN RAISE EXCEPTION 'J7 notice preflight: app.b120_bell_content changed' USING ERRCODE='23514'; END IF;
 -- 20261124160000_b120_handoff_notifications.sql
 IF (SELECT md5(p.prosrc) FROM pg_proc p WHERE p.oid='app.b028_center_session(uuid,uuid,text,uuid,text,text,uuid,uuid)'::regprocedure)
  IS DISTINCT FROM '47f1a38e58e0c063040f8ffe7a5a97ba' THEN RAISE EXCEPTION 'J7 notice preflight: app.b028_center_session changed' USING ERRCODE='23514'; END IF;
 -- 20261124160000_b120_handoff_notifications.sql
 IF (SELECT md5(p.prosrc) FROM pg_proc p WHERE p.oid='app.b064_center_session(uuid,uuid,text,uuid,text,text,uuid,uuid)'::regprocedure)
  IS DISTINCT FROM '329d5e682f77dbe1bc99386db3d4c73f' THEN RAISE EXCEPTION 'J7 notice preflight: app.b064_center_session changed' USING ERRCODE='23514'; END IF;
END $j7_preflight$;

-- Exact prior CHECK shapes (as left by 20261208090000_b119_vendor_notice.sql).
CREATE TEMP TABLE j7_expected_handoff(kind text,source_table text) ON COMMIT DROP;
CREATE TEMP TABLE j7_expected_center(kind text,b010_event_id uuid,neutral_source_id uuid,ticket_id uuid,job_id uuid,esign_notice_id uuid,b120_event_id uuid) ON COMMIT DROP;
ALTER TABLE pg_temp.j7_expected_handoff ADD CONSTRAINT b120_handoff_events_kind_check CHECK(kind IN ('payment_confirmed','handover_published','repair_approval_requested',
 'payment_report_edited','payment_report_withdrawn','tenant_joined','dispatch_assigned','vendor_time_confirmed','vendor_acceptance_recorded'));
ALTER TABLE pg_temp.j7_expected_handoff ADD CONSTRAINT b120_handoff_events_source_table_check CHECK(source_table IN ('payments','handover_versions','b013_estimate_versions',
 'b117_report_changes','invitations','unit_bindings','repair_vendor_jobs','b088_time_responses','b119_vendor_acceptance_events'));
ALTER TABLE pg_temp.j7_expected_center ADD CONSTRAINT b028_center_events_kind_check CHECK(kind IN
 ('rent_due','rent_overdue','rent_manual','payment_confirmed','payment_rejected','payment_reversed','vendor_job_assigned',
 'esign_sign_requested','esign_signer_assigned','esign_objected','esign_identity_failed','esign_expired','esign_document_checked',
 'handover_published','repair_approval_requested','payment_report_edited','payment_report_withdrawn','tenant_joined','vendor_time_confirmed','vendor_acceptance_recorded'));
ALTER TABLE pg_temp.j7_expected_center ADD CONSTRAINT b017_center_exact_source CHECK(
 (b120_event_id IS NULL AND (

 (kind NOT LIKE 'esign\_%' AND kind<>'vendor_job_assigned' AND b010_event_id IS NOT NULL AND neutral_source_id IS NULL AND ticket_id IS NULL AND job_id IS NULL AND esign_notice_id IS NULL)
 OR (kind='vendor_job_assigned' AND b010_event_id IS NULL AND neutral_source_id IS NULL AND ticket_id IS NOT NULL AND job_id IS NOT NULL AND esign_notice_id IS NULL)
 OR (kind NOT LIKE 'esign\_%' AND kind<>'vendor_job_assigned' AND b010_event_id IS NULL AND neutral_source_id IS NOT NULL AND ticket_id IS NULL AND job_id IS NULL AND esign_notice_id IS NULL)
 OR (kind LIKE 'esign\_%' AND esign_notice_id IS NOT NULL AND b010_event_id IS NULL AND neutral_source_id IS NULL AND ticket_id IS NULL AND job_id IS NULL)
)) OR (b120_event_id IS NOT NULL AND b010_event_id IS NULL AND neutral_source_id IS NULL AND esign_notice_id IS NULL
 AND ((kind IN ('vendor_job_assigned','vendor_time_confirmed','vendor_acceptance_recorded') AND ticket_id IS NOT NULL AND job_id IS NOT NULL)
 OR (kind IN ('handover_published','repair_approval_requested','payment_report_edited','payment_report_withdrawn','tenant_joined') AND ticket_id IS NULL AND job_id IS NULL))));
DO $j7_constraints$
DECLARE c record;
BEGIN
 FOR c IN SELECT * FROM (VALUES ('app.b120_handoff_events','pg_temp.j7_expected_handoff','b120_handoff_events_kind_check'),
  ('app.b120_handoff_events','pg_temp.j7_expected_handoff','b120_handoff_events_source_table_check'),
  ('app.b028_center_events','pg_temp.j7_expected_center','b028_center_events_kind_check'),
  ('app.b028_center_events','pg_temp.j7_expected_center','b017_center_exact_source')) AS x(live,expected,name) LOOP
  IF (SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conrelid=c.live::regclass AND conname=c.name AND convalidated)
  IS DISTINCT FROM (SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conrelid=c.expected::regclass AND conname=c.name)
  THEN RAISE EXCEPTION 'J7 notice preflight: % changed',c.name USING ERRCODE='23514'; END IF;
 END LOOP;
END $j7_constraints$;
ALTER TABLE app.b120_handoff_events DROP CONSTRAINT b120_handoff_events_kind_check;
ALTER TABLE app.b120_handoff_events ADD CONSTRAINT b120_handoff_events_kind_check CHECK(kind IN ('payment_confirmed','handover_published','repair_approval_requested',
 'payment_report_edited','payment_report_withdrawn','tenant_joined','dispatch_assigned','vendor_time_confirmed','vendor_acceptance_recorded','report_version_recorded'));
ALTER TABLE app.b120_handoff_events DROP CONSTRAINT b120_handoff_events_source_table_check;
ALTER TABLE app.b120_handoff_events ADD CONSTRAINT b120_handoff_events_source_table_check CHECK(source_table IN ('payments','handover_versions','b013_estimate_versions',
 'b117_report_changes','invitations','unit_bindings','repair_vendor_jobs','b088_time_responses','b119_vendor_acceptance_events',
 'owner_statements','b014_statement_versions'));
ALTER TABLE app.b028_center_events DROP CONSTRAINT b028_center_events_kind_check;
ALTER TABLE app.b028_center_events ADD CONSTRAINT b028_center_events_kind_check CHECK(kind IN
 ('rent_due','rent_overdue','rent_manual','payment_confirmed','payment_rejected','payment_reversed','vendor_job_assigned',
 'esign_sign_requested','esign_signer_assigned','esign_objected','esign_identity_failed','esign_expired','esign_document_checked',
 'handover_published','repair_approval_requested','payment_report_edited','payment_report_withdrawn','tenant_joined','vendor_time_confirmed','vendor_acceptance_recorded','report_version_recorded'));
ALTER TABLE app.b028_center_events DROP CONSTRAINT b017_center_exact_source;
ALTER TABLE app.b028_center_events ADD CONSTRAINT b017_center_exact_source CHECK(
 (b120_event_id IS NULL AND (

 (kind NOT LIKE 'esign\_%' AND kind<>'vendor_job_assigned' AND b010_event_id IS NOT NULL AND neutral_source_id IS NULL AND ticket_id IS NULL AND job_id IS NULL AND esign_notice_id IS NULL)
 OR (kind='vendor_job_assigned' AND b010_event_id IS NULL AND neutral_source_id IS NULL AND ticket_id IS NOT NULL AND job_id IS NOT NULL AND esign_notice_id IS NULL)
 OR (kind NOT LIKE 'esign\_%' AND kind<>'vendor_job_assigned' AND b010_event_id IS NULL AND neutral_source_id IS NOT NULL AND ticket_id IS NULL AND job_id IS NULL AND esign_notice_id IS NULL)
 OR (kind LIKE 'esign\_%' AND esign_notice_id IS NOT NULL AND b010_event_id IS NULL AND neutral_source_id IS NULL AND ticket_id IS NULL AND job_id IS NULL)
)) OR (b120_event_id IS NOT NULL AND b010_event_id IS NULL AND neutral_source_id IS NULL AND esign_notice_id IS NULL
 AND ((kind IN ('vendor_job_assigned','vendor_time_confirmed','vendor_acceptance_recorded') AND ticket_id IS NOT NULL AND job_id IS NOT NULL)
 OR (kind IN ('handover_published','repair_approval_requested','payment_report_edited','payment_report_withdrawn','tenant_joined','report_version_recorded') AND ticket_id IS NULL AND job_id IS NULL))));

-- Internal helpers (no grants): the report behind a B-120 report source, the properties it covers, and one of
-- them the owner contact still owns today (the owner bell's page scope, as b028_center_mark_commit requires).
CREATE FUNCTION app.j7_report_statement(p_org uuid,p_source_table text,p_source uuid) RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,app AS $$
 SELECT CASE p_source_table
  WHEN 'owner_statements' THEN (SELECT st.id FROM public.owner_statements st WHERE st.org_id=p_org AND st.id=p_source)
  WHEN 'b014_statement_versions' THEN (SELECT v.statement_id FROM app.b014_statement_versions v WHERE v.org_id=p_org AND v.id=p_source)
 END
$$;
CREATE FUNCTION app.j7_report_covered(p_org uuid,p_statement uuid) RETURNS TABLE(property_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,app AS $$
 WITH st AS (SELECT * FROM public.owner_statements WHERE org_id=p_org AND id=p_statement),
 lines AS (SELECT DISTINCT l.property_id FROM public.owner_statement_lines l JOIN st ON l.org_id=st.org_id AND l.statement_id=st.id
  WHERE l.property_id IS NOT NULL)
 SELECT property_id FROM lines
 UNION
 SELECT DISTINCT po.property_id FROM public.property_owners po JOIN st ON po.org_id=st.org_id AND po.owner_contact_id=st.owner_contact_id
 WHERE NOT EXISTS(SELECT 1 FROM lines) AND po.effective_from<=st.period_end AND (po.effective_to IS NULL OR po.effective_to>st.period_start)
$$;
CREATE FUNCTION app.j7_report_property(p_org uuid,p_statement uuid,p_contact uuid) RETURNS uuid
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,public,app AS $$
 SELECT p.id FROM public.owner_statements st
 JOIN app.j7_report_covered(p_org,st.id) cov ON true
 JOIN public.properties p ON p.org_id=st.org_id AND p.id=cov.property_id
 JOIN public.property_owners po ON po.org_id=st.org_id AND po.owner_contact_id=p_contact AND po.property_id=p.id
 JOIN public.organizations o ON o.id=st.org_id
 WHERE st.org_id=p_org AND st.id=p_statement AND st.status='issued' AND st.owner_contact_id=p_contact
  AND po.effective_from<=(CASE WHEN EXISTS(SELECT 1 FROM pg_timezone_names z WHERE z.name=o.timezone) THEN (clock_timestamp() AT TIME ZONE o.timezone)::date END)
  AND (po.effective_to IS NULL OR po.effective_to>(CASE WHEN EXISTS(SELECT 1 FROM pg_timezone_names z WHERE z.name=o.timezone) THEN (clock_timestamp() AT TIME ZONE o.timezone)::date END))
 ORDER BY p.name,p.id LIMIT 1
$$;
REVOKE ALL ON FUNCTION app.j7_report_statement(uuid,text,uuid),app.j7_report_covered(uuid,uuid),app.j7_report_property(uuid,uuid,uuid)
 FROM PUBLIC,anon,authenticated,service_role;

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
   CASE WHEN k IN ('payment_confirmed','vendor_time_confirmed','vendor_acceptance_recorded','report_version_recorded') THEN 'handoff_result' ELSE 'handoff_action' END
  FROM public.contacts c WHERE c.org_id=p_org AND c.archived_at IS NULL AND (actor IS NULL OR app.b033_contact_user(c.org_id,c.id,persona) IS DISTINCT FROM actor)
  AND ((persona='vendor' AND c.is_vendor AND c.id=contact) OR (persona='owner' AND c.is_owner AND c.id=contact) OR (persona='tenant' AND c.is_tenant
   AND (contact IS NULL OR c.id=contact) AND EXISTS(SELECT 1 FROM public.lease_parties lp WHERE lp.org_id=p_org
    AND lp.lease_id=l AND lp.contact_id=c.id AND lp.role IN ('primary','co_tenant'))))
  ORDER BY coalesce(app.b033_contact_user(c.org_id,c.id,persona),c.id),c.id ON CONFLICT DO NOTHING;
 END IF;
 INSERT INTO app.b120_handoff_deliveries(org_id,recipient_id)
 SELECT p_org,r.id FROM app.b120_handoff_recipients r WHERE r.event_id=e AND app.b120_enabled(p_org,p_env_v2)
  AND k<>'report_version_recorded'; -- J7 step 5: bell-only, never LINE or Email (not a PLT-55-AC1 row)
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
  ELSIF e.kind='report_version_recorded' THEN
   SELECT jsonb_build_object('month',extract(month FROM st.period_start)::int::text,
    'version_no',CASE WHEN e.source_table='owner_statements' THEN '1' ELSE (SELECT v.version_no::text FROM app.b014_statement_versions v
     WHERE v.org_id=p_org AND v.id=e.source_id AND v.statement_id=st.id) END,
    'property_count',(SELECT count(*)::text FROM app.j7_report_covered(p_org,st.id)),
    'property',(SELECT CASE WHEN count(*)=1 THEN min(p.name) END FROM app.j7_report_covered(p_org,st.id) cov
     JOIN public.properties p ON p.org_id=p_org AND p.id=cov.property_id)) INTO vars
    FROM public.owner_statements st WHERE st.org_id=p_org AND st.id=app.j7_report_statement(p_org,e.source_table,e.source_id);
  END IF;
  recipient_id:=cr.id;context:=jsonb_build_object('kind',e.kind,'locale',coalesce(locale,'zh-TW'),'vars',coalesce(vars,'{}'::jsonb)||jsonb_build_object('company',company));RETURN NEXT;
 END LOOP;
END $$;

CREATE OR REPLACE FUNCTION app.b028_center_session(p_org uuid, p_live uuid, p_env text, p_session uuid, p_persona text, p_role text, p_mark uuid DEFAULT NULL::uuid, p_cursor uuid DEFAULT NULL::uuid)
 RETURNS TABLE(recipient_id uuid, kind text, occurred_at timestamp with time zone, read_at timestamp with time zone, continuation uuid)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'app'
AS $function$
DECLARE v_actor uuid:=auth.uid(); r record; v_lease uuid; v_property uuid; v_read timestamptz; v_count integer:=0; v_scanned integer:=0; v_after_time timestamptz; v_after_id uuid; v_last_time timestamptz; v_last_id uuid; v_owner_recipients uuid[]:=ARRAY[]::uuid[]; v_esign boolean:=false;
BEGIN
 IF NOT app.b028_center_context(p_org,p_live,p_env,p_session,p_persona,p_role) THEN RETURN; END IF;
 -- B001-S3-bell: e-sign rows are listed only while esign_bell is on (read after the context's org lock).
 v_esign:=app.b001s3_bell_enabled(p_org);
 DELETE FROM app.b028_center_cursors WHERE id IN (SELECT cur.id FROM app.b028_center_cursors cur WHERE cur.expires_at<=clock_timestamp() ORDER BY cur.expires_at,cur.id LIMIT 100 FOR UPDATE SKIP LOCKED);
 IF p_cursor IS NOT NULL THEN
  SELECT cur.after_time,cur.after_id INTO v_after_time,v_after_id FROM app.b028_center_cursors cur
   WHERE cur.id=p_cursor AND cur.org_id=p_org AND cur.actor_id=v_actor AND cur.session_id=p_session AND cur.persona=p_persona AND cur.expires_at>clock_timestamp();
  IF NOT FOUND THEN RAISE EXCEPTION 'Notification unavailable' USING ERRCODE='42501'; END IF;
 END IF;
 FOR r IN SELECT ent.id AS rid,ent.contact_id,ent.member_id,e.id AS eid,e.kind AS ekind,e.occurred_at AS happened,e.b010_event_id,e.neutral_source_id,e.ticket_id,e.job_id,e.esign_notice_id,e.b120_event_id,ent.b120_recipient_id -- B-120: handoff source and recipient
   FROM app.b028_center_recipients ent JOIN app.b028_center_events e ON e.id=ent.event_id AND e.org_id=ent.org_id
   WHERE ent.org_id=p_org AND ent.persona=p_persona AND ent.principal_user_id=v_actor AND (p_mark IS NULL OR ent.id=p_mark)
     AND (p_mark IS NOT NULL OR v_after_time IS NULL OR (e.occurred_at,ent.id)>(v_after_time,v_after_id))
   ORDER BY e.occurred_at,ent.id LIMIT 500
 LOOP
  v_scanned:=v_scanned+1; v_last_time:=r.happened; v_last_id:=r.rid;
  v_lease:=NULL; v_property:=NULL;
  -- B-120 BEGIN: handoff authorization; legacy rows retain bell-2 checks.
  IF r.b120_event_id IS NOT NULL THEN
   IF NOT app.b120_recipient_current(p_org,r.b120_recipient_id,current_setting('app.b120_env_v2',true)='true',false) THEN CONTINUE; END IF;
   SELECT he.lease_id,coalesce(l.property_id,t.property_id) INTO v_lease,v_property FROM app.b120_handoff_events he
    LEFT JOIN public.leases l ON l.org_id=he.org_id AND l.id=he.lease_id
    LEFT JOIN public.maintenance_tickets t ON t.org_id=he.org_id AND t.id=he.ticket_id WHERE he.org_id=p_org AND he.id=r.b120_event_id;
   -- J7 step 5: a report has no lease or ticket; its scope is one of its properties the owner still owns.
   IF r.ekind='report_version_recorded' THEN
    IF p_persona<>'owner' THEN CONTINUE; END IF;
    SELECT app.j7_report_property(p_org,app.j7_report_statement(p_org,he.source_table,he.source_id),r.contact_id) INTO v_property
     FROM app.b120_handoff_events he WHERE he.org_id=p_org AND he.id=r.b120_event_id;
    IF v_property IS NULL THEN CONTINUE; END IF;
   END IF;
   IF p_persona='staff' AND NOT EXISTS(SELECT 1 FROM public.org_members m WHERE m.id=r.member_id AND m.user_id=v_actor AND m.role::text=p_role) THEN CONTINUE; END IF;
  ELSE -- B-120 END: existing bell-2 branch follows.
  IF r.b010_event_id IS NOT NULL THEN
   SELECT b.lease_id INTO v_lease FROM app.b010_source_events b WHERE b.org_id=p_org AND b.id=r.b010_event_id AND b.kind=r.ekind;
  ELSIF r.neutral_source_id IS NOT NULL THEN
   SELECT n.lease_id INTO v_lease FROM app.b017_occurrences n WHERE n.org_id=p_org AND n.id=r.neutral_source_id AND n.kind=r.ekind;
  ELSIF r.esign_notice_id IS NOT NULL THEN
   IF NOT v_esign THEN CONTINUE; END IF;
   SELECT n.lease_id INTO v_lease FROM app.b001s3_esign_notices n WHERE n.org_id=p_org AND n.id=r.esign_notice_id AND n.kind=r.ekind;
   SELECT l.property_id INTO v_property FROM public.leases l WHERE l.org_id=p_org AND l.id=v_lease;
  ELSE
   SELECT t.lease_id,t.property_id INTO v_lease,v_property FROM public.maintenance_tickets t JOIN public.repair_vendor_jobs j ON j.ticket_id=t.id AND j.org_id=t.org_id
    WHERE t.org_id=p_org AND t.id=r.ticket_id AND j.id=r.job_id;
  END IF;
  IF p_persona='staff' THEN
   IF NOT EXISTS (SELECT 1 FROM public.org_members m JOIN public.organizations o ON o.id=p_org WHERE m.id=r.member_id AND m.user_id=v_actor AND m.status='active' AND m.role::text=p_role AND m.org_id=CASE WHEN o.environment='sandbox' THEN o.live_org_id ELSE o.id END
     AND ((r.ekind LIKE 'payment_%' AND m.role IN ('admin','manager','accountant')) OR (r.ekind IN ('rent_due','rent_overdue','rent_manual') AND m.role IN ('admin','manager')) OR (r.ekind='vendor_job_assigned' AND m.role IN ('admin','manager','maintenance'))
     OR (r.esign_notice_id IS NOT NULL AND r.ekind IN ('esign_signer_assigned','esign_objected','esign_identity_failed','esign_expired') AND m.role IN ('admin','manager')))) THEN CONTINUE; END IF;
  ELSIF p_persona='tenant' THEN
   IF v_lease IS NULL THEN CONTINUE; END IF;
   IF r.ticket_id IS NOT NULL THEN PERFORM app.lock_tables_nowait_retry(ARRAY['public.contacts']::regclass[], 'SHARE'); END IF;
   PERFORM 1 FROM public.contacts c JOIN public.lease_parties lp ON lp.contact_id=c.id AND lp.org_id=c.org_id
    WHERE c.id=r.contact_id AND c.org_id=p_org AND c.user_id=v_actor AND c.is_tenant AND c.archived_at IS NULL AND lp.lease_id=v_lease AND lp.role IN ('primary','co_tenant') FOR SHARE OF c,lp NOWAIT;
   IF NOT FOUND THEN CONTINUE; END IF;
  ELSE
   IF (r.ekind<>'vendor_job_assigned' AND NOT (r.ekind IN ('esign_sign_requested','esign_document_checked') AND r.esign_notice_id IS NOT NULL)) OR v_property IS NULL THEN CONTINUE; END IF;
   PERFORM 1 FROM public.contacts c JOIN public.property_owners po ON po.owner_contact_id=c.id AND po.org_id=c.org_id JOIN public.organizations o ON o.id=c.org_id
    WHERE c.id=r.contact_id AND c.org_id=p_org AND c.user_id=v_actor AND c.is_owner AND c.archived_at IS NULL AND po.property_id=v_property
      AND EXISTS(SELECT 1 FROM pg_timezone_names z WHERE z.name=o.timezone) AND po.effective_from<=(clock_timestamp() AT TIME ZONE o.timezone)::date AND (po.effective_to IS NULL OR po.effective_to>(clock_timestamp() AT TIME ZONE o.timezone)::date) FOR SHARE OF c,po NOWAIT;
   IF NOT FOUND THEN CONTINUE; END IF;
  END IF;
  IF v_lease IS NOT NULL THEN PERFORM 1 FROM public.leases l WHERE l.id=v_lease AND l.org_id=p_org FOR SHARE NOWAIT; IF NOT FOUND THEN CONTINUE; END IF; END IF;
  IF r.ticket_id IS NOT NULL THEN
   PERFORM 1 FROM public.maintenance_tickets t WHERE t.id=r.ticket_id AND t.org_id=p_org AND t.lease_id IS NOT DISTINCT FROM v_lease AND t.property_id=v_property FOR SHARE NOWAIT;
   IF NOT FOUND THEN CONTINUE; END IF;
   IF p_persona='tenant' AND NOT app.tenant_owns_ticket(r.ticket_id) THEN CONTINUE; END IF;
   PERFORM 1 FROM public.repair_vendor_jobs j WHERE j.id=r.job_id AND j.ticket_id=r.ticket_id AND j.org_id=p_org FOR SHARE NOWAIT;
   IF NOT FOUND THEN CONTINUE; END IF;
  END IF;
  END IF; -- B-120: close handoff/legacy branch.
  PERFORM 1 FROM app.b028_center_events e JOIN app.b028_center_recipients ent ON ent.event_id=e.id AND ent.org_id=e.org_id
   WHERE e.id=r.eid AND ent.id=r.rid AND ent.principal_user_id=v_actor AND ent.persona=p_persona FOR SHARE OF e,ent NOWAIT;
  IF NOT FOUND OR NOT EXISTS(SELECT 1 FROM public.auth_sessions s WHERE s.id=p_session AND s.user_id=v_actor AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp()) THEN RAISE EXCEPTION 'Notification unavailable' USING ERRCODE='42501'; END IF;
  IF p_mark IS NOT NULL THEN
   INSERT INTO app.b028_center_reads(org_id,recipient_id) VALUES(p_org,r.rid) ON CONFLICT DO NOTHING;
   IF NOT EXISTS(SELECT 1 FROM public.auth_sessions s WHERE s.id=p_session AND s.user_id=v_actor AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp()) THEN RAISE EXCEPTION 'Notification unavailable' USING ERRCODE='42501'; END IF;
   INSERT INTO app.b028_center_mark_contexts(tx_id,org_id,recipient_id,actor_id,session_id,persona,contact_id,property_id) VALUES(txid_current(),p_org,r.rid,v_actor,p_session,p_persona,r.contact_id,v_property) ON CONFLICT DO NOTHING;
  END IF;
  SELECT rd.read_at INTO v_read FROM app.b028_center_reads rd WHERE rd.org_id=p_org AND rd.recipient_id=r.rid;
  IF p_persona='owner' THEN v_owner_recipients:=array_append(v_owner_recipients,r.rid); END IF;
  recipient_id:=r.rid; kind:=r.ekind; occurred_at:=r.happened; read_at:=v_read; continuation:=NULL; RETURN NEXT;
  v_count:=v_count+1; IF v_count>=100 THEN EXIT; END IF;
 END LOOP;
 IF p_mark IS NULL AND (v_count>=100 OR v_scanned>=500) THEN
  IF NOT EXISTS(SELECT 1 FROM public.auth_sessions sess WHERE sess.id=p_session AND sess.user_id=v_actor AND sess.revoked_at IS NULL AND sess.expires_at>clock_timestamp()) THEN RAISE EXCEPTION 'Notification unavailable' USING ERRCODE='42501'; END IF;
  INSERT INTO app.b028_center_cursors(org_id,actor_id,session_id,persona,after_time,after_id) VALUES(p_org,v_actor,p_session,p_persona,v_last_time,v_last_id) RETURNING id INTO continuation;
  recipient_id:=NULL;kind:=NULL;occurred_at:=NULL;read_at:=NULL; RETURN NEXT;
 END IF;
 IF NOT EXISTS(SELECT 1 FROM public.auth_sessions sess WHERE sess.id=p_session AND sess.user_id=v_actor AND sess.revoked_at IS NULL AND sess.expires_at>clock_timestamp()) THEN RAISE EXCEPTION 'Notification unavailable' USING ERRCODE='42501'; END IF;
 IF p_persona='owner' AND EXISTS(SELECT 1 FROM unnest(v_owner_recipients) AS requested(id) JOIN app.b028_center_recipients ent ON ent.id=requested.id JOIN app.b028_center_events e ON e.id=ent.event_id AND e.org_id=ent.org_id JOIN public.maintenance_tickets t ON t.id=e.ticket_id AND t.org_id=e.org_id
  WHERE NOT EXISTS(SELECT 1 FROM public.organizations o JOIN public.contacts c ON c.org_id=o.id JOIN public.property_owners po ON po.org_id=o.id AND po.owner_contact_id=c.id
   WHERE o.id=p_org AND c.id=ent.contact_id AND c.user_id=v_actor AND c.is_owner AND c.archived_at IS NULL AND po.property_id=t.property_id AND EXISTS(SELECT 1 FROM pg_timezone_names z WHERE z.name=o.timezone)
    AND po.effective_from<=(clock_timestamp() AT TIME ZONE o.timezone)::date AND (po.effective_to IS NULL OR po.effective_to>(clock_timestamp() AT TIME ZONE o.timezone)::date))) THEN
  RAISE EXCEPTION 'Notification unavailable' USING ERRCODE='42501'; END IF;
 -- B001-S3-bell: the same final owner re-check for e-sign rows, on the notice's lease property.
 IF p_persona='owner' AND EXISTS(SELECT 1 FROM unnest(v_owner_recipients) AS requested(id) JOIN app.b028_center_recipients ent ON ent.id=requested.id JOIN app.b028_center_events e ON e.id=ent.event_id AND e.org_id=ent.org_id
  JOIN app.b001s3_esign_notices n ON n.id=e.esign_notice_id AND n.org_id=e.org_id JOIN public.leases l ON l.id=n.lease_id AND l.org_id=n.org_id
  WHERE NOT EXISTS(SELECT 1 FROM public.organizations o JOIN public.contacts c ON c.org_id=o.id JOIN public.property_owners po ON po.org_id=o.id AND po.owner_contact_id=c.id
   WHERE o.id=p_org AND c.id=ent.contact_id AND c.user_id=v_actor AND c.is_owner AND c.archived_at IS NULL AND po.property_id=l.property_id AND EXISTS(SELECT 1 FROM pg_timezone_names z WHERE z.name=o.timezone)
    AND po.effective_from<=(clock_timestamp() AT TIME ZONE o.timezone)::date AND (po.effective_to IS NULL OR po.effective_to>(clock_timestamp() AT TIME ZONE o.timezone)::date))) THEN
  RAISE EXCEPTION 'Notification unavailable' USING ERRCODE='42501'; END IF;
END $function$;

CREATE OR REPLACE FUNCTION app.b064_center_session(p_org uuid, p_live uuid, p_env text, p_session uuid, p_persona text, p_role text, p_mark uuid DEFAULT NULL::uuid, p_cursor uuid DEFAULT NULL::uuid)
 RETURNS TABLE(recipient_id uuid, kind text, occurred_at timestamp with time zone, read_at timestamp with time zone, continuation uuid, place text, unit_label text, org_timezone text, dest_kind text, dest_ref uuid, dest_lease uuid, dest_unit uuid, dest_room uuid, dest_property uuid, dest_month text)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'app'
AS $function$
#variable_conflict use_column
DECLARE r record; ev record; v_tz text; v_lease uuid; v_invoice uuid; v_payment uuid; v_ticket uuid; v_property uuid; v_unit uuid; v_room uuid; v_version uuid;
BEGIN
 IF p_persona IS NULL OR p_persona NOT IN ('staff','tenant','owner') THEN RAISE EXCEPTION 'Notification unavailable' USING ERRCODE='42501'; END IF;
 SELECT o.timezone INTO v_tz FROM public.organizations o WHERE o.id=p_org AND EXISTS(SELECT 1 FROM pg_timezone_names z WHERE z.name=o.timezone);
 FOR r IN SELECT inner_row.* FROM app.b028_center_session(p_org,p_live,p_env,p_session,p_persona,p_role,p_mark,p_cursor) AS inner_row LOOP
  recipient_id:=r.recipient_id; kind:=r.kind; occurred_at:=r.occurred_at; read_at:=r.read_at; continuation:=r.continuation;
  place:=NULL; unit_label:=NULL; org_timezone:=NULL; dest_kind:=NULL; dest_ref:=NULL; dest_lease:=NULL; dest_unit:=NULL; dest_room:=NULL; dest_property:=NULL; dest_month:=NULL;
  IF r.recipient_id IS NOT NULL THEN
   SELECT e.kind AS ekind,e.b010_event_id,e.neutral_source_id,e.ticket_id,e.esign_notice_id,e.b120_event_id INTO ev FROM app.b028_center_recipients ent
    JOIN app.b028_center_events e ON e.id=ent.event_id AND e.org_id=ent.org_id WHERE ent.org_id=p_org AND ent.id=r.recipient_id;
   v_lease:=NULL; v_invoice:=NULL; v_payment:=NULL; v_ticket:=NULL; v_property:=NULL; v_unit:=NULL; v_room:=NULL; v_version:=NULL;
   IF ev.b120_event_id IS NOT NULL THEN
    SELECT he.lease_id,he.ticket_id,he.unit_id,CASE WHEN he.kind IN ('payment_report_edited','payment_report_withdrawn') THEN he.source_id END
     INTO v_lease,v_ticket,v_unit,v_payment FROM app.b120_handoff_events he WHERE he.org_id=p_org AND he.id=ev.b120_event_id;
    IF v_ticket IS NOT NULL THEN SELECT t.property_id,t.unit_id,t.room_id INTO v_property,v_unit,v_room FROM public.maintenance_tickets t WHERE t.org_id=p_org AND t.id=v_ticket; END IF;
   ELSIF ev.b010_event_id IS NOT NULL THEN
    SELECT b.lease_id,b.invoice_id,b.payment_id INTO v_lease,v_invoice,v_payment FROM app.b010_source_events b WHERE b.org_id=p_org AND b.id=ev.b010_event_id;
   ELSIF ev.neutral_source_id IS NOT NULL THEN
    SELECT n.lease_id,n.invoice_id,n.payment_id INTO v_lease,v_invoice,v_payment FROM app.b017_occurrences n WHERE n.org_id=p_org AND n.id=ev.neutral_source_id;
   ELSIF ev.esign_notice_id IS NOT NULL THEN
    SELECT n.lease_id,n.version_id INTO v_lease,v_version FROM app.b001s3_esign_notices n WHERE n.org_id=p_org AND n.id=ev.esign_notice_id;
   ELSE
    SELECT t.id,t.lease_id,t.property_id,t.unit_id,t.room_id INTO v_ticket,v_lease,v_property,v_unit,v_room FROM public.maintenance_tickets t WHERE t.org_id=p_org AND t.id=ev.ticket_id;
   END IF;
   IF v_ticket IS NULL AND v_lease IS NOT NULL THEN
    SELECT l.property_id,l.unit_id INTO v_property,v_unit FROM public.leases l WHERE l.org_id=p_org AND l.id=v_lease;
   END IF;
   SELECT p.name INTO place FROM public.properties p WHERE p.org_id=p_org AND p.id=v_property;
   IF p_persona='staff' AND v_unit IS NOT NULL THEN SELECT u.label INTO unit_label FROM public.units u WHERE u.org_id=p_org AND u.id=v_unit; END IF;
   org_timezone:=v_tz;
   IF p_mark IS NOT NULL THEN
    dest_lease:=v_lease; dest_property:=v_property;
    IF ev.ekind='handover_published' THEN
     SELECT CASE h.phase WHEN 'move_in' THEN 'handover_in' WHEN 'move_out' THEN 'handover_out' END,v.id INTO dest_kind,dest_ref
      FROM app.b120_handoff_events he JOIN app.handover_versions v ON v.org_id=he.org_id AND v.id=he.source_id
      JOIN app.handover_records h ON h.org_id=v.org_id AND h.id=v.record_id WHERE he.org_id=p_org AND he.id=ev.b120_event_id;
    ELSIF ev.ekind='report_version_recorded' THEN
     -- J7 step 5: the owner's report for that month (O-RPT).
     dest_kind:='report';
     SELECT st.id,to_char(st.period_start,'YYYY-MM') INTO dest_ref,dest_month FROM app.b120_handoff_events he
      JOIN public.owner_statements st ON st.org_id=he.org_id AND st.id=app.j7_report_statement(p_org,he.source_table,he.source_id)
      WHERE he.org_id=p_org AND he.id=ev.b120_event_id;
    ELSIF ev.ekind='tenant_joined' THEN
     dest_kind:='tenant';
     SELECT coalesce(i.contact_id,b.contact_id) INTO dest_ref FROM app.b120_handoff_events he
      LEFT JOIN public.invitations i ON he.source_table='invitations' AND i.org_id=he.org_id AND i.id=he.source_id
      LEFT JOIN app.unit_bindings b ON he.source_table='unit_bindings' AND b.org_id=he.org_id AND b.id=he.source_id
      WHERE he.org_id=p_org AND he.id=ev.b120_event_id;
    ELSIF v_ticket IS NOT NULL THEN
     dest_kind:='repair'; dest_ref:=v_ticket; dest_unit:=v_unit; dest_room:=v_room;
    ELSIF v_version IS NOT NULL THEN
     -- B001-S3-bell: the signing (version) is the reference; the lease is the page scope.
     dest_kind:='esign'; dest_ref:=v_version; dest_unit:=v_unit;
    ELSIF v_invoice IS NOT NULL THEN
     dest_kind:='rent'; dest_ref:=v_invoice;
     SELECT to_char(date_trunc('month',i.period_start),'YYYY-MM') INTO dest_month FROM public.invoices i WHERE i.org_id=p_org AND i.id=v_invoice;
    ELSE
     dest_kind:='payment'; dest_ref:=v_payment;
     IF p_persona='staff' THEN
      -- The 收款 bill row of the payment's first allocation: that invoice's lease and month. No allocation → no bill
      -- row to highlight (dest_lease NULL) and the payment's own month.
      dest_lease:=NULL;
      SELECT to_char(date_trunc('month',i.period_start),'YYYY-MM'),i.lease_id INTO dest_month,dest_lease FROM public.payment_allocations pa
       JOIN public.invoices i ON i.org_id=pa.org_id AND i.id=pa.invoice_id
       WHERE pa.org_id=p_org AND pa.payment_id=v_payment AND i.period_start IS NOT NULL ORDER BY i.period_start,i.lease_id,i.id LIMIT 1;
     END IF;
     IF dest_month IS NULL THEN
      SELECT to_char(pm.paid_on,'YYYY-MM') INTO dest_month FROM public.payments pm WHERE pm.org_id=p_org AND pm.id=v_payment;
     END IF;
    END IF;
   END IF;
  END IF;
  RETURN NEXT;
 END LOOP;
END $function$;

-- Sources: the issued report (insert, or a status change to issued) and each recorded version. b120_emit
-- re-reads the row; a replay or a non-issued status adds nothing (UNIQUE(org_id,source_table,source_id,kind)).
CREATE TRIGGER b120_owner_report AFTER INSERT OR UPDATE OF status ON public.owner_statements
 FOR EACH ROW EXECUTE FUNCTION app.b120_source_hook();
CREATE TRIGGER b120_report_version AFTER INSERT ON app.b014_statement_versions
 FOR EACH ROW EXECUTE FUNCTION app.b120_source_hook();
COMMIT;
