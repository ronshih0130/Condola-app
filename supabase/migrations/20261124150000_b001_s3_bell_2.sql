-- B001-S3-bell-2: TEN-60-AC7, Round 22 Q4 / MGT-158-AC20, R22-BELL-DOCCHECK.
-- Design: hub 20-build/receipts/b001-s3-bell-2/. In-app only; no outbound or flag changes.
-- TEN-60-AC7 edge case: an archived contact, removed lease party or expired owner
-- relationship skips the notice (returns 0) without rolling back the document check.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';

DO $preflight$
BEGIN
 IF (SELECT md5(prosrc) FROM pg_proc WHERE oid='app.b028_center_recipient_valid()'::regprocedure) IS DISTINCT FROM 'ac0d2b3492912b18d16c26f7c2f2e141' THEN
  RAISE EXCEPTION 'B001-S3-bell-2: b028_center_recipient_valid body changed' USING ERRCODE='23514';
 END IF;
 IF (SELECT md5(prosrc) FROM pg_proc WHERE oid='app.b028_center_session(uuid,uuid,text,uuid,text,text,uuid,uuid)'::regprocedure) IS DISTINCT FROM '698981f1614f895a37d3596a05df548b' THEN
  RAISE EXCEPTION 'B001-S3-bell-2: b028_center_session body changed' USING ERRCODE='23514';
 END IF;
 IF (SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conrelid='app.b001s3_esign_notices'::regclass AND conname='b001s3_esign_notices_kind_check')
  IS DISTINCT FROM $k$CHECK ((kind = ANY (ARRAY['esign_sign_requested'::text, 'esign_signer_assigned'::text, 'esign_objected'::text, 'esign_identity_failed'::text, 'esign_expired'::text])))$k$ THEN
  RAISE EXCEPTION 'B001-S3-bell-2: b001s3_esign_notices_kind_check changed' USING ERRCODE='23514';
 END IF;
 IF (SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conrelid='app.b028_center_events'::regclass AND conname='b028_center_events_kind_check')
  IS DISTINCT FROM $k$CHECK ((kind = ANY (ARRAY['rent_due'::text, 'rent_overdue'::text, 'rent_manual'::text, 'payment_confirmed'::text, 'payment_rejected'::text, 'payment_reversed'::text, 'vendor_job_assigned'::text, 'esign_sign_requested'::text, 'esign_signer_assigned'::text, 'esign_objected'::text, 'esign_identity_failed'::text, 'esign_expired'::text])))$k$ THEN
  RAISE EXCEPTION 'B001-S3-bell-2: b028_center_events_kind_check changed' USING ERRCODE='23514';
 END IF;
END $preflight$;

ALTER TABLE app.b001s3_esign_notices DROP CONSTRAINT b001s3_esign_notices_kind_check;
ALTER TABLE app.b001s3_esign_notices ADD CONSTRAINT b001s3_esign_notices_kind_check CHECK (kind IN ('esign_sign_requested','esign_signer_assigned','esign_objected','esign_identity_failed','esign_expired','esign_document_checked')) NOT VALID;
ALTER TABLE app.b001s3_esign_notices VALIDATE CONSTRAINT b001s3_esign_notices_kind_check;

ALTER TABLE app.b028_center_events DROP CONSTRAINT b028_center_events_kind_check;
ALTER TABLE app.b028_center_events ADD CONSTRAINT b028_center_events_kind_check CHECK (kind IN ('rent_due','rent_overdue','rent_manual','payment_confirmed','payment_rejected','payment_reversed','vendor_job_assigned','esign_sign_requested','esign_signer_assigned','esign_objected','esign_identity_failed','esign_expired','esign_document_checked')) NOT VALID;
ALTER TABLE app.b028_center_events VALIDATE CONSTRAINT b028_center_events_kind_check;

