-- B-001 slice B001-S3-bell (Ron PR-075 「Split into small designs (Recommended)」; Codex r4 S3-R16; Round 15 OQ-7,
-- Round 18 Q1 / PLT-55-AC1 amended). Design note: condola-hub 20-build/receipts/b001-s3-bell/design-note-r1.md.
--
-- E-sign events become in-app bell rows on the shared B-028 center tables. Zero LINE / Email: nothing here writes
-- app.b028_notification_events or any delivery table. Nothing calls the two writers yet (S3a will), and both are no-ops
-- unless organizations.feature_flags.esign_bell is JSON true on a 3.0 org (app.org_brand_v3_effective). The session reader
-- lists e-sign rows only while that flag is on. Nothing is turned on here.
--
--  (1) app.b001s3_esign_notices: private, immutable source table. UNIQUE(org_id,id) so the center FK installs (S3-R16).
--      No FK to the e-sign tables (retention disposal deletes cases); lease FK only. Inserts only as the writers' owner.
--  (2) app.b028_center_events: esign_notice_id + FK + UNIQUE; the kind CHECK and b017_center_exact_source gain a fourth,
--      e-sign source branch (exact current definitions asserted first).
--  (3) Writers app.b001s3_bell_signer / _halted / _expired (MGT-158-AC21, Round 21 PROVISIONAL): SECURITY DEFINER, EXECUTE for service_role only. Kind,
--      sender and recipients come from DB facts; no auth.uid() or other caller-settable setting is read.
--  (4) CREATE OR REPLACE from the exact live bodies (md5 asserted first) with e-sign branches only:
--      b028_center_source_valid, b028_center_recipient_valid, b028_center_session (owner rows: S3-R16) and
--      b064_center_session (dest_kind 'esign', dest_ref = version id: S3-R16). Every existing branch is byte-identical.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';

-- Fail closed unless every object this migration replaces is exactly what the design note read.
DO $b001s3_bell_preflight$
BEGIN
 IF (SELECT md5(prosrc) FROM pg_proc WHERE oid='app.b028_center_session(uuid,uuid,text,uuid,text,text,uuid,uuid)'::regprocedure) IS DISTINCT FROM 'b9a3969adaf25b5b8255ce78815d4907'
  OR (SELECT md5(prosrc) FROM pg_proc WHERE oid='app.b028_center_recipient_valid()'::regprocedure) IS DISTINCT FROM 'ce85236ab0b94c8399d520ff22f1aa8d'
  OR (SELECT md5(prosrc) FROM pg_proc WHERE oid='app.b028_center_source_valid()'::regprocedure) IS DISTINCT FROM '3828f21babd6ce83fb02f65a67278d27'
  OR (SELECT md5(prosrc) FROM pg_proc WHERE oid='app.b064_center_session(uuid,uuid,text,uuid,text,text,uuid,uuid)'::regprocedure) IS DISTINCT FROM '6a1a82b229099ef5211d8bb13362a85c' THEN
  RAISE EXCEPTION 'B001-S3-bell: an expected center function body changed' USING ERRCODE='23514';
 END IF;
 IF (SELECT pg_get_constraintdef(c.oid) FROM pg_constraint c WHERE c.conrelid='app.b028_center_events'::regclass AND c.conname='b028_center_events_kind_check')
   IS DISTINCT FROM $k$CHECK ((kind = ANY (ARRAY['rent_due'::text, 'rent_overdue'::text, 'rent_manual'::text, 'payment_confirmed'::text, 'payment_rejected'::text, 'payment_reversed'::text, 'vendor_job_assigned'::text])))$k$
  OR (SELECT pg_get_constraintdef(c.oid) FROM pg_constraint c WHERE c.conrelid='app.b028_center_events'::regclass AND c.conname='b017_center_exact_source')
   IS DISTINCT FROM $k$CHECK ((((kind <> 'vendor_job_assigned'::text) AND (b010_event_id IS NOT NULL) AND (neutral_source_id IS NULL) AND (ticket_id IS NULL) AND (job_id IS NULL)) OR ((kind = 'vendor_job_assigned'::text) AND (b010_event_id IS NULL) AND (neutral_source_id IS NULL) AND (ticket_id IS NOT NULL) AND (job_id IS NOT NULL)) OR ((kind <> 'vendor_job_assigned'::text) AND (b010_event_id IS NULL) AND (neutral_source_id IS NOT NULL) AND (ticket_id IS NULL) AND (job_id IS NULL))))$k$ THEN
  RAISE EXCEPTION 'B001-S3-bell: an expected center constraint changed' USING ERRCODE='23514';
 END IF;
 IF to_regprocedure('app.org_brand_v3_effective(uuid)') IS NULL THEN
  RAISE EXCEPTION 'B001-S3-bell: a required helper is missing' USING ERRCODE='23514';
 END IF;
