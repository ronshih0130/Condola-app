-- MGT-201-AC6 (CoS, 2026-12-22): a corrected imported lease tells the tenants who have joined, and the property's current owner when
-- the rent or a date they can see changed. In the app only: no Email and no LINE. Written in the correction's own transaction.
-- app.mgt201_corrections holds old and new values for the notice, never the reason; that stays in the lease's audit row.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $pre$
DECLARE f record;
BEGIN
  FOR f IN SELECT * FROM (VALUES
    ('app.b028_center_source_valid()','536f375b851e742d2c320f7aecf98ffb'),
    ('app.b028_center_recipient_valid()','2ba4f6eb1adfcc9919e60e6aca9b5ae9'),
    ('app.b028_center_session(uuid,uuid,text,uuid,text,text,uuid,uuid)','b251111597b8f6a2d34d7ea164ffdc26'),
    ('app.b028_center_mark_commit()','9188c02834336a7a5b0be51a7d7a5775'),
    ('app.b064_center_session(uuid,uuid,text,uuid,text,text,uuid,uuid)','5e6d7eb45c19bdfb8187050af5072e02')
  ) AS x(sig, md) LOOP
    IF (SELECT md5(prosrc) FROM pg_proc WHERE oid=f.sig::regprocedure) IS DISTINCT FROM f.md THEN
      RAISE EXCEPTION 'MGT-201 preflight: % changed', f.sig; END IF;
  END LOOP;
END $pre$;

CREATE TABLE app.mgt201_corrections (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  org_id uuid NOT NULL, lease_id uuid NOT NULL,
  actor_id uuid NOT NULL REFERENCES auth.users(id),
  corrected_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  -- [{"field","from","to"}]; money in minor units, days as YYYY-MM-DD.
  changes jsonb NOT NULL CHECK (jsonb_typeof(changes)='array' AND jsonb_array_length(changes) BETWEEN 1 AND 5),
  -- Which bills use a new rent or due day. null when neither changed.
  applies text CHECK (applies IN ('first','from','none')),
  month text CHECK (month ~ '^\d{4}-(0[1-9]|1[0-2])$'),
  owner_told boolean NOT NULL,
  created_tx_id bigint NOT NULL DEFAULT txid_current(),
  UNIQUE (org_id, id),
  FOREIGN KEY (org_id, lease_id) REFERENCES public.leases(org_id, id),
  CHECK ((applies IS NOT DISTINCT FROM 'from') = (month IS NOT NULL))
);
CREATE INDEX mgt201_corrections_lease ON app.mgt201_corrections(org_id, lease_id);
ALTER TABLE app.mgt201_corrections ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON app.mgt201_corrections FROM PUBLIC, anon, authenticated, service_role;

ALTER TABLE app.b028_center_events ADD COLUMN mgt201_correction_id bigint,
  ADD CONSTRAINT mgt201_center_source_fk FOREIGN KEY (org_id, mgt201_correction_id) REFERENCES app.mgt201_corrections(org_id, id),
  ADD CONSTRAINT mgt201_center_source_unique UNIQUE (org_id, mgt201_correction_id);
ALTER TABLE app.b028_center_events DROP CONSTRAINT b028_center_events_kind_check;
ALTER TABLE app.b028_center_events ADD CONSTRAINT b028_center_events_kind_check CHECK(kind IN
 ('rent_due','rent_overdue','rent_manual','payment_confirmed','payment_rejected','payment_reversed','vendor_job_assigned',
 'esign_sign_requested','esign_signer_assigned','esign_objected','esign_identity_failed','esign_expired','esign_document_checked',
 'handover_published','repair_approval_requested','payment_report_edited','payment_report_withdrawn','tenant_joined','vendor_time_confirmed','vendor_acceptance_recorded','report_version_recorded','m176_payee_changed','vendor_case_reopened','lease_terms_corrected'));