CREATE OR REPLACE FUNCTION app.b028_center_recipient_valid()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'app'
AS $function$
DECLARE e app.b028_center_events; v_lease uuid; v_property uuid; v_ticket uuid; v_esn app.b001s3_esign_notices;
BEGIN
 SELECT * INTO e FROM app.b028_center_events WHERE id=NEW.event_id AND org_id=NEW.org_id FOR SHARE NOWAIT;
 IF NOT FOUND THEN RAISE EXCEPTION 'Invalid recipient' USING ERRCODE='23514'; END IF;
 -- B001-S3-bell: e-sign bell rows. Recipients are re-derived from the notice and DB facts, only in the
 -- transaction that wrote the notice; the existing branches below never see an e-sign event.
 IF e.esign_notice_id IS NOT NULL THEN
  SELECT x.* INTO v_esn FROM app.b001s3_esign_notices x WHERE x.id=e.esign_notice_id AND x.org_id=e.org_id AND x.kind=e.kind FOR SHARE NOWAIT;
  IF NOT FOUND OR v_esn.created_tx_id<>txid_current() THEN RAISE EXCEPTION 'Historical recipient unavailable' USING ERRCODE='23514'; END IF;
  PERFORM 1 FROM auth.users u WHERE u.id=NEW.principal_user_id FOR KEY SHARE NOWAIT;
  IF NOT FOUND THEN RAISE EXCEPTION 'Invalid recipient' USING ERRCODE='23514'; END IF;
  SELECT l.property_id INTO v_property FROM public.leases l WHERE l.id=v_esn.lease_id AND l.org_id=v_esn.org_id FOR SHARE NOWAIT;
  IF NOT FOUND THEN RAISE EXCEPTION 'Invalid recipient' USING ERRCODE='23514'; END IF;
  IF v_esn.kind IN ('esign_sign_requested','esign_document_checked') AND NEW.persona='tenant' THEN
   PERFORM 1 FROM public.contacts c JOIN public.lease_parties lp ON lp.contact_id=c.id AND lp.org_id=c.org_id
    WHERE c.id=NEW.contact_id AND c.org_id=NEW.org_id AND c.user_id=NEW.principal_user_id AND NEW.principal_user_id=v_esn.subject_user_id
     AND c.is_tenant AND c.archived_at IS NULL AND lp.lease_id=v_esn.lease_id AND lp.role IN ('primary','co_tenant') FOR SHARE OF c,lp NOWAIT;
  ELSIF v_esn.kind IN ('esign_sign_requested','esign_document_checked') AND NEW.persona='owner' THEN
   PERFORM 1 FROM public.contacts c JOIN public.property_owners po ON po.owner_contact_id=c.id AND po.org_id=c.org_id JOIN public.organizations o ON o.id=c.org_id
    WHERE c.id=NEW.contact_id AND c.org_id=NEW.org_id AND c.user_id=NEW.principal_user_id AND NEW.principal_user_id=v_esn.subject_user_id
     AND c.is_owner AND c.archived_at IS NULL AND po.property_id=v_property AND EXISTS(SELECT 1 FROM pg_timezone_names z WHERE z.name=o.timezone)
     AND po.effective_from<=(clock_timestamp() AT TIME ZONE o.timezone)::date AND (po.effective_to IS NULL OR po.effective_to>(clock_timestamp() AT TIME ZONE o.timezone)::date) FOR SHARE OF c,po NOWAIT;
  ELSIF v_esn.kind='esign_signer_assigned' AND NEW.persona='staff' THEN
   PERFORM 1 FROM public.org_members m JOIN public.organizations o ON o.id=NEW.org_id
    WHERE m.id=NEW.member_id AND m.user_id=NEW.principal_user_id AND NEW.principal_user_id=v_esn.subject_user_id AND v_esn.sender_user_id IS DISTINCT FROM v_esn.subject_user_id
     AND m.org_id=CASE WHEN o.environment='sandbox' THEN o.live_org_id ELSE o.id END
     AND m.status = 'active' AND m.role IN ('admin','manager') FOR SHARE OF m NOWAIT;
  ELSIF v_esn.kind IN ('esign_objected','esign_identity_failed','esign_expired') AND NEW.persona='staff' THEN
   PERFORM 1 FROM public.org_members m JOIN public.organizations o ON o.id=NEW.org_id
    WHERE m.id=NEW.member_id AND m.user_id=NEW.principal_user_id
     AND m.org_id=CASE WHEN o.environment='sandbox' THEN o.live_org_id ELSE o.id END
     AND m.status = 'active'
     AND (m.role='admin' OR (m.role='manager' AND m.user_id=v_esn.sender_user_id)) FOR SHARE OF m NOWAIT;
  ELSE
   RAISE EXCEPTION 'Invalid recipient' USING ERRCODE='23514';
  END IF;
  IF NOT FOUND THEN RAISE EXCEPTION 'Invalid recipient' USING ERRCODE='23514'; END IF;
  RETURN NEW;
 END IF;
 IF (e.b010_event_id IS NOT NULL OR e.neutral_source_id IS NOT NULL) AND NEW.principal_user_id IS NOT NULL THEN
  PERFORM 1 FROM auth.users u WHERE u.id=NEW.principal_user_id FOR KEY SHARE NOWAIT;
  IF NOT FOUND THEN RAISE EXCEPTION 'Invalid recipient' USING ERRCODE='23514'; END IF;
 END IF;
 IF e.b010_event_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM app.b017_old_source_transactions t
   WHERE t.org_id=e.org_id AND t.source_id=e.b010_event_id AND t.tx_id=txid_current()) THEN
  RAISE EXCEPTION 'Historical recipient unavailable' USING ERRCODE='23514';
 END IF;
 IF e.neutral_source_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM app.b017_occurrences n
   WHERE n.org_id=e.org_id AND n.id=e.neutral_source_id AND n.created_tx_id=txid_current()) THEN
  RAISE EXCEPTION 'Historical recipient unavailable' USING ERRCODE='23514';
 END IF;
 IF e.b010_event_id IS NOT NULL THEN
  SELECT b.lease_id INTO v_lease FROM app.b010_source_events b WHERE b.id=e.b010_event_id AND b.org_id=e.org_id;
  IF e.kind LIKE 'payment_%' AND NEW.persona='tenant' AND NOT EXISTS (SELECT 1 FROM app.b010_source_events b
    JOIN public.payments p ON p.id=b.payment_id AND p.org_id=b.org_id
    JOIN public.contacts pc ON pc.id=p.payer_contact_id AND pc.org_id=p.org_id
    WHERE b.id=e.b010_event_id AND b.org_id=e.org_id AND p.payer_contact_id=NEW.contact_id AND pc.user_id=NEW.principal_user_id) THEN
   RAISE EXCEPTION 'Invalid recipient' USING ERRCODE='23514';
  END IF;
 ELSIF e.neutral_source_id IS NOT NULL THEN
  SELECT n.lease_id INTO v_lease FROM app.b017_occurrences n WHERE n.id=e.neutral_source_id AND n.org_id=e.org_id FOR SHARE NOWAIT;
  IF e.kind LIKE 'payment_%' AND NEW.persona<>'tenant' THEN
   RAISE EXCEPTION 'Invalid recipient' USING ERRCODE='23514';
  END IF;
  IF e.kind LIKE 'payment_%' AND NEW.persona='tenant' AND NOT EXISTS (SELECT 1 FROM app.b017_occurrences n WHERE n.id=e.neutral_source_id AND n.org_id=e.org_id AND n.payer_contact_id=NEW.contact_id AND n.payer_principal_user_id=NEW.principal_user_id) THEN
   RAISE EXCEPTION 'Invalid recipient' USING ERRCODE='23514';
  END IF;
 ELSE
  SELECT t.lease_id,t.property_id,t.id INTO v_lease,v_property,v_ticket FROM public.maintenance_tickets t
   JOIN public.repair_vendor_jobs j ON j.ticket_id=t.id AND j.org_id=t.org_id
   WHERE j.id=e.job_id AND j.org_id=e.org_id AND t.id=e.ticket_id FOR SHARE OF t,j NOWAIT;
 END IF;
 IF NEW.persona='staff' THEN
  PERFORM 1 FROM public.org_members m JOIN public.organizations o ON o.id=NEW.org_id
   WHERE m.id=NEW.member_id AND m.user_id=NEW.principal_user_id AND m.status='active'
    AND m.org_id=CASE WHEN o.environment='sandbox' THEN o.live_org_id ELSE o.id END
    AND ((e.kind LIKE 'payment_%' AND m.role IN ('admin','manager','accountant')) OR (e.kind IN ('rent_due','rent_overdue','rent_manual') AND m.role IN ('admin','manager')) OR (e.kind='vendor_job_assigned' AND m.role IN ('admin','manager','maintenance'))) FOR SHARE OF m NOWAIT;
 ELSIF NEW.persona='tenant' THEN
  IF v_ticket IS NOT NULL THEN PERFORM app.lock_tables_nowait_retry(ARRAY['public.contacts']::regclass[], 'SHARE'); END IF;
  PERFORM 1 FROM public.contacts c JOIN public.lease_parties lp ON lp.contact_id=c.id AND lp.org_id=c.org_id
   WHERE c.id=NEW.contact_id AND c.org_id=NEW.org_id AND c.user_id=NEW.principal_user_id AND c.is_tenant AND c.archived_at IS NULL
    AND lp.lease_id=v_lease AND lp.role IN ('primary','co_tenant') FOR SHARE OF c,lp NOWAIT;
  IF FOUND AND v_ticket IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.maintenance_tickets t WHERE t.id=v_ticket AND t.org_id=NEW.org_id AND (
   t.reported_by_user=NEW.principal_user_id OR t.reported_by_contact_id=NEW.contact_id OR
   (t.reported_by_contact_id IS NULL AND NOT EXISTS (SELECT 1 FROM public.contacts other WHERE other.user_id=t.reported_by_user AND other.is_tenant AND other.archived_at IS NULL AND other.user_id IS DISTINCT FROM NEW.principal_user_id)))) THEN
   RAISE EXCEPTION 'Invalid recipient' USING ERRCODE='23514';
  END IF;
 ELSIF NEW.persona='owner' THEN
  PERFORM 1 FROM public.contacts c JOIN public.property_owners po ON po.owner_contact_id=c.id AND po.org_id=c.org_id JOIN public.organizations o ON o.id=c.org_id
   WHERE e.kind='vendor_job_assigned' AND c.id=NEW.contact_id AND c.org_id=NEW.org_id AND c.user_id=NEW.principal_user_id AND c.is_owner AND c.archived_at IS NULL
    AND po.property_id=v_property AND EXISTS(SELECT 1 FROM pg_timezone_names z WHERE z.name=o.timezone) AND po.effective_from<=(clock_timestamp() AT TIME ZONE o.timezone)::date AND (po.effective_to IS NULL OR po.effective_to>(clock_timestamp() AT TIME ZONE o.timezone)::date) FOR SHARE OF c,po NOWAIT;
 ELSE
  PERFORM 1 FROM public.repair_vendor_jobs j JOIN public.maintenance_tickets t ON t.id=j.ticket_id AND t.org_id=j.org_id
   WHERE e.kind='vendor_job_assigned' AND j.id=e.job_id AND j.id=NEW.job_id AND j.ticket_id=NEW.ticket_id AND j.org_id=NEW.org_id
    AND j.active AND j.revoked_at IS NULL AND j.expires_at>clock_timestamp() AND j.vendor_contact_id IS NOT NULL AND j.vendor_contact_id=t.assigned_vendor_contact_id FOR SHARE OF j,t NOWAIT;
 END IF;
 IF NOT FOUND THEN RAISE EXCEPTION 'Invalid recipient' USING ERRCODE='23514'; END IF;
 RETURN NEW;
