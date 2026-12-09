-- B-120b / PR-081: LINE-only signing notice; no new bell, mail or transport.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';
-- Pin the exact previous definitions; CREATE OR REPLACE retains their ACLs.
DO $preflight$
BEGIN
 IF (SELECT md5(p.prosrc) FROM pg_proc p WHERE p.oid='app.b120_flag(uuid,text)'::regprocedure)
  IS DISTINCT FROM '6f27cdd29867fd4cdefa07a4711b9d10' THEN RAISE EXCEPTION 'B120b preflight: b120_flag changed' USING ERRCODE='23514'; END IF;
 IF (SELECT md5(p.prosrc) FROM pg_proc p WHERE p.oid='app.b120_emit(uuid,text,uuid,boolean)'::regprocedure)
  IS DISTINCT FROM '19a5201a3b410d4fb033dd02da785511' THEN RAISE EXCEPTION 'B120b preflight: b120_emit changed' USING ERRCODE='23514'; END IF;
 IF (SELECT md5(p.prosrc) FROM pg_proc p WHERE p.oid='app.b120_recipient_current(uuid,uuid,boolean,boolean)'::regprocedure)
  IS DISTINCT FROM 'b5c9e8288bfba041fd3e428ef26ecdcc' THEN RAISE EXCEPTION 'B120b preflight: b120_recipient_current changed' USING ERRCODE='23514'; END IF;
 IF (SELECT md5(p.prosrc) FROM pg_proc p WHERE p.oid='app.b120_deliverable(uuid,uuid,boolean)'::regprocedure)
  IS DISTINCT FROM '88aac2189dcc1daa8b26b2f68dc4daf1' THEN RAISE EXCEPTION 'B120b preflight: b120_deliverable changed' USING ERRCODE='23514'; END IF;
 IF (SELECT md5(p.prosrc) FROM pg_proc p WHERE p.oid='app.b120_context(uuid,uuid,boolean)'::regprocedure)
  IS DISTINCT FROM 'bb42613b3611ac6037fee5d29e4878ab' THEN RAISE EXCEPTION 'B120b preflight: b120_context changed' USING ERRCODE='23514'; END IF;
 IF (SELECT md5(p.prosrc) FROM pg_proc p WHERE p.oid='app.b120_email(uuid,uuid,boolean,text)'::regprocedure)
  IS DISTINCT FROM '37ec279ac7ed39e997c1b37bd47c686d' THEN RAISE EXCEPTION 'B120b preflight: b120_email changed' USING ERRCODE='23514'; END IF;

END $preflight$;
INSERT INTO public.platform_settings(key,value) VALUES
 ('esign_line_notice','{"enabled":false,"allowed_org_ids":[]}'::jsonb)
 ON CONFLICT(key) DO NOTHING;

-- Exact J7 CHECK shapes (no changes to the legacy signing bell registry).
CREATE TEMP TABLE b120b_expected_handoff(kind text,source_table text) ON COMMIT DROP;
ALTER TABLE pg_temp.b120b_expected_handoff ADD CONSTRAINT b120_handoff_events_kind_check CHECK(kind IN ('payment_confirmed','handover_published','repair_approval_requested',
 'payment_report_edited','payment_report_withdrawn','tenant_joined','dispatch_assigned','vendor_time_confirmed','vendor_acceptance_recorded','report_version_recorded'));
ALTER TABLE pg_temp.b120b_expected_handoff ADD CONSTRAINT b120_handoff_events_source_table_check CHECK(source_table IN ('payments','handover_versions','b013_estimate_versions',
 'b117_report_changes','invitations','unit_bindings','repair_vendor_jobs','b088_time_responses','b119_vendor_acceptance_events',
 'owner_statements','b014_statement_versions'));
DO $constraints$
DECLARE name text;
BEGIN
 FOREACH name IN ARRAY ARRAY['b120_handoff_events_kind_check','b120_handoff_events_source_table_check'] LOOP
  IF (SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conrelid='app.b120_handoff_events'::regclass AND conname=name AND convalidated)
  IS DISTINCT FROM (SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conrelid='pg_temp.b120b_expected_handoff'::regclass AND conname=name)
  THEN RAISE EXCEPTION 'B120b preflight: % changed',name USING ERRCODE='23514'; END IF;
 END LOOP;