ALTER TABLE app.b028_center_events DROP CONSTRAINT b017_center_exact_source;
ALTER TABLE app.b028_center_events ADD CONSTRAINT b017_center_exact_source CHECK((mgt201_correction_id IS NOT NULL AND kind='lease_terms_corrected'
 AND b010_event_id IS NULL AND neutral_source_id IS NULL AND ticket_id IS NULL AND job_id IS NULL
 AND esign_notice_id IS NULL AND b120_event_id IS NULL AND m176_selection_id IS NULL)
 OR (mgt201_correction_id IS NULL AND kind<>'lease_terms_corrected' AND ((m176_selection_id IS NOT NULL AND kind='m176_payee_changed'
 AND b010_event_id IS NULL AND neutral_source_id IS NULL AND ticket_id IS NULL AND job_id IS NULL
 AND esign_notice_id IS NULL AND b120_event_id IS NULL)
 OR (m176_selection_id IS NULL AND kind<>'m176_payee_changed' AND (
 (b120_event_id IS NULL AND (

 (kind NOT LIKE 'esign\_%' AND kind<>'vendor_job_assigned' AND b010_event_id IS NOT NULL AND neutral_source_id IS NULL AND ticket_id IS NULL AND job_id IS NULL AND esign_notice_id IS NULL)
 OR (kind='vendor_job_assigned' AND b010_event_id IS NULL AND neutral_source_id IS NULL AND ticket_id IS NOT NULL AND job_id IS NOT NULL AND esign_notice_id IS NULL)
 OR (kind NOT LIKE 'esign\_%' AND kind<>'vendor_job_assigned' AND b010_event_id IS NULL AND neutral_source_id IS NOT NULL AND ticket_id IS NULL AND job_id IS NULL AND esign_notice_id IS NULL)
 OR (kind LIKE 'esign\_%' AND esign_notice_id IS NOT NULL AND b010_event_id IS NULL AND neutral_source_id IS NULL AND ticket_id IS NULL AND job_id IS NULL)
)) OR (b120_event_id IS NOT NULL AND b010_event_id IS NULL AND neutral_source_id IS NULL AND esign_notice_id IS NULL
 AND ((kind IN ('vendor_job_assigned','vendor_time_confirmed','vendor_acceptance_recorded','vendor_case_reopened') AND ticket_id IS NOT NULL AND job_id IS NOT NULL)
 OR (kind IN ('handover_published','repair_approval_requested','payment_report_edited','payment_report_withdrawn','tenant_joined','report_version_recorded') AND ticket_id IS NULL AND job_id IS NULL))))))));

-- Who may see the notice, judged again on every read: a tenant still on the lease, or the property's owner today.
CREATE FUNCTION app.mgt201_notice_current(p_org uuid, p_correction bigint, p_persona text, p_contact uuid, p_actor uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM app.mgt201_corrections h JOIN public.leases l ON l.org_id=h.org_id AND l.id=h.lease_id
    JOIN public.organizations o ON o.id=h.org_id
    JOIN public.contacts c ON c.org_id=h.org_id AND c.id=p_contact AND c.user_id=p_actor AND c.archived_at IS NULL
    WHERE h.org_id=p_org AND h.id=p_correction AND (
      (p_persona='tenant' AND c.is_tenant AND EXISTS (SELECT 1 FROM public.lease_parties lp
        WHERE lp.org_id=h.org_id AND lp.lease_id=h.lease_id AND lp.contact_id=c.id AND lp.role IN ('primary','co_tenant')))
      OR (p_persona='owner' AND h.owner_told AND c.is_owner AND EXISTS (SELECT 1 FROM public.property_owners po
        WHERE po.org_id=h.org_id AND po.property_id=l.property_id AND po.owner_contact_id=c.id
          AND po.effective_from<=(clock_timestamp() AT TIME ZONE o.timezone)::date
          AND (po.effective_to IS NULL OR po.effective_to>(clock_timestamp() AT TIME ZONE o.timezone)::date)))))
$$;
REVOKE ALL ON FUNCTION app.mgt201_notice_current(uuid,bigint,text,uuid,uuid) FROM PUBLIC, anon, authenticated, service_role;