END $b001s3_bell_preflight$;

-- (0) Flag. Default OFF: a missing key, null or any non-boolean is off; effective only on a 3.0 org (both org flags).
CREATE FUNCTION app.b001s3_bell_enabled(p_org uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog, pg_temp AS $$
 SELECT coalesce((SELECT (o.feature_flags->'esign_bell') IS NOT DISTINCT FROM 'true'::jsonb FROM public.organizations o WHERE o.id=p_org),false)
  AND coalesce(app.org_brand_v3_effective(p_org),false)
$$;
REVOKE ALL ON FUNCTION app.b001s3_bell_enabled(uuid) FROM PUBLIC,anon,authenticated,service_role;

-- (1) Source table.
CREATE TABLE app.b001s3_esign_notices (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 org_id uuid NOT NULL REFERENCES public.organizations(id),
 lease_id uuid NOT NULL,
 case_id uuid NOT NULL,
 version_id uuid NOT NULL,
 kind text NOT NULL CHECK (kind IN ('esign_sign_requested','esign_signer_assigned','esign_objected','esign_identity_failed','esign_expired')),
 -- The signer the notice is about; none for an expiry, which is about the whole signing (once per version).
 subject_user_id uuid REFERENCES auth.users(id),
 sender_user_id uuid REFERENCES auth.users(id),
 occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 created_tx_id bigint NOT NULL DEFAULT txid_current(),
 UNIQUE (org_id,id),
 UNIQUE (org_id,version_id,kind,subject_user_id),
 CHECK ((kind='esign_expired') = (subject_user_id IS NULL)),
 FOREIGN KEY (org_id,lease_id) REFERENCES public.leases(org_id,id)
);
CREATE UNIQUE INDEX b001s3_esign_expired_once ON app.b001s3_esign_notices(org_id,version_id) WHERE kind='esign_expired';
ALTER TABLE app.b001s3_esign_notices ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON app.b001s3_esign_notices FROM PUBLIC,anon,authenticated,service_role;

-- Authority is the migration role that owns this table and both writers (current_user inside a writer), never a setting a
-- caller can change. SECURITY INVOKER is essential: a definer guard would always see its own owner. The owner is read from
-- the table, not from the writers, so the guard names no function (the B-056 inventory follows names as call edges).
CREATE FUNCTION app.b001s3_esign_notice_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog, pg_temp AS $$
DECLARE v_owner name;
BEGIN
 SELECT pg_catalog.pg_get_userbyid(c.relowner) INTO v_owner FROM pg_catalog.pg_class c WHERE c.oid=TG_RELID;
 IF v_owner IS NULL OR current_user <> v_owner THEN
  RAISE EXCEPTION 'E-sign notice is protected' USING ERRCODE='42501';
 END IF;
 NEW.occurred_at:=pg_catalog.clock_timestamp(); NEW.created_tx_id:=pg_catalog.txid_current();
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION app.b001s3_esign_notice_guard() FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER b001s3_esign_notice_guard BEFORE INSERT ON app.b001s3_esign_notices FOR EACH ROW EXECUTE FUNCTION app.b001s3_esign_notice_guard();
CREATE TRIGGER b001s3_esign_notices_immutable BEFORE UPDATE OR DELETE ON app.b001s3_esign_notices FOR EACH ROW EXECUTE FUNCTION app.b028_center_immutable();

-- (2) Center events: the fourth source family.
ALTER TABLE app.b028_center_events ADD COLUMN esign_notice_id uuid;
ALTER TABLE app.b028_center_events ADD CONSTRAINT b001s3_center_esign_scope FOREIGN KEY (org_id,esign_notice_id) REFERENCES app.b001s3_esign_notices(org_id,id);
ALTER TABLE app.b028_center_events ADD CONSTRAINT b001s3_center_esign_unique UNIQUE (org_id,esign_notice_id);
ALTER TABLE app.b028_center_events DROP CONSTRAINT b028_center_events_kind_check;
ALTER TABLE app.b028_center_events ADD CONSTRAINT b028_center_events_kind_check CHECK (kind IN ('rent_due','rent_overdue','rent_manual','payment_confirmed','payment_rejected','payment_reversed','vendor_job_assigned',
 'esign_sign_requested','esign_signer_assigned','esign_objected','esign_identity_failed','esign_expired')) NOT VALID;
ALTER TABLE app.b028_center_events VALIDATE CONSTRAINT b028_center_events_kind_check;
ALTER TABLE app.b028_center_events DROP CONSTRAINT b017_center_exact_source;
ALTER TABLE app.b028_center_events ADD CONSTRAINT b017_center_exact_source CHECK (
 (kind NOT LIKE 'esign\_%' AND kind<>'vendor_job_assigned' AND b010_event_id IS NOT NULL AND neutral_source_id IS NULL AND ticket_id IS NULL AND job_id IS NULL AND esign_notice_id IS NULL)
 OR (kind='vendor_job_assigned' AND b010_event_id IS NULL AND neutral_source_id IS NULL AND ticket_id IS NOT NULL AND job_id IS NOT NULL AND esign_notice_id IS NULL)
 OR (kind NOT LIKE 'esign\_%' AND kind<>'vendor_job_assigned' AND b010_event_id IS NULL AND neutral_source_id IS NOT NULL AND ticket_id IS NULL AND job_id IS NULL AND esign_notice_id IS NULL)
 OR (kind LIKE 'esign\_%' AND esign_notice_id IS NOT NULL AND b010_event_id IS NULL AND neutral_source_id IS NULL AND ticket_id IS NULL AND job_id IS NULL)
) NOT VALID;
ALTER TABLE app.b028_center_events VALIDATE CONSTRAINT b017_center_exact_source;

-- (4a) Source check at COMMIT (deferred constraint trigger): one e-sign branch added.
CREATE OR REPLACE FUNCTION app.b028_center_source_valid()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'app'
AS $function$
BEGIN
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
 IF NEW.job_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.repair_vendor_jobs j WHERE j.id=NEW.job_id AND j.org_id=NEW.org_id AND j.ticket_id=NEW.ticket_id AND j.created_at=NEW.occurred_at) THEN
   RAISE EXCEPTION 'Invalid event source' USING ERRCODE='23514';
 END IF;
 RETURN NULL;
