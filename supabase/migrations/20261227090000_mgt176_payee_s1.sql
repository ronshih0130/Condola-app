-- MGT-176 slice 1 / Round 46. Current lease account, immutable settings history and center-only notice.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';
INSERT INTO public.platform_settings(key,value) VALUES
 ('mgt176_payee_s1','{"enabled":false,"allowed_org_ids":[],"expires_at":"2027-02-01T07:59:59Z"}'::jsonb)
 ON CONFLICT(key) DO NOTHING;

CREATE FUNCTION app.m176_enabled(p_org uuid) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE v jsonb; f jsonb; expiry timestamptz;
BEGIN
 SELECT s.value,o.feature_flags INTO v,f FROM public.organizations o
 JOIN public.platform_settings s ON s.key='mgt176_payee_s1' WHERE o.id=p_org;
 IF NOT FOUND OR f->'mgt176_payee_s1' IS DISTINCT FROM 'true'::jsonb
 OR v->'enabled' IS DISTINCT FROM 'true'::jsonb OR jsonb_typeof(v->'allowed_org_ids') IS DISTINCT FROM 'array'
 OR NOT (v->'allowed_org_ids' @> jsonb_build_array(p_org::text))
 OR jsonb_typeof(v->'expires_at') IS DISTINCT FROM 'string'
 OR v->>'expires_at' !~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(Z|[+-]\d{2}:\d{2})$' THEN RETURN false; END IF;
 IF EXISTS (SELECT 1 FROM jsonb_array_elements(v->'allowed_org_ids') x WHERE jsonb_typeof(x)<>'string' OR x#>>'{}' !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$') THEN RETURN false; END IF;
 expiry := (v->>'expires_at')::timestamptz;
 RETURN expiry>clock_timestamp() AND clock_timestamp()<'2027-02-01T08:00:00Z'::timestamptz;
EXCEPTION WHEN OTHERS THEN RETURN false;
END $$;
REVOKE ALL ON FUNCTION app.m176_enabled(uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.m176_enabled(uuid) TO service_role;

CREATE TABLE app.m176_selections (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 org_id uuid NOT NULL, kind text NOT NULL CHECK(kind IN ('owner','property')), target_id uuid NOT NULL,
 mode text NOT NULL CHECK(mode IN ('company','owner','inherit')), account_id uuid,
 actor_id uuid NOT NULL,
 actor_role text NOT NULL, actor_name text NOT NULL, changed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 old_last5 text, new_last5 text, owner_contact_id uuid, previous_owner_contact_id uuid,
 log_line text NOT NULL, created_tx_id bigint NOT NULL DEFAULT txid_current(),
 UNIQUE(org_id,id),
 FOREIGN KEY(org_id,account_id) REFERENCES public.bank_accounts(org_id,id),
 CHECK((mode='owner')=(account_id IS NOT NULL)), CHECK(kind='property' OR mode<>'inherit')
);
CREATE INDEX m176_selections_target ON app.m176_selections(org_id,kind,target_id,id DESC);
ALTER TABLE app.m176_selections ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON app.m176_selections FROM PUBLIC,anon,authenticated,service_role;
CREATE FUNCTION app.m176_immutable() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
BEGIN RAISE EXCEPTION 'Immutable payee history' USING ERRCODE='55000'; END $$;
REVOKE ALL ON FUNCTION app.m176_immutable() FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER m176_log_immutable BEFORE UPDATE OR DELETE ON app.m176_selections FOR EACH ROW EXECUTE FUNCTION app.m176_immutable();
CREATE TRIGGER m176_audit_no_change BEFORE UPDATE OR DELETE ON public.audit_log FOR EACH ROW
 WHEN (OLD.event_type='m176_payee_change') EXECUTE FUNCTION app.m176_immutable();
CREATE TRIGGER m176_log_no_truncate BEFORE TRUNCATE ON app.m176_selections FOR EACH STATEMENT EXECUTE FUNCTION app.m176_immutable();
-- Only settings writers serialize their selection history. Saves take a lease
-- key exclusively; B-010 confirmation contexts share that key, so ordinary
-- contexts do not serialize one another. Poll without queuing behind the holder.
CREATE FUNCTION app.m176_lock(p_org uuid,p_lease uuid,p_writer boolean DEFAULT true) RETURNS void
LANGUAGE plpgsql VOLATILE SET search_path=pg_catalog,pg_temp AS $$
DECLARE k bigint:=hashtextextended('m176:'||p_org::text||':'||coalesce(p_lease::text,'settings'),0);
 deadline timestamptz:=clock_timestamp()+interval '2 seconds'; remaining double precision;
BEGIN
 LOOP
   IF p_writer THEN
     IF pg_try_advisory_xact_lock(k) THEN RETURN; END IF;
   ELSE
     IF pg_try_advisory_xact_lock_shared(k) THEN RETURN; END IF;
   END IF;
   remaining:=extract(epoch FROM deadline-clock_timestamp());
   IF remaining<=0 THEN RAISE EXCEPTION 'Payee settings busy' USING ERRCODE='55P03'; END IF;
   PERFORM pg_sleep(least(remaining,0.02+random()*0.03));
 END LOOP;
END $$;
REVOKE ALL ON FUNCTION app.m176_lock(uuid,uuid,boolean) FROM PUBLIC,anon,authenticated,service_role;
CREATE FUNCTION app.m176_owners(p_org uuid,p_property uuid,p_day date) RETURNS uuid[]
LANGUAGE sql STABLE SET search_path=pg_catalog,pg_temp AS $$
 SELECT coalesce(array_agg(DISTINCT po.owner_contact_id),'{}'::uuid[])
 FROM public.property_owners po JOIN public.contacts c ON c.org_id=po.org_id AND c.id=po.owner_contact_id
 WHERE po.org_id=p_org AND po.property_id=p_property AND c.is_owner AND c.archived_at IS NULL
 AND po.effective_from<=p_day AND (po.effective_to IS NULL OR po.effective_to>=p_day)
$$;
REVOKE ALL ON FUNCTION app.m176_owners(uuid,uuid,date) FROM PUBLIC,anon,authenticated,service_role;
CREATE FUNCTION app.m176_selection(p_org uuid,p_kind text,p_target uuid)
RETURNS app.m176_selections LANGUAGE sql STABLE SET search_path=pg_catalog,pg_temp AS $$
 SELECT s FROM app.m176_selections s WHERE s.org_id=p_org AND s.kind=p_kind AND s.target_id=p_target
 AND s.actor_role='admin' ORDER BY s.id DESC LIMIT 1
$$;
REVOKE ALL ON FUNCTION app.m176_selection(uuid,text,uuid) FROM PUBLIC,anon,authenticated,service_role;
CREATE FUNCTION app.m176_resolve(p_org uuid,p_property uuid,p_day date)
RETURNS app.m176_selections LANGUAGE plpgsql STABLE SET search_path=pg_catalog,pg_temp AS $$
DECLARE s app.m176_selections; pick app.m176_selections; owners uuid[]; chosen uuid; decision_version bigint;
BEGIN
 owners:=app.m176_owners(p_org,p_property,p_day);
 s:=app.m176_selection(p_org,'property',p_property);
 decision_version:=s.id;
 IF s.mode IS NULL OR s.mode='inherit' THEN
   IF cardinality(owners)<>1 THEN RETURN NULL; END IF;
   s:=app.m176_selection(p_org,'owner',owners[1]);
   -- An unset single owner's decision is the company default, not an
   -- unresolved selection. Keep the explicit inherit decision's version.
   IF s.mode IS NULL THEN
     s.mode:='company';
     s.id:=decision_version;
   END IF;
 END IF;
 IF s.mode='owner' THEN
   SELECT b.owner_contact_id INTO chosen FROM public.bank_accounts b
   WHERE b.org_id=p_org AND b.id=s.account_id AND b.owner_contact_id=ANY(owners);
   IF chosen IS NULL THEN RETURN NULL; END IF;
   -- Owner choices are not mode overrides. A newer staff decision wins;
   -- dormant owner picks remain in the append-only history.
   SELECT h.* INTO pick FROM app.m176_selections h JOIN public.bank_accounts b
     ON b.org_id=h.org_id AND b.id=h.account_id
   WHERE h.org_id=p_org AND h.kind='property' AND h.target_id=p_property AND h.actor_role='owner'
     AND h.id>greatest(s.id,decision_version) AND b.owner_contact_id=chosen
     AND b.archived_at IS NULL AND b.show_to_tenants
   ORDER BY h.id DESC LIMIT 1;
   IF FOUND THEN RETURN pick; END IF;
 END IF;
 RETURN s;
END $$;
REVOKE ALL ON FUNCTION app.m176_resolve(uuid,uuid,date) FROM PUBLIC,anon,authenticated,service_role;
CREATE FUNCTION app.m176_default(p_org uuid) RETURNS uuid LANGUAGE sql STABLE SET search_path=pg_catalog,pg_temp AS $$
 SELECT id FROM public.bank_accounts WHERE org_id=p_org AND owner_contact_id IS NULL AND is_default_payee AND archived_at IS NULL AND show_to_tenants
$$;
REVOKE ALL ON FUNCTION app.m176_default(uuid) FROM PUBLIC,anon,authenticated,service_role;
CREATE FUNCTION app.m176_account(p_org uuid,p_id uuid,p_full boolean) RETURNS jsonb
LANGUAGE sql STABLE SET search_path=pg_catalog,pg_temp AS $$
 SELECT jsonb_build_object('id',b.id,'holder_name',b.holder_name,'bank_name',b.bank_name,'bank_code',b.bank_code,
 'branch_code',b.branch_code,'account_last5',b.account_last5,'owner_contact_id',b.owner_contact_id,
 'account_number',CASE WHEN p_full THEN n.account_number ELSE NULL END,'propertyId',b.property_id,'is_default_payee',b.is_default_payee,'details',b.details)
 FROM public.bank_accounts b LEFT JOIN public.payee_account_numbers n ON n.org_id=b.org_id AND n.bank_account_id=b.id
 WHERE b.org_id=p_org AND b.id=p_id AND b.archived_at IS NULL AND b.show_to_tenants
$$;
REVOKE ALL ON FUNCTION app.m176_account(uuid,uuid,boolean) FROM PUBLIC,anon,authenticated,service_role;

-- AC1/5: a single current account on the lease. OFF keeps the main
-- B-010 collector lookup (including its missing-row semantics).
CREATE FUNCTION app.m176_lease_collector(p_org uuid,p_lease uuid)
RETURNS TABLE(collector text,owner_contact_id uuid) LANGUAGE sql STABLE SET search_path=pg_catalog,pg_temp AS $$
 SELECT CASE WHEN b.owner_contact_id IS NULL THEN 'management' ELSE 'owner' END,b.owner_contact_id
 FROM public.leases l LEFT JOIN public.bank_accounts b ON b.org_id=l.org_id
   AND b.id=coalesce(l.payee_bank_account_id,app.m176_default(p_org))
 WHERE l.org_id=p_org AND l.id=p_lease AND app.m176_enabled(p_org)
 UNION ALL
 SELECT lc.collector,lc.owner_contact_id FROM app.b010_lease_collectors lc
 WHERE lc.org_id=p_org AND lc.lease_id=p_lease AND NOT app.m176_enabled(p_org)
$$;
REVOKE ALL ON FUNCTION app.m176_lease_collector(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;

-- The timestamp is for AC6 only, not an account or collector snapshot.
CREATE TABLE app.m176_lease_changes (
 org_id uuid NOT NULL, lease_id uuid NOT NULL, changed_at timestamptz NOT NULL,
 PRIMARY KEY(org_id,lease_id), FOREIGN KEY(org_id,lease_id) REFERENCES public.leases(org_id,id) ON DELETE CASCADE
);
ALTER TABLE app.m176_lease_changes ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON app.m176_lease_changes FROM PUBLIC,anon,authenticated,service_role;

-- Resolve the current selection before inserting the lease. Alphabetic
-- trigger order places this after the existing assignment and target guards
-- (which derive property_id), but before inserting the row and FK locks.
CREATE FUNCTION app.m176_new_lease() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE s app.m176_selections;
BEGIN
 IF NOT app.m176_enabled(NEW.org_id) THEN RETURN NEW; END IF;
 -- Saves pin this key exclusively before enumerating affected leases.
 -- The shared key is held through commit; concurrent inserts share it.
 PERFORM app.m176_lock(NEW.org_id,NULL,false);
 IF NOT app.m176_enabled(NEW.org_id) THEN RETURN NEW; END IF;
 s:=app.m176_resolve(NEW.org_id,NEW.property_id,current_date);
 IF s.mode IS NOT NULL THEN
   NEW.payee_bank_account_id:=CASE WHEN s.mode='owner' THEN s.account_id ELSE NULL END;
 END IF;
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION app.m176_new_lease() FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER zz_m176_new_lease BEFORE INSERT ON public.leases FOR EACH ROW EXECUTE FUNCTION app.m176_new_lease();

-- MGT-176 AC10: first-class center-only source. No delivery producer or queue.
ALTER TABLE app.b028_center_events ADD COLUMN m176_selection_id bigint;
ALTER TABLE app.b028_center_events ADD CONSTRAINT m176_center_source_fk
 FOREIGN KEY(org_id,m176_selection_id) REFERENCES app.m176_selections(org_id,id);
ALTER TABLE app.b028_center_events ADD CONSTRAINT m176_center_source_unique UNIQUE(org_id,m176_selection_id);
ALTER TABLE app.b028_center_events DROP CONSTRAINT b028_center_events_kind_check;
ALTER TABLE app.b028_center_events ADD CONSTRAINT b028_center_events_kind_check CHECK(kind IN
 ('rent_due','rent_overdue','rent_manual','payment_confirmed','payment_rejected','payment_reversed','vendor_job_assigned',
 'esign_sign_requested','esign_signer_assigned','esign_objected','esign_identity_failed','esign_expired','esign_document_checked',
 'handover_published','repair_approval_requested','payment_report_edited','payment_report_withdrawn','tenant_joined','vendor_time_confirmed','vendor_acceptance_recorded','report_version_recorded','m176_payee_changed'));
ALTER TABLE app.b028_center_events DROP CONSTRAINT b017_center_exact_source;
ALTER TABLE app.b028_center_events ADD CONSTRAINT b017_center_exact_source CHECK((m176_selection_id IS NOT NULL AND kind='m176_payee_changed'
 AND b010_event_id IS NULL AND neutral_source_id IS NULL AND ticket_id IS NULL AND job_id IS NULL
 AND esign_notice_id IS NULL AND b120_event_id IS NULL)
 OR (m176_selection_id IS NULL AND kind<>'m176_payee_changed' AND (
 (b120_event_id IS NULL AND (

 (kind NOT LIKE 'esign\_%' AND kind<>'vendor_job_assigned' AND b010_event_id IS NOT NULL AND neutral_source_id IS NULL AND ticket_id IS NULL AND job_id IS NULL AND esign_notice_id IS NULL)
 OR (kind='vendor_job_assigned' AND b010_event_id IS NULL AND neutral_source_id IS NULL AND ticket_id IS NOT NULL AND job_id IS NOT NULL AND esign_notice_id IS NULL)
 OR (kind NOT LIKE 'esign\_%' AND kind<>'vendor_job_assigned' AND b010_event_id IS NULL AND neutral_source_id IS NOT NULL AND ticket_id IS NULL AND job_id IS NULL AND esign_notice_id IS NULL)
 OR (kind LIKE 'esign\_%' AND esign_notice_id IS NOT NULL AND b010_event_id IS NULL AND neutral_source_id IS NULL AND ticket_id IS NULL AND job_id IS NULL)
)) OR (b120_event_id IS NOT NULL AND b010_event_id IS NULL AND neutral_source_id IS NULL AND esign_notice_id IS NULL
 AND ((kind IN ('vendor_job_assigned','vendor_time_confirmed','vendor_acceptance_recorded') AND ticket_id IS NOT NULL AND job_id IS NOT NULL)
 OR (kind IN ('handover_published','repair_approval_requested','payment_report_edited','payment_report_withdrawn','tenant_joined','report_version_recorded') AND ticket_id IS NULL AND job_id IS NULL))))));


CREATE FUNCTION app.m176_notice_current(p_org uuid,p_selection bigint,p_contact uuid,p_actor uuid) RETURNS boolean
LANGUAGE sql STABLE SET search_path=pg_catalog,pg_temp AS $$
 SELECT app.m176_enabled(p_org) AND EXISTS(
   SELECT 1 FROM app.m176_selections h JOIN public.contacts c ON c.org_id=h.org_id
   AND (c.id=h.owner_contact_id OR c.id=h.previous_owner_contact_id)
   WHERE h.org_id=p_org AND h.id=p_selection AND h.actor_role='admin'
   AND c.id=p_contact AND c.user_id=p_actor AND c.is_owner AND c.archived_at IS NULL)
$$;
REVOKE ALL ON FUNCTION app.m176_notice_current(uuid,bigint,uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION app.m176_emit_notice(p_org uuid,p_id bigint) RETURNS void
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
DECLARE h app.m176_selections; event uuid;
BEGIN
 SELECT * INTO h FROM app.m176_selections WHERE org_id=p_org AND id=p_id AND actor_role='admin' AND created_tx_id=txid_current();
 IF NOT FOUND OR NOT EXISTS(SELECT 1 FROM public.contacts c WHERE c.org_id=p_org
   AND c.id IN (h.owner_contact_id,h.previous_owner_contact_id) AND c.is_owner AND c.archived_at IS NULL AND c.user_id IS NOT NULL) THEN RETURN; END IF;
 INSERT INTO app.b028_center_events(org_id,kind,m176_selection_id,occurred_at)
 VALUES(p_org,'m176_payee_changed',h.id,h.changed_at) RETURNING id INTO event;
 INSERT INTO app.b028_center_recipients(org_id,event_id,persona,principal_user_id,contact_id)
 SELECT p_org,event,'owner',c.user_id,c.id FROM public.contacts c WHERE c.org_id=p_org
 AND c.id IN (h.owner_contact_id,h.previous_owner_contact_id) AND c.is_owner AND c.archived_at IS NULL AND c.user_id IS NOT NULL;
END $$;
REVOKE ALL ON FUNCTION app.m176_emit_notice(uuid,bigint) FROM PUBLIC,anon,authenticated,service_role;

CREATE OR REPLACE FUNCTION app.b028_center_source_valid()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'app'
AS $function$
BEGIN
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
 FOR r IN SELECT ent.id AS rid,ent.contact_id,ent.member_id,e.id AS eid,e.kind AS ekind,e.occurred_at AS happened,e.b010_event_id,e.neutral_source_id,e.ticket_id,e.job_id,e.esign_notice_id,e.b120_event_id,e.m176_selection_id,ent.b120_recipient_id -- B-120: handoff source and recipient
   FROM app.b028_center_recipients ent JOIN app.b028_center_events e ON e.id=ent.event_id AND e.org_id=ent.org_id
   WHERE ent.org_id=p_org AND ent.persona=p_persona AND ent.principal_user_id=v_actor AND (p_mark IS NULL OR ent.id=p_mark)
     AND (p_mark IS NOT NULL OR v_after_time IS NULL OR (e.occurred_at,ent.id)>(v_after_time,v_after_id))
   ORDER BY e.occurred_at,ent.id LIMIT 500
 LOOP
  v_scanned:=v_scanned+1; v_last_time:=r.happened; v_last_id:=r.rid;
  v_lease:=NULL; v_property:=NULL;
  -- B-120 BEGIN: handoff authorization; legacy rows retain bell-2 checks.
  IF r.m176_selection_id IS NOT NULL THEN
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
   SELECT e.kind AS ekind,e.b010_event_id,e.neutral_source_id,e.ticket_id,e.esign_notice_id,e.b120_event_id,e.m176_selection_id INTO ev FROM app.b028_center_recipients ent
    JOIN app.b028_center_events e ON e.id=ent.event_id AND e.org_id=ent.org_id WHERE ent.org_id=p_org AND ent.id=r.recipient_id;
   v_lease:=NULL; v_invoice:=NULL; v_payment:=NULL; v_ticket:=NULL; v_property:=NULL; v_unit:=NULL; v_room:=NULL; v_version:=NULL;
   IF ev.m176_selection_id IS NOT NULL THEN
    -- Owner-account notice has no lease/property destination; recipient id is opaque.
    org_timezone:=v_tz;
    IF p_mark IS NOT NULL THEN dest_kind:='payee'; dest_ref:=r.recipient_id; END IF;
    RETURN NEXT; CONTINUE;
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

-- Only the server can call the gateway. Session, org/environment, member role and
-- owner contact are derived again inside the transaction, never from form input.
CREATE FUNCTION app.m176_gateway(p_org uuid,p_live uuid,p_env text,p_session uuid,p_persona text,p_op text,p_kind text,p_target uuid,p_input jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='2s' AS $$
DECLARE
 actor uuid:=auth.uid(); role_name text; actor_name text; own uuid; org public.organizations;
 owners uuid[]; label text; month_start date; s app.m176_selections; old app.m176_selections;
 mode text; aid uuid; old_id uuid; old_account jsonb; new_account jsonb; accounts jsonb; rows jsonb; logs jsonb;
 old_owner uuid; new_owner uuid; line text; now_at timestamptz:=clock_timestamp(); lease public.leases;
 notice_month int; old_version bigint; affected record; affected_leases uuid[]; number_key text;
BEGIN
 IF NOT app.m176_enabled(p_org) THEN RETURN jsonb_build_object('status','disabled'); END IF;
 SELECT * INTO org FROM public.organizations o WHERE o.id=p_org AND coalesce(o.live_org_id,o.id)=p_live AND o.environment::text=p_env
 AND p_org::text=current_setting('app.active_org_id',true) AND p_env=current_setting('app.env',true);
 IF NOT FOUND OR actor IS NULL OR NOT EXISTS(SELECT 1 FROM public.auth_sessions a WHERE a.id=p_session AND a.user_id=actor
 AND a.revoked_at IS NULL AND a.expires_at>clock_timestamp()) THEN RETURN '{"status":"forbidden"}'; END IF;
 PERFORM 1 FROM public.auth_sessions a WHERE a.id=p_session AND a.user_id=actor AND a.revoked_at IS NULL AND a.expires_at>clock_timestamp() FOR SHARE;
 IF NOT FOUND THEN RETURN '{"status":"forbidden"}'; END IF;
 month_start:=date_trunc('month',now_at AT TIME ZONE org.timezone)::date;
 IF p_persona='staff' THEN
   SELECT m.role::text,pr.display_name INTO role_name,actor_name FROM public.org_members m
   LEFT JOIN public.profiles pr ON pr.id=m.user_id WHERE m.org_id=p_live AND m.user_id=actor AND m.status='active'
   AND NOT app.b056_member_paused(m.org_id,m.user_id) FOR SHARE OF m;
   IF role_name IS NULL OR role_name NOT IN ('admin','manager','accountant') OR
     NOT coalesce('props.view'=ANY(app.b017_effective(p_live,actor)),false) THEN RETURN '{"status":"forbidden"}'; END IF;
   IF p_op IN ('save','add') AND (role_name<>'admin' OR NOT coalesce('settings.edit'=ANY(app.b017_effective(p_live,actor)),false)) THEN RETURN '{"status":"forbidden"}'; END IF;
 ELSIF p_persona='owner' THEN
   SELECT c.id,c.display_name INTO own,actor_name FROM public.contacts c
   WHERE c.org_id=p_org AND c.user_id=actor AND c.is_owner AND c.archived_at IS NULL FOR SHARE;
   IF own IS NULL THEN RETURN '{"status":"forbidden"}'; END IF;
   role_name:='owner';
 ELSIF p_persona='tenant' AND p_op='tenant' THEN
   SELECT l.* INTO lease FROM public.leases l
   JOIN public.lease_parties lp ON lp.org_id=l.org_id AND lp.lease_id=l.id
   JOIN public.contacts c ON c.org_id=lp.org_id AND c.id=lp.contact_id
   WHERE l.org_id=p_org AND l.id=p_target AND l.status='active' AND l.start_date<=current_date
     AND (l.end_date IS NULL OR l.end_date>=current_date)
     AND c.user_id=actor AND c.is_tenant AND c.archived_at IS NULL FOR SHARE OF l,lp,c;
   IF NOT FOUND THEN RETURN '{"status":"forbidden"}'; END IF;
   IF NOT EXISTS(SELECT 1 FROM public.platform_settings f WHERE f.key='payee_details'
     AND f.value->'enabled'='true'::jsonb AND jsonb_typeof(f.value->'allowed_org_ids')='array'
     AND f.value->'allowed_org_ids' ? p_org::text AND org.feature_flags->'payee_details'='true'::jsonb) THEN
     RETURN '{"status":"disabled"}';
   END IF;
   SELECT date_trunc('month',now_at AT TIME ZONE p.timezone)::date INTO month_start FROM public.properties p WHERE p.org_id=p_org AND p.id=lease.property_id;
   new_account:=app.m176_account(p_org,coalesce(lease.payee_bank_account_id,app.m176_default(p_org)),true);
   IF new_account->>'account_number' IS NULL THEN new_account:=NULL; END IF;
   IF new_account IS NOT NULL THEN
     PERFORM 1 FROM public.bank_accounts b WHERE b.org_id=p_org AND b.id=(new_account->>'id')::uuid
       AND b.archived_at IS NULL AND b.show_to_tenants
       AND (b.property_id IS NULL OR b.property_id=lease.property_id) FOR SHARE;
     IF NOT FOUND THEN new_account:=NULL; END IF;
   END IF;
   IF new_account IS NOT NULL AND EXISTS(
     SELECT 1 FROM app.m176_lease_changes h JOIN public.properties p ON p.org_id=h.org_id AND p.id=lease.property_id
     WHERE h.org_id=p_org AND h.lease_id=lease.id
       AND date_trunc('month',h.changed_at AT TIME ZONE p.timezone)::date=month_start
   ) THEN notice_month:=extract(month FROM month_start); END IF;
   -- Protect identity: RT-PAY uses only the chosen account, not owner contact IDs.
   IF new_account IS NOT NULL THEN new_account:=jsonb_set(new_account - 'propertyId','{owner_contact_id}',CASE WHEN new_account->>'owner_contact_id' IS NULL THEN 'null'::jsonb ELSE '"owner"'::jsonb END)||'{"is_default_payee":false}'::jsonb; END IF;
   RETURN jsonb_build_object('status','ok','account',new_account,'noticeMonth',notice_month);
 ELSE RETURN '{"status":"forbidden"}'; END IF;

 IF p_op IN ('save','add') THEN
   IF p_op='save' THEN PERFORM app.m176_lock(p_org,NULL); END IF;
   PERFORM 1 FROM public.platform_settings f WHERE f.key='mgt176_payee_s1' FOR SHARE;
   PERFORM 1 FROM public.organizations o WHERE o.id=p_org FOR SHARE;
   IF NOT app.m176_enabled(p_org) THEN RETURN '{"status":"disabled"}'; END IF;
 END IF;

 IF p_op='portal' AND role_name='owner' THEN
   SELECT coalesce(jsonb_agg(app.m176_account(p_org,b.id,false) ORDER BY b.created_at,b.id),'[]') INTO accounts
   FROM public.bank_accounts b JOIN public.payee_account_numbers n ON n.org_id=b.org_id AND n.bank_account_id=b.id
   WHERE b.org_id=p_org AND b.owner_contact_id=own AND b.archived_at IS NULL AND b.show_to_tenants;
   SELECT coalesce(jsonb_agg(jsonb_build_object('id',p.id,'name',p.name,'accountId',x.account_id,'version',x.id) ORDER BY p.name,p.id),'[]') INTO rows
   FROM public.properties p CROSS JOIN LATERAL app.m176_resolve(p_org,p.id,current_date) x
   JOIN public.bank_accounts b ON b.org_id=p.org_id AND b.id=x.account_id AND b.owner_contact_id=own
   WHERE p.org_id=p_org AND p.archived_at IS NULL AND x.mode='owner' AND own=ANY(app.m176_owners(p_org,p.id,current_date));
   SELECT coalesce(jsonb_agg(jsonb_build_object('line',h.log_line,'staff',h.actor_role='admin') ORDER BY h.id DESC),'[]') INTO logs
   FROM app.m176_selections h WHERE h.org_id=p_org AND (h.owner_contact_id=own OR h.previous_owner_contact_id=own);
   RETURN jsonb_build_object('status','ok','accounts',accounts,'rows',rows,'logs',logs,'ownerId',own,'country',org.country_code);
 END IF;
 IF p_op='add' THEN
   IF role_name='owner' THEN
     IF p_target IS DISTINCT FROM own THEN RETURN '{"status":"forbidden"}'; END IF;
   ELSIF NOT EXISTS(SELECT 1 FROM public.contacts c WHERE c.org_id=p_org AND c.id=p_target AND c.is_owner AND c.archived_at IS NULL) THEN RETURN '{"status":"forbidden"}'; END IF;
   IF coalesce(length(btrim(p_input->>'holderName')),0) NOT BETWEEN 1 AND 200
   OR coalesce(p_input->>'accountNumber','') !~ '^[A-Za-z0-9 -]{1,34}$'
   OR length(regexp_replace(p_input->>'accountNumber','[^0-9]','','g'))<5
   OR (org.country_code='TW' AND (coalesce(p_input->>'bankCode','') !~ '^[0-9]{3}$' OR coalesce(p_input->>'branchCode','') !~ '^[A-Za-z0-9 -]{1,40}$'))
   OR (org.country_code<>'TW' AND coalesce(length(btrim(p_input->>'bankName')),0) NOT BETWEEN 1 AND 200)
   OR coalesce(length(p_input->>'bankName'),0)>200
   OR (org.country_code<>'TW' AND (coalesce(nullif(btrim(p_input->>'swift'),''),'x') !~ '^[A-Za-z0-9 -]{1,100}$'
      OR coalesce(nullif(btrim(p_input->>'routing'),''),'x') !~ '^[A-Za-z0-9 -]{1,100}$')) THEN RETURN '{"status":"invalid"}'; END IF;
   -- Same normalized metadata validation as the existing B-003 gateway.
   -- Regular bank metadata appears in audit rows; the protected number does not.
   number_key:=lower(regexp_replace(coalesce(p_input->>'accountNumber',''),'[^A-Za-z0-9]','','g'));
   IF number_key<>'' AND EXISTS (
     SELECT 1 FROM unnest(ARRAY[p_input->>'holderName',p_input->>'bankName',p_input->>'bankCode',
       p_input->>'branchCode',p_input->>'swift',p_input->>'routing']) AS field(value)
     WHERE strpos(lower(regexp_replace(coalesce(field.value,''),'[^A-Za-z0-9]','','g')),number_key)>0
   ) THEN RETURN '{"status":"invalid"}'; END IF;
   INSERT INTO public.bank_accounts(org_id,owner_contact_id,nickname,holder_name,bank_name,bank_code,branch_code,country_code,currency,show_to_tenants,details)
   VALUES(p_org,p_target,btrim(p_input->>'holderName'),btrim(p_input->>'holderName'),nullif(btrim(p_input->>'bankName'),''),
   CASE WHEN org.country_code='TW' THEN p_input->>'bankCode' END,CASE WHEN org.country_code='TW' THEN p_input->>'branchCode' END,
   org.country_code,org.default_currency,true,
   CASE WHEN org.country_code='TW' THEN '{}'::jsonb ELSE jsonb_strip_nulls(jsonb_build_object('swift',nullif(btrim(p_input->>'swift'),''),'routing',nullif(btrim(p_input->>'routing'),''))) END) RETURNING id INTO aid;
   INSERT INTO public.payee_account_numbers(org_id,bank_account_id,account_number) VALUES(p_org,aid,btrim(p_input->>'accountNumber'));
   RETURN jsonb_build_object('status','ok','accountId',aid,'account',app.m176_account(p_org,aid,false)||jsonb_build_object('ownerName',(SELECT display_name FROM public.contacts WHERE org_id=p_org AND id=p_target)));
 END IF;
 IF p_op NOT IN ('read','save') OR p_kind NOT IN ('owner','property') OR (role_name='owner' AND (p_kind<>'property' OR p_op<>'save')) THEN RETURN '{"status":"forbidden"}'; END IF;
 IF p_kind='owner' THEN
   SELECT c.display_name INTO label FROM public.contacts c WHERE c.org_id=p_org AND c.id=p_target AND c.is_owner AND c.archived_at IS NULL;
   owners:=ARRAY[p_target];
   old:=app.m176_selection(p_org,'owner',p_target);
 ELSE
   SELECT p.name INTO label FROM public.properties p WHERE p.org_id=p_org AND p.id=p_target AND p.archived_at IS NULL;
   owners:=app.m176_owners(p_org,p_target,current_date);
   old:=app.m176_resolve(p_org,p_target,current_date);
 END IF;
 IF label IS NULL THEN RETURN '{"status":"forbidden"}'; END IF;
 s:=app.m176_selection(p_org,p_kind,p_target);
 old_id:=CASE WHEN old.mode='owner' THEN old.account_id ELSE app.m176_default(p_org) END;
 old_account:=app.m176_account(p_org,old_id,false);
 old_owner:=(old_account->>'owner_contact_id')::uuid;
 IF p_op='read' THEN
   SELECT coalesce(jsonb_agg(app.m176_account(p_org,b.id,false)||jsonb_build_object('ownerName',c.display_name) ORDER BY c.display_name,b.created_at,b.id),'[]') INTO accounts
   FROM public.bank_accounts b JOIN public.payee_account_numbers n ON n.org_id=b.org_id AND n.bank_account_id=b.id
   JOIN public.contacts c ON c.org_id=b.org_id AND c.id=b.owner_contact_id
   WHERE b.org_id=p_org AND b.owner_contact_id=ANY(owners) AND b.archived_at IS NULL AND b.show_to_tenants
   AND (b.property_id IS NULL OR (p_kind='property' AND b.property_id=p_target));
   SELECT coalesce(jsonb_agg(jsonb_build_object('id',c.id,'name',c.display_name) ORDER BY c.display_name),'[]') INTO rows FROM public.contacts c WHERE c.org_id=p_org AND c.id=ANY(owners);
   SELECT jsonb_build_array(h.log_line) INTO logs FROM app.m176_selections h WHERE h.org_id=p_org AND h.kind=p_kind AND h.target_id=p_target ORDER BY h.id DESC LIMIT 1;
   RETURN jsonb_build_object('status','ok','name',label,'canEdit',role_name='admin' AND coalesce('settings.edit'=ANY(app.b017_effective(p_live,actor)),false),'accounts',accounts,'owners',rows,
     'mode',coalesce(s.mode,CASE WHEN p_kind='property' THEN 'inherit' ELSE 'company' END),'accountId',old.account_id,
     'resolvedMode',old.mode,'version',old.id,'previous',old_account,'inherited',CASE WHEN cardinality(owners)=1 THEN app.m176_account(p_org,CASE WHEN (app.m176_selection(p_org,'owner',owners[1])).mode='owner' THEN (app.m176_selection(p_org,'owner',owners[1])).account_id ELSE app.m176_default(p_org) END,false) END,'latest',logs->>0,'country',org.country_code,
     'company',app.m176_account(p_org,app.m176_default(p_org),false),'coowned',cardinality(owners)>=2,'missing',cardinality(owners)>=2 AND old.id IS NULL);
 END IF;
 mode:=p_input->>'mode';
 old_version:=nullif(p_input->>'version','')::bigint;
 IF old_version IS DISTINCT FROM old.id OR (p_input ? 'previousAccountId' AND nullif(p_input->>'previousAccountId','')::uuid IS DISTINCT FROM old_id) THEN RETURN '{"status":"conflict"}'; END IF;
 IF mode IS NULL OR mode NOT IN ('company','owner','inherit') OR (mode='inherit' AND (p_kind<>'property' OR cardinality(owners)<>1)) THEN RETURN '{"status":"invalid"}'; END IF;
 IF role_name='owner' AND (mode<>'owner' OR old.mode IS DISTINCT FROM 'owner' OR old_owner IS DISTINCT FROM own OR NOT own=ANY(owners)) THEN RETURN '{"status":"forbidden"}'; END IF;
 IF mode='owner' THEN
   aid:=nullif(p_input->>'accountId','')::uuid;
   new_account:=app.m176_account(p_org,aid,false);
   new_owner:=(new_account->>'owner_contact_id')::uuid;
   IF new_owner IS NULL OR NOT EXISTS(SELECT 1 FROM public.payee_account_numbers n WHERE n.org_id=p_org AND n.bank_account_id=aid) OR NOT new_owner=ANY(owners) OR (role_name='owner' AND new_owner<>own) OR NOT EXISTS(
      SELECT 1 FROM public.bank_accounts b WHERE b.org_id=p_org AND b.id=aid AND (b.property_id IS NULL OR (p_kind='property' AND b.property_id=p_target))) THEN RETURN '{"status":"forbidden"}'; END IF;
 ELSIF mode='company' THEN
   new_account:=app.m176_account(p_org,app.m176_default(p_org),false);
 ELSE
   old_account:=app.m176_account(p_org,old_id,false);
   new_account:=app.m176_account(p_org,CASE WHEN (app.m176_selection(p_org,'owner',owners[1])).mode='owner'
       THEN (app.m176_selection(p_org,'owner',owners[1])).account_id ELSE app.m176_default(p_org) END,false);
   new_owner:=(new_account->>'owner_contact_id')::uuid;
 END IF;
 IF new_account IS NULL OR NOT EXISTS(SELECT 1 FROM public.payee_account_numbers n WHERE n.org_id=p_org AND n.bank_account_id=(new_account->>'id')::uuid) THEN RETURN '{"status":"invalid"}'; END IF;
 IF role_name='admin' AND (old_owner IS NOT NULL OR new_owner IS NOT NULL) AND p_input->'confirmed' IS DISTINCT FROM 'true'::jsonb THEN RETURN '{"status":"confirmation_required"}'; END IF;
 IF (role_name='owner' AND old.account_id IS NOT DISTINCT FROM aid) OR (role_name='admin' AND s.mode=mode AND (mode<>'owner' OR old.account_id IS NOT DISTINCT FROM aid)) THEN RETURN jsonb_build_object('status','ok'); END IF;
 -- Pin only the leases affected by this decision, before updating their
 -- current account. Owner settings skip property overrides and shared properties.
 SELECT coalesce(array_agg(l.id ORDER BY l.id),'{}'::uuid[]) INTO affected_leases
 FROM public.leases l
 WHERE l.org_id=p_org AND (
   (p_kind='property' AND l.property_id=p_target) OR
   (p_kind='owner' AND app.m176_owners(p_org,l.property_id,current_date)=ARRAY[p_target]
     AND coalesce((app.m176_selection(p_org,'property',l.property_id)).mode,'inherit')='inherit')
 );
 FOR affected IN SELECT unnest(affected_leases) AS id LOOP
   PERFORM app.m176_lock(p_org,affected.id);
 END LOOP;
 now_at:=clock_timestamp();
 line:=CASE WHEN role_name='admin' THEN '管理員' ELSE '屋主' END||coalesce(actor_name,'')||'於 '||
   to_char(now_at AT TIME ZONE org.timezone,'YYYY-MM-DD HH24:MI')||' 修改了匯款帳戶（末五碼 '||
   coalesce(old_account->>'account_last5','')||' → '||coalesce(new_account->>'account_last5','')||'）';
 INSERT INTO app.m176_selections(org_id,kind,target_id,mode,account_id,actor_id,actor_role,actor_name,changed_at,old_last5,new_last5,owner_contact_id,previous_owner_contact_id,log_line)
 VALUES(p_org,p_kind,p_target,mode,aid,actor,role_name,coalesce(actor_name,''),now_at,old_account->>'account_last5',new_account->>'account_last5',new_owner,old_owner,line)
 RETURNING id INTO old_version;
 -- All unpaid periods now see the same lease account. Leave payments,
 -- allocations, invoices and existing B-010 confirmation rows untouched.
 FOR affected IN
   SELECT l.id,l.payee_bank_account_id, x.mode, x.account_id
   FROM public.leases l CROSS JOIN LATERAL app.m176_resolve(p_org,l.property_id,current_date) x
   WHERE l.org_id=p_org AND l.id=ANY(affected_leases) AND x.mode IS NOT NULL
 LOOP
   IF coalesce(affected.payee_bank_account_id,app.m176_default(p_org)) IS DISTINCT FROM
      (CASE WHEN affected.mode='owner' THEN affected.account_id ELSE app.m176_default(p_org) END) THEN
     INSERT INTO app.m176_lease_changes(org_id,lease_id,changed_at) VALUES(p_org,affected.id,now_at)
     ON CONFLICT(org_id,lease_id) DO UPDATE SET changed_at=EXCLUDED.changed_at;
   END IF;
   UPDATE public.leases SET payee_bank_account_id=CASE WHEN affected.mode='owner' THEN affected.account_id ELSE NULL END,updated_at=now()
   WHERE org_id=p_org AND id=affected.id AND payee_bank_account_id IS DISTINCT FROM
     CASE WHEN affected.mode='owner' THEN affected.account_id ELSE NULL END;
 END LOOP;
 INSERT INTO public.audit_log(org_id,actor_user_id,actor_role,table_name,row_id,action,event_type,reason,occurred_at)
 VALUES(p_org,actor,role_name,'bank_accounts',old_version::text,'update','m176_payee_change',line,now_at);
 IF role_name='admin' THEN PERFORM app.m176_emit_notice(p_org,old_version); END IF;
 RETURN jsonb_build_object('status','ok');
EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range THEN RETURN '{"status":"invalid"}';
END $$;
REVOKE ALL ON FUNCTION app.m176_gateway(uuid,uuid,text,uuid,text,text,text,uuid,jsonb) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.m176_gateway(uuid,uuid,text,uuid,text,text,text,uuid,jsonb) TO service_role;

-- The existing tenant-bank policy was property-wide; the flagged lane limits
-- row visibility to the payee of the caller's own lease(s). Full numbers stay private.
CREATE FUNCTION app.m176_bank_row_allowed(p_org uuid,p_account uuid) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 IF NOT app.m176_enabled(p_org) THEN RETURN true; END IF;
 IF app.has_role(p_org,'{admin,manager,accountant,maintenance}'::public.org_role[]) THEN RETURN true; END IF;
 IF NOT EXISTS(SELECT 1 FROM public.contacts c WHERE c.org_id=p_org AND c.user_id=auth.uid() AND c.is_tenant AND c.archived_at IS NULL) THEN RETURN true; END IF;
 RETURN EXISTS(
   SELECT 1 FROM public.leases l
   JOIN public.lease_parties lp ON lp.org_id=l.org_id AND lp.lease_id=l.id
   JOIN public.contacts c ON c.org_id=lp.org_id AND c.id=lp.contact_id
   WHERE l.org_id=p_org AND l.status='active' AND l.start_date<=current_date AND (l.end_date IS NULL OR l.end_date>=current_date) AND c.user_id=auth.uid() AND c.is_tenant AND c.archived_at IS NULL
   AND p_account=coalesce(l.payee_bank_account_id,app.m176_default(p_org))
 );
END $$;
REVOKE ALL ON FUNCTION app.m176_bank_row_allowed(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.m176_bank_row_allowed(uuid,uuid) TO authenticated;
CREATE POLICY m176_tenant_payee_rows ON public.bank_accounts AS RESTRICTIVE FOR SELECT TO authenticated
 USING(app.m176_bank_row_allowed(org_id,id));

-- MGT-176-AC5 (CoS 12/09): record collector attribution when a payment
-- enters confirmed, including manager_entry INSERTs and confirmations
-- without a B-010 receipt. Never infer history from a later account.
-- Legacy (pre-migration or M176-OFF) rows keep main's exact semantics:
-- no invented backfill and no change to the flag-OFF write path.
CREATE TABLE app.m176_payment_attributions (
 org_id uuid NOT NULL,
 payment_id uuid NOT NULL,
 collector text NOT NULL CHECK(collector IN ('management','owner')),
 owner_contact_id uuid,
 PRIMARY KEY(org_id,payment_id),
 FOREIGN KEY(org_id,payment_id) REFERENCES public.payments(org_id,id),
 FOREIGN KEY(org_id,owner_contact_id) REFERENCES public.contacts(org_id,id),
 CHECK((collector='owner')=(owner_contact_id IS NOT NULL))
);
ALTER TABLE app.m176_payment_attributions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON app.m176_payment_attributions FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER m176_attribution_immutable BEFORE UPDATE OR DELETE ON app.m176_payment_attributions
 FOR EACH ROW EXECUTE FUNCTION app.m176_immutable();
CREATE TRIGGER m176_attribution_no_truncate BEFORE TRUNCATE ON app.m176_payment_attributions
 FOR EACH STATEMENT EXECUTE FUNCTION app.m176_immutable();

-- This single trigger covers every actual confirmation/recording path.
-- The shared lease key serializes with account selection changes even when
-- payment_results_v2 is OFF. No account number or payment amount is stored.
CREATE FUNCTION app.m176_capture_payment_attribution() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 IF NEW.status<>'confirmed' THEN RETURN NEW; END IF;
 IF TG_OP='UPDATE' AND OLD.status='confirmed' THEN RETURN NEW; END IF;
 IF NOT app.m176_enabled(NEW.org_id) THEN RETURN NEW; END IF;
 IF EXISTS(SELECT 1 FROM app.m176_payment_attributions a
    WHERE a.org_id=NEW.org_id AND a.payment_id=NEW.id) THEN RETURN NEW; END IF;
 PERFORM app.m176_lock(NEW.org_id,NEW.lease_id,false);
 IF NOT app.m176_enabled(NEW.org_id) THEN RETURN NEW; END IF;
 -- The ON decision was just made under the lease lock. Do not consult
 -- the clock again while selecting the current account for this receipt.
 INSERT INTO app.m176_payment_attributions(org_id,payment_id,collector,owner_contact_id)
 SELECT NEW.org_id,NEW.id,CASE WHEN b.owner_contact_id IS NULL THEN 'management' ELSE 'owner' END,b.owner_contact_id
 FROM public.leases l LEFT JOIN public.bank_accounts b ON b.org_id=l.org_id
    AND b.id=coalesce(l.payee_bank_account_id,app.m176_default(NEW.org_id))
 WHERE l.org_id=NEW.org_id AND l.id=NEW.lease_id;
 IF NOT FOUND THEN
   RAISE EXCEPTION 'Payment result unavailable' USING ERRCODE='42501';
 END IF;
 -- The normal B-010 manager-entry path reads this record and applies its
 -- existing proxy-required error. If B-010's independent gate is OFF, the
 -- domain does not make that read: refuse an owner-collected manager entry
 -- here rather than recording it as an unacknowledged confirmation.
 IF NEW.source='manager_entry' AND EXISTS (
   SELECT 1 FROM app.m176_payment_attributions a
   WHERE a.org_id=NEW.org_id AND a.payment_id=NEW.id AND a.collector='owner'
 ) AND NOT EXISTS (
   SELECT 1 FROM app.b010_payment_requirements r
   WHERE r.tx_id=txid_current() AND r.org_id=NEW.org_id AND r.lease_id=NEW.lease_id
     AND r.payment_id=NEW.id AND r.kind='payment_confirmed' AND r.actor_id=auth.uid()
     AND r.event_id IS NULL
 ) THEN
   RAISE EXCEPTION 'Proxy owner confirmation required' USING ERRCODE='M1763';
 END IF;
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION app.m176_capture_payment_attribution() FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER m176_capture_payment_attribution AFTER INSERT OR UPDATE OF status ON public.payments
 FOR EACH ROW EXECUTE FUNCTION app.m176_capture_payment_attribution();

-- Private, org-scoped projection. A recorded row wins unconditionally.
-- Only awaiting rows can follow the current account after activation.
-- For unrecorded historical rows use main's original B-010 answer; never
-- try to reconstruct the new feature's historical attribution.
CREATE FUNCTION app.m176_payment_collector(p_org uuid,p_payment uuid)
RETURNS TABLE(collector text,owner_contact_id uuid)
LANGUAGE plpgsql STABLE SET search_path=pg_catalog,pg_temp AS $$
DECLARE v_lease uuid; v_status text;
BEGIN
 SELECT p.lease_id,p.status::text INTO v_lease,v_status FROM public.payments p
 WHERE p.org_id=p_org AND p.id=p_payment;
 IF NOT FOUND THEN RETURN; END IF;
 RETURN QUERY SELECT a.collector,a.owner_contact_id FROM app.m176_payment_attributions a
 WHERE a.org_id=p_org AND a.payment_id=p_payment;
 IF FOUND THEN RETURN; END IF;
 IF v_status IN ('submitted','pending') THEN
   RETURN QUERY SELECT lc.collector,lc.owner_contact_id FROM app.m176_lease_collector(p_org,v_lease) lc;
 ELSE
   RETURN QUERY SELECT lc.collector,lc.owner_contact_id FROM app.b010_lease_collectors lc
   WHERE lc.org_id=p_org AND lc.lease_id=v_lease;
 END IF;
 IF NOT FOUND THEN RETURN QUERY SELECT 'management'::text,NULL::uuid; END IF;
END $$;
REVOKE ALL ON FUNCTION app.m176_payment_collector(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;

-- Direct owner confirmations also retain their exact contact in the
-- existing immutable B-010 receipt. No user-id inference or backfill.
ALTER TABLE app.b010_payment_confirmations ADD COLUMN direct_owner_contact_id uuid
  CHECK (direct_owner_contact_id IS NULL OR confirmed_via IS NOT DISTINCT FROM 'owner_direct');

CREATE OR REPLACE FUNCTION app.b010_payment_collector(p_payment uuid)
RETURNS TABLE(collector text, owner_contact_id uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app AS $$
DECLARE
  v_actor uuid := auth.uid();
  v_org uuid;
BEGIN
  SELECT p.org_id INTO v_org
  FROM public.payments p
  WHERE p.id=p_payment
    AND EXISTS (
      SELECT 1 FROM app.b010_payment_contexts ctx
      WHERE ctx.tx_id=txid_current()
        AND ctx.actor_id=v_actor
        AND ctx.org_id=p.org_id
        AND ctx.lease_id=p.lease_id
        -- A current owner context is not authority to read another owner's
        -- historical attribution. Staff and legacy behavior are unchanged.
        AND (ctx.role<>'owner' OR NOT EXISTS (
          SELECT 1 FROM app.m176_payment_attributions a
          WHERE a.org_id=p.org_id AND a.payment_id=p.id
        ) OR EXISTS (
          SELECT 1 FROM app.m176_payment_attributions a
          JOIN public.contacts c ON c.org_id=a.org_id AND c.id=a.owner_contact_id
          WHERE a.org_id=p.org_id AND a.payment_id=p.id AND a.collector='owner'
            AND c.user_id=v_actor AND c.archived_at IS NULL
        ))
    );
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Payment result unavailable' USING ERRCODE='42501';
  END IF;

  -- A fresh manager-entry already has its snapshot at INSERT; its current
  -- collector is therefore checked by the unchanged proxy-required admission.
  RETURN QUERY SELECT lc.collector,lc.owner_contact_id FROM app.m176_payment_collector(v_org,p_payment) lc;
END $$;
CREATE OR REPLACE FUNCTION app.b010_record_confirmation(
  p_payment uuid,
  p_proxy_owner_confirmed boolean,
  p_source text
)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app AS $$
DECLARE
  v_actor uuid := auth.uid();
  v_payment public.payments%ROWTYPE;
  v_environment text;
  v_live_org uuid;
  v_collector text;
  v_owner_contact uuid;
  v_staff boolean;
  v_owner boolean;
  v_via text;
  v_on_behalf uuid;
  v_id uuid;
BEGIN
  IF v_actor IS NULL THEN
    RAISE EXCEPTION 'Payment result unavailable' USING ERRCODE='42501';
  END IF;

  SELECT p.* INTO v_payment
  FROM public.payments p
  WHERE p.id=p_payment
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Payment result unavailable' USING ERRCODE='42501';
  END IF;

  SELECT o.environment::text, o.live_org_id
  INTO v_environment, v_live_org
  FROM public.organizations o
  WHERE o.id=v_payment.org_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Payment result unavailable' USING ERRCODE='42501';
  END IF;

  SELECT lc.collector, lc.owner_contact_id
  INTO v_collector, v_owner_contact
  FROM app.m176_payment_collector(v_payment.org_id,v_payment.id) lc;
  IF NOT FOUND THEN
    v_collector := 'management';
    v_owner_contact := NULL;
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM app.b010_payment_contexts ctx
    WHERE ctx.tx_id=txid_current()
      AND ctx.actor_id=v_actor
      AND ctx.org_id=v_payment.org_id
      AND ctx.lease_id=v_payment.lease_id
      AND ctx.role IN ('admin','manager','accountant')
  ) INTO v_staff;

  SELECT EXISTS (
    SELECT 1 FROM public.contacts c
    WHERE c.org_id=v_payment.org_id
      AND c.id=v_owner_contact
      AND c.user_id=v_actor
      AND c.archived_at IS NULL
  ) INTO v_owner;

  -- Derive attribution from the collector and authenticated actor.
  IF v_collector='management' AND v_staff THEN
    v_via := 'management';
    v_on_behalf := NULL;
  ELSIF v_collector='owner' AND v_owner THEN
    v_via := 'owner_direct';
    v_on_behalf := NULL;
  ELSIF v_collector='owner' AND v_staff AND p_proxy_owner_confirmed IS TRUE THEN
    v_via := 'staff_proxy';
    v_on_behalf := v_owner_contact;
  ELSE
    RAISE EXCEPTION 'Payment result unavailable' USING ERRCODE='42501';
  END IF;

  -- Called after the domain's submitted -> confirmed UPDATE in the same transaction.
  IF v_payment.status IS DISTINCT FROM 'confirmed' THEN
    RAISE EXCEPTION 'Payment transition unavailable' USING ERRCODE='23514';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM app.b010_payment_requirements r
    WHERE r.tx_id=txid_current()
      AND r.payment_id=p_payment
      AND r.kind='payment_confirmed'
      AND r.actor_id=v_actor
  ) THEN
    RAISE EXCEPTION 'Payment transition unavailable' USING ERRCODE='23514';
  END IF;

  IF p_source IS NULL OR p_source !~ '^[a-z_]{1,64}$' THEN
    RAISE EXCEPTION 'Invalid payment confirmation source' USING ERRCODE='22023';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('b010_confirm:'||p_payment::text,0));

  BEGIN
    INSERT INTO app.b010_payment_confirmations (
      org_id, payment_id, actor_user_id, on_behalf_of_owner_contact_id,
      confirmed_via, source, from_status, to_status, direct_owner_contact_id
    )
    VALUES (
      v_payment.org_id, p_payment, v_actor, v_on_behalf,
      v_via, p_source, 'submitted', 'confirmed',
      CASE WHEN v_via='owner_direct' AND EXISTS (
        SELECT 1 FROM app.m176_payment_attributions a
        WHERE a.org_id=v_payment.org_id AND a.payment_id=p_payment
      ) THEN v_owner_contact END
    )
    RETURNING id INTO v_id;
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION 'Payment already confirmed' USING ERRCODE='23505';
  END;

  RETURN v_id;
END $$;
CREATE OR REPLACE FUNCTION app.b010_f1_panel_owner(p_org uuid,p_env text,p_payment uuid)
RETURNS TABLE(owner_name text, owner_contact_id uuid) LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
 SELECT c.display_name,c.id
 FROM public.payments p
 JOIN LATERAL app.m176_payment_collector(p.org_id,p.id) lc ON lc.collector='owner'
 JOIN public.contacts c ON c.org_id=p.org_id AND c.id=lc.owner_contact_id
 WHERE p.org_id=p_org AND p.id=p_payment AND p.source='tenant_portal'
   AND app.b010_f1_allowed(p_org,p_env);
$$;
CREATE OR REPLACE FUNCTION app.b010_owner_collected_payments(p_org uuid, p_payment_ids uuid[])
RETURNS SETOF uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path=pg_catalog,public,app
AS $$
  SELECT p.id
  FROM public.payments p
  JOIN LATERAL app.m176_payment_collector(p.org_id,p.id) lc ON true
  WHERE p.org_id=p_org
    AND p.id=ANY(p_payment_ids)
    AND lc.collector='owner'
$$;

-- For a recorded M176 payment B-014 must use the same collector as B-010,
-- even for a manager entry or a confirmation without a B-010 receipt.
-- For legacy rows retain main's receipt precedence and legacy lookup.
CREATE OR REPLACE FUNCTION app.b014_payment_collectors(p_org uuid,p_payments uuid[])
RETURNS TABLE(payment_id uuid,collector text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app AS $$
BEGIN
  IF NOT app.b014_flag_on(p_org,'owner_net_ledger') OR NOT coalesce(app.has_role(p_org,'{admin,accountant}'),false) THEN
    RAISE EXCEPTION 'Report unavailable' USING ERRCODE='42501';
  END IF;
  RETURN QUERY SELECT p.id, CASE
    WHEN a.payment_id IS NOT NULL THEN CASE WHEN a.collector='owner' THEN 'owner_direct' ELSE 'company' END
    WHEN c.confirmed_via IN ('owner_direct','staff_proxy') THEN 'owner_direct'
    WHEN c.confirmed_via='management' THEN 'company'
    WHEN lc.collector='owner' THEN 'owner_direct'
    ELSE 'company' END
  FROM public.payments p
  LEFT JOIN app.m176_payment_attributions a ON a.org_id=p.org_id AND a.payment_id=p.id
  LEFT JOIN app.b010_payment_confirmations c ON c.org_id=p.org_id AND c.payment_id=p.id
  LEFT JOIN LATERAL app.m176_payment_collector(p.org_id,p.id) lc ON a.payment_id IS NULL
  WHERE p.org_id=p_org AND p.id=ANY(p_payments);
END $$;
REVOKE ALL ON FUNCTION app.b014_payment_collectors(uuid,uuid[]) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b014_payment_collectors(uuid,uuid[]) TO authenticated;

CREATE OR REPLACE FUNCTION app.b010_confirmation_audit(
  p_payment uuid,
  p_org uuid,
  p_environment text
)
RETURNS TABLE(
  actor_user_id uuid,
  on_behalf_of_owner_contact_id uuid,
  confirmed_via text,
  source text,
  from_status text,
  to_status text,
  created_at timestamptz
)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,app AS $$
BEGIN
  -- Pin both authorization paths to the caller's organization and environment.
  RETURN QUERY
    SELECT c.actor_user_id, c.on_behalf_of_owner_contact_id, c.confirmed_via,
      c.source, c.from_status, c.to_status, c.created_at
    FROM app.b010_payment_confirmations c
    JOIN public.payments p ON p.org_id=c.org_id AND p.id=c.payment_id
    JOIN public.organizations o ON o.id=p.org_id
    LEFT JOIN app.m176_payment_attributions a ON a.org_id=p.org_id AND a.payment_id=p.id
    WHERE p.id=p_payment
      AND p.org_id=p_org
      AND o.id=p_org
      AND o.environment::text=p_environment
      AND p_org::text=current_setting('app.active_org_id',true)
      AND p_environment=current_setting('app.env',true)
      AND (
        EXISTS (
          SELECT 1
          FROM public.org_members m
          WHERE m.org_id=CASE WHEN o.environment='sandbox' THEN o.live_org_id ELSE o.id END
            AND m.user_id=auth.uid()
            AND m.status='active' AND NOT app.b056_member_paused(m.org_id, m.user_id)
            AND m.role IN ('admin','manager','accountant')
        )
        OR EXISTS (
          SELECT 1 FROM public.contacts owner_contact
          WHERE owner_contact.org_id=p_org
            AND owner_contact.user_id=auth.uid()
            AND (
              (a.payment_id IS NOT NULL AND a.collector='owner' AND a.owner_contact_id=owner_contact.id
                AND (owner_contact.id=c.on_behalf_of_owner_contact_id
                  OR (c.confirmed_via='owner_direct' AND c.actor_user_id=auth.uid())))
              OR (a.payment_id IS NULL AND (
                owner_contact.id=c.on_behalf_of_owner_contact_id
                OR EXISTS (
                  SELECT 1 FROM app.b010_lease_collectors lc
                  WHERE lc.org_id=p.org_id AND lc.lease_id=p.lease_id AND lc.collector='owner'
                    AND lc.owner_contact_id=owner_contact.id
                )
              ))
            )
        )
      );
END $$;
CREATE OR REPLACE FUNCTION app.b010_lock_owner_payment_context(
  p_org uuid,
  p_environment text,
  p_session uuid,
  p_lease uuid
)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app AS $$
DECLARE
  v_actor uuid := auth.uid();
  v_enabled boolean;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.organizations o
    WHERE o.id=p_org AND o.environment::text=p_environment
  ) OR NOT EXISTS (
    SELECT 1 FROM public.auth_sessions s
    WHERE s.id=p_session
      AND s.user_id=v_actor
      AND s.revoked_at IS NULL
      AND s.expires_at>clock_timestamp()
  ) THEN
    RAISE EXCEPTION 'Payment result unavailable' USING ERRCODE='42501';
  END IF;

  IF app.m176_enabled(p_org) THEN
    IF p_org::text IS DISTINCT FROM current_setting('app.active_org_id',true)
      OR p_environment IS DISTINCT FROM current_setting('app.env',true)
      OR NOT EXISTS (
        SELECT 1 FROM app.m176_lease_collector(p_org,p_lease) lc
        JOIN public.contacts c ON c.org_id=p_org AND c.id=lc.owner_contact_id
        WHERE lc.collector='owner' AND c.user_id=v_actor AND c.archived_at IS NULL
      ) THEN
      RAISE EXCEPTION 'Payment result unavailable' USING ERRCODE='42501';
    END IF;
    PERFORM app.m176_lock(p_org,p_lease,false);
  END IF;
  PERFORM 1 FROM public.leases l
  WHERE l.id=p_lease AND l.org_id=p_org
  FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Payment result unavailable' USING ERRCODE='42501';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM app.m176_lease_collector(p_org,p_lease) lc
    JOIN public.contacts c ON c.org_id=p_org AND c.id=lc.owner_contact_id
    WHERE lc.collector='owner'
      AND c.user_id=v_actor
      AND c.archived_at IS NULL
  ) THEN
    RAISE EXCEPTION 'Payment result unavailable' USING ERRCODE='42501';
  END IF;

  SELECT EXISTS (SELECT 1 FROM public.organizations o JOIN public.platform_settings f ON f.key='payment_results_v2' WHERE o.id=p_org AND o.feature_flags->'payment_results_v2'='true'::jsonb AND f.value->'enabled'='true'::jsonb AND jsonb_typeof(f.value->'allowed_org_ids')='array' AND f.value->'allowed_org_ids' @> jsonb_build_array(o.id::text))
  INTO v_enabled;
  IF NOT v_enabled THEN
    RETURN false;
  END IF;

  INSERT INTO app.b010_payment_contexts(tx_id,org_id,lease_id,actor_id,session_id,role)
  VALUES(txid_current(),p_org,p_lease,v_actor,p_session,'owner')
  ON CONFLICT(tx_id,org_id,lease_id,actor_id) DO UPDATE
  SET session_id=EXCLUDED.session_id,role=EXCLUDED.role;
  RETURN true;
END $$;
CREATE OR REPLACE FUNCTION app.b010_lock_payment_context(p_org uuid, p_live_org uuid, p_environment text, p_session uuid, p_lease uuid, p_role text)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public'
AS $function$
DECLARE
  v_actor uuid:=auth.uid();
  v_enabled boolean;
  v_attempt integer;
  v_deadline timestamptz;
  v_remaining double precision;
BEGIN
  -- Scope authorization also applies when rollout is OFF.
  -- Validate membership and scope before acquiring privileged locks.
  IF NOT EXISTS (SELECT 1 FROM public.organizations o JOIN public.org_members m
      ON m.org_id=CASE WHEN o.environment='sandbox' THEN o.live_org_id ELSE o.id END
    WHERE o.id=p_org AND o.environment::text=p_environment
      AND ((o.environment='live' AND o.id=p_live_org AND o.live_org_id IS NULL) OR (o.environment='sandbox' AND o.live_org_id=p_live_org))
      AND m.user_id=v_actor AND m.status='active' AND NOT app.b056_member_paused(m.org_id, m.user_id) AND m.role::text=p_role AND m.role IN ('admin','manager','accountant')) THEN
    RAISE EXCEPTION 'Payment result unavailable' USING ERRCODE='42501';
  END IF;

  SELECT EXISTS (SELECT 1 FROM public.organizations o JOIN public.platform_settings f ON f.key='payment_results_v2'
    WHERE o.id=p_org AND o.feature_flags->'payment_results_v2'='true'::jsonb AND f.value->'enabled'='true'::jsonb
      AND jsonb_typeof(f.value->'allowed_org_ids')='array' AND f.value->'allowed_org_ids' @> jsonb_build_array(o.id::text)) INTO v_enabled;
  IF NOT v_enabled THEN RETURN false; END IF;

  IF app.m176_enabled(p_org) AND EXISTS (
    SELECT 1 FROM public.auth_sessions s WHERE s.id=p_session AND s.user_id=v_actor
      AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp()
  ) AND EXISTS (SELECT 1 FROM public.leases l WHERE l.org_id=p_org AND l.id=p_lease) THEN
    PERFORM app.m176_lock(p_org,p_lease,false);
  END IF;

  FOR v_attempt IN 1..3 LOOP
    BEGIN
      v_deadline:=clock_timestamp()+interval '2 seconds';
      LOOP
        BEGIN
          LOCK TABLE public.platform_settings IN SHARE MODE NOWAIT;
          PERFORM 1 FROM public.organizations o
            WHERE o.id IN (p_org,p_live_org) ORDER BY o.id FOR SHARE NOWAIT;

          SELECT EXISTS (SELECT 1 FROM public.organizations o JOIN public.platform_settings f ON f.key='payment_results_v2'
            WHERE o.id=p_org AND o.feature_flags->'payment_results_v2'='true'::jsonb AND f.value->'enabled'='true'::jsonb
              AND jsonb_typeof(f.value->'allowed_org_ids')='array' AND f.value->'allowed_org_ids' @> jsonb_build_array(o.id::text)) INTO v_enabled;

          IF v_enabled THEN
            PERFORM 1 FROM public.organizations o JOIN public.org_members m
              ON m.org_id=CASE WHEN o.environment='sandbox' THEN o.live_org_id ELSE o.id END
              WHERE o.id=p_org AND o.environment::text=p_environment
                AND ((o.environment='live' AND o.id=p_live_org AND o.live_org_id IS NULL)
                  OR (o.environment='sandbox' AND o.live_org_id=p_live_org))
                AND m.user_id=v_actor AND m.status='active' AND NOT app.b056_member_paused(m.org_id, m.user_id)
                AND m.role::text=p_role AND m.role IN ('admin','manager','accountant')
              FOR SHARE OF m NOWAIT;
            IF NOT FOUND THEN
              RAISE EXCEPTION 'Payment result unavailable' USING ERRCODE='42501';
            END IF;

            PERFORM 1 FROM public.auth_sessions s
              WHERE s.id=p_session AND s.user_id=v_actor
                AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp()
              FOR SHARE NOWAIT;
            IF NOT FOUND THEN
              RAISE EXCEPTION 'Payment result unavailable' USING ERRCODE='42501';
            END IF;

            PERFORM 1 FROM public.leases
              WHERE id=p_lease AND org_id=p_org FOR SHARE NOWAIT;
            IF NOT FOUND OR NOT EXISTS (
              SELECT 1 FROM public.auth_sessions s
              WHERE s.id=p_session AND s.user_id=v_actor
                AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp()
            ) THEN
              RAISE EXCEPTION 'Payment result unavailable' USING ERRCODE='42501';
            END IF;
          END IF;
          EXIT;
        EXCEPTION WHEN lock_not_available THEN
          v_remaining:=extract(epoch FROM v_deadline-clock_timestamp());
          IF v_remaining<=0 THEN RAISE; END IF;
          PERFORM pg_sleep(least(0.05,v_remaining));
        END;
      END LOOP;
      EXIT;
    EXCEPTION WHEN lock_not_available THEN
      IF v_attempt=3 THEN
        RAISE EXCEPTION 'Payment result busy' USING ERRCODE='55P03';
      END IF;
      PERFORM pg_sleep(0.05*v_attempt);
    END;
  END LOOP;

  IF NOT v_enabled THEN RETURN false; END IF;
  INSERT INTO app.b010_payment_contexts(tx_id,org_id,lease_id,actor_id,session_id,role)
    VALUES(txid_current(),p_org,p_lease,v_actor,p_session,p_role)
    ON CONFLICT(tx_id,org_id,lease_id,actor_id)
      DO UPDATE SET session_id=EXCLUDED.session_id,role=EXCLUDED.role;
  RETURN true;
END $function$
;

REVOKE ALL ON FUNCTION app.b010_lock_payment_context(uuid,uuid,text,uuid,uuid,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b010_lock_payment_context(uuid,uuid,text,uuid,uuid,text) TO authenticated,service_role;
REVOKE ALL ON FUNCTION app.b010_payment_collector(uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b010_payment_collector(uuid) TO authenticated,service_role;
REVOKE ALL ON FUNCTION app.b010_record_confirmation(uuid,boolean,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b010_record_confirmation(uuid,boolean,text) TO authenticated,service_role;
REVOKE ALL ON FUNCTION app.b010_f1_panel_owner(uuid,text,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b010_f1_panel_owner(uuid,text,uuid) TO authenticated;
REVOKE ALL ON FUNCTION app.b010_owner_collected_payments(uuid,uuid[]) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b010_owner_collected_payments(uuid,uuid[]) TO service_role;
REVOKE ALL ON FUNCTION app.b010_confirmation_audit(uuid,uuid,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b010_confirmation_audit(uuid,uuid,text) TO authenticated,service_role;
REVOKE ALL ON FUNCTION app.b010_lock_owner_payment_context(uuid,text,uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b010_lock_owner_payment_context(uuid,text,uuid,uuid) TO authenticated,service_role;

-- Keep B-003 access logging and the existing tenant lease admission on the OFF path.
CREATE OR REPLACE FUNCTION app.payee_gateway(
  p_session uuid, p_actor uuid, p_org uuid, p_env text, p_attempt uuid,
  p_op text, p_target uuid, p_input jsonb
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
  v_actor uuid;
  v_org public.organizations%ROWTYPE;
  v_role text := 'unknown';
  v_flag jsonb;
  v_reason text := 'ok';
  v_outcome text := 'allowed';
  v_data jsonb;
  v_row record;
  v_lease record;
  v_account record;
  v_owner uuid;
  v_account_id uuid;
  v_number text;
  v_number_key text;
  v_holder text;
  v_bank text;
  v_bank_code text;
  v_branch text;
  v_details jsonb := '{}'::jsonb;
  v_default boolean;
  v_last5 text;
  v_accounts jsonb := '[]'::jsonb;
  v_logged boolean := false;
  v_m176 jsonb;
  v_m176_lease record;
  v_m176_old_default uuid;
  v_m176_old_account jsonb;
BEGIN
  -- Inputs here are supplied by the trusted server adapter, never the client.
  -- Invalid attempt/operation is programmer error and cannot produce a row.
  IF p_attempt IS NULL OR p_op NOT IN ('settings','tenant','save','assign','ingress') OR p_op IS NULL THEN
    RAISE EXCEPTION 'invalid payee gateway invocation' USING ERRCODE = '22023';
  END IF;

  SELECT s.user_id INTO v_actor FROM public.auth_sessions s
    WHERE s.id = p_session AND s.user_id = p_actor AND s.revoked_at IS NULL
      AND s.expires_at > now() FOR SHARE;
  IF v_actor IS NULL THEN
    v_reason := 'unauthenticated';
  ELSIF p_input->'invalid' = 'true'::jsonb OR (p_op IN ('tenant','assign') AND p_target IS NULL) THEN
    v_reason := 'invalid_input';
  ELSIF p_org IS NULL OR p_env IS NULL THEN
    v_reason := 'no_context';
  ELSIF p_env NOT IN ('live','sandbox') THEN
    v_reason := 'invalid_context';
  ELSE
    -- Lock rollout configuration before org/lease/account for consistent order.
    IF p_op='save' AND app.m176_enabled(p_org) AND EXISTS(
      SELECT 1 FROM public.organizations o JOIN public.org_members m
        ON m.org_id=CASE WHEN o.environment::text='sandbox' THEN o.live_org_id ELSE o.id END
      WHERE o.id=p_org AND m.user_id=v_actor AND m.status='active' AND m.role='admin'
    ) THEN
      PERFORM app.m176_lock(p_org,NULL);
      FOR v_m176_lease IN SELECT l.id FROM public.leases l WHERE l.org_id=p_org
        AND (l.payee_bank_account_id=p_target OR (l.payee_bank_account_id IS NULL AND
          (p_input->'isDefault'='true'::jsonb OR app.m176_default(p_org)=p_target))) ORDER BY l.id
      LOOP PERFORM app.m176_lock(p_org,v_m176_lease.id); END LOOP;
    END IF;
    SELECT value INTO v_flag FROM public.platform_settings WHERE key = 'payee_details' FOR SHARE;
    SELECT * INTO v_org FROM public.organizations WHERE id = p_org FOR UPDATE;
    IF v_org.id IS NULL OR v_org.environment::text IS DISTINCT FROM p_env THEN
      v_reason := 'invalid_context';
    ELSE
      SELECT m.role::text INTO v_role FROM public.org_members m
        WHERE m.org_id = CASE WHEN v_org.environment::text = 'sandbox' THEN v_org.live_org_id ELSE p_org END
          AND m.user_id = v_actor AND m.status = 'active' FOR SHARE;
      v_role := coalesce(v_role, 'unknown');
      IF p_op = 'ingress' THEN
        v_reason := 'forbidden';
      ELSIF app.m176_enabled(p_org) AND (p_op='assign' OR (p_op='save' AND (
          nullif(p_input->>'ownerContactId','') IS NOT NULL OR EXISTS(SELECT 1 FROM public.bank_accounts b
            WHERE b.org_id=p_org AND b.id=p_target AND b.owner_contact_id IS NOT NULL)))) THEN
        -- Round 46 is the sole owner-selection writer for enabled organizations.
        v_reason:='forbidden';
      ELSIF jsonb_typeof(v_flag) IS DISTINCT FROM 'object'
        OR v_flag->'enabled' IS DISTINCT FROM 'true'::jsonb
        OR jsonb_typeof(v_flag->'allowed_org_ids') IS DISTINCT FROM 'array'
        OR NOT (v_flag->'allowed_org_ids' ? p_org::text)
        OR v_org.feature_flags->'payee_details' IS DISTINCT FROM 'true'::jsonb THEN
        IF p_op = 'tenant' THEN
          SELECT l.property_id,l.payee_bank_account_id,l.status,l.start_date,l.end_date INTO v_lease
            FROM public.leases l JOIN public.lease_parties lp ON lp.org_id=l.org_id AND lp.lease_id=l.id
            JOIN public.contacts c ON c.org_id=lp.org_id AND c.id=lp.contact_id
            WHERE l.id=p_target AND l.org_id=p_org AND c.user_id=v_actor AND c.is_tenant AND c.archived_at IS NULL
            FOR SHARE OF l,lp,c;
          IF NOT FOUND THEN v_reason := 'forbidden';
          ELSE
            v_role := 'tenant';
            -- No protected-number lookup when the flag is off.
            IF app.m176_enabled(p_org) THEN
              IF v_lease.status <> 'active' OR v_lease.start_date>current_date
                OR (v_lease.end_date IS NOT NULL AND v_lease.end_date<current_date) THEN
                v_reason:='forbidden';
              ELSE
                SELECT b.account_last5::text INTO v_last5 FROM public.bank_accounts b
                WHERE b.org_id=p_org AND b.archived_at IS NULL AND b.show_to_tenants
                  AND (b.property_id IS NULL OR b.property_id=v_lease.property_id)
                  AND b.id=coalesce(v_lease.payee_bank_account_id,app.m176_default(p_org));
              END IF;
            ELSE
              SELECT account_last5::text INTO v_last5 FROM public.bank_accounts
                WHERE org_id = p_org AND archived_at IS NULL AND show_to_tenants
                  AND (property_id IS NULL OR property_id = v_lease.property_id)
                ORDER BY created_at, id LIMIT 1;
            END IF;
            v_data := jsonb_build_object('enabled', false, 'last5', v_last5, 'account', NULL);
          END IF;
        ELSE
          v_reason := 'disabled';
        END IF;
      ELSIF p_op <> 'tenant' AND v_role <> 'admin' THEN
        v_reason := 'forbidden';
      END IF;
    END IF;
  END IF;

  IF v_reason = 'ok' AND v_data IS NULL AND p_op = 'tenant' THEN
    -- The caller must be a tenant on the exact lease in the verified org.
    SELECT l.id, l.property_id, l.status, l.start_date, l.end_date, l.payee_bank_account_id
      INTO v_lease FROM public.leases l
      WHERE l.id = p_target AND l.org_id = p_org FOR SHARE;
    PERFORM 1 FROM public.lease_parties lp JOIN public.contacts c ON c.id = lp.contact_id AND c.org_id = lp.org_id
        WHERE lp.org_id = p_org AND lp.lease_id = v_lease.id AND c.user_id = v_actor
          AND c.is_tenant AND c.archived_at IS NULL
        FOR SHARE OF lp,c;
    IF v_lease.id IS NULL OR v_lease.status <> 'active'
      OR v_lease.start_date > current_date OR (v_lease.end_date IS NOT NULL AND v_lease.end_date < current_date)
      OR NOT FOUND THEN
      v_reason := 'forbidden';
    ELSE
      v_role := 'tenant';
      IF app.m176_enabled(p_org) THEN
        PERFORM set_config('request.jwt.claim.sub',v_actor::text,true);
        PERFORM set_config('app.active_org_id',p_org::text,true);
        PERFORM set_config('app.env',p_env,true);
        v_m176:=app.m176_gateway(p_org,coalesce(v_org.live_org_id,v_org.id),p_env,p_session,'tenant','tenant','',p_target,'{}');
        IF v_m176->>'status'='ok' THEN
          v_data:=jsonb_build_object('enabled',true,'last5',NULL,'account',v_m176->'account');
          IF v_m176->>'noticeMonth' IS NOT NULL THEN v_data:=v_data||jsonb_build_object('noticeMonth',v_m176->'noticeMonth'); END IF;
          v_account_id:=(v_m176->'account'->>'id')::uuid;
          v_last5:=v_m176->'account'->>'account_last5';
          IF v_account_id IS NULL THEN v_outcome:='missing'; END IF;
        ELSIF v_m176->>'status'<>'legacy' THEN v_reason:='forbidden'; END IF;
      END IF;
      IF v_reason='ok' AND v_data IS NULL THEN
      SELECT b.id, b.holder_name, b.bank_name, b.bank_code, b.branch_code,
        n.account_number, b.account_last5::text AS account_last5, b.owner_contact_id, b.details
      INTO v_account FROM public.bank_accounts b
      LEFT JOIN public.payee_account_numbers n ON n.org_id = b.org_id AND n.bank_account_id = b.id
      WHERE b.org_id = p_org AND b.archived_at IS NULL AND b.show_to_tenants
        AND (b.property_id IS NULL OR b.property_id = v_lease.property_id)
        AND ((v_lease.payee_bank_account_id IS NOT NULL AND b.id = v_lease.payee_bank_account_id)
          OR (v_lease.payee_bank_account_id IS NULL AND b.is_default_payee AND b.owner_contact_id IS NULL))
      FOR SHARE OF b;
      IF v_account.id IS NULL OR v_account.account_number IS NULL THEN
        v_outcome := 'missing';
        v_data := jsonb_build_object('enabled', true, 'last5', NULL, 'account', NULL);
      ELSE
        v_data := jsonb_build_object('enabled', true, 'last5', NULL, 'account',
          jsonb_build_object('id',v_account.id,'holder_name',v_account.holder_name,'bank_name',v_account.bank_name,
            'bank_code',v_account.bank_code,'branch_code',v_account.branch_code,'account_number',v_account.account_number,
            'account_last5',v_account.account_last5,'owner_contact_id',CASE WHEN v_account.owner_contact_id IS NULL THEN NULL ELSE 'owner' END,
            'is_default_payee',false,'details',v_account.details));
        v_account_id := v_account.id;
        v_last5 := v_account.account_last5;
      END IF;
    END IF;
    END IF; -- legacy account lookup
  ELSIF v_reason = 'ok' AND v_data IS NULL AND p_op = 'settings' THEN
    FOR v_row IN SELECT b.id, b.holder_name, b.bank_name, b.bank_code, b.branch_code,
        n.account_number, b.account_last5::text AS account_last5, b.owner_contact_id, b.is_default_payee, b.details
      FROM public.bank_accounts b LEFT JOIN public.payee_account_numbers n
        ON n.org_id = b.org_id AND n.bank_account_id = b.id
      WHERE b.org_id = p_org AND b.archived_at IS NULL ORDER BY b.created_at, b.id FOR SHARE OF b
    LOOP
      v_accounts := v_accounts || jsonb_build_array(to_jsonb(v_row));
      INSERT INTO app.payee_access_log(attempt_id,operation,actor_id,org_id,environment,actor_role,target_id,bank_account_id,account_last5,outcome,reason)
        VALUES(p_attempt,p_op,v_actor,p_org,p_env,v_role,p_target,v_row.id,v_row.account_last5,'allowed','ok');
      v_logged := true;
    END LOOP;
    SELECT jsonb_build_object('country',v_org.country_code,'accounts',v_accounts,
      'owners',coalesce((SELECT jsonb_agg(jsonb_build_object('id',c.id,'display_name',c.display_name) ORDER BY c.display_name,c.id)
        FROM public.contacts c WHERE c.org_id=p_org AND c.is_owner AND c.archived_at IS NULL),'[]'::jsonb),
      'leases',coalesce((SELECT jsonb_agg(jsonb_build_object('id',l.id,'payee_bank_account_id',l.payee_bank_account_id) ORDER BY l.created_at,l.id)
        FROM public.leases l WHERE l.org_id=p_org),'[]'::jsonb)) INTO v_data;
  ELSIF v_reason = 'ok' AND v_data IS NULL AND p_op = 'assign' THEN
    IF jsonb_typeof(p_input) IS DISTINCT FROM 'object' OR
      (p_input->'accountId' IS NOT NULL AND p_input->'accountId' <> 'null'::jsonb
        AND (jsonb_typeof(p_input->'accountId') <> 'string' OR (p_input->>'accountId') !~* '^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$')) THEN
      v_reason := 'invalid_input';
    ELSE
      v_account_id := nullif(p_input->>'accountId','')::uuid;
      SELECT property_id INTO v_lease FROM public.leases WHERE id=p_target AND org_id=p_org FOR UPDATE;
      IF NOT FOUND THEN v_reason := 'not_found';
      ELSIF v_account_id IS NOT NULL THEN
        PERFORM 1 FROM public.bank_accounts WHERE id=v_account_id AND org_id=p_org AND archived_at IS NULL AND show_to_tenants
          AND (property_id IS NULL OR property_id = v_lease.property_id) FOR SHARE;
        IF NOT FOUND THEN v_reason := 'invalid_input'; END IF;
      END IF;
      IF v_reason = 'ok' THEN
        UPDATE public.leases SET payee_bank_account_id=v_account_id,updated_at=now() WHERE id=p_target AND org_id=p_org;
        v_data := jsonb_build_object('leaseId',p_target,'accountId',v_account_id);
      END IF;
    END IF;
  ELSIF v_reason = 'ok' AND v_data IS NULL AND p_op = 'save' THEN
    IF jsonb_typeof(p_input) IS DISTINCT FROM 'object' OR jsonb_typeof(p_input->'isDefault') IS DISTINCT FROM 'boolean'
      OR jsonb_typeof(p_input->'details') IS DISTINCT FROM 'object' THEN
      v_reason := 'invalid_input';
    ELSE
      v_holder := btrim(p_input->>'holderName'); v_bank := btrim(p_input->>'bankName');
      v_bank_code := btrim(p_input->>'bankCode'); v_branch := btrim(p_input->>'branchCode');
      v_number := btrim(p_input->>'accountNumber'); v_default := (p_input->>'isDefault')::boolean;
      v_number_key := lower(regexp_replace(coalesce(v_number,''),'[^A-Za-z0-9]','','g'));
      IF nullif(p_input->>'ownerContactId','') IS NOT NULL THEN
        IF (p_input->>'ownerContactId') !~* '^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$' THEN v_reason := 'invalid_input';
        ELSE v_owner := (p_input->>'ownerContactId')::uuid; END IF;
      END IF;
      IF v_holder IS NULL OR length(v_holder) NOT BETWEEN 1 AND 200 OR v_number IS NULL
        OR v_number !~ '^[A-Za-z0-9 -]{1,34}$' OR v_number_key = '' OR (v_default AND v_owner IS NOT NULL)
        OR (v_org.country_code = 'TW' AND (coalesce(v_bank_code,'') !~ '^[0-9]{3}$' OR coalesce(v_branch,'') !~ '^[A-Za-z0-9 -]{1,40}$'))
        OR (v_org.country_code <> 'TW' AND (v_bank IS NULL OR length(v_bank) NOT BETWEEN 1 AND 200))
        OR coalesce(p_input->'details'->>'swift','') !~ '^[A-Za-z0-9 -]{0,100}$'
        OR coalesce(p_input->'details'->>'routing','') !~ '^[A-Za-z0-9 -]{0,100}$' THEN
        v_reason := 'invalid_input';
      END IF;
      IF v_owner IS NOT NULL THEN
        PERFORM 1 FROM public.contacts WHERE id=v_owner AND org_id=p_org AND is_owner AND archived_at IS NULL FOR SHARE;
        IF NOT FOUND THEN v_reason := 'invalid_input'; END IF;
      END IF;
      -- Existing bank_accounts audit records its regular metadata. Prevent a
      -- number from being smuggled into those freely entered metadata fields.
      IF v_number_key <> '' AND EXISTS (
        SELECT 1 FROM unnest(ARRAY[v_holder,v_bank,v_bank_code,v_branch,
          p_input->'details'->>'swift',p_input->'details'->>'routing']) AS field(value)
        WHERE strpos(lower(regexp_replace(coalesce(field.value,''),'[^A-Za-z0-9]','','g')),v_number_key) > 0
      ) THEN v_reason := 'invalid_input'; END IF;
      IF p_target IS NOT NULL THEN
        PERFORM 1 FROM public.bank_accounts WHERE id=p_target AND org_id=p_org AND archived_at IS NULL FOR UPDATE;
        IF NOT FOUND THEN v_reason := 'not_found'; END IF;
      END IF;
      IF v_reason = 'ok' THEN
        PERFORM set_config('request.jwt.claim.sub',v_actor::text,true);
        IF v_org.country_code <> 'TW' THEN
          v_details := jsonb_strip_nulls(jsonb_build_object('swift',nullif(btrim(p_input->'details'->>'swift'),''),'routing',nullif(btrim(p_input->'details'->>'routing'),'')));
          v_bank_code := NULL; v_branch := NULL;
        END IF;
        IF app.m176_enabled(p_org) THEN
          v_m176_old_default:=app.m176_default(p_org);
          v_m176_old_account:=app.m176_account(p_org,p_target,true)-'is_default_payee';
        END IF;
        IF v_default THEN UPDATE public.bank_accounts SET is_default_payee=false,updated_at=now() WHERE org_id=p_org AND is_default_payee AND archived_at IS NULL; END IF;
        v_account_id := coalesce(p_target,gen_random_uuid());
        IF p_target IS NULL THEN
          INSERT INTO public.bank_accounts(id,org_id,nickname,holder_name,bank_name,bank_code,branch_code,country_code,details,owner_contact_id,is_default_payee,currency,show_to_tenants,updated_at)
            VALUES(v_account_id,p_org,v_holder,v_holder,nullif(v_bank,''),v_bank_code,v_branch,v_org.country_code,v_details,v_owner,v_default,v_org.default_currency,true,now());
        ELSE
          UPDATE public.bank_accounts SET holder_name=v_holder,bank_name=nullif(v_bank,''),bank_code=v_bank_code,branch_code=v_branch,country_code=v_org.country_code,details=v_details,owner_contact_id=v_owner,is_default_payee=v_default,show_to_tenants=true,updated_at=now() WHERE id=v_account_id AND org_id=p_org;
        END IF;
        INSERT INTO public.payee_account_numbers(bank_account_id,org_id,account_number,updated_by)
          VALUES(v_account_id,p_org,v_number,v_actor) ON CONFLICT(bank_account_id) DO UPDATE SET account_number=excluded.account_number,updated_by=v_actor;
        v_number := regexp_replace(v_number,'[^0-9]','','g');
        v_last5 := CASE WHEN length(v_number)>=5 THEN right(v_number,5) ELSE NULL END;
        UPDATE public.bank_accounts SET account_last5=v_last5 WHERE id=v_account_id AND org_id=p_org;
        IF app.m176_enabled(p_org) THEN
          INSERT INTO app.m176_lease_changes(org_id,lease_id,changed_at)
          SELECT l.org_id,l.id,clock_timestamp() FROM public.leases l WHERE l.org_id=p_org AND (
            (l.payee_bank_account_id IS NULL AND v_m176_old_default IS DISTINCT FROM app.m176_default(p_org)) OR
            (coalesce(l.payee_bank_account_id,app.m176_default(p_org))=v_account_id AND v_m176_old_account IS DISTINCT FROM (app.m176_account(p_org,v_account_id,true)-'is_default_payee'))
          ) ON CONFLICT(org_id,lease_id) DO UPDATE SET changed_at=EXCLUDED.changed_at;
        END IF;
        v_data := jsonb_build_object('accountId',v_account_id);
      END IF;
    END IF;
  END IF;

  IF v_reason <> 'ok' THEN v_outcome := 'denied'; v_data := NULL; END IF;
  IF NOT v_logged THEN
    INSERT INTO app.payee_access_log(attempt_id,operation,actor_id,org_id,environment,actor_role,target_id,bank_account_id,account_last5,outcome,reason)
      VALUES(p_attempt,p_op,v_actor,CASE WHEN v_org.id IS NOT NULL AND v_actor IS NOT NULL AND v_org.environment::text = p_env THEN p_org ELSE NULL END,
        CASE WHEN v_org.id IS NOT NULL AND v_actor IS NOT NULL AND v_org.environment::text = p_env THEN p_env ELSE NULL END,
        CASE WHEN v_actor IS NOT NULL THEN v_role ELSE NULL END,p_target,v_account_id,v_last5,v_outcome,v_reason);
  END IF;
  RETURN jsonb_build_object('ok',v_reason='ok','reason',v_reason,'data',v_data);
END $$;

REVOKE ALL ON FUNCTION app.payee_gateway(uuid,uuid,uuid,text,uuid,text,uuid,jsonb) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.payee_gateway(uuid,uuid,uuid,text,uuid,text,uuid,jsonb) TO service_role;
COMMIT;