-- The five center functions below change only where mgt201_correction_id is named.
CREATE OR REPLACE FUNCTION app.b028_center_source_valid()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'app'
AS $function$
BEGIN
 IF NEW.mgt201_correction_id IS NOT NULL THEN
  IF NOT EXISTS(SELECT 1 FROM app.mgt201_corrections h WHERE h.org_id=NEW.org_id AND h.id=NEW.mgt201_correction_id
      AND h.corrected_at=NEW.occurred_at AND h.created_tx_id=txid_current()) THEN
   RAISE EXCEPTION 'Invalid event source' USING ERRCODE='23514'; END IF;
  RETURN NULL;
 END IF;
 IF NEW.m176_selection_id IS NOT NULL THEN
  IF NOT EXISTS(SELECT 1 FROM app.m176_selections h WHERE h.org_id=NEW.org_id AND h.id=NEW.m176_selection_id
      AND h.actor_role='admin' AND h.changed_at=NEW.occurred_at AND h.created_tx_id=txid_current()) THEN
   RAISE EXCEPTION 'Invalid event source' USING ERRCODE='23514'; END IF;
  RETURN NULL;
 END IF;
 IF NEW.b010_event_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM app.b010_source_events b WHERE b.id=NEW.b010_event_id AND b.org_id=NEW.org_id AND b.kind=NEW.kind AND b.created_at=NEW.occurred_at) THEN
   RAISE EXCEPTION 'Invalid event source' USING ERRCODE='23514';
 END IF;
 IF NEW.neutral_source_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM app.b017_occurrences n WHERE n.id=NEW.neutral_source_id AND n.org_id=NEW.org_id AND n.kind=NEW.kind AND n.occurred_at=NEW.occurred_at) THEN
   RAISE EXCEPTION 'Invalid event source' USING ERRCODE='23514';
 END IF;
 -- B001-S3-bell: an e-sign notice source of the same org, kind and instant, written in this transaction.
 IF NEW.esign_notice_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM app.b001s3_esign_notices n WHERE n.id=NEW.esign_notice_id AND n.org_id=NEW.org_id AND n.kind=NEW.kind AND n.occurred_at=NEW.occurred_at AND n.created_tx_id=txid_current()) THEN
   RAISE EXCEPTION 'Invalid event source' USING ERRCODE='23514';
 END IF;
 IF NEW.b120_event_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM app.b120_handoff_events e
  WHERE e.org_id=NEW.org_id AND e.id=NEW.b120_event_id
   AND CASE WHEN e.kind='dispatch_assigned' THEN 'vendor_job_assigned' ELSE e.kind END=NEW.kind
   AND e.admitted_at=NEW.occurred_at AND e.created_tx_id=txid_current()) THEN
  RAISE EXCEPTION 'Invalid event source' USING ERRCODE='23514'; END IF;
 IF NEW.b120_event_id IS NULL AND NEW.job_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.repair_vendor_jobs j WHERE j.id=NEW.job_id AND j.org_id=NEW.org_id AND j.ticket_id=NEW.ticket_id AND j.created_at=NEW.occurred_at) THEN
   RAISE EXCEPTION 'Invalid event source' USING ERRCODE='23514';
 END IF;
 RETURN NULL;