END $function$;

-- (4b) Recipient snapshot check: one e-sign branch, taken before (and returning ahead of) the existing branches.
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
  IF v_esn.kind='esign_sign_requested' AND NEW.persona='tenant' THEN
   PERFORM 1 FROM public.contacts c JOIN public.lease_parties lp ON lp.contact_id=c.id AND lp.org_id=c.org_id
    WHERE c.id=NEW.contact_id AND c.org_id=NEW.org_id AND c.user_id=NEW.principal_user_id AND NEW.principal_user_id=v_esn.subject_user_id
     AND c.is_tenant AND c.archived_at IS NULL AND lp.lease_id=v_esn.lease_id AND lp.role IN ('primary','co_tenant') FOR SHARE OF c,lp NOWAIT;
  ELSIF v_esn.kind='esign_sign_requested' AND NEW.persona='owner' THEN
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
REVOKE ALL ON FUNCTION app.b028_center_recipient_valid() FROM PUBLIC,anon,authenticated,service_role;

-- (4c) Session reader: e-sign rows (flag-gated), staff e-sign kinds for admin/manager, owner e-sign rows on the lease property (S3-R16).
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
   IF (r.ekind<>'vendor_job_assigned' AND NOT (r.ekind='esign_sign_requested' AND r.esign_notice_id IS NOT NULL)) OR v_property IS NULL THEN CONTINUE; END IF;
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