END $constraints$;
ALTER TABLE app.b120_handoff_events DROP CONSTRAINT b120_handoff_events_kind_check;
ALTER TABLE app.b120_handoff_events ADD CONSTRAINT b120_handoff_events_kind_check CHECK(kind IN ('payment_confirmed','handover_published','repair_approval_requested',
 'payment_report_edited','payment_report_withdrawn','tenant_joined','dispatch_assigned','vendor_time_confirmed','vendor_acceptance_recorded','report_version_recorded','esign_sign_requested'));
ALTER TABLE app.b120_handoff_events DROP CONSTRAINT b120_handoff_events_source_table_check;
ALTER TABLE app.b120_handoff_events ADD CONSTRAINT b120_handoff_events_source_table_check CHECK(source_table IN ('payments','handover_versions','b013_estimate_versions',
 'b117_report_changes','invitations','unit_bindings','repair_vendor_jobs','b088_time_responses','b119_vendor_acceptance_events',
 'owner_statements','b014_statement_versions','esign_versions'));

CREATE OR REPLACE FUNCTION app.b120_flag(p_org uuid,p_key text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog, pg_temp AS $$
 SELECT p_key IN ('handoff_notifications_v3','notification_center_v2','payment_results_v2','handover_records','repair_approvals',
  'line_rent_push','line_repair_push','line_dispatch_push','esign_line_notice')
 AND (nullif(current_setting('app.active_org_id',true),'') IS NULL OR current_setting('app.active_org_id',true)=p_org::text)
 AND EXISTS(SELECT 1 FROM public.organizations o JOIN public.platform_settings f ON f.key=p_key
  WHERE o.id=p_org AND o.feature_flags->p_key='true'::jsonb AND f.value->'enabled'='true'::jsonb
  AND jsonb_typeof(f.value->'allowed_org_ids')='array' AND f.value->'allowed_org_ids' @> jsonb_build_array(p_org::text))
$$;


-- Shared admission/dispatch authority: use the exact contact snapshot of the
-- signer, never discover a different contact at delivery time. Company/staff
-- signers get no LINE (B-134); their original signing Email/bell is unchanged.
CREATE FUNCTION app.b120_esign_eligible(p_org uuid,p_version uuid,p_env_v2 boolean)
RETURNS TABLE(principal_id uuid,contact_id uuid,persona text,lease_id uuid,actor_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog, pg_temp AS $$
 SELECT es.id,c.id,es.party_role,ec.lease_id,sender.id
 FROM public.esign_versions ev JOIN public.esign_cases ec ON ec.id=ev.case_id
 JOIN public.esign_signers es ON es.version_id=ev.id
 JOIN public.contacts c ON c.org_id=ec.org_id AND c.id::text=es.state->>'contactId' AND c.user_id=es.id
 JOIN public.leases l ON l.org_id=ec.org_id AND l.id=ec.lease_id
 JOIN public.organizations o ON o.id=ec.org_id
 CROSS JOIN LATERAL (SELECT app.b001s3_bell_sender(ec.id,ev.id) AS id) sender
 WHERE ec.org_id=p_org AND ev.id=p_version AND ev.state->'v3'='true'::jsonb
  AND app.b120_enabled(p_org,p_env_v2) AND app.b120_flag(p_org,'esign_line_notice')
  AND app.b033_push_enabled(p_org) AND app.b033_portal_enabled(p_org,es.party_role)
  AND ev.status IN ('sent','partially_signed') AND ev.sign_by>clock_timestamp()
  AND (ev.state->'halted' IS NULL OR ev.state->'halted'='null'::jsonb)
  AND NOT EXISTS(SELECT 1 FROM public.esign_versions newer JOIN public.esign_cases nc ON nc.id=newer.case_id
   WHERE nc.org_id=p_org AND nc.lease_id=ec.lease_id AND (newer.created_at,newer.id)>(ev.created_at,ev.id))
  AND es.party_role IN ('tenant','owner') AND es.signed_at IS NULL AND sender.id IS NOT NULL AND es.id<>sender.id
  AND c.archived_at IS NULL
  AND NOT EXISTS(SELECT 1 FROM public.org_members m WHERE m.org_id=p_org AND m.user_id=es.id AND m.status='active')
  AND ((es.party_role='tenant' AND c.is_tenant AND EXISTS(SELECT 1 FROM public.lease_parties lp
   WHERE lp.org_id=p_org AND lp.lease_id=ec.lease_id AND lp.contact_id=c.id AND lp.role IN ('primary','co_tenant')))
   OR (es.party_role='owner' AND c.is_owner AND EXISTS(SELECT 1 FROM public.property_owners po
   WHERE po.org_id=p_org AND po.property_id=l.property_id AND po.owner_contact_id=c.id
   AND po.effective_from<=(clock_timestamp() AT TIME ZONE o.timezone)::date
   AND (po.effective_to IS NULL OR po.effective_to>(clock_timestamp() AT TIME ZONE o.timezone)::date))))
  AND NOT EXISTS(SELECT 1 FROM app.b120_handoff_preferences p WHERE p.org_id=p_org AND p.persona=es.party_role
   AND (p.contact_id=c.id OR p.principal_id=es.id) AND NOT p.handoff_action)
  AND EXISTS(SELECT 1 FROM public.line_account_links al JOIN app.b033_line_identities i
   ON i.id=al.login_identity_id AND i.line_channel_id=al.line_channel_id
   WHERE al.org_id=p_org AND al.contact_id=c.id AND al.persona=es.party_role
    AND al.line_channel_id=app.b033_selected_channel(p_org)
    AND al.status='linked' AND al.unlinked_at IS NULL AND al.identity_verified_at IS NOT NULL
    AND al.is_friend AND al.notification_opt_in AND i.user_id=es.id
    AND i.status='linked' AND i.unlinked_at IS NULL AND i.friend_state)
$$;
REVOKE ALL ON FUNCTION app.b120_esign_eligible(uuid,uuid,boolean) FROM PUBLIC,anon,authenticated,service_role;

CREATE OR REPLACE FUNCTION app.b120_emit(p_org uuid,p_source text,p_id uuid,p_env_v2 boolean) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog, pg_temp AS $$
DECLARE s record;k text;e uuid;l uuid;t uuid;u uuid;actor uuid;contact uuid;persona text;permission text;
BEGIN
 IF app.b120_brand(p_org,p_env_v2) IS NOT TRUE OR NOT
  (app.b120_enabled(p_org,p_env_v2) OR app.b120_flag(p_org,'notification_center_v2')) THEN RETURN NULL; END IF;
 IF p_source='esign_versions' THEN
  -- One source event per version; its recipient identity + single delivery is
  -- the occurrence (version, signer). Replay never admits newly eligible signers.
  SELECT * INTO s FROM app.b120_esign_eligible(p_org,p_id,p_env_v2) LIMIT 1;
  IF NOT FOUND THEN RETURN NULL; END IF;
  k:='esign_sign_requested';
  INSERT INTO app.b120_handoff_events(org_id,kind,source_table,source_id,actor_id,lease_id)
   VALUES(p_org,k,p_source,p_id,s.actor_id,s.lease_id) ON CONFLICT DO NOTHING RETURNING id INTO e;
  IF e IS NULL THEN RETURN NULL; END IF;
  INSERT INTO app.b120_handoff_recipients(org_id,event_id,persona,contact_id,principal_id,preference_key)
   SELECT p_org,e,x.persona,x.contact_id,x.principal_id,'handoff_action'
   FROM app.b120_esign_eligible(p_org,p_id,p_env_v2) x ON CONFLICT DO NOTHING;
  INSERT INTO app.b120_handoff_deliveries(org_id,recipient_id)
   SELECT p_org,r.id FROM app.b120_handoff_recipients r WHERE r.org_id=p_org AND r.event_id=e;
  RETURN e; -- PR-081: existing e-sign bell and signing Email remain independent.
 ELSIF p_source='payments' THEN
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
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog, pg_temp AS $$
DECLARE r app.b120_handoff_recipients;e app.b120_handoff_events;c public.contacts;permission text;
BEGIN
 IF (p_outbound AND NOT app.b120_enabled(p_org,p_env_v2)) OR app.b120_brand(p_org,p_env_v2) IS NOT TRUE THEN RETURN false; END IF;
 IF p_outbound AND NOT EXISTS(SELECT 1 FROM app.b120_handoff_deliveries d WHERE d.org_id=p_org AND d.recipient_id=p_recipient) THEN RETURN false; END IF;
 SELECT * INTO r FROM app.b120_handoff_recipients WHERE org_id=p_org AND id=p_recipient;
 IF NOT FOUND THEN RETURN false; END IF;
 SELECT * INTO e FROM app.b120_handoff_events WHERE org_id=p_org AND id=r.event_id;
 IF p_outbound AND e.admitted_at < (SELECT max(became_on_at) FROM app.b120_admission_epochs WHERE org_id=p_org) THEN RETURN false; END IF;
 IF e.actor_id IS NOT NULL AND r.principal_id=e.actor_id THEN RETURN false; END IF;
 IF e.kind='esign_sign_requested' THEN
  RETURN p_outbound IS TRUE AND e.source_table='esign_versions' AND r.preference_key='handoff_action'
   AND EXISTS(SELECT 1 FROM app.b120_esign_eligible(p_org,e.source_id,p_env_v2) x
    WHERE x.principal_id=r.principal_id AND x.contact_id=r.contact_id AND x.persona=r.persona
     AND x.lease_id=e.lease_id AND x.actor_id=e.actor_id);
 END IF;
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

CREATE OR REPLACE FUNCTION app.b120_deliverable(p_org uuid,p_recipient uuid,p_env_v2 boolean) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog, pg_temp AS $$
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
 IF e.kind='esign_sign_requested' THEN
  SELECT ARRAY[company,p.name,((ev.sign_by-interval '1 microsecond') AT TIME ZONE o.timezone)::date::text] INTO required
   FROM public.esign_versions ev JOIN public.esign_cases ec ON ec.id=ev.case_id
   JOIN public.leases l ON l.org_id=ec.org_id AND l.id=ec.lease_id
   JOIN public.properties p ON p.org_id=l.org_id AND p.id=l.property_id
   JOIN public.organizations o ON o.id=ec.org_id WHERE ec.org_id=p_org AND ev.id=e.source_id;
  email:=NULL; -- Never qualify for B-120 Email.
 ELSIF e.kind='payment_confirmed' THEN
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
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog, pg_temp AS $$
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
 IF e.kind='esign_sign_requested' THEN
  SELECT ec.id AS case_id,p.name AS property,((ev.sign_by-interval '1 microsecond') AT TIME ZONE o.timezone)::date::text AS deadline INTO s
   FROM public.esign_versions ev JOIN public.esign_cases ec ON ec.id=ev.case_id
   JOIN public.leases l ON l.org_id=ec.org_id AND l.id=ec.lease_id
   JOIN public.properties p ON p.org_id=l.org_id AND p.id=l.property_id
   JOIN public.organizations o ON o.id=ec.org_id WHERE ec.org_id=p_org AND ev.id=e.source_id;
  vars:=jsonb_build_object('property',s.property,'date',s.deadline);
  dest:=CASE r.persona WHEN 'tenant' THEN '/t/lease' WHEN 'owner' THEN '/o/leases/'||e.lease_id||'/esign' END
   ||'?caseId='||s.case_id||'&versionId='||e.source_id;
  email:=NULL;
 ELSIF e.kind='payment_confirmed' THEN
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
   AND al.is_friend AND al.notification_opt_in
   AND (e.kind<>'esign_sign_requested' OR (al.identity_verified_at IS NOT NULL AND EXISTS(
    SELECT 1 FROM app.b033_line_identities i WHERE i.id=al.login_identity_id AND i.line_channel_id=al.line_channel_id
     AND i.user_id=r.principal_id AND i.status='linked' AND i.unlinked_at IS NULL AND i.friend_state)))
   ORDER BY al.linked_at DESC,al.id LIMIT 1;
  SELECT (SELECT cfg.liff_id FROM app.b033_liff_entry_config(p_org,r.persona) cfg) INTO liff FROM public.line_channels ch WHERE ch.id=channel;
 END IF;
 RETURN jsonb_build_object('kind',e.kind,'persona',r.persona,'contactId',r.contact_id,'claimId',d.claim_id,
 'notificationId',n,'channelId',channel,'linkId',link,'liffId',liff,'liffMode',CASE WHEN app.b033_unified_enabled(p_org) THEN 'unified' ELSE 'legacy' END,'email',email,'locale',locale,'company',company,'vars',vars,'destination',dest);
END $$;

CREATE OR REPLACE FUNCTION app.b120_email(p_org uuid,p_recipient uuid,p_env_v2 boolean,p_reason text) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog, pg_temp AS $$
DECLARE ctx jsonb;d app.b120_handoff_deliveries;a uuid;
BEGIN
 IF NOT app.b120_authorized(p_org,p_recipient,p_env_v2) OR NOT app.b028_delivery_enabled(p_org) THEN RETURN NULL; END IF;
 -- The signing Email is already owned by e-sign; never enqueue a duplicate,
 -- including callers of b120_push_fallback after quota/transport failure.
 IF EXISTS(SELECT 1 FROM app.b120_handoff_recipients r JOIN app.b120_handoff_events e ON e.org_id=r.org_id AND e.id=r.event_id
  WHERE r.org_id=p_org AND r.id=p_recipient AND e.kind='esign_sign_requested') THEN RETURN NULL; END IF;
 SELECT * INTO d FROM app.b120_handoff_deliveries WHERE org_id=p_org AND recipient_id=p_recipient FOR UPDATE;
 IF NOT FOUND OR d.status='sent' OR EXISTS(SELECT 1 FROM app.b033_push_reservations r WHERE r.claim_id=d.claim_id
  AND r.status IN ('settled','reserved','dispatching','unknown')) THEN RETURN NULL; END IF;
 IF d.email_attempt_id IS NOT NULL THEN RETURN d.email_attempt_id; END IF;
 ctx:=app.b120_context(p_org,p_recipient,p_env_v2);
 IF ctx IS NULL OR nullif(ctx->>'email','') IS NULL THEN RETURN NULL; END IF;
 a:=app.b028_delivery_enqueue(p_org,'b120_handoff',p_recipient,'handoff:'||p_recipient,'email');
 UPDATE app.b120_handoff_deliveries SET email_attempt_id=a,status='email',reason=p_reason WHERE claim_id=d.claim_id;
 RETURN a;
END $$;


-- EsignRepo.save writes the version/signers first, then the domain send audit.
-- This is the shared transactional admission for both v3.send branches and
-- uses the recorded sender (not a caller parameter). Like b120_source_hook,
-- notification failures are isolated and cannot change signing or Email.
CREATE FUNCTION app.b120_esign_source_hook() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog, pg_temp AS $$
DECLARE org uuid; env_v2 boolean:=current_setting('app.b120_env_v2',true)='true';
BEGIN
 SELECT ec.org_id INTO org FROM public.esign_cases ec WHERE ec.id=NEW.case_id;
 IF NOT FOUND OR app.b120_enabled(org,env_v2) IS NOT TRUE OR app.b120_flag(org,'esign_line_notice') IS NOT TRUE THEN RETURN NULL; END IF;
 BEGIN
  PERFORM app.b120_emit(org,'esign_versions',NEW.version_id,env_v2);
 EXCEPTION WHEN query_canceled OR OTHERS THEN RAISE LOG 'b120_source_skip sqlstate=%',SQLSTATE;
 END;
 RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION app.b120_esign_source_hook() FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER b120_esign_send AFTER INSERT ON public.esign_audit_events
 FOR EACH ROW WHEN (NEW.event_type='domain' AND NEW.payload->>'type'='send')
 EXECUTE FUNCTION app.b120_esign_source_hook();
COMMIT;