END $function$;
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
 IF e.mgt201_correction_id IS NOT NULL THEN
  PERFORM 1 FROM public.contacts c WHERE c.org_id=NEW.org_id AND c.id=NEW.contact_id FOR SHARE NOWAIT;
  IF NEW.b120_recipient_id IS NOT NULL
    OR NOT app.mgt201_notice_current(NEW.org_id,e.mgt201_correction_id,NEW.persona,NEW.contact_id,NEW.principal_user_id)
    OR NOT EXISTS(SELECT 1 FROM app.mgt201_corrections h WHERE h.org_id=e.org_id AND h.id=e.mgt201_correction_id AND h.created_tx_id=txid_current()) THEN
    RAISE EXCEPTION 'Invalid recipient' USING ERRCODE='23514'; END IF;
  RETURN NEW;
 END IF;
 IF e.m176_selection_id IS NOT NULL THEN
  IF NEW.persona<>'owner' OR NEW.b120_recipient_id IS NOT NULL
    OR NOT app.m176_notice_current(NEW.org_id,e.m176_selection_id,NEW.contact_id,NEW.principal_user_id)
    OR NOT EXISTS(SELECT 1 FROM app.m176_selections h WHERE h.org_id=e.org_id AND h.id=e.m176_selection_id AND h.created_tx_id=txid_current()) THEN
    RAISE EXCEPTION 'Invalid recipient' USING ERRCODE='23514'; END IF;
  PERFORM 1 FROM public.contacts c WHERE c.org_id=NEW.org_id AND c.id=NEW.contact_id
    AND c.user_id=NEW.principal_user_id AND c.is_owner AND c.archived_at IS NULL FOR SHARE NOWAIT;
  IF NOT FOUND THEN RAISE EXCEPTION 'Invalid recipient' USING ERRCODE='23514'; END IF;
  RETURN NEW;
 END IF;
 -- B-120 BEGIN: validate only the handoff-owned recipient snapshot.
 IF e.b120_event_id IS NOT NULL THEN
  IF NOT EXISTS(SELECT 1 FROM app.b120_handoff_events he JOIN app.b120_handoff_recipients hr
   ON hr.org_id=he.org_id AND hr.event_id=he.id WHERE he.org_id=e.org_id AND he.id=e.b120_event_id
   AND he.created_tx_id=txid_current() AND hr.id=NEW.b120_recipient_id
   AND ((NEW.persona=hr.persona AND NEW.principal_user_id=hr.principal_id
    AND NEW.contact_id IS NOT DISTINCT FROM hr.contact_id AND NEW.member_id IS NOT DISTINCT FROM hr.member_id
    AND (hr.persona<>'staff' OR hr.member_org_id=(SELECT coalesce(o.live_org_id,o.id) FROM public.organizations o WHERE o.id=e.org_id)))
   OR (NEW.persona='vendor_job' AND hr.persona='vendor' AND NEW.job_id=e.job_id AND NEW.ticket_id=e.ticket_id
    AND EXISTS(SELECT 1 FROM public.repair_vendor_jobs j WHERE j.org_id=e.org_id AND j.id=e.job_id AND j.vendor_contact_id=hr.contact_id)))) THEN
   RAISE EXCEPTION 'Invalid recipient' USING ERRCODE='23514'; END IF;
  RETURN NEW;
 END IF;
 IF NEW.b120_recipient_id IS NOT NULL THEN RAISE EXCEPTION 'Invalid recipient' USING ERRCODE='23514'; END IF;
 -- B-120 END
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
 FOR r IN SELECT ent.id AS rid,ent.contact_id,ent.member_id,e.id AS eid,e.kind AS ekind,e.occurred_at AS happened,e.b010_event_id,e.neutral_source_id,e.ticket_id,e.job_id,e.esign_notice_id,e.b120_event_id,e.m176_selection_id,e.mgt201_correction_id,ent.b120_recipient_id -- B-120: handoff source and recipient
   FROM app.b028_center_recipients ent JOIN app.b028_center_events e ON e.id=ent.event_id AND e.org_id=ent.org_id
   WHERE ent.org_id=p_org AND ent.persona=p_persona AND ent.principal_user_id=v_actor AND (p_mark IS NULL OR ent.id=p_mark)
     AND (p_mark IS NOT NULL OR v_after_time IS NULL OR (e.occurred_at,ent.id)>(v_after_time,v_after_id))
   ORDER BY e.occurred_at,ent.id LIMIT 500
 LOOP
  v_scanned:=v_scanned+1; v_last_time:=r.happened; v_last_id:=r.rid;
  v_lease:=NULL; v_property:=NULL;
  -- B-120 BEGIN: handoff authorization; legacy rows retain bell-2 checks.
  IF r.mgt201_correction_id IS NOT NULL THEN
   PERFORM 1 FROM public.contacts c WHERE c.org_id=p_org AND c.id=r.contact_id FOR SHARE NOWAIT;
   IF NOT app.mgt201_notice_current(p_org,r.mgt201_correction_id,p_persona,r.contact_id,v_actor) THEN CONTINUE; END IF;
   SELECT h.lease_id,l.property_id INTO v_lease,v_property FROM app.mgt201_corrections h
    JOIN public.leases l ON l.org_id=h.org_id AND l.id=h.lease_id WHERE h.org_id=p_org AND h.id=r.mgt201_correction_id;
  ELSIF r.m176_selection_id IS NOT NULL THEN
   IF p_persona<>'owner' OR NOT app.m176_notice_current(p_org,r.m176_selection_id,r.contact_id,v_actor) THEN CONTINUE; END IF;
   PERFORM 1 FROM public.contacts c WHERE c.org_id=p_org AND c.id=r.contact_id AND c.user_id=v_actor
    AND c.is_owner AND c.archived_at IS NULL FOR SHARE NOWAIT;
   IF NOT FOUND THEN CONTINUE; END IF;
  ELSIF r.b120_event_id IS NOT NULL THEN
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
CREATE OR REPLACE FUNCTION app.b028_center_mark_commit() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app AS $$
BEGIN
 IF NEW.actor_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.auth_sessions s WHERE s.id=NEW.session_id AND s.user_id=NEW.actor_id AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp()) THEN
  RAISE EXCEPTION 'Notification unavailable' USING ERRCODE='42501';
 END IF;
 IF EXISTS(SELECT 1 FROM app.b028_center_recipients r JOIN app.b028_center_events e ON e.org_id=r.org_id AND e.id=r.event_id
     WHERE r.org_id=NEW.org_id AND r.id=NEW.recipient_id AND e.mgt201_correction_id IS NOT NULL) THEN
  IF NOT EXISTS(
    SELECT 1 FROM app.b028_center_recipients r JOIN app.b028_center_events e ON e.org_id=r.org_id AND e.id=r.event_id
    WHERE r.org_id=NEW.org_id AND r.id=NEW.recipient_id AND r.persona=NEW.persona AND r.contact_id=NEW.contact_id AND r.principal_user_id=NEW.actor_id
      AND app.mgt201_notice_current(NEW.org_id,e.mgt201_correction_id,NEW.persona,NEW.contact_id,NEW.actor_id)) THEN
   RAISE EXCEPTION 'Notification unavailable' USING ERRCODE='42501'; END IF;
 ELSIF EXISTS(SELECT 1 FROM app.b028_center_recipients r JOIN app.b028_center_events e ON e.org_id=r.org_id AND e.id=r.event_id
     WHERE r.org_id=NEW.org_id AND r.id=NEW.recipient_id AND e.m176_selection_id IS NOT NULL) THEN
  IF NEW.persona<>'owner' OR NOT EXISTS(
    SELECT 1 FROM app.b028_center_recipients r JOIN app.b028_center_events e ON e.org_id=r.org_id AND e.id=r.event_id
    WHERE r.org_id=NEW.org_id AND r.id=NEW.recipient_id AND r.contact_id=NEW.contact_id AND r.principal_user_id=NEW.actor_id
      AND app.m176_notice_current(NEW.org_id,e.m176_selection_id,NEW.contact_id,NEW.actor_id)) THEN
   RAISE EXCEPTION 'Notification unavailable' USING ERRCODE='42501'; END IF;
 ELSIF NEW.persona='owner' AND NOT EXISTS (SELECT 1 FROM public.organizations o JOIN public.contacts c ON c.org_id=o.id JOIN public.property_owners po ON po.org_id=o.id AND po.owner_contact_id=c.id
  WHERE o.id=NEW.org_id AND c.id=NEW.contact_id AND c.user_id=NEW.actor_id AND c.is_owner AND c.archived_at IS NULL AND po.property_id=NEW.property_id
   AND EXISTS(SELECT 1 FROM pg_timezone_names z WHERE z.name=o.timezone) AND po.effective_from<=(clock_timestamp() AT TIME ZONE o.timezone)::date
   AND (po.effective_to IS NULL OR po.effective_to>(clock_timestamp() AT TIME ZONE o.timezone)::date)) THEN
  RAISE EXCEPTION 'Notification unavailable' USING ERRCODE='42501';
 END IF;
 IF NEW.job_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.repair_vendor_jobs j WHERE j.id=NEW.job_id AND j.org_id=NEW.org_id AND j.active AND j.revoked_at IS NULL AND j.expires_at>clock_timestamp()) THEN
  RAISE EXCEPTION 'Notification unavailable' USING ERRCODE='42501';
 END IF;
 DELETE FROM app.b028_center_mark_contexts WHERE tx_id=NEW.tx_id AND org_id=NEW.org_id AND recipient_id=NEW.recipient_id;
 RETURN NULL;