END $function$;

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
 FOR r IN SELECT ent.id AS rid,ent.contact_id,ent.member_id,e.id AS eid,e.kind AS ekind,e.occurred_at AS happened,e.b010_event_id,e.neutral_source_id,e.ticket_id,e.job_id,e.esign_notice_id
   FROM app.b028_center_recipients ent JOIN app.b028_center_events e ON e.id=ent.event_id AND e.org_id=ent.org_id
   WHERE ent.org_id=p_org AND ent.persona=p_persona AND ent.principal_user_id=v_actor AND (p_mark IS NULL OR ent.id=p_mark)
     AND (p_mark IS NOT NULL OR v_after_time IS NULL OR (e.occurred_at,ent.id)>(v_after_time,v_after_id))
   ORDER BY e.occurred_at,ent.id LIMIT 500
 LOOP
  v_scanned:=v_scanned+1; v_last_time:=r.happened; v_last_id:=r.rid;
  v_lease:=NULL; v_property:=NULL;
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

-- Same recipient snapshot and unique signer/version notice as S3-bell.
CREATE FUNCTION app.b001s3_bell_document_checked(p_org uuid,p_version uuid,p_signer uuid) RETURNS integer
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog, pg_temp SET lock_timeout='3s' AS $$
DECLARE v record; s record; v_kind text; v_persona text; v_sender uuid; v_contact uuid; v_member uuid; v_notice uuid; v_at timestamptz; v_event uuid;
BEGIN
 IF p_org IS NULL OR p_version IS NULL OR p_signer IS NULL THEN RAISE EXCEPTION 'E-sign notice unavailable' USING ERRCODE='22023'; END IF;
 IF NOT app.b001s3_bell_enabled(p_org) THEN RETURN 0; END IF;
 SELECT ec.id AS case_id,ec.lease_id,ev.status,ev.state,o.environment::text AS env,coalesce(o.live_org_id,o.id) AS member_org INTO v
  FROM public.esign_versions ev JOIN public.esign_cases ec ON ec.id=ev.case_id JOIN public.organizations o ON o.id=ec.org_id
  WHERE ev.id=p_version AND ec.org_id=p_org FOR SHARE OF ev,ec NOWAIT;
 IF FOUND AND (v.state->'v3') IS DISTINCT FROM 'true'::jsonb THEN RETURN 0; END IF;
 IF NOT FOUND OR v.status NOT IN ('sent','partially_signed') OR (v.state->'halted') IS NOT NULL AND (v.state->'halted')<>'null'::jsonb THEN
  RAISE EXCEPTION 'E-sign notice unavailable' USING ERRCODE='23514';
 END IF;
 SELECT es.party_role,es.signed_at,es.state INTO s FROM public.esign_signers es WHERE es.version_id=p_version AND es.id=p_signer FOR SHARE NOWAIT;
 IF NOT FOUND OR s.signed_at IS NOT NULL THEN RAISE EXCEPTION 'Invalid recipient' USING ERRCODE='23514'; END IF;
 IF s.party_role NOT IN ('tenant','owner') OR (s.state->'documentCheckRequired') IS DISTINCT FROM 'true'::jsonb THEN RETURN 0; END IF;
 IF jsonb_typeof(s.state->'foreignDocumentCheck') IS DISTINCT FROM 'object'
  OR s.state->'foreignDocumentCheck'->>'documentType' IS NULL
  OR s.state->'foreignDocumentCheck'->>'documentType' NOT IN ('passport','residence_permit')
  OR s.state->'foreignDocumentCheck'->>'checkedByStaffId' IS NULL
  OR s.state->'foreignDocumentCheck'->>'checkedAt' IS NULL THEN
  RAISE EXCEPTION 'E-sign notice unavailable' USING ERRCODE='23514';
 END IF;
 v_sender:=app.b001s3_bell_sender(v.case_id,p_version);
 IF s.party_role='tenant' THEN
  v_kind:='esign_document_checked'; v_persona:='tenant';
  SELECT c.id INTO v_contact FROM public.contacts c JOIN public.lease_parties lp ON lp.contact_id=c.id AND lp.org_id=c.org_id
   WHERE c.org_id=p_org AND c.user_id=p_signer AND c.is_tenant AND c.archived_at IS NULL AND lp.lease_id=v.lease_id AND lp.role IN ('primary','co_tenant')
   ORDER BY c.id LIMIT 1;
 ELSIF s.party_role='owner' THEN
  v_kind:='esign_document_checked'; v_persona:='owner';
  SELECT c.id INTO v_contact FROM public.leases l JOIN public.property_owners po ON po.property_id=l.property_id AND po.org_id=l.org_id
   JOIN public.contacts c ON c.id=po.owner_contact_id AND c.org_id=po.org_id JOIN public.organizations o ON o.id=l.org_id
   WHERE l.id=v.lease_id AND l.org_id=p_org AND c.user_id=p_signer AND c.is_owner AND c.archived_at IS NULL
    AND EXISTS(SELECT 1 FROM pg_timezone_names z WHERE z.name=o.timezone)
    AND po.effective_from<=(clock_timestamp() AT TIME ZONE o.timezone)::date AND (po.effective_to IS NULL OR po.effective_to>(clock_timestamp() AT TIME ZONE o.timezone)::date)
   ORDER BY c.id LIMIT 1;
 ELSE
  RAISE EXCEPTION 'Invalid recipient' USING ERRCODE='23514';
 END IF;
 IF v_contact IS NULL AND v_member IS NULL THEN RETURN 0; END IF;
 INSERT INTO app.b001s3_esign_notices(org_id,lease_id,case_id,version_id,kind,subject_user_id,sender_user_id)
  VALUES(p_org,v.lease_id,v.case_id,p_version,v_kind,p_signer,v_sender)
  ON CONFLICT (org_id,version_id,kind,subject_user_id) DO NOTHING RETURNING id,occurred_at INTO v_notice,v_at;
 IF v_notice IS NULL THEN RETURN 0; END IF;
 INSERT INTO app.b028_center_events(org_id,kind,esign_notice_id,occurred_at) VALUES(p_org,v_kind,v_notice,v_at) RETURNING id INTO v_event;
 INSERT INTO app.b028_center_recipients(org_id,event_id,persona,principal_user_id,member_id,contact_id)
  VALUES(p_org,v_event,v_persona,p_signer,v_member,v_contact);
 RETURN 1;
END $$;
REVOKE ALL ON FUNCTION app.b001s3_bell_document_checked(uuid,uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b001s3_bell_document_checked(uuid,uuid,uuid) TO service_role;

COMMIT;
