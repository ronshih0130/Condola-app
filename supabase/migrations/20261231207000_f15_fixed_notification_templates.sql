-- F15: replace outbound repair titles with controlled category values. Bell readers retain titles.
BEGIN;
CREATE OR REPLACE FUNCTION app.b120_deliverable(p_org uuid,p_recipient uuid,p_env_v2 boolean) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE r app.b120_handoff_recipients;e app.b120_handoff_events;s record;
 locale text;email text;company text;required text[]:='{}';channel uuid;
BEGIN
 IF app.b120_authorized(p_org,p_recipient,p_env_v2) IS NOT TRUE THEN RETURN false; END IF;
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
 -- EN LINE copy covers tenant payment results and the three repair handoffs (hub #509).
 IF locale IS DISTINCT FROM 'zh-TW' AND NOT (locale IS NOT DISTINCT FROM 'en'
  AND ((r.persona='tenant' AND e.kind IN ('payment_confirmed','payment_rejected'))
   OR e.kind IN ('visit_proposed','dispatch_assigned','vendor_time_confirmed'))) THEN RETURN false; END IF;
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
 ELSIF e.kind='visit_proposed' THEN
  SELECT ARRAY[company,to_char(a.proposed_start AT TIME ZONE p.timezone,'YYYY-MM-DD'),
   to_char(a.proposed_start AT TIME ZONE p.timezone,'HH24:MI'),coalesce(t.repair_category,t.category::text)] INTO required
  FROM app.b013_repair_appointments a JOIN public.maintenance_tickets t ON t.org_id=a.org_id AND t.id=a.ticket_id
  JOIN public.properties p ON p.org_id=t.org_id AND p.id=t.property_id WHERE a.org_id=p_org AND a.id=e.source_id;
 ELSIF e.kind='handover_published' THEN
  SELECT h.phase INTO s FROM app.handover_versions v JOIN app.handover_records h ON h.org_id=v.org_id AND h.id=v.record_id WHERE v.org_id=p_org AND v.id=e.source_id;
  IF NOT FOUND OR s.phase NOT IN ('move_in','move_out') THEN RETURN false; END IF;
  required:=ARRAY[company,s.phase];
 ELSIF e.kind='repair_approval_requested' THEN
  SELECT v.amount_minor,v.currency,p.name AS property,coalesce(t.repair_category,t.category::text) AS repair_category INTO s FROM app.b013_estimate_versions v
   JOIN public.properties p ON p.org_id=v.org_id AND p.id=v.property_id
   JOIN public.maintenance_tickets t ON t.org_id=v.org_id AND t.id=v.ticket_id WHERE v.org_id=p_org AND v.id=e.source_id;
  IF NOT FOUND OR s.currency<>'TWD' OR s.amount_minor::text !~ '^[0-9]{1,20}$' THEN RETURN false; END IF;
  required:=ARRAY[s.property,s.repair_category];
 ELSIF e.kind IN ('dispatch_assigned','vendor_time_confirmed','vendor_acceptance_recorded') THEN
  SELECT secret.token,p.name AS property,p.timezone INTO s FROM public.repair_vendor_jobs j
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
   SELECT ARRAY[company,to_char(a.recorded_at AT TIME ZONE s.timezone,'YYYY-MM-DD'),coalesce(t.repair_category,t.category::text)] INTO required
    FROM app.b119_vendor_acceptance_events a JOIN public.maintenance_tickets t ON t.org_id=a.org_id AND t.id=a.ticket_id
    WHERE a.org_id=p_org AND a.id=e.source_id;
  ELSE
   SELECT ARRAY[to_char(a.proposed_start AT TIME ZONE s.timezone,'YYYY-MM-DD'),
    to_char(a.proposed_start AT TIME ZONE s.timezone,'HH24:MI'),s.property] INTO required
    FROM app.b088_time_responses tr JOIN app.b013_repair_appointments a ON a.org_id=tr.org_id AND a.id=tr.appointment_id
    WHERE tr.org_id=p_org AND tr.id=e.source_id;
  END IF;
 ELSIF e.kind='vendor_case_reopened' THEN
  SELECT ARRAY[company,v.reopened_date,coalesce(t.repair_category,t.category::text)] INTO required
   FROM app.rm_reopen_bell_vars(p_org,e.source_id) v
   JOIN public.repair_vendor_jobs j ON j.org_id=p_org AND j.ticket_id=e.ticket_id AND j.id=e.reopen_job_id
   JOIN public.repair_vendor_secrets secret ON secret.job_id=j.id
   JOIN public.maintenance_tickets t ON t.org_id=j.org_id AND t.id=j.ticket_id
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
  OR (e.kind IN ('repair_approval_requested','vendor_time_confirmed','vendor_acceptance_recorded','visit_proposed') AND NOT app.b120_flag(p_org,'line_repair_push'))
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
 IF app.b120_authorized(p_org,p_recipient,p_env_v2) IS NOT TRUE THEN RETURN NULL; END IF;
 IF app.b120_deliverable(p_org,p_recipient,p_env_v2) IS NOT TRUE THEN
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
 ELSIF e.kind='visit_proposed' THEN
  SELECT jsonb_build_object('date',to_char(a.proposed_start AT TIME ZONE p.timezone,'YYYY-MM-DD'),
   'time',to_char(a.proposed_start AT TIME ZONE p.timezone,'HH24:MI'),'repair_category',coalesce(t.repair_category,t.category::text)) INTO vars
  FROM app.b013_repair_appointments a JOIN public.maintenance_tickets t ON t.org_id=a.org_id AND t.id=a.ticket_id
  JOIN public.properties p ON p.org_id=t.org_id AND p.id=t.property_id WHERE a.org_id=p_org AND a.id=e.source_id;
  dest:='/t/repair?id='||e.ticket_id;
 ELSIF e.kind='handover_published' THEN
  SELECT h.phase INTO s FROM app.handover_versions v JOIN app.handover_records h ON h.org_id=v.org_id AND h.id=v.record_id WHERE v.org_id=p_org AND v.id=e.source_id;
  vars:=jsonb_build_object('phase',s.phase);
  dest:='/t/handover/'||e.lease_id||'?phase='||s.phase||'&version='||e.source_id;
 ELSIF e.kind='repair_approval_requested' THEN
  SELECT v.amount_minor,v.currency,p.name AS property,coalesce(t.repair_category,t.category::text) AS repair_category,v.property_id INTO s FROM app.b013_estimate_versions v
  JOIN public.properties p ON p.org_id=v.org_id AND p.id=v.property_id
  JOIN public.maintenance_tickets t ON t.org_id=v.org_id AND t.id=v.ticket_id WHERE v.org_id=p_org AND v.id=e.source_id;
  vars:=jsonb_build_object('amount_minor',s.amount_minor::text,'property',s.property,'repair_category',s.repair_category);
  dest:='/o?property='||s.property_id||'&ticket='||e.ticket_id||'&version='||e.source_id;
 ELSIF e.kind IN ('dispatch_assigned','vendor_time_confirmed','vendor_acceptance_recorded') THEN
  SELECT j.id,secret.token,p.name AS property,p.timezone INTO s FROM public.repair_vendor_jobs j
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
    'time',to_char(a.proposed_start AT TIME ZONE s.timezone,'HH24:MI'),'property',s.property) INTO vars
   FROM app.b088_time_responses tr JOIN app.b013_repair_appointments a ON a.org_id=tr.org_id AND a.id=tr.appointment_id
   WHERE tr.org_id=p_org AND tr.id=e.source_id;
  ELSIF e.kind='vendor_acceptance_recorded' THEN
   SELECT jsonb_build_object('date',to_char(a.recorded_at AT TIME ZONE s.timezone,'YYYY-MM-DD'),'repair_category',coalesce(t.repair_category,t.category::text)) INTO vars
    FROM app.b119_vendor_acceptance_events a JOIN public.maintenance_tickets t ON t.org_id=a.org_id AND t.id=a.ticket_id
    WHERE a.org_id=p_org AND a.id=e.source_id;
  END IF;
 ELSIF e.kind='vendor_case_reopened' THEN
  SELECT '/v/'||secret.token,jsonb_build_object('date',v.reopened_date,'repair_category',coalesce(t.repair_category,t.category::text)) INTO dest,vars
   FROM app.rm_reopen_bell_vars(p_org,e.source_id) v
   JOIN public.repair_vendor_jobs j ON j.org_id=p_org AND j.ticket_id=e.ticket_id AND j.id=e.reopen_job_id
   JOIN public.repair_vendor_secrets secret ON secret.job_id=j.id
   JOIN public.maintenance_tickets t ON t.org_id=j.org_id AND t.id=j.ticket_id;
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
 AND (e.kind NOT IN ('repair_approval_requested','vendor_time_confirmed','vendor_acceptance_recorded','visit_proposed') OR app.b120_flag(p_org,'line_repair_push'))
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