END $$;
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
   SELECT e.kind AS ekind,e.b010_event_id,e.neutral_source_id,e.ticket_id,e.esign_notice_id,e.b120_event_id,e.m176_selection_id,e.mgt201_correction_id INTO ev FROM app.b028_center_recipients ent
    JOIN app.b028_center_events e ON e.id=ent.event_id AND e.org_id=ent.org_id WHERE ent.org_id=p_org AND ent.id=r.recipient_id;
   v_lease:=NULL; v_invoice:=NULL; v_payment:=NULL; v_ticket:=NULL; v_property:=NULL; v_unit:=NULL; v_room:=NULL; v_version:=NULL;
   IF ev.m176_selection_id IS NOT NULL THEN
    -- Owner-account notice has no lease/property destination; recipient id is opaque.
    org_timezone:=v_tz;
    IF p_mark IS NOT NULL THEN dest_kind:='payee'; dest_ref:=r.recipient_id; END IF;
    RETURN NEXT; CONTINUE;
   ELSIF ev.mgt201_correction_id IS NOT NULL THEN
    SELECT h.lease_id INTO v_lease FROM app.mgt201_corrections h WHERE h.org_id=p_org AND h.id=ev.mgt201_correction_id;
   ELSIF ev.b120_event_id IS NOT NULL THEN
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
    IF ev.mgt201_correction_id IS NOT NULL THEN
     -- The tenant's lease page, or the owner's unit page.
     dest_kind:='lease'; dest_ref:=v_lease; dest_unit:=v_unit;
     SELECT l.target_room_id INTO dest_room FROM public.leases l WHERE l.org_id=p_org AND l.id=v_lease;
    ELSIF ev.ekind='handover_published' THEN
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

