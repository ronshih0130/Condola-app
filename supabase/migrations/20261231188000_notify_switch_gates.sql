-- PLT-55-AC8/9/11/14: exact identity delivery gates and durable rent suppression.

BEGIN;

ALTER TABLE app.b136_rent_admissions ADD COLUMN suppression_reason text CHECK (suppression_reason = 'suppressed_by_preference');
ALTER TABLE app.b028_delivery_attempts ADD COLUMN suppression_reason text CHECK (suppression_reason = 'suppressed_by_preference');
ALTER TABLE app.b037_rent_push_claims ADD COLUMN suppression_reason text CHECK (suppression_reason = 'suppressed_by_preference');

CREATE FUNCTION app.b120_category_allowed(p_org uuid,p_persona text,p_contact uuid,p_category text) RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT NOT EXISTS (SELECT 1 FROM app.b120_handoff_preferences p
  WHERE p.org_id=p_org AND p.persona=p_persona AND p.contact_id=p_contact
   AND p_persona IN ('tenant','owner','vendor')
   AND CASE p_category WHEN 'handoff_action' THEN p.handoff_action IS FALSE
    WHEN 'handoff_result' THEN p.handoff_result IS FALSE ELSE false END);
$$;
REVOKE ALL ON FUNCTION app.b120_category_allowed(uuid,text,uuid,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b120_category_allowed(uuid,text,uuid,text) TO service_role;

CREATE FUNCTION app.b120_notification_allowed(p_org uuid,p_notification uuid) RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT coalesce((
 SELECT CASE WHEN EXISTS (SELECT 1 FROM app.b037_rent_push_claims rc
   JOIN app.b136_rent_admissions a ON a.org_id=rc.org_id AND a.event_id=rc.event_id AND a.contact_id=rc.recipient_contact_id
   WHERE rc.org_id=p_org AND rc.notification_id=p_notification AND a.suppression_reason IS NOT NULL) THEN false
  WHEN h.id IS NOT NULL AND h.persona='staff' THEN NOT EXISTS(SELECT 1 FROM public.org_members m WHERE m.org_id=p_org AND m.id=h.member_id AND m.email_prefs->h.preference_key = 'false'::jsonb)
  WHEN h.id IS NOT NULL THEN app.b120_category_allowed(p_org,h.persona,h.contact_id,h.preference_key)
  WHEN n.event_type::text IN ('rent_due','rent_overdue','rent_manual') THEN app.b120_category_allowed(p_org,'tenant',n.recipient_contact_id,'handoff_action')
  WHEN n.event_type::text IN ('payment_confirmed','payment_rejected','payment_reversed') THEN app.b120_category_allowed(p_org,'tenant',n.recipient_contact_id,'handoff_result')
  -- Legacy ownership remains governed by b120_legacy_allowed.
  WHEN app.b120_legacy_notification(p_org,n.id) THEN true
  ELSE true END
 FROM public.notifications n LEFT JOIN app.b120_handoff_deliveries d ON d.org_id=n.org_id AND d.notification_id=n.id
 LEFT JOIN app.b120_handoff_recipients h ON h.org_id=d.org_id AND h.id=d.recipient_id
 WHERE n.org_id=p_org AND n.id=p_notification),true);
$$;
REVOKE ALL ON FUNCTION app.b120_notification_allowed(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b120_notification_allowed(uuid,uuid) TO service_role;

CREATE FUNCTION app.b120_release_suppressed(p_org uuid,p_notification uuid,p_claim uuid,p_channel uuid,p_owner uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE r app.b033_push_reservations%ROWTYPE;
BEGIN
 SELECT * INTO r FROM app.b033_push_reservations x WHERE x.org_id=p_org AND x.notification_id=p_notification
  AND x.claim_id=p_claim AND x.line_channel_id=p_channel FOR UPDATE NOWAIT;
 IF FOUND AND r.status='reserved' AND NOT r.has_unknown THEN
  UPDATE app.b033_org_push_budgets SET reserved=reserved-1 WHERE org_id=r.org_id AND line_channel_id=r.line_channel_id AND period_month=r.period_month;
  UPDATE public.line_push_usage SET reserved_count=reserved_count-1,updated_at=now() WHERE line_channel_id=r.line_channel_id AND period_month=r.period_month;
  UPDATE app.b033_push_reservations SET status='released',completed_at=now(),owner_token=NULL WHERE claim_id=p_claim;
 ELSIF FOUND AND r.status='dispatching' AND p_owner IS NOT NULL THEN
  PERFORM app.b033_push_release(p_claim,p_owner);
 END IF;
END $$;
REVOKE ALL ON FUNCTION app.b120_release_suppressed(uuid,uuid,uuid,uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;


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

CREATE OR REPLACE FUNCTION app.b136_tenant_current(p_org uuid,p_event uuid,p_contact uuid,p_principal uuid,p_instant timestamptz)
RETURNS boolean LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp AS $$
 SELECT app.b136_v3_enabled(p_org) IS TRUE
  AND app.b037_event_reason(p_org,p_event,p_instant)='eligible'
  AND app.b037_recipient_reason(p_org,p_event,p_contact)='eligible'
  AND EXISTS(SELECT 1 FROM public.organizations o WHERE o.id=p_org
   AND coalesce(o.settings->>'email_tenant_rent_overdue','true')<>'false')
  AND EXISTS(SELECT 1 FROM app.b010_source_events e JOIN public.invoices i ON i.org_id=e.org_id AND i.id=e.invoice_id
   JOIN public.contacts c ON c.org_id=e.org_id AND c.id=p_contact
   WHERE e.org_id=p_org AND e.id=p_event AND c.archived_at IS NULL AND c.is_tenant
    AND c.user_id IS NOT DISTINCT FROM p_principal
    AND ((e.kind='rent_due' AND e.local_date-i.due_date=-3) OR (e.kind='rent_overdue' AND e.local_date-i.due_date=1)));
$$;

CREATE OR REPLACE FUNCTION app.b136_admit_rent(p_org uuid,p_event uuid,p_instant timestamptz) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET lock_timeout='2s' AS $$
DECLARE e app.b010_source_events%ROWTYPE;
BEGIN
 IF app.b120_brand(p_org,current_setting('app.b120_env_v2',true)='true') IS NOT TRUE THEN RETURN false; END IF;
 SELECT * INTO e FROM app.b010_source_events x WHERE x.org_id=p_org AND x.id=p_event
  AND x.kind IN ('rent_due','rent_overdue') AND x.xmin=pg_catalog.xid(pg_catalog.pg_current_xact_id_if_assigned());
 IF NOT FOUND THEN RETURN false; END IF;
 -- Source ownership survives opt-out, no contact, disallowed offset, flags
 -- and brand rollback. This marker alone admits no delivery.
 INSERT INTO app.b136_rent_event_owners(org_id,event_id) VALUES(p_org,p_event) ON CONFLICT DO NOTHING;
 IF app.b136_v3_enabled(p_org) IS NOT TRUE THEN RETURN true; END IF;
 INSERT INTO app.b136_rent_admissions(org_id,event_id,invoice_id,kind,contact_id,principal_id,line_bound,line_planned,email_planned,suppression_reason)
 SELECT p_org,e.id,e.invoice_id,e.kind,c.id,c.user_id,app.b136_line_bound(p_org,c.id,c.user_id),
  app.b136_line_available(p_org,c.id,c.user_id),nullif(btrim(c.email::text),'') IS NOT NULL,
  CASE WHEN NOT app.b120_category_allowed(p_org,'tenant',c.id,'handoff_action') THEN 'suppressed_by_preference' END
 FROM public.lease_parties lp JOIN public.contacts c ON c.org_id=lp.org_id AND c.id=lp.contact_id
 WHERE lp.org_id=p_org AND lp.lease_id=e.lease_id AND lp.role IN ('primary','co_tenant')
  AND app.b136_tenant_current(p_org,e.id,c.id,c.user_id,p_instant) IS TRUE
  -- Earlier local-only B010 offsets are not sends. Do not block the approved
  -- -3/+1 occurrence merely because a prior offset existed. A prior actual or
  -- potentially handed-off legacy attempt for the same recipient/kind fences it.
  AND NOT EXISTS(SELECT 1 FROM app.b010_source_events prev
   JOIN app.b037_rent_push_claims lc ON lc.org_id=prev.org_id AND lc.event_id=prev.id
   JOIN public.notifications ln ON ln.org_id=lc.org_id AND ln.id=lc.notification_id
   LEFT JOIN app.b033_push_reservations qr ON qr.org_id=lc.org_id AND qr.claim_id=lc.claim_id
   WHERE prev.org_id=p_org AND prev.invoice_id=e.invoice_id AND prev.kind=e.kind AND prev.id<>e.id
    AND (lc.recipient_contact_id=c.id OR (c.user_id IS NOT NULL AND ln.recipient_user_id=c.user_id))
    AND (lc.state='sent' OR qr.status IN ('settled','dispatching','unknown','expired')
     OR EXISTS(SELECT 1 FROM app.b028_delivery_attempts old_email
      WHERE old_email.org_id=p_org AND old_email.source_kind='line_notification' AND old_email.source_id=lc.notification_id
       AND old_email.channel='email' AND old_email.status IN ('queued','claimed','accepted','unknown'))))
 ORDER BY (lp.role='primary') DESC,c.id
 ON CONFLICT DO NOTHING;
 -- One independently admitted Email attempt per recipient; the local B010 capture
 -- remains evidence only and does not contact a provider.
 PERFORM app.b028_attempt_insert(p_org,'b136_rent',a.id,'tenant:'||a.contact_id::text,'email')
 FROM app.b136_rent_admissions a WHERE a.org_id=p_org AND a.event_id=p_event AND a.email_planned AND a.suppression_reason IS NULL;
 RETURN true;
END $$;

CREATE OR REPLACE FUNCTION app.b136_admission_current(p_org uuid,p_admission uuid,p_instant timestamptz) RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp AS $$
 SELECT EXISTS(SELECT 1 FROM app.b136_rent_admissions a
   WHERE a.org_id=p_org AND a.id=p_admission AND a.suppression_reason IS NULL
    AND app.b120_category_allowed(p_org,'tenant',a.contact_id,'handoff_action') IS TRUE
    AND a.admitted_at>=coalesce((SELECT max(t.became_on_at) FROM app.b120_admission_epochs t WHERE t.org_id=p_org),'-infinity'::timestamptz)
    AND a.admitted_at>=coalesce((SELECT max(t.became_on_at) FROM app.b028_delivery_on_transitions t WHERE t.org_id=p_org),'-infinity'::timestamptz)
    AND app.b136_tenant_current(p_org,a.event_id,a.contact_id,a.principal_id,p_instant) IS TRUE);
$$;

-- An admission has pending work only if at least one independently planned
-- channel has yet to start sending. Preserve completed and no-channel history.
CREATE FUNCTION app.b136_suppression_pending(p_org uuid,p_admission uuid) RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT EXISTS(SELECT 1 FROM app.b136_rent_admissions a
  WHERE a.org_id=p_org AND a.id=p_admission AND a.suppression_reason IS NULL
   AND (
    (a.email_planned AND EXISTS(SELECT 1 FROM app.b028_delivery_attempts d
     WHERE d.org_id=a.org_id AND d.source_kind='b136_rent' AND d.source_id=a.id AND d.channel='email'
      AND (d.status='queued' OR (d.status='claimed' AND d.b120_provider_started_at IS NULL))
      AND d.suppression_reason IS NULL AND d.failure_code IS NULL))
    OR (a.line_planned
     -- Unclaimed LINE work lasts only through the occurrence's local due window.
     AND (EXISTS(SELECT 1 FROM app.b037_rent_push_claims c
      WHERE c.org_id=a.org_id AND c.event_id=a.event_id AND c.recipient_contact_id=a.contact_id AND c.kind=a.kind)
      OR app.b037_event_reason(a.org_id,a.event_id,clock_timestamp())='eligible')
     AND NOT EXISTS(SELECT 1 FROM app.b037_rent_push_claims c
     WHERE c.org_id=a.org_id AND c.event_id=a.event_id AND c.recipient_contact_id=a.contact_id AND c.kind=a.kind
      AND (c.state<>'claimed' OR c.reason IS NOT NULL OR c.suppression_reason IS NOT NULL
       OR EXISTS(SELECT 1 FROM app.b033_push_reservations r WHERE r.org_id=c.org_id AND r.claim_id=c.claim_id
        AND (r.status<>'reserved' OR r.has_unknown))
       OR EXISTS(SELECT 1 FROM app.b033_push_fallbacks f WHERE f.org_id=c.org_id AND f.claim_id=c.claim_id))))
   ));
$$;
REVOKE ALL ON FUNCTION app.b136_suppression_pending(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;

CREATE OR REPLACE FUNCTION app.b120_self_preferences_patch(p_hash text,p_org uuid,p_persona text,
 p_action boolean,p_result boolean,p_request uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE i record; pref app.b120_handoff_preferences; old_action boolean; old_result boolean;
 new_action boolean; new_result boolean; col text; old_value boolean; new_value boolean;
BEGIN
 IF (p_action IS NULL AND p_result IS NULL) OR p_request IS NULL THEN
  RAISE EXCEPTION 'Invalid preference patch' USING ERRCODE='22023';
 END IF;
 SELECT * INTO STRICT i FROM app.b120_self_preferences_identity(p_hash,p_org,p_persona);
 SELECT * INTO pref FROM app.b120_handoff_preferences p
 WHERE p.org_id=p_org AND p.persona=p_persona AND p.contact_id=i.contact FOR UPDATE;
 old_action:=coalesce(pref.handoff_action,true);
 old_result:=coalesce(pref.handoff_result,true);
 new_action:=coalesce(p_action,old_action);
 new_result:=coalesce(p_result,old_result);
 IF ROW(old_action,old_result) IS DISTINCT FROM ROW(new_action,new_result) THEN
  INSERT INTO app.b120_handoff_preferences(org_id,persona,contact_id,principal_id,handoff_action,handoff_result)
  VALUES(p_org,p_persona,i.contact,i.actor,new_action,new_result)
  ON CONFLICT(org_id,persona,contact_id) DO UPDATE SET
   principal_id=excluded.principal_id,handoff_action=excluded.handoff_action,handoff_result=excluded.handoff_result;
  IF p_persona='tenant' AND NOT new_action THEN
   UPDATE app.b136_rent_admissions SET suppression_reason='suppressed_by_preference'
    WHERE org_id=p_org AND contact_id=i.contact AND suppression_reason IS NULL
     AND app.b136_suppression_pending(p_org,id);
   UPDATE app.b028_delivery_attempts d SET suppression_reason='suppressed_by_preference',
    status='failed',claim_token_hash=NULL,claim_expires_at=NULL,updated_at=clock_timestamp()
    FROM app.b136_rent_admissions a WHERE a.org_id=p_org AND a.contact_id=i.contact
     AND a.suppression_reason IS NOT NULL
     AND d.org_id=a.org_id AND d.source_kind='b136_rent' AND d.source_id=a.id
     AND (d.status='queued' OR (d.status='claimed' AND d.b120_provider_started_at IS NULL))
     AND d.suppression_reason IS NULL AND d.failure_code IS NULL;
  END IF;
  -- Explicit projection: one receipt per changed switch, no contact/profile snapshot or credential.
  FOR col,old_value,new_value IN SELECT * FROM (VALUES
    ('handoff_action',old_action,new_action),('handoff_result',old_result,new_result)
  ) changes(field,before_value,after_value) WHERE before_value IS DISTINCT FROM after_value LOOP
   INSERT INTO public.audit_log(org_id,actor_user_id,actor_role,table_name,row_id,action,event_type,
    old_row,new_row,changed_cols,request_id,occurred_at)
   VALUES(p_org,i.actor,p_persona,'b120_handoff_preferences',i.contact::text,'update','notification_preference_changed',
    jsonb_build_object(col,old_value),jsonb_build_object(col,new_value),ARRAY[col],p_request::text,clock_timestamp());
  END LOOP;
 END IF;
 RETURN jsonb_build_object('handoffAction',new_action,'handoffResult',new_result);
END $$;

CREATE OR REPLACE FUNCTION app.b028_delivery_claim(p_org uuid,p_channel text,p_limit integer,p_ttl_seconds integer)
RETURNS TABLE(attempt_id uuid,token text,source_kind text,source_id uuid,recipient_key text,attempt integer)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app SET lock_timeout='2s' AS $$
DECLARE v_row app.b028_delivery_attempts%ROWTYPE; v_token text; v_on timestamptz;
BEGIN
  IF app.b028_delivery_enabled(p_org) IS NOT TRUE THEN RETURN; END IF;
  IF p_channel IS NULL OR p_channel NOT IN ('email','line') OR p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100
    OR p_ttl_seconds IS NULL OR p_ttl_seconds NOT BETWEEN 1 AND 3600 THEN
    RAISE EXCEPTION 'Invalid delivery claim' USING ERRCODE='22023';
  END IF;
  SELECT max(t.became_on_at) INTO v_on FROM app.b028_delivery_on_transitions t WHERE t.org_id=p_org;
  IF v_on IS NOT NULL THEN
    UPDATE app.b028_delivery_attempts SET status='failed',claim_token_hash=NULL,claim_expires_at=NULL,
      failure_code='stale_admission',updated_at=clock_timestamp()
      WHERE id IN (SELECT a.id FROM app.b028_delivery_attempts a
        LEFT JOIN app.b028_notification_events e ON e.org_id=a.org_id AND e.id=a.source_id
        WHERE a.org_id=p_org AND a.channel=p_channel AND a.suppression_reason IS NULL AND a.source_kind='b028_event'
          AND coalesce(e.admitted_at,a.created_at)<v_on
          AND (a.status='queued' OR (a.status='claimed' AND a.claim_expires_at<=clock_timestamp()))
        FOR UPDATE OF a SKIP LOCKED);
  END IF;
  -- B-120: expired started Email is unknown, never another provider call.
  UPDATE app.b028_delivery_attempts x SET status='unknown',failure_code='b120_started_expired',
   claim_token_hash=NULL,claim_expires_at=NULL,updated_at=clock_timestamp()
   WHERE x.org_id=p_org AND x.source_kind IN ('b120_handoff','b136_rent') AND x.status='claimed'
   AND x.claim_expires_at<=clock_timestamp() AND x.b120_provider_started_at IS NOT NULL;
  -- Keep preference cleanup as nonblocking as the claim loop. Current
  -- eligibility still denies gated rows whose suppression write must retry.
  UPDATE app.b136_rent_admissions a SET suppression_reason='suppressed_by_preference'
   WHERE a.id IN (SELECT r.id FROM app.b136_rent_admissions r
    WHERE r.org_id=p_org AND r.suppression_reason IS NULL
     AND app.b136_suppression_pending(p_org,r.id)
     AND NOT app.b120_category_allowed(p_org,'tenant',r.contact_id,'handoff_action')
    FOR UPDATE OF r SKIP LOCKED);
  UPDATE app.b028_delivery_attempts d SET suppression_reason='suppressed_by_preference',
   status='failed',claim_token_hash=NULL,claim_expires_at=NULL,updated_at=clock_timestamp()
   WHERE d.id IN (SELECT x.id FROM app.b028_delivery_attempts x
    JOIN app.b136_rent_admissions a ON x.org_id=a.org_id AND x.source_id=a.id
    WHERE a.org_id=p_org AND a.suppression_reason IS NOT NULL AND x.source_kind='b136_rent'
     AND (x.status='queued' OR (x.status='claimed' AND x.b120_provider_started_at IS NULL))
     AND x.suppression_reason IS NULL AND x.failure_code IS NULL
    FOR UPDATE OF x SKIP LOCKED);
  UPDATE app.b028_delivery_attempts d SET suppression_reason='suppressed_by_preference',status='failed',
   claim_token_hash=NULL,claim_expires_at=NULL,updated_at=clock_timestamp()
   WHERE d.id IN (SELECT a.id FROM app.b028_delivery_attempts a
    WHERE a.org_id=p_org AND a.channel=p_channel AND a.status IN ('queued','claimed')
     AND a.b120_provider_started_at IS NULL
     AND a.suppression_reason IS NULL AND a.failure_code IS NULL
     AND (
      (a.source_kind='line_notification' AND (a.status='queued' OR a.claim_expires_at<=clock_timestamp())
       AND NOT app.b120_notification_allowed(p_org,a.source_id))
      OR (a.source_kind='b120_handoff' AND EXISTS(SELECT 1 FROM app.b120_handoff_recipients r
       WHERE r.org_id=p_org AND r.id=a.source_id AND r.persona<>'staff'
        AND NOT app.b120_category_allowed(p_org,r.persona,r.contact_id,r.preference_key))))
    FOR UPDATE OF a SKIP LOCKED);
  FOR v_row IN SELECT a.* FROM app.b028_delivery_attempts a
    WHERE a.org_id=p_org AND a.channel=p_channel AND a.suppression_reason IS NULL
      AND (a.source_kind<>'line_notification' OR app.b120_notification_allowed(p_org,a.source_id))
      AND NOT (p_channel='email' AND app.b001s3a_generic_invite_suppressed(p_org,a.source_kind,a.source_id))
      AND (a.source_kind<>'b120_handoff' OR (a.b120_provider_started_at IS NULL
       AND app.b120_authorized(p_org,a.source_id,current_setting('app.b120_env_v2',true)='true')))
      AND (a.source_kind<>'b136_rent' OR (a.channel='email' AND a.b120_provider_started_at IS NULL
       AND app.b136_email_claim_current(p_org,a.id,clock_timestamp()) IS TRUE))
      AND NOT (a.source_kind='line_notification' AND app.b120_legacy_allowed(p_org) IS NOT TRUE
       AND app.b120_legacy_notification(p_org,a.source_id))
      AND (a.status='queued' OR (a.status='claimed' AND a.claim_expires_at<=clock_timestamp()))
    ORDER BY a.created_at,a.id LIMIT p_limit FOR UPDATE OF a SKIP LOCKED
  LOOP
    IF v_row.attempt>=5 THEN
      UPDATE app.b028_delivery_attempts SET status='failed',claim_token_hash=NULL,claim_expires_at=NULL,
        failure_code='claim_expired',updated_at=clock_timestamp() WHERE id=v_row.id;
      CONTINUE;
    END IF;
    v_token:=encode(public.gen_random_bytes(32),'hex');
    UPDATE app.b028_delivery_attempts SET status='claimed',attempt=v_row.attempt+1,
      claim_token_hash=encode(public.digest(v_token,'sha256'),'hex'),
      claim_expires_at=clock_timestamp()+make_interval(secs=>p_ttl_seconds),
      provider_ref=NULL,failure_code=NULL,updated_at=clock_timestamp() WHERE id=v_row.id;
    RETURN QUERY SELECT v_row.id,v_token,v_row.source_kind,v_row.source_id,v_row.recipient_key,v_row.attempt+1;
  END LOOP;
END $$;

CREATE OR REPLACE FUNCTION app.b136_pending_line(p_org uuid,p_instant timestamptz,p_limit int DEFAULT 25)
RETURNS TABLE(admission_id uuid) LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET lock_timeout='2s' AS $$
 BEGIN
 UPDATE app.b136_rent_admissions a SET suppression_reason='suppressed_by_preference'
 WHERE a.id IN (SELECT r.id FROM app.b136_rent_admissions r
  WHERE r.org_id=p_org AND r.suppression_reason IS NULL
     AND app.b136_suppression_pending(p_org,r.id) AND NOT app.b120_category_allowed(p_org,'tenant',r.contact_id,'handoff_action')
  FOR UPDATE OF r SKIP LOCKED);
 UPDATE app.b028_delivery_attempts d SET suppression_reason='suppressed_by_preference',
  status='failed',claim_token_hash=NULL,claim_expires_at=NULL,updated_at=clock_timestamp()
 WHERE d.id IN (SELECT x.id FROM app.b028_delivery_attempts x
  JOIN app.b136_rent_admissions a ON x.org_id=a.org_id AND x.source_id=a.id
  WHERE a.org_id=p_org AND a.suppression_reason IS NOT NULL AND x.source_kind='b136_rent'
   AND (x.status='queued' OR (x.status='claimed' AND x.b120_provider_started_at IS NULL))
   AND x.suppression_reason IS NULL AND x.failure_code IS NULL
  FOR UPDATE OF x SKIP LOCKED);
 RETURN QUERY SELECT a.id FROM app.b136_rent_admissions a LEFT JOIN app.b037_rent_push_claims c
  ON c.org_id=a.org_id AND c.event_id=a.event_id AND c.recipient_contact_id=a.contact_id AND c.kind=a.kind
 WHERE a.org_id=p_org AND p_limit BETWEEN 1 AND 100 AND p_instant IS NOT NULL AND a.line_planned AND a.suppression_reason IS NULL
  AND app.b136_v3_enabled(p_org) IS TRUE AND app.b033_push_enabled(p_org) IS TRUE
  AND app.b120_flag(p_org,'line_rent_push') IS TRUE AND app.b033_portal_enabled(p_org,'tenant') IS TRUE
  AND (c.claim_id IS NULL OR c.state='claimed')
  AND app.b136_admission_current(p_org,a.id,p_instant) IS TRUE
 ORDER BY c.attempted_at NULLS FIRST,a.admitted_at,a.id LIMIT p_limit;
 END $$;

CREATE OR REPLACE FUNCTION app.b037_prepare(p_org uuid,p_claim uuid,p_instant timestamptz)
RETURNS TABLE(state text,reason text,notification_id uuid,channel_id uuid,link_id uuid,recipient_contact_id uuid,
 kind text,locale text,company text,amount_minor bigint,currency text,due_date text,liff_id text,line_reason text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET lock_timeout='2s' AS $$
DECLARE c app.b037_rent_push_claims%ROWTYPE; e app.b010_source_events%ROWTYPE; v_reason text; v_channel uuid;
 v_reserved boolean; v_link uuid; v_friend boolean; v_opt boolean; v_line text; v_done text; v_owner uuid; v_email uuid;
BEGIN
 IF app.b037_enabled(p_org) IS NOT TRUE AND app.b136_v3_enabled(p_org) IS NOT TRUE THEN
  RETURN QUERY SELECT 'disabled'::text,NULL::text,NULL::uuid,NULL::uuid,NULL::uuid,NULL::uuid,NULL::text,NULL::text,NULL::text,
   NULL::bigint,NULL::text,NULL::text,NULL::text,NULL::text;
  RETURN;
 END IF;
 SELECT * INTO c FROM app.b037_rent_push_claims x WHERE x.claim_id=p_claim AND x.org_id=p_org;
 IF NOT FOUND THEN RAISE EXCEPTION 'Claim unavailable' USING ERRCODE='42501'; END IF;
 IF (app.b136_owned_claim(p_org,p_claim) IS TRUE AND app.b136_line_scope(p_org,p_claim) IS NOT TRUE)
  OR (app.b136_owned_claim(p_org,p_claim) IS NOT TRUE AND app.b037_enabled(p_org) IS NOT TRUE) THEN
  RETURN QUERY SELECT 'disabled'::text,NULL::text,NULL::uuid,NULL::uuid,NULL::uuid,NULL::uuid,NULL::text,NULL::text,NULL::text,
   NULL::bigint,NULL::text,NULL::text,NULL::text,NULL::text;
  RETURN;
 END IF;
 SELECT * INTO e FROM app.b010_source_events s WHERE s.id=c.event_id AND s.org_id=p_org;
 PERFORM 1 FROM public.leases l WHERE l.id=e.lease_id AND l.org_id=p_org FOR SHARE;
 IF e.invoice_id IS NOT NULL THEN PERFORM 1 FROM public.invoices i WHERE i.id=e.invoice_id AND i.org_id=p_org FOR UPDATE; END IF;
 IF e.payment_id IS NOT NULL THEN PERFORM 1 FROM public.payments p WHERE p.id=e.payment_id AND p.org_id=p_org FOR SHARE; END IF;
 SELECT * INTO c FROM app.b037_rent_push_claims x WHERE x.claim_id=p_claim AND x.org_id=p_org FOR UPDATE;
 IF c.state<>'claimed' THEN
  RETURN QUERY SELECT c.state,c.reason,c.notification_id,NULL::uuid,NULL::uuid,c.recipient_contact_id,c.kind,NULL::text,NULL::text,
   NULL::bigint,NULL::text,NULL::text,NULL::text,NULL::text;
  RETURN;
 END IF;
 -- Lock order claim -> reservation: b033_push_expire (reservation FOR UPDATE SKIP LOCKED) then
 -- cannot read this claim as 'claimed' and queue a possible-duplicate Email while it is being suppressed.
 PERFORM 1 FROM app.b033_push_reservations r WHERE r.claim_id=p_claim FOR UPDATE;
 -- A crash after a B-033 settle/fallback commit but before mark: report the real outcome first.
 v_done:=app.b037_resolve(p_claim);
 IF v_done IS NOT NULL THEN
  SELECT * INTO c FROM app.b037_rent_push_claims x WHERE x.claim_id=p_claim;
  RETURN QUERY SELECT c.state,c.reason,c.notification_id,NULL::uuid,NULL::uuid,c.recipient_contact_id,c.kind,NULL::text,NULL::text,
   NULL::bigint,NULL::text,NULL::text,NULL::text,NULL::text;
  RETURN;
 END IF;
 v_reserved:=EXISTS(SELECT 1 FROM app.b033_push_reservations r WHERE r.claim_id=p_claim);
 v_reason:=app.b037_event_reason(p_org,c.event_id,p_instant);
 IF v_reason='eligible' THEN v_reason:=app.b037_recipient_reason(p_org,c.event_id,c.recipient_contact_id); END IF;
 IF v_reason='eligible' AND NOT app.b120_notification_allowed(p_org,c.notification_id) THEN
  v_reason:='suppressed_by_preference';
  UPDATE app.b136_rent_admissions a SET suppression_reason=v_reason WHERE a.org_id=p_org AND a.event_id=c.event_id AND a.contact_id=c.recipient_contact_id
   AND app.b136_suppression_pending(p_org,a.id);
  -- A provider-owned or uncertain B136 attempt retains its existing evidence.
  IF app.b136_owned_claim(p_org,p_claim) IS TRUE AND EXISTS(
   SELECT 1 FROM app.b033_push_reservations r WHERE r.org_id=p_org AND r.claim_id=p_claim
    AND (r.status IN ('dispatching','unknown') OR r.has_unknown)) THEN
   RETURN QUERY SELECT 'suppressed'::text,v_reason,c.notification_id,NULL::uuid,NULL::uuid,c.recipient_contact_id,c.kind,NULL::text,NULL::text,
    NULL::bigint,NULL::text,NULL::text,NULL::text,NULL::text;
   RETURN;
  END IF;
  UPDATE app.b037_rent_push_claims SET suppression_reason=v_reason WHERE claim_id=p_claim;
  PERFORM app.b120_release_suppressed(p_org,c.notification_id,p_claim,r.line_channel_id,NULL)
   FROM app.b033_push_reservations r WHERE r.claim_id=p_claim;
 END IF;
 IF v_reason='eligible' AND app.b136_owned_claim(p_org,p_claim) IS TRUE
  AND app.b136_line_current(p_org,p_claim,p_instant) IS NOT TRUE THEN v_reason:='recipient_lease'; END IF;
 -- A retry is a dispatch: an inapplicable occurrence is suppressed even when it holds a
 -- reservation. The uncertain reservation is kept (never settled or released) and no
 -- possible-duplicate Email is sent; an actively dispatching owner is left to expiry.
 IF v_reason<>'eligible' THEN
  UPDATE app.b037_rent_push_claims x SET state='suppressed',reason=v_reason,updated_at=clock_timestamp() WHERE x.claim_id=p_claim;
  UPDATE public.notifications n SET status='cancelled' WHERE n.org_id=p_org AND n.id=c.notification_id AND n.status='queued';
  IF v_reserved THEN
   UPDATE app.b033_push_reservations r SET status='expired',has_unknown=true,owner_token=NULL,completed_at=now()
    WHERE r.claim_id=p_claim AND r.status='unknown';
   UPDATE public.deliveries d SET status='failed',error='line_unknown_suppressed'
    WHERE d.b033_claim_id=p_claim AND d.channel='line' AND d.status='queued';
  END IF;
  RETURN QUERY SELECT 'suppressed'::text,v_reason,c.notification_id,NULL::uuid,NULL::uuid,c.recipient_contact_id,c.kind,NULL::text,NULL::text,
   NULL::bigint,NULL::text,NULL::text,NULL::text,NULL::text;
  RETURN;
 END IF;
 v_channel:=app.b033_selected_channel(p_org);
 IF v_channel IS NULL AND v_reserved THEN
  -- Keep the original reservation's channel; B-033 then refuses it and falls back through the gateway.
  SELECT r.line_channel_id INTO v_channel FROM app.b033_push_reservations r WHERE r.claim_id=p_claim;
 END IF;
 IF v_channel IS NULL THEN
  -- No usable OA: terminal line_unavailable. A B-010-owned recipient keeps its existing Email claim;
  -- payment results retain legacy fallback. Rent never creates Email from this LINE decision.
  v_owner:=app.b037_email_owner(p_claim);
  v_email:=v_owner;
  IF c.kind NOT IN ('rent_due','rent_overdue') AND v_email IS NULL THEN
   v_email:=app.b028_delivery_enqueue(p_org,'line_notification',c.notification_id,'contact:'||c.recipient_contact_id::text,'email');
  END IF;
  INSERT INTO public.deliveries(org_id,notification_id,recipient_contact_id,channel,provider,status,error,counts_toward_quota,b033_claim_id)
  VALUES(p_org,c.notification_id,c.recipient_contact_id,'line','line_captured','skipped','line_unavailable',false,p_claim)
  ON CONFLICT(b033_claim_id,channel) WHERE b033_claim_id IS NOT NULL DO NOTHING;
  IF v_owner IS NULL AND v_email IS NOT NULL THEN
   INSERT INTO public.deliveries(org_id,notification_id,recipient_contact_id,channel,provider,status,error,counts_toward_quota,b033_claim_id)
   VALUES(p_org,c.notification_id,c.recipient_contact_id,'email','b028_email','queued','line_unavailable',false,v_email)
   ON CONFLICT(b033_claim_id,channel) WHERE b033_claim_id IS NOT NULL DO NOTHING;
  END IF;
  UPDATE app.b037_rent_push_claims x SET state='fallback',reason='line_unavailable',email_claim_id=v_email,
   email_owner=CASE WHEN v_email IS NULL THEN NULL WHEN v_owner IS NULL THEN 'line_fallback' ELSE 'b010_claim' END,updated_at=clock_timestamp()
   WHERE x.claim_id=p_claim;
  RETURN QUERY SELECT 'fallback'::text,'line_unavailable'::text,c.notification_id,NULL::uuid,NULL::uuid,c.recipient_contact_id,c.kind,NULL::text,NULL::text,
   NULL::bigint,NULL::text,NULL::text,NULL::text,NULL::text;
  RETURN;
 END IF;
 UPDATE app.b037_rent_push_claims x SET attempted_at=clock_timestamp() WHERE x.claim_id=p_claim;
 SELECT l.id,(l.is_friend AND i.friend_state),l.notification_opt_in INTO v_link,v_friend,v_opt
  FROM public.line_account_links l JOIN app.b033_line_identities i ON i.id=l.login_identity_id AND i.line_channel_id=l.line_channel_id
  WHERE l.org_id=p_org AND l.contact_id=c.recipient_contact_id AND l.line_channel_id=v_channel
   AND l.status='linked' AND l.unlinked_at IS NULL AND l.identity_verified_at IS NOT NULL
   AND i.status='linked' AND i.unlinked_at IS NULL
   AND (app.b136_owned_claim(p_org,p_claim) IS NOT TRUE OR EXISTS(
    SELECT 1 FROM app.b136_rent_admissions a WHERE a.org_id=p_org AND a.event_id=c.event_id AND a.contact_id=c.recipient_contact_id
     AND a.principal_id=i.user_id AND (l.persona='tenant' OR (l.persona IS NULL AND i.persona='tenant'))))
  ORDER BY l.linked_at DESC NULLS LAST,l.id LIMIT 1;
 v_line:=CASE WHEN v_reserved THEN NULL WHEN v_link IS NULL THEN 'line_unlinked'
  WHEN v_friend IS NOT TRUE THEN 'line_unfollowed' WHEN v_opt IS NOT TRUE THEN 'line_opt_out' END;
 RETURN QUERY SELECT 'eligible'::text,NULL::text,c.notification_id,v_channel,v_link,c.recipient_contact_id,c.kind,n.locale,o.name::text,
  CASE WHEN e.invoice_id IS NULL THEN p.amount_minor ELSE iv.balance_minor END::bigint,
  coalesce(iv.currency,p.currency)::text,iv.due_date::text,ch.liff_id_tenant,v_line
  FROM public.notifications n JOIN public.organizations o ON o.id=n.org_id
  LEFT JOIN public.invoices iv ON iv.id=e.invoice_id AND iv.org_id=n.org_id
  LEFT JOIN public.payments p ON p.id=e.payment_id AND p.org_id=n.org_id
  LEFT JOIN public.line_channels ch ON ch.id=v_channel
  WHERE n.org_id=p_org AND n.id=c.notification_id;
END $$;

CREATE OR REPLACE FUNCTION app.b033_push_fallback(p_channel uuid,p_claim uuid,p_org uuid,p_notification uuid,
 p_reason text,p_owner uuid DEFAULT NULL) RETURNS TABLE(state text,email_claim uuid,reason text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app SET lock_timeout='2s' AS $$
DECLARE r app.b033_push_reservations%ROWTYPE; f app.b033_push_fallbacks%ROWTYPE;
 v_contact uuid; v_email uuid; v_status public.delivery_status:='skipped';
BEGIN
 IF NOT app.b120_notification_allowed(p_org,p_notification) THEN
  BEGIN
   PERFORM 1 FROM app.b037_rent_push_claims x WHERE x.org_id=p_org AND x.notification_id=p_notification
    AND x.claim_id=p_claim FOR UPDATE NOWAIT;
   PERFORM 1 FROM app.b120_handoff_deliveries x WHERE x.org_id=p_org AND x.notification_id=p_notification
    AND x.claim_id=p_claim FOR UPDATE NOWAIT;
   PERFORM app.b120_release_suppressed(p_org,p_notification,p_claim,p_channel,p_owner);
   UPDATE app.b037_rent_push_claims x SET state='suppressed',reason='suppressed_by_preference',suppression_reason='suppressed_by_preference'
    WHERE x.org_id=p_org AND x.notification_id=p_notification AND x.claim_id=p_claim AND x.state='claimed';
   UPDATE app.b120_handoff_deliveries x SET status='suppressed',reason='suppressed_by_preference'
    WHERE x.org_id=p_org AND x.claim_id=p_claim AND x.notification_id=p_notification AND x.status='pending';
  EXCEPTION WHEN lock_not_available THEN
   RETURN QUERY SELECT 'busy'::text,NULL::uuid,NULL::text; RETURN;
  END;
  RETURN QUERY SELECT 'suppressed'::text,NULL::uuid,'suppressed_by_preference'::text; RETURN;
 END IF;
 IF app.b120_legacy_allowed(p_org) IS NOT TRUE AND app.b120_legacy_notification(p_org,p_notification) THEN
  RETURN QUERY SELECT 'disabled',NULL::uuid,NULL::text; RETURN; END IF; -- B-120
 IF app.b028_delivery_enabled(p_org) IS NOT TRUE THEN RETURN QUERY SELECT 'fallback_unavailable',NULL::uuid,NULL::text; RETURN; END IF;
 IF app.b033_push_enabled(p_org) IS NOT TRUE THEN RETURN QUERY SELECT 'disabled',NULL::uuid,NULL::text; RETURN; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(p_claim::text,33));
 SELECT * INTO f FROM app.b033_push_fallbacks WHERE claim_id=p_claim;
 IF FOUND THEN
  IF ROW(f.org_id,f.notification_id,f.line_channel_id) IS DISTINCT FROM ROW(p_org,p_notification,p_channel) THEN
   RAISE EXCEPTION 'Claim scope mismatch' USING ERRCODE='22023'; END IF;
  RETURN QUERY SELECT 'skipped',f.email_claim_id,f.reason; RETURN;
 END IF;
 SELECT * INTO r FROM app.b033_push_reservations WHERE claim_id=p_claim FOR UPDATE NOWAIT;
 IF FOUND THEN
  IF ROW(r.org_id,r.notification_id,r.line_channel_id) IS DISTINCT FROM ROW(p_org,p_notification,p_channel) THEN
   RAISE EXCEPTION 'Claim scope mismatch' USING ERRCODE='22023'; END IF;
  IF r.status='settled' THEN RETURN QUERY SELECT 'accepted',NULL::uuid,NULL::text; RETURN; END IF;
  IF r.status='expired' THEN RETURN QUERY SELECT 'skipped',r.fallback_claim_id,'line_unknown_possible_duplicate'; RETURN; END IF;
  IF r.status='dispatching' AND p_owner IS NOT NULL THEN
   IF app.b033_push_release(p_claim,p_owner) IS NOT TRUE THEN RETURN QUERY SELECT 'unknown',NULL::uuid,NULL::text; RETURN; END IF;
  ELSIF r.status<>'released' THEN RETURN QUERY SELECT 'busy',NULL::uuid,NULL::text; RETURN;
  END IF;
  v_status:='failed';
 END IF;
 SELECT recipient_contact_id INTO STRICT v_contact FROM public.notifications WHERE org_id=p_org AND id=p_notification;
 v_email:=app.b028_delivery_enqueue(p_org,'line_notification',p_notification,'contact:'||v_contact::text,'email');
 INSERT INTO app.b033_push_fallbacks(claim_id,org_id,notification_id,line_channel_id,reason,email_claim_id)
 VALUES(p_claim,p_org,p_notification,p_channel,p_reason,v_email);
 INSERT INTO public.deliveries(org_id,notification_id,recipient_contact_id,line_channel_id,channel,provider,status,error,counts_toward_quota,b033_claim_id)
 VALUES(p_org,p_notification,v_contact,p_channel,'line','line_captured',v_status,p_reason,false,p_claim)
 ON CONFLICT(b033_claim_id,channel) WHERE b033_claim_id IS NOT NULL DO UPDATE SET status=excluded.status,error=excluded.error;
 INSERT INTO public.deliveries(org_id,notification_id,recipient_contact_id,channel,provider,status,error,counts_toward_quota,b033_claim_id)
 VALUES(p_org,p_notification,v_contact,'email','b028_email','queued',p_reason,false,v_email)
 ON CONFLICT(b033_claim_id,channel) WHERE b033_claim_id IS NOT NULL DO NOTHING;
 UPDATE app.b033_push_reservations SET fallback_claim_id=v_email WHERE claim_id=p_claim;
 RETURN QUERY SELECT 'skipped',v_email,p_reason;
END $$;

CREATE OR REPLACE FUNCTION app.b037_push_fallback(p_channel uuid,p_claim uuid,p_org uuid,p_notification uuid,
 p_reason text,p_owner uuid DEFAULT NULL) RETURNS TABLE(state text,email_claim uuid,reason text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET lock_timeout='2s' AS $$
DECLARE r app.b033_push_reservations%ROWTYPE; f app.b033_push_fallbacks%ROWTYPE; v_existing uuid;
 v_contact uuid; v_status public.delivery_status:='skipped'; v_state text; v_kind text;
BEGIN
 BEGIN
  SELECT c.state,c.kind INTO v_state,v_kind FROM app.b037_rent_push_claims c
   WHERE c.claim_id=p_claim AND c.org_id=p_org AND c.notification_id=p_notification FOR SHARE NOWAIT;
 EXCEPTION WHEN lock_not_available THEN
  -- A concurrent recheck holds the claim; never wait (no lock cycle) and write nothing.
  RETURN QUERY SELECT 'busy'::text,NULL::uuid,NULL::text; RETURN;
 END;
 IF v_state IS NULL THEN RAISE EXCEPTION 'Claim unavailable' USING ERRCODE='42501'; END IF;
 IF NOT app.b120_notification_allowed(p_org,p_notification) THEN
  BEGIN
   PERFORM 1 FROM app.b037_rent_push_claims x WHERE x.org_id=p_org AND x.notification_id=p_notification
    AND x.claim_id=p_claim FOR UPDATE NOWAIT;
   PERFORM 1 FROM app.b120_handoff_deliveries x WHERE x.org_id=p_org AND x.notification_id=p_notification
    AND x.claim_id=p_claim FOR UPDATE NOWAIT;
   PERFORM app.b120_release_suppressed(p_org,p_notification,p_claim,p_channel,p_owner);
   UPDATE app.b037_rent_push_claims x SET state='suppressed',reason='suppressed_by_preference',suppression_reason='suppressed_by_preference'
    WHERE x.org_id=p_org AND x.notification_id=p_notification AND x.claim_id=p_claim AND x.state='claimed';
   UPDATE app.b120_handoff_deliveries x SET status='suppressed',reason='suppressed_by_preference'
    WHERE x.org_id=p_org AND x.claim_id=p_claim AND x.notification_id=p_notification AND x.status='pending';
  EXCEPTION WHEN lock_not_available THEN
   RETURN QUERY SELECT 'busy'::text,NULL::uuid,NULL::text; RETURN;
  END;
  RETURN QUERY SELECT 'suppressed'::text,NULL::uuid,'suppressed_by_preference'::text; RETURN;
 END IF;
 IF ((app.b120_legacy_allowed(p_org) IS NOT TRUE OR app.b136_owned_claim(p_org,p_claim) IS TRUE)
  AND app.b136_line_scope(p_org,p_claim) IS NOT TRUE) THEN
  RETURN QUERY SELECT 'disabled'::text,NULL::uuid,NULL::text; RETURN;
 END IF;
 -- A suppressed occurrence never gets an Email, even when an in-flight worker later fails.
 IF v_state='suppressed' THEN RETURN QUERY SELECT 'suppressed'::text,NULL::uuid,NULL::text; RETURN; END IF;
 v_existing:=app.b037_email_owner(p_claim);
 IF v_existing IS NULL AND v_kind NOT IN ('rent_due','rent_overdue') THEN
  RETURN QUERY SELECT * FROM app.b033_push_fallback(p_channel,p_claim,p_org,p_notification,p_reason,p_owner); RETURN;
 END IF;
 IF app.b028_delivery_enabled(p_org) IS NOT TRUE THEN RETURN QUERY SELECT 'fallback_unavailable'::text,NULL::uuid,NULL::text; RETURN; END IF;
 IF app.b033_push_enabled(p_org) IS NOT TRUE THEN RETURN QUERY SELECT 'disabled'::text,NULL::uuid,NULL::text; RETURN; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(p_claim::text,33));
 SELECT * INTO f FROM app.b033_push_fallbacks x WHERE x.claim_id=p_claim;
 IF FOUND THEN
  IF ROW(f.org_id,f.notification_id,f.line_channel_id) IS DISTINCT FROM ROW(p_org,p_notification,p_channel) THEN
   RAISE EXCEPTION 'Claim scope mismatch' USING ERRCODE='22023'; END IF;
  RETURN QUERY SELECT 'skipped'::text,f.email_claim_id,f.reason; RETURN;
 END IF;
 SELECT * INTO r FROM app.b033_push_reservations x WHERE x.claim_id=p_claim FOR UPDATE NOWAIT;
 IF FOUND THEN
  IF ROW(r.org_id,r.notification_id,r.line_channel_id) IS DISTINCT FROM ROW(p_org,p_notification,p_channel) THEN
   RAISE EXCEPTION 'Claim scope mismatch' USING ERRCODE='22023'; END IF;
  IF r.status='settled' THEN RETURN QUERY SELECT 'accepted'::text,NULL::uuid,NULL::text; RETURN; END IF;
  IF r.status='expired' THEN RETURN QUERY SELECT 'skipped'::text,r.fallback_claim_id,'line_unknown_possible_duplicate'::text; RETURN; END IF;
  IF r.status='dispatching' AND p_owner IS NOT NULL THEN
   IF app.b033_push_release(p_claim,p_owner) IS NOT TRUE THEN RETURN QUERY SELECT 'unknown'::text,NULL::uuid,NULL::text; RETURN; END IF;
  ELSIF r.status<>'released' THEN RETURN QUERY SELECT 'busy'::text,NULL::uuid,NULL::text; RETURN;
  END IF;
  v_status:='failed';
 END IF;
 SELECT n.recipient_contact_id INTO STRICT v_contact FROM public.notifications n WHERE n.org_id=p_org AND n.id=p_notification;
 INSERT INTO app.b033_push_fallbacks(claim_id,org_id,notification_id,line_channel_id,reason,email_claim_id,rent_independent)
 VALUES(p_claim,p_org,p_notification,p_channel,p_reason,v_existing,v_kind IN ('rent_due','rent_overdue'));
 INSERT INTO public.deliveries(org_id,notification_id,recipient_contact_id,line_channel_id,channel,provider,status,error,counts_toward_quota,b033_claim_id)
 VALUES(p_org,p_notification,v_contact,p_channel,'line','line_captured',v_status,p_reason,false,p_claim)
 ON CONFLICT(b033_claim_id,channel) WHERE b033_claim_id IS NOT NULL DO UPDATE SET status=excluded.status,error=excluded.error;
 UPDATE app.b033_push_reservations x SET fallback_claim_id=v_existing WHERE x.claim_id=p_claim;
 RETURN QUERY SELECT 'skipped'::text,v_existing,p_reason;
END $$;

CREATE OR REPLACE FUNCTION app.b120_push_fallback(p_channel uuid,p_claim uuid,p_org uuid,p_notification uuid,p_reason text,p_owner uuid DEFAULT NULL)
RETURNS TABLE(state text,email_claim uuid,reason text) LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app SET lock_timeout='2s' AS $$
DECLARE d app.b120_handoff_deliveries;r app.b033_push_reservations;a uuid;env_v2 boolean:=current_setting('app.b120_env_v2',true)='true';
BEGIN
 IF NOT app.b120_notification_allowed(p_org,p_notification) THEN
  BEGIN
   PERFORM 1 FROM app.b037_rent_push_claims x WHERE x.org_id=p_org AND x.notification_id=p_notification
    AND x.claim_id=p_claim FOR UPDATE NOWAIT;
   PERFORM 1 FROM app.b120_handoff_deliveries x WHERE x.org_id=p_org AND x.notification_id=p_notification
    AND x.claim_id=p_claim FOR UPDATE NOWAIT;
   PERFORM app.b120_release_suppressed(p_org,p_notification,p_claim,p_channel,p_owner);
   UPDATE app.b037_rent_push_claims x SET state='suppressed',reason='suppressed_by_preference',suppression_reason='suppressed_by_preference'
    WHERE x.org_id=p_org AND x.notification_id=p_notification AND x.claim_id=p_claim AND x.state='claimed';
   UPDATE app.b120_handoff_deliveries x SET status='suppressed',reason='suppressed_by_preference'
    WHERE x.org_id=p_org AND x.claim_id=p_claim AND x.notification_id=p_notification AND x.status='pending';
  EXCEPTION WHEN lock_not_available THEN
   RETURN QUERY SELECT 'busy'::text,NULL::uuid,NULL::text; RETURN;
  END;
  RETURN QUERY SELECT 'suppressed'::text,NULL::uuid,'suppressed_by_preference'::text; RETURN;
 END IF;
 SELECT * INTO d FROM app.b120_handoff_deliveries WHERE org_id=p_org AND claim_id=p_claim AND notification_id=p_notification;
 IF NOT FOUND OR NOT app.b120_authorized(p_org,d.recipient_id,env_v2) THEN RETURN QUERY SELECT 'disabled',NULL::uuid,NULL::text; RETURN; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(p_claim::text,33));
 SELECT * INTO r FROM app.b033_push_reservations WHERE claim_id=p_claim FOR UPDATE;
 IF FOUND THEN
  IF ROW(r.org_id,r.notification_id,r.line_channel_id) IS DISTINCT FROM ROW(p_org,p_notification,p_channel) THEN RAISE EXCEPTION 'B120 scope' USING ERRCODE='42501'; END IF;
  IF r.status='settled' THEN RETURN QUERY SELECT 'accepted',NULL::uuid,NULL::text; RETURN; END IF;
  IF r.status='dispatching' AND p_owner IS NOT NULL THEN
   IF NOT app.b033_push_release(p_claim,p_owner) THEN RETURN QUERY SELECT 'unknown',NULL::uuid,NULL::text; RETURN; END IF;
  ELSIF r.status NOT IN ('released','expired') THEN RETURN QUERY SELECT 'busy',NULL::uuid,NULL::text; RETURN;
  END IF;
 END IF;
 a:=app.b120_email(p_org,d.recipient_id,env_v2,p_reason);
 IF a IS NULL THEN RETURN QUERY SELECT 'disabled',NULL::uuid,NULL::text; RETURN; END IF;
 INSERT INTO app.b033_push_fallbacks(claim_id,org_id,notification_id,line_channel_id,reason,email_claim_id)
 VALUES(p_claim,p_org,p_notification,p_channel,p_reason,a) ON CONFLICT(claim_id) DO NOTHING;
 UPDATE app.b033_push_reservations SET fallback_claim_id=a WHERE claim_id=p_claim;
 RETURN QUERY SELECT 'skipped',a,p_reason;
END $$;

CREATE OR REPLACE FUNCTION app.b120_legacy_email_allowed(p_org uuid,p_attempt uuid,p_env_v2 boolean) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,app AS $$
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

CREATE OR REPLACE FUNCTION app.b136_claim_line(p_org uuid,p_admission uuid,p_instant timestamptz) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET lock_timeout='2s' AS $$
DECLARE a app.b136_rent_admissions%ROWTYPE; e app.b010_source_events%ROWTYPE; n uuid; v_claim uuid; v_offset int;
BEGIN
 IF app.b136_v3_enabled(p_org) IS NOT TRUE OR app.b033_push_enabled(p_org) IS NOT TRUE
  OR app.b120_flag(p_org,'line_rent_push') IS NOT TRUE OR app.b033_portal_enabled(p_org,'tenant') IS NOT TRUE THEN RETURN NULL; END IF;
 SELECT * INTO a FROM app.b136_rent_admissions x WHERE x.org_id=p_org AND x.id=p_admission AND x.line_planned;
 IF NOT FOUND OR a.admitted_at IS NULL THEN RETURN NULL; END IF;
 SELECT * INTO e FROM app.b010_source_events x WHERE x.org_id=p_org AND x.id=a.event_id AND x.invoice_id=a.invoice_id AND x.kind=a.kind;
 IF NOT FOUND THEN RETURN NULL; END IF;
 IF EXISTS(SELECT 1 FROM app.b010_source_events x WHERE x.id=e.id AND x.org_id=p_org
   AND x.xmin=pg_catalog.xid(pg_catalog.pg_current_xact_id_if_assigned())) THEN RETURN NULL; END IF;
 PERFORM 1 FROM public.leases l WHERE l.org_id=p_org AND l.id=e.lease_id FOR SHARE;
 PERFORM 1 FROM public.invoices i WHERE i.org_id=p_org AND i.id=a.invoice_id AND i.lease_id=e.lease_id FOR UPDATE;
 PERFORM pg_advisory_xact_lock(hashtextextended('b136:'||p_admission::text,136));
 UPDATE app.b136_rent_admissions x SET suppression_reason='suppressed_by_preference'
 WHERE x.org_id=p_org AND x.id=p_admission AND app.b136_suppression_pending(p_org,x.id)
  AND NOT app.b120_category_allowed(p_org,'tenant',x.contact_id,'handoff_action');
 IF app.b136_admission_current(p_org,p_admission,p_instant) IS NOT TRUE THEN RETURN NULL; END IF;
 SELECT c.claim_id INTO v_claim FROM app.b037_rent_push_claims c WHERE c.org_id=p_org AND c.event_id=a.event_id
  AND c.recipient_contact_id=a.contact_id AND c.kind=a.kind;
 IF v_claim IS NOT NULL THEN RETURN v_claim; END IF;
 SELECT e.local_date-i.due_date INTO v_offset FROM public.invoices i WHERE i.org_id=p_org AND i.id=a.invoice_id;
 INSERT INTO public.notifications(org_id,event_type,template_key,recipient_user_id,recipient_contact_id,lease_id,locale,
  payload,related_table,related_id,scheduled_for,dedupe_key)
 SELECT p_org,a.kind,'line.'||a.kind||'.v1',a.principal_id,a.contact_id,e.lease_id,CASE WHEN ct.locale='en' THEN 'en' ELSE 'zh-TW' END,
  jsonb_build_object('source','b136','version',1,'offset',v_offset),'invoices',a.invoice_id,clock_timestamp(),'b136:'||a.id::text
 FROM public.contacts ct WHERE ct.org_id=p_org AND ct.id=a.contact_id
 ON CONFLICT(org_id,dedupe_key) DO NOTHING RETURNING id INTO n;
 IF n IS NULL THEN SELECT x.id INTO n FROM public.notifications x WHERE x.org_id=p_org AND x.dedupe_key='b136:'||a.id::text; END IF;
 INSERT INTO app.b037_rent_push_claims(org_id,event_id,kind,version,recipient_contact_id,reminder_offset,lease_id,notification_id)
 VALUES(p_org,a.event_id,a.kind,1,a.contact_id,v_offset,e.lease_id,n) ON CONFLICT DO NOTHING RETURNING claim_id INTO v_claim;
 IF v_claim IS NULL THEN SELECT c.claim_id INTO v_claim FROM app.b037_rent_push_claims c WHERE c.org_id=p_org AND c.event_id=a.event_id AND c.recipient_contact_id=a.contact_id AND c.kind=a.kind; END IF;
 RETURN v_claim;
END $$;

CREATE OR REPLACE FUNCTION app.b033_push_expire(p_org uuid) RETURNS int
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app SET lock_timeout='2s' AS $$
DECLARE r app.b033_push_reservations%ROWTYPE; v_contact uuid; v_email uuid; v_count int:=0; v_state text; v_existing uuid; v_kind text;
BEGIN
 IF p_org IS NULL OR (nullif(current_setting('app.active_org_id',true),'') IS NOT NULL
  AND current_setting('app.active_org_id',true)<>p_org::text) THEN RETURN 0; END IF;
 IF app.b033_push_enabled(p_org) IS NOT TRUE AND NOT app.b120_enabled(p_org,current_setting('app.b120_env_v2',true)='true')
  AND NOT EXISTS(SELECT 1 FROM app.b033_push_reservations x WHERE x.org_id=p_org
   AND x.status IN ('reserved','dispatching','unknown') AND (x.notification_deadline<=now() OR x.retry_until<=now())
   AND app.b136_owned_claim(p_org,x.claim_id) IS TRUE) THEN RETURN 0; END IF;
 FOR r IN SELECT * FROM app.b033_push_reservations WHERE org_id=p_org
  AND status IN ('reserved','dispatching','unknown') AND (notification_deadline<=now() OR retry_until<=now())
  ORDER BY notification_deadline LIMIT 25 FOR UPDATE SKIP LOCKED LOOP
  IF NOT app.b120_notification_allowed(p_org,r.notification_id) THEN
   BEGIN
    PERFORM 1 FROM app.b037_rent_push_claims x WHERE x.org_id=p_org AND x.claim_id=r.claim_id FOR UPDATE NOWAIT;
    PERFORM app.b120_release_suppressed(p_org,r.notification_id,r.claim_id,r.line_channel_id,NULL);
    UPDATE app.b033_push_reservations SET status='expired',has_unknown=true,owner_token=NULL,completed_at=now()
     WHERE claim_id=r.claim_id AND status IN ('dispatching','unknown');
    UPDATE app.b037_rent_push_claims SET state='suppressed',reason='suppressed_by_preference',suppression_reason='suppressed_by_preference'
     WHERE org_id=p_org AND claim_id=r.claim_id AND state='claimed';
   EXCEPTION WHEN lock_not_available THEN CONTINUE;
   END;
   v_count:=v_count+1; CONTINUE;
  END IF;
  -- B-120 owns expiry even when LINE is now disabled; no legacy fallback or new retry key.
  IF EXISTS(SELECT 1 FROM app.b120_handoff_deliveries d WHERE d.org_id=p_org AND d.claim_id=r.claim_id) THEN
   IF NOT EXISTS(SELECT 1 FROM app.b120_handoff_deliveries d WHERE d.claim_id=r.claim_id
    AND app.b120_authorized(p_org,d.recipient_id,current_setting('app.b120_env_v2',true)='true')) THEN CONTINUE; END IF;
   UPDATE app.b033_push_reservations SET status='expired',has_unknown=true,owner_token=NULL,completed_at=now() WHERE claim_id=r.claim_id;
   PERFORM app.b120_push_fallback(r.line_channel_id,r.claim_id,p_org,r.notification_id,'line_unknown_possible_duplicate');
   v_count:=v_count+1; CONTINUE;
  END IF;
  -- B136 expiry is terminal bookkeeping only. Retain uncertain quota, never
  -- consult current outbound gates to enable a send, and never enqueue Email.
  IF app.b136_owned_claim(p_org,r.claim_id) IS TRUE THEN
   SELECT c.state,c.kind INTO v_state,v_kind FROM app.b037_rent_push_claims c WHERE c.claim_id=r.claim_id AND c.org_id=r.org_id;
   SELECT recipient_contact_id INTO v_contact FROM public.notifications WHERE id=r.notification_id AND org_id=r.org_id;
   INSERT INTO public.deliveries(org_id,notification_id,recipient_contact_id,line_channel_id,channel,provider,status,error,counts_toward_quota,b033_claim_id)
   VALUES(r.org_id,r.notification_id,v_contact,r.line_channel_id,'line','line_captured','failed',
    CASE WHEN v_state='suppressed' THEN 'line_unknown_suppressed' ELSE 'line_unknown_possible_duplicate' END,false,r.claim_id)
   ON CONFLICT(b033_claim_id,channel) WHERE b033_claim_id IS NOT NULL DO UPDATE SET status='failed',error=excluded.error;
   IF v_state<>'suppressed' THEN
    INSERT INTO app.b033_push_fallbacks(claim_id,org_id,notification_id,line_channel_id,reason,email_claim_id,rent_independent)
    VALUES(r.claim_id,p_org,r.notification_id,r.line_channel_id,'line_unknown_possible_duplicate',NULL,true)
    ON CONFLICT(claim_id) DO NOTHING;
   END IF;
   UPDATE app.b033_push_reservations SET status='expired',has_unknown=true,owner_token=NULL,completed_at=now(),fallback_claim_id=NULL WHERE claim_id=r.claim_id;
   v_count:=v_count+1; CONTINUE;
  END IF;
  IF app.b120_legacy_allowed(p_org) IS NOT TRUE AND app.b120_legacy_notification(p_org,r.notification_id) THEN CONTINUE; END IF;
  IF app.b033_push_enabled(p_org) IS NOT TRUE THEN CONTINUE; END IF;
  SELECT c.state,c.kind INTO v_state,v_kind FROM app.b037_rent_push_claims c WHERE c.claim_id=r.claim_id AND c.org_id=r.org_id;
  SELECT recipient_contact_id INTO v_contact FROM public.notifications WHERE id=r.notification_id AND org_id=r.org_id;
  IF v_state='suppressed' THEN
   INSERT INTO public.deliveries(org_id,notification_id,recipient_contact_id,line_channel_id,channel,provider,status,error,counts_toward_quota,b033_claim_id)
   VALUES(r.org_id,r.notification_id,v_contact,r.line_channel_id,'line','line_captured','failed','line_unknown_suppressed',false,r.claim_id)
   ON CONFLICT(b033_claim_id,channel) WHERE b033_claim_id IS NOT NULL DO UPDATE SET status='failed',error=excluded.error;
   UPDATE app.b033_push_reservations SET status='expired',has_unknown=true,owner_token=NULL,completed_at=now() WHERE claim_id=r.claim_id;
   v_count:=v_count+1; CONTINUE;
  END IF;
  v_existing:=CASE WHEN v_state IS NOT NULL THEN app.b037_email_owner(r.claim_id) END;
  IF v_existing IS NULL AND (v_kind IS NULL OR v_kind NOT IN ('rent_due','rent_overdue')) THEN
   v_email:=app.b028_delivery_enqueue(r.org_id,'line_notification',r.notification_id,'contact:'||v_contact::text,'email');
  ELSE v_email:=v_existing; END IF;
  INSERT INTO public.deliveries(org_id,notification_id,recipient_contact_id,line_channel_id,channel,provider,status,error,counts_toward_quota,b033_claim_id)
  VALUES(r.org_id,r.notification_id,v_contact,r.line_channel_id,'line','line_captured','failed','line_unknown_possible_duplicate',false,r.claim_id)
  ON CONFLICT(b033_claim_id,channel) WHERE b033_claim_id IS NOT NULL DO UPDATE SET status='failed',error=excluded.error;
  IF v_existing IS NULL AND v_email IS NOT NULL THEN
   INSERT INTO public.deliveries(org_id,notification_id,recipient_contact_id,channel,provider,status,error,counts_toward_quota,b033_claim_id)
   VALUES(r.org_id,r.notification_id,v_contact,'email','b028_email','queued','line_unknown_possible_duplicate',false,v_email)
   ON CONFLICT(b033_claim_id,channel) WHERE b033_claim_id IS NOT NULL DO NOTHING;
  END IF;
  -- Preserve terminal evidence even if no Email belongs to this rent occurrence.
  IF v_kind IN ('rent_due','rent_overdue') THEN
   INSERT INTO app.b033_push_fallbacks(claim_id,org_id,notification_id,line_channel_id,reason,email_claim_id,rent_independent)
   VALUES(r.claim_id,p_org,r.notification_id,r.line_channel_id,'line_unknown_possible_duplicate',v_email,true)
   ON CONFLICT(claim_id) DO NOTHING;
  END IF;
  UPDATE app.b033_push_reservations SET status='expired',has_unknown=true,owner_token=NULL,
   completed_at=now(),fallback_claim_id=v_email WHERE claim_id=r.claim_id;
  v_count:=v_count+1;
 END LOOP;
 RETURN v_count;
END $$;

CREATE OR REPLACE FUNCTION app.b120_pending(p_org uuid,p_env_v2 boolean,p_limit integer DEFAULT 25)
RETURNS TABLE(claim_id uuid,recipient_id uuid) LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app SET lock_timeout='2s' AS $$
BEGIN
 IF NOT app.b120_enabled(p_org,p_env_v2) THEN RETURN; END IF;
 UPDATE app.b120_handoff_deliveries d SET status='suppressed',reason='suppressed_by_preference'
 WHERE d.claim_id IN (SELECT x.claim_id FROM app.b120_handoff_deliveries x
 JOIN app.b120_handoff_recipients r ON r.org_id=x.org_id AND r.id=x.recipient_id
 WHERE x.org_id=p_org AND x.status='pending' AND r.persona<>'staff'
 AND NOT app.b120_category_allowed(p_org,r.persona,r.contact_id,r.preference_key)
 FOR UPDATE OF x SKIP LOCKED);
 RETURN QUERY SELECT d.claim_id,d.recipient_id FROM app.b120_handoff_deliveries d
 JOIN app.b120_handoff_recipients r ON r.org_id=d.org_id AND r.id=d.recipient_id
 JOIN app.b120_handoff_events e ON e.org_id=r.org_id AND e.id=r.event_id
 WHERE d.org_id=p_org AND d.status='pending' AND app.b120_authorized(p_org,r.id,p_env_v2) ORDER BY d.attempted_at NULLS FIRST,e.admitted_at,d.claim_id LIMIT greatest(1,least(p_limit,100));
END $$;

COMMIT;