-- (4d) B-064 wrapper: e-sign destination (S3-R16: dest_ref is set, so the app builds the link).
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
   SELECT e.kind AS ekind,e.b010_event_id,e.neutral_source_id,e.ticket_id,e.esign_notice_id INTO ev FROM app.b028_center_recipients ent
    JOIN app.b028_center_events e ON e.id=ent.event_id AND e.org_id=ent.org_id WHERE ent.org_id=p_org AND ent.id=r.recipient_id;
   v_lease:=NULL; v_invoice:=NULL; v_payment:=NULL; v_ticket:=NULL; v_property:=NULL; v_unit:=NULL; v_room:=NULL; v_version:=NULL;
   IF ev.b010_event_id IS NOT NULL THEN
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
    IF v_ticket IS NOT NULL THEN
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

-- (3) Writers. Nothing calls them in this slice (S3a will). Each returns the number of bell rows written: 0 when esign_bell
-- is off, when the same notice already exists (replay), or when the rule gives no bell (the sender as company signer).
-- A version outside p_org, a closed or halted version, an unknown or signed signer, or a signer with no matching
-- recipient is refused (23514). The sender is the actor of the version's recorded 'send' domain event.
CREATE FUNCTION app.b001s3_bell_sender(p_case uuid,p_version uuid) RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog, pg_temp AS $$
 SELECT CASE WHEN a.payload->>'actorId' ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN (a.payload->>'actorId')::uuid END
  FROM public.esign_audit_events a
  WHERE a.case_id=p_case AND a.version_id=p_version AND a.event_type='domain' AND a.payload->>'type'='send'
  ORDER BY a.sequence_no DESC LIMIT 1