-- One notice per person, even when they appear on the lease twice.
CREATE FUNCTION app.mgt201_notify(p_org uuid, p_lease uuid, p_changes jsonb, p_applies text, p_month text) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE h app.mgt201_corrections; told record; event uuid; actor uuid := auth.uid();
BEGIN
  -- Only inside the correction itself: its audit row carries this transaction's request id.
  IF p_org::text IS DISTINCT FROM current_setting('app.active_org_id',true) OR NOT EXISTS (SELECT 1 FROM public.audit_log a
      WHERE a.org_id=p_org AND a.table_name='leases' AND a.row_id::text=p_lease::text AND a.action='update' AND a.actor_user_id=actor
        AND a.request_id=current_setting('app.request_id',true) AND a.request_id LIKE 'mgt201:%' AND a.xmin=pg_current_xact_id()::xid) THEN
    RAISE EXCEPTION 'MGT-201: no correction to tell about' USING ERRCODE='42501';
  END IF;
  -- Without the center nobody could open it, and an old notice must not appear when it is turned on later. The dialog says so.
  IF NOT app.j32_flag_on(p_org,'notification_center_v2') THEN RETURN; END IF;
  INSERT INTO app.mgt201_corrections(org_id,lease_id,actor_id,changes,applies,month,owner_told)
    SELECT p_org,p_lease,actor,p_changes,p_applies,p_month,
      -- The owner's unit page shows a lease once it has started.
      l.start_date<=(clock_timestamp() AT TIME ZONE p.timezone)::date
        AND EXISTS (SELECT 1 FROM jsonb_array_elements(p_changes) c WHERE c->>'field' IN ('rent','startDate','endDate'))
    FROM public.leases l JOIN public.properties p ON p.org_id=l.org_id AND p.id=l.property_id WHERE l.org_id=p_org AND l.id=p_lease
    RETURNING * INTO STRICT h;
  FOR told IN SELECT DISTINCT ON (x.persona,c.user_id) x.persona, c.id AS contact, c.user_id AS principal
      FROM public.contacts c CROSS JOIN (VALUES ('tenant'),('owner')) AS x(persona)
      WHERE c.org_id=p_org AND c.user_id IS NOT NULL AND c.archived_at IS NULL
        AND (c.id IN (SELECT lp.contact_id FROM public.lease_parties lp WHERE lp.org_id=p_org AND lp.lease_id=p_lease)
          OR c.id IN (SELECT po.owner_contact_id FROM public.property_owners po JOIN public.leases l ON l.org_id=po.org_id AND l.property_id=po.property_id
            WHERE l.org_id=p_org AND l.id=p_lease))
        AND app.mgt201_notice_current(p_org,h.id,x.persona,c.id,c.user_id)
      ORDER BY x.persona,c.user_id,c.id LOOP
    IF event IS NULL THEN
      INSERT INTO app.b028_center_events(org_id,kind,mgt201_correction_id,occurred_at) VALUES (p_org,'lease_terms_corrected',h.id,h.corrected_at) RETURNING id INTO event;
    END IF;
    INSERT INTO app.b028_center_recipients(org_id,event_id,persona,principal_user_id,contact_id) VALUES (p_org,event,told.persona,told.principal,told.contact);
  END LOOP;