CREATE OR REPLACE FUNCTION app.b129_handoff_labels(p_org uuid,p_claim uuid,p_env_v2 boolean)
RETURNS TABLE(name text,property text,item text,tenant text,month text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 IF app.b120_brand(p_org,p_env_v2) IS NOT TRUE THEN RETURN; END IF;
 RETURN QUERY
SELECT CASE WHEN r.persona='staff' THEN pr.display_name ELSE recipient.display_name END AS name,
      property.name AS property,coalesce(t.repair_category,t.category::text) AS item,payer.display_name AS tenant,
      CASE WHEN e.kind IN ('payment_report_edited','payment_report_withdrawn') AND captures.months=1 THEN extract(month FROM captures.bill_month)::text
      WHEN e.kind='payment_confirmed' AND periods.months=1 THEN extract(month FROM periods.period_start)::text END AS month
     FROM app.b120_handoff_deliveries d
     JOIN app.b120_handoff_recipients r ON r.org_id=d.org_id AND r.id=d.recipient_id
     JOIN app.b120_handoff_events e ON e.org_id=r.org_id AND e.id=r.event_id
     LEFT JOIN public.profiles pr ON pr.id=r.principal_id AND r.persona='staff'
     LEFT JOIN public.contacts recipient ON recipient.org_id=r.org_id AND recipient.id=r.contact_id
     LEFT JOIN public.invitations invitation ON invitation.org_id=e.org_id AND invitation.id=e.source_id AND e.source_table='invitations'
     LEFT JOIN public.leases l ON l.org_id=e.org_id AND l.id=coalesce(e.lease_id,invitation.lease_id)
     LEFT JOIN public.units u ON u.org_id=e.org_id AND u.id=e.unit_id
     LEFT JOIN public.maintenance_tickets t ON t.org_id=e.org_id AND t.id=e.ticket_id
     LEFT JOIN public.properties property ON property.org_id=e.org_id AND property.id=coalesce(t.property_id,l.property_id,u.property_id)
     LEFT JOIN public.payments payment ON payment.org_id=e.org_id AND payment.id=e.source_id
       AND e.kind IN ('payment_confirmed','payment_report_edited','payment_report_withdrawn')
     LEFT JOIN public.contacts payer ON payer.org_id=payment.org_id AND payer.id=payment.payer_contact_id
     LEFT JOIN LATERAL (
       SELECT min(i.period_start) AS period_start,count(DISTINCT to_char(i.period_start,'YYYY-MM')) AS months
       FROM public.payment_allocations a JOIN public.invoices i ON i.org_id=a.org_id AND i.id=a.invoice_id
       WHERE a.org_id=payment.org_id AND a.payment_id=payment.id AND a.amount_minor>0
     ) periods ON true
     LEFT JOIN LATERAL (
       SELECT min(cr.bill_month) AS bill_month,count(DISTINCT cr.bill_month) AS months
       FROM app.b117_report_capture_rows cr WHERE cr.org_id=payment.org_id AND cr.payment_id=payment.id
         AND cr.kind=CASE e.kind WHEN 'payment_report_withdrawn' THEN 'withdrawn' ELSE 'sent' END
     ) captures ON true
     WHERE d.org_id=p_org AND d.claim_id=p_claim AND d.status IN ('pending','email') AND app.b120_authorized(p_org,r.id,p_env_v2);
END $$;
REVOKE ALL ON FUNCTION app.b129_handoff_labels(uuid,uuid,boolean) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b129_handoff_labels(uuid,uuid,boolean) TO service_role;
-- Keep the original three-argument context-unavailable path and record an explicit
-- terminal reason when the renderer cannot use a controlled repair label.
CREATE FUNCTION app.b120_withhold(p_org uuid,p_recipient uuid,p_env_v2 boolean,p_reason text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 IF p_reason IS DISTINCT FROM 'f15_free_text_withheld' THEN
  RAISE EXCEPTION 'B120 scope' USING ERRCODE='42501'; END IF;
 IF NOT app.b120_enabled(p_org,p_env_v2) THEN RETURN; END IF;
 UPDATE app.b120_handoff_deliveries SET status='withheld',reason=p_reason,attempted_at=clock_timestamp()
  WHERE org_id=p_org AND recipient_id=p_recipient AND status='pending';
END $$;
REVOKE ALL ON FUNCTION app.b120_withhold(uuid,uuid,boolean,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b120_withhold(uuid,uuid,boolean,text) TO service_role;

CREATE OR REPLACE FUNCTION app.b120_email_cancel(p_org uuid,p_attempt uuid,p_token text,p_reason text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 IF current_setting('app.active_org_id',true) IS DISTINCT FROM p_org::text
 OR p_reason NOT IN ('b120_policy_denied','b120_context_unavailable','f15_free_text_withheld') THEN
  RAISE EXCEPTION 'B120 scope' USING ERRCODE='42501'; END IF;
 UPDATE app.b028_delivery_attempts a SET status='failed',failure_code=p_reason,
  claim_token_hash=NULL,claim_expires_at=NULL,updated_at=clock_timestamp()
 WHERE a.org_id=p_org AND a.id=p_attempt AND a.status='claimed' AND a.claim_expires_at>clock_timestamp()
  AND a.claim_token_hash=encode(public.digest(p_token,'sha256'),'hex')
  AND a.source_kind IN ('b120_handoff','b028_event','line_notification');
END $$;
REVOKE ALL ON FUNCTION app.b120_email_cancel(uuid,uuid,text,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b120_email_cancel(uuid,uuid,text,text) TO service_role;
COMMIT;