$$;
REVOKE ALL ON FUNCTION app.b001s3_bell_sender(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;

-- 「租約待你簽署」 (Round 18 Q1, PLT-55-AC1 amended) for one pending signer: tenant or owner → esign_sign_requested
-- (persona tenant / owner); company signer (S3a's party_role 'company') → esign_signer_assigned (persona staff,
-- MGT-158-AC6), never for the sender.
CREATE FUNCTION app.b001s3_bell_signer(p_org uuid,p_version uuid,p_signer uuid) RETURNS integer
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog, pg_temp SET lock_timeout='3s' AS $$
DECLARE v record; s record; v_kind text; v_persona text; v_sender uuid; v_contact uuid; v_member uuid; v_notice uuid; v_at timestamptz; v_event uuid;
BEGIN
 IF p_org IS NULL OR p_version IS NULL OR p_signer IS NULL THEN RAISE EXCEPTION 'E-sign notice unavailable' USING ERRCODE='22023'; END IF;
 IF NOT app.b001s3_bell_enabled(p_org) THEN RETURN 0; END IF;
 SELECT ec.id AS case_id,ec.lease_id,ev.status,ev.state,o.environment::text AS env,coalesce(o.live_org_id,o.id) AS member_org INTO v
  FROM public.esign_versions ev JOIN public.esign_cases ec ON ec.id=ev.case_id JOIN public.organizations o ON o.id=ec.org_id
  WHERE ev.id=p_version AND ec.org_id=p_org FOR SHARE OF ev,ec NOWAIT;
 IF NOT FOUND OR v.status NOT IN ('sent','partially_signed') OR (v.state->'halted') IS NOT NULL AND (v.state->'halted')<>'null'::jsonb THEN
  RAISE EXCEPTION 'E-sign notice unavailable' USING ERRCODE='23514';
 END IF;
 SELECT es.party_role,es.signed_at INTO s FROM public.esign_signers es WHERE es.version_id=p_version AND es.id=p_signer FOR SHARE NOWAIT;
 IF NOT FOUND OR s.signed_at IS NOT NULL THEN RAISE EXCEPTION 'Invalid recipient' USING ERRCODE='23514'; END IF;
 v_sender:=app.b001s3_bell_sender(v.case_id,p_version);
 IF s.party_role='tenant' THEN
  v_kind:='esign_sign_requested'; v_persona:='tenant';
  SELECT c.id INTO v_contact FROM public.contacts c JOIN public.lease_parties lp ON lp.contact_id=c.id AND lp.org_id=c.org_id
   WHERE c.org_id=p_org AND c.user_id=p_signer AND c.is_tenant AND c.archived_at IS NULL AND lp.lease_id=v.lease_id AND lp.role IN ('primary','co_tenant')
   ORDER BY c.id LIMIT 1;
 ELSIF s.party_role='owner' THEN
  v_kind:='esign_sign_requested'; v_persona:='owner';
  SELECT c.id INTO v_contact FROM public.leases l JOIN public.property_owners po ON po.property_id=l.property_id AND po.org_id=l.org_id
   JOIN public.contacts c ON c.id=po.owner_contact_id AND c.org_id=po.org_id JOIN public.organizations o ON o.id=l.org_id
   WHERE l.id=v.lease_id AND l.org_id=p_org AND c.user_id=p_signer AND c.is_owner AND c.archived_at IS NULL
    AND EXISTS(SELECT 1 FROM pg_timezone_names z WHERE z.name=o.timezone)
    AND po.effective_from<=(clock_timestamp() AT TIME ZONE o.timezone)::date AND (po.effective_to IS NULL OR po.effective_to>(clock_timestamp() AT TIME ZONE o.timezone)::date)
   ORDER BY c.id LIMIT 1;
 ELSIF s.party_role='company' THEN
  IF v_sender IS NOT DISTINCT FROM p_signer THEN RETURN 0; END IF;
  v_kind:='esign_signer_assigned'; v_persona:='staff';
  SELECT m.id INTO v_member FROM public.org_members m
   WHERE m.org_id=v.member_org AND m.user_id=p_signer AND m.status = 'active' AND m.role IN ('admin','manager');
 ELSE
  RAISE EXCEPTION 'Invalid recipient' USING ERRCODE='23514';
 END IF;
 IF v_contact IS NULL AND v_member IS NULL THEN RAISE EXCEPTION 'Invalid recipient' USING ERRCODE='23514'; END IF;
 INSERT INTO app.b001s3_esign_notices(org_id,lease_id,case_id,version_id,kind,subject_user_id,sender_user_id)
  VALUES(p_org,v.lease_id,v.case_id,p_version,v_kind,p_signer,v_sender)
  ON CONFLICT (org_id,version_id,kind,subject_user_id) DO NOTHING RETURNING id,occurred_at INTO v_notice,v_at;
 IF v_notice IS NULL THEN RETURN 0; END IF;
 INSERT INTO app.b028_center_events(org_id,kind,esign_notice_id,occurred_at) VALUES(p_org,v_kind,v_notice,v_at) RETURNING id INTO v_event;
 INSERT INTO app.b028_center_recipients(org_id,event_id,persona,principal_user_id,member_id,contact_id)
  VALUES(p_org,v_event,v_persona,p_signer,v_member,v_contact);
 RETURN 1;
END $$;
REVOKE ALL ON FUNCTION app.b001s3_bell_signer(uuid,uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b001s3_bell_signer(uuid,uuid,uuid) TO service_role;

-- MGT-158-AC10 / Round 15 OQ-7: a halted signing (objection or failed identity) → one bell row for the sender (an active
-- admin or manager) and for every active admin. As for every other center kind, the recipient snapshot does not test the
-- B-056 pause: a paused member cannot open the center (session resolution drops the membership) and sees the row only
-- once unpaused. p_signer is the signer whose objection or failed
-- identity halted it.
CREATE FUNCTION app.b001s3_bell_halted(p_org uuid,p_version uuid,p_signer uuid) RETURNS integer
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog, pg_temp SET lock_timeout='3s' AS $$
DECLARE v record; s record; v_kind text; v_sender uuid; v_notice uuid; v_at timestamptz; v_event uuid; v_count integer;
BEGIN
 IF p_org IS NULL OR p_version IS NULL OR p_signer IS NULL THEN RAISE EXCEPTION 'E-sign notice unavailable' USING ERRCODE='22023'; END IF;
 IF NOT app.b001s3_bell_enabled(p_org) THEN RETURN 0; END IF;
 SELECT ec.id AS case_id,ec.lease_id,ev.status,ev.state->>'halted' AS halted,coalesce(o.live_org_id,o.id) AS member_org INTO v
  FROM public.esign_versions ev JOIN public.esign_cases ec ON ec.id=ev.case_id JOIN public.organizations o ON o.id=ec.org_id
  WHERE ev.id=p_version AND ec.org_id=p_org FOR SHARE OF ev,ec NOWAIT;
 IF NOT FOUND OR v.status NOT IN ('sent','partially_signed') OR v.halted IS NULL OR v.halted NOT IN ('objection','identity_failed') THEN
  RAISE EXCEPTION 'E-sign notice unavailable' USING ERRCODE='23514';
 END IF;
 SELECT es.state INTO s FROM public.esign_signers es WHERE es.version_id=p_version AND es.id=p_signer FOR SHARE NOWAIT;
 IF NOT FOUND OR (v.halted='objection' AND (s.state->>'objectionAt') IS NULL)
   OR (v.halted='identity_failed' AND (s.state->'identity'->>'result') IS DISTINCT FROM 'failed') THEN
  RAISE EXCEPTION 'Invalid recipient' USING ERRCODE='23514';
 END IF;
 v_kind:=CASE v.halted WHEN 'objection' THEN 'esign_objected' ELSE 'esign_identity_failed' END;
 v_sender:=app.b001s3_bell_sender(v.case_id,p_version);
 INSERT INTO app.b001s3_esign_notices(org_id,lease_id,case_id,version_id,kind,subject_user_id,sender_user_id)
  VALUES(p_org,v.lease_id,v.case_id,p_version,v_kind,p_signer,v_sender)
  ON CONFLICT (org_id,version_id,kind,subject_user_id) DO NOTHING RETURNING id,occurred_at INTO v_notice,v_at;
 IF v_notice IS NULL THEN RETURN 0; END IF;
 INSERT INTO app.b028_center_events(org_id,kind,esign_notice_id,occurred_at) VALUES(p_org,v_kind,v_notice,v_at) RETURNING id INTO v_event;
 INSERT INTO app.b028_center_recipients(org_id,event_id,persona,principal_user_id,member_id)
  SELECT p_org,v_event,'staff',m.user_id,m.id FROM public.org_members m
   WHERE m.org_id=v.member_org AND m.status = 'active'
    AND (m.role='admin' OR (m.role='manager' AND m.user_id=v_sender))
   ORDER BY m.id;
 GET DIAGNOSTICS v_count=ROW_COUNT;
 RETURN v_count;
END $$;
REVOKE ALL ON FUNCTION app.b001s3_bell_halted(uuid,uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b001s3_bell_halted(uuid,uuid,uuid) TO service_role;

-- MGT-158-AC21 (Round 21, PROVISIONAL): 簽署期限 passed with a signer unsigned → one bell row 「簽署已過期」 for the sender (an
-- active manager or admin) and every active admin; signers get none (a re-send gives them a new esign_sign_requested).
-- The deadline is S3a's real expiry, mirrored in the version state as signBy (design note r2 §2.2 of b001-s3: state->>'signBy'
-- = sign_by); a version without it, or before it, is refused. Halted versions can expire too. Once per version.
CREATE FUNCTION app.b001s3_bell_expired(p_org uuid,p_version uuid) RETURNS integer
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog, pg_temp SET lock_timeout='3s' AS $$
DECLARE v record; v_sign_by timestamptz; v_sender uuid; v_notice uuid; v_at timestamptz; v_event uuid; v_count integer;
BEGIN
 IF p_org IS NULL OR p_version IS NULL THEN RAISE EXCEPTION 'E-sign notice unavailable' USING ERRCODE='22023'; END IF;
 IF NOT app.b001s3_bell_enabled(p_org) THEN RETURN 0; END IF;
 SELECT ec.id AS case_id,ec.lease_id,ev.status,ev.state->>'signBy' AS sign_by,coalesce(o.live_org_id,o.id) AS member_org INTO v
  FROM public.esign_versions ev JOIN public.esign_cases ec ON ec.id=ev.case_id JOIN public.organizations o ON o.id=ec.org_id
  WHERE ev.id=p_version AND ec.org_id=p_org FOR SHARE OF ev,ec NOWAIT;
 IF NOT FOUND OR v.status NOT IN ('sent','partially_signed') OR v.sign_by IS NULL
   OR v.sign_by !~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}:\d{2})$' THEN
  RAISE EXCEPTION 'E-sign notice unavailable' USING ERRCODE='23514';
 END IF;
 v_sign_by:=v.sign_by::timestamptz;
 IF v_sign_by>clock_timestamp() OR NOT EXISTS (SELECT 1 FROM public.esign_signers es WHERE es.version_id=p_version AND es.signed_at IS NULL) THEN
  RAISE EXCEPTION 'E-sign notice unavailable' USING ERRCODE='23514';
 END IF;
 v_sender:=app.b001s3_bell_sender(v.case_id,p_version);
 INSERT INTO app.b001s3_esign_notices(org_id,lease_id,case_id,version_id,kind,subject_user_id,sender_user_id)
  VALUES(p_org,v.lease_id,v.case_id,p_version,'esign_expired',NULL,v_sender)
  ON CONFLICT (org_id,version_id) WHERE kind='esign_expired' DO NOTHING RETURNING id,occurred_at INTO v_notice,v_at;
 IF v_notice IS NULL THEN RETURN 0; END IF;
 INSERT INTO app.b028_center_events(org_id,kind,esign_notice_id,occurred_at) VALUES(p_org,'esign_expired',v_notice,v_at) RETURNING id INTO v_event;
 INSERT INTO app.b028_center_recipients(org_id,event_id,persona,principal_user_id,member_id)
  SELECT p_org,v_event,'staff',m.user_id,m.id FROM public.org_members m
   WHERE m.org_id=v.member_org AND m.status = 'active'
    AND (m.role='admin' OR (m.role='manager' AND m.user_id=v_sender))
   ORDER BY m.id;
 GET DIAGNOSTICS v_count=ROW_COUNT;
 RETURN v_count;
END $$;
REVOKE ALL ON FUNCTION app.b001s3_bell_expired(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b001s3_bell_expired(uuid,uuid) TO service_role;

COMMIT;