END $$;
REVOKE ALL ON FUNCTION app.mgt201_notify(uuid,uuid,jsonb,text,text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION app.mgt201_notify(uuid,uuid,jsonb,text,text) TO service_role;

-- What a listed row says. Only the signed-in recipient's own rows. The owner gets the terms their page shows and no line about bills.
CREATE FUNCTION app.mgt201_notice_content(p_org uuid, p_recipients uuid[])
RETURNS TABLE(recipient_id uuid, persona text, company text, place text, currency text, changes jsonb, applies text, month text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT r.id, r.persona, o.name, concat_ws(' ', p.name, u.label, rm.label), btrim(l.currency::text),
    CASE WHEN r.persona='tenant' THEN h.changes
      ELSE (SELECT jsonb_agg(c ORDER BY n) FROM jsonb_array_elements(h.changes) WITH ORDINALITY AS x(c,n) WHERE c->>'field' IN ('rent','startDate','endDate')) END,
    CASE WHEN r.persona='tenant' THEN h.applies END, CASE WHEN r.persona='tenant' THEN h.month END
  FROM app.b028_center_recipients r JOIN app.b028_center_events e ON e.org_id=r.org_id AND e.id=r.event_id
  JOIN app.mgt201_corrections h ON h.org_id=e.org_id AND h.id=e.mgt201_correction_id
  JOIN public.organizations o ON o.id=h.org_id JOIN public.leases l ON l.org_id=h.org_id AND l.id=h.lease_id
  JOIN public.properties p ON p.org_id=l.org_id AND p.id=l.property_id JOIN public.units u ON u.org_id=l.org_id AND u.id=l.unit_id
  LEFT JOIN public.rooms rm ON rm.org_id=l.org_id AND rm.id=l.target_room_id
  WHERE r.org_id=p_org AND r.id=ANY(p_recipients) AND r.principal_user_id=auth.uid()
    AND app.mgt201_notice_current(p_org,h.id,r.persona,r.contact_id,r.principal_user_id)
$$;
REVOKE ALL ON FUNCTION app.mgt201_notice_content(uuid,uuid[]) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION app.mgt201_notice_content(uuid,uuid[]) TO service_role;
COMMIT;
