-- RM-REOPEN: MGT-146-AC3/4/5, VEN-29-AC2/5, screens rows 989–990; PLT-55-AC5 for the reopen bell.
-- Spec-Change: CoS 2026-12-11 RM-REOPEN bell
-- Spec-Change: CoS 2026-12-11 RM-REOPEN expired-link rulings (a) and (b).
-- One immutable B120 source per reopened B097 completion, bound to its first admitted job.
-- Replaced functions and origin (prosrc MD5s below):
--   app.b088_time_state: 20261203130000_b118_auto_slot_agreement.sql:101
--   app.b097_staff_reopen: 20261116250000_b097_vendor_close.sql:206
--   app.b120_emit: 20261209090000_j7_report_notice.sql:120
--   app.b120_bell_emit: 20261229090000_b120_f1_bell_center.sql:22
--   app.b120_recipient_current: 20261229090000_b120_f1_bell_center.sql:59
--   app.b064_center_vendor_account: 20261208090000_b119_vendor_notice.sql:474
--   app.b120_bell_content: 20261209090000_j7_report_notice.sql:284
--   app.b120_deliverable: 20261208090000_b119_vendor_notice.sql:243
--   app.b120_context: 20261208090000_b119_vendor_notice.sql:336

BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';

DO $preflight$
BEGIN
 IF (SELECT md5(p.prosrc) FROM pg_catalog.pg_proc p WHERE p.oid='app.b088_time_state(uuid,uuid)'::regprocedure)
   IS DISTINCT FROM '92dd98d8c136b6c88d19235b5a0d8257' THEN
  RAISE EXCEPTION 'RM-REOPEN preflight: app.b088_time_state changed' USING ERRCODE='23514';
 END IF;
 IF (SELECT md5(p.prosrc) FROM pg_catalog.pg_proc p WHERE p.oid='app.b097_staff_reopen(uuid,uuid,text,uuid,boolean,uuid,uuid,text)'::regprocedure)
   IS DISTINCT FROM 'f6cacad24352427071b0fda6ca6b5ef7' THEN
  RAISE EXCEPTION 'RM-REOPEN preflight: app.b097_staff_reopen changed' USING ERRCODE='23514';
 END IF;
 IF (SELECT md5(p.prosrc) FROM pg_catalog.pg_proc p WHERE p.oid='app.b120_emit(uuid,text,uuid,boolean)'::regprocedure)
   IS DISTINCT FROM '19a5201a3b410d4fb033dd02da785511' THEN
  RAISE EXCEPTION 'RM-REOPEN preflight: app.b120_emit changed' USING ERRCODE='23514';
 END IF;
 IF (SELECT md5(p.prosrc) FROM pg_catalog.pg_proc p WHERE p.oid='app.b120_bell_emit(uuid,uuid,boolean)'::regprocedure)
   IS DISTINCT FROM 'f52e077e01e91485e5a021515944caa7' THEN
  RAISE EXCEPTION 'RM-REOPEN preflight: app.b120_bell_emit changed' USING ERRCODE='23514';
 END IF;
 IF (SELECT md5(p.prosrc) FROM pg_catalog.pg_proc p WHERE p.oid='app.b120_recipient_current(uuid,uuid,boolean,boolean)'::regprocedure)
   IS DISTINCT FROM '1a5ffa774dbb5f39d43d4787926e5579' THEN
  RAISE EXCEPTION 'RM-REOPEN preflight: app.b120_recipient_current changed' USING ERRCODE='23514';
 END IF;
 IF (SELECT md5(p.prosrc) FROM pg_catalog.pg_proc p WHERE p.oid='app.b064_center_vendor_account(text,uuid,uuid,uuid)'::regprocedure)
   IS DISTINCT FROM '08c65a763b3cca8ce64e0a7d81afff11' THEN
  RAISE EXCEPTION 'RM-REOPEN preflight: app.b064_center_vendor_account changed' USING ERRCODE='23514';
 END IF;
 IF (SELECT md5(p.prosrc) FROM pg_catalog.pg_proc p WHERE p.oid='app.b120_bell_content(uuid,uuid[],text)'::regprocedure)
   IS DISTINCT FROM 'de7abe8a66600d38b2e1643b00196e59' THEN
  RAISE EXCEPTION 'RM-REOPEN preflight: app.b120_bell_content changed' USING ERRCODE='23514';
 END IF;
 IF (SELECT md5(p.prosrc) FROM pg_catalog.pg_proc p WHERE p.oid='app.b120_deliverable(uuid,uuid,boolean)'::regprocedure)
   IS DISTINCT FROM '88aac2189dcc1daa8b26b2f68dc4daf1' THEN
  RAISE EXCEPTION 'RM-REOPEN preflight: app.b120_deliverable changed' USING ERRCODE='23514';
 END IF;
 IF (SELECT md5(p.prosrc) FROM pg_catalog.pg_proc p WHERE p.oid='app.b120_context(uuid,uuid,boolean)'::regprocedure)
   IS DISTINCT FROM 'bb42613b3611ac6037fee5d29e4878ab' THEN
  RAISE EXCEPTION 'RM-REOPEN preflight: app.b120_context changed' USING ERRCODE='23514';
 END IF;
END $preflight$;

-- Before/after prosrc MD5: 92dd98d8c136b6c88d19235b5a0d8257 -> 9f1bf2e6c6fa8d9b7d100a1672f23e6e.
CREATE OR REPLACE FUNCTION app.b088_time_state(p_org uuid,p_ticket uuid,
 OUT state text,OUT appointment_id uuid,OUT version_id uuid,OUT start_at timestamptz,OUT end_at timestamptz)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE v uuid; p app.b013_repair_appointments; withdrawn timestamptz; choice text; answer text; reopen_at timestamptz; current_job uuid;
BEGIN
 state:='none';
 v:=app.b104_current_repair_version(p_org,p_ticket);
 IF v IS NULL THEN RETURN; END IF;
 -- A new visit turn starts at the latest B097 reopen. It is ticket-scoped
 -- so a later reassignment cannot revive an earlier vendor's appointment.
 SELECT max(c.reopened_at) INTO reopen_at FROM app.b097_completions c
  WHERE c.org_id=p_org AND c.ticket_id=p_ticket;
 IF reopen_at IS NOT NULL THEN
  SELECT j.id INTO current_job FROM public.repair_vendor_jobs j
   JOIN public.maintenance_tickets t ON t.org_id=j.org_id AND t.id=j.ticket_id
   WHERE j.org_id=p_org AND j.ticket_id=p_ticket AND j.active AND j.revoked_at IS NULL
    AND j.vendor_contact_id=t.assigned_vendor_contact_id;
 END IF;
 SELECT a.* INTO p FROM app.b013_repair_appointments a
  WHERE a.org_id=p_org AND a.ticket_id=p_ticket AND a.version_id=v AND a.event_kind='vendor_proposed'
   AND (reopen_at IS NULL OR (a.occurred_at>reopen_at AND a.repair_vendor_job_id=current_job))
  ORDER BY a.occurred_at DESC, a.id DESC LIMIT 1;
 IF p.id IS NULL OR p.proposed_start IS NULL THEN RETURN; END IF;
 IF EXISTS (SELECT 1 FROM app.b013_repair_appointments a
  WHERE a.org_id=p_org AND a.ticket_id=p_ticket AND a.version_id=v AND (a.occurred_at,a.id)>(p.occurred_at,p.id)
   AND (reopen_at IS NULL OR a.repair_vendor_job_id=current_job)
   AND (a.event_kind='vendor_rejected' OR (a.event_kind='company_confirmed'
    AND (a.confirmed_start IS DISTINCT FROM p.proposed_start OR a.confirmed_end IS DISTINCT FROM p.proposed_end))))
 THEN RETURN; END IF;
 SELECT max(e.occurred_at) INTO withdrawn FROM app.b088_visit_events e
  WHERE e.org_id=p_org AND e.ticket_id=p_ticket AND e.reason='authorisation_withdrawn';
 IF withdrawn IS NOT NULL AND withdrawn>=p.occurred_at THEN RETURN; END IF;
 SELECT e.choice INTO choice FROM app.b088_visit_events e WHERE e.org_id=p_org AND e.ticket_id=p_ticket
  ORDER BY e.occurred_at DESC, e.id DESC LIMIT 1;
 appointment_id:=p.id; version_id:=v; start_at:=p.proposed_start; end_at:=p.proposed_end;
 IF choice='authorised_entry' THEN state:='informed'; RETURN; END IF;
 SELECT r.response INTO answer FROM app.b088_time_responses r
  WHERE r.org_id=p_org AND r.ticket_id=p_ticket AND r.appointment_id=p.id
   AND (reopen_at IS NULL OR r.occurred_at>reopen_at) ORDER BY r.occurred_at DESC, r.id DESC LIMIT 1;
 state:=CASE answer WHEN 'accepted' THEN 'agreed' WHEN 'change_requested' THEN 'waiting' ELSE 'question' END;
 -- B-095 addition (E2): a phone agreement on P reads as agreed until the tenant's own 「換個時間」.
 IF state='question' AND EXISTS (SELECT 1 FROM app.b095_time_agreements g
  WHERE g.org_id=p_org AND g.ticket_id=p_ticket AND g.appointment_id=p.id
   AND (reopen_at IS NULL OR g.recorded_at>reopen_at)) THEN state:='agreed'; END IF;
 -- B118: the separately recorded slot basis agrees P, but a later tenant
 -- request to change time still wins. No tenant actor or accepted answer minted.
 IF state='question' AND EXISTS(SELECT 1 FROM app.b118_slot_agreements a
  WHERE a.org_id=p_org AND a.ticket_id=p_ticket AND a.version_id=v AND a.appointment_id=p.id AND a.agreed_start=p.proposed_start
   AND (reopen_at IS NULL OR a.recorded_at>reopen_at)) THEN
  state:='agreed'; END IF;
END $$;
REVOKE ALL ON FUNCTION app.b088_time_state(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;

-- Staff sees only the current vendor close window (no bearer, reason, photos
-- or completion history). Match the original writer's session/permission
-- admission and additionally require an exact pinned org and pause-aware role.
CREATE FUNCTION app.rm_reopen_staff_close(p_org uuid,p_live uuid,p_env text,p_session uuid,p_env_v2 boolean,p_ticket uuid)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE actor uuid; t public.maintenance_tickets; c app.b097_completions; at_now timestamptz; can_reopen boolean;
BEGIN
 IF p_org IS NULL OR p_ticket IS NULL OR auth.uid() IS NULL
  OR current_setting('app.active_org_id',true) IS DISTINCT FROM p_org::text
  OR current_setting('app.env',true) IS DISTINCT FROM p_env
  OR NOT coalesce(app.has_role(p_org,ARRAY['admin','manager']::public.org_role[]),false)
 THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 actor:=app.b026_account_staff(p_org,p_live,p_env,p_session);
 PERFORM public.b017_authorize(p_org,actor,p_session,'tickets.update',false);
 IF NOT app.b105_enabled(p_org,p_env_v2) THEN RETURN NULL; END IF;
 SELECT * INTO t FROM public.maintenance_tickets x WHERE x.org_id=p_org AND x.id=p_ticket;
 IF t.id IS NULL THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 IF t.status::text<>'closed' THEN RETURN NULL; END IF;
 SELECT * INTO c FROM app.b097_completions x WHERE x.org_id=p_org AND x.ticket_id=p_ticket
  AND x.reopened_at IS NULL AND x.superseded_at IS NULL AND x.closed_at=t.closed_at;
 IF c.id IS NULL THEN RETURN NULL; END IF;
 at_now:=clock_timestamp();
 can_reopen:=app.b097_reopen_open(c,at_now);
 RETURN jsonb_build_object('closedAt',c.closed_at,'reopenable',can_reopen,
  'daysLeft',CASE WHEN can_reopen THEN ceil(extract(epoch FROM (c.reopen_until-at_now))/86400)::int ELSE 0 END,
  'canVendorSeeReason',EXISTS(
   SELECT 1 FROM public.repair_vendor_jobs j
   JOIN public.contacts v ON v.org_id=j.org_id AND v.id=j.vendor_contact_id
   WHERE j.org_id=p_org AND j.ticket_id=p_ticket AND j.id=c.vendor_job_id
    AND j.vendor_contact_id=t.assigned_vendor_contact_id AND j.active AND j.revoked_at IS NULL
    AND j.expires_at>at_now AND j.scope='case_collaboration' AND j.sharing_approved_at IS NOT NULL
    AND v.is_vendor AND v.archived_at IS NULL));
END $$;
REVOKE ALL ON FUNCTION app.rm_reopen_staff_close(uuid,uuid,text,uuid,boolean,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.rm_reopen_staff_close(uuid,uuid,text,uuid,boolean,uuid) TO service_role;

-- Select the latest reopen before comparing the vendor. An earlier matching
-- completion cannot appear after a newer reopen for a different contact.
-- Callers supply a job they already admitted.
CREATE FUNCTION app.rm_reopen_for_job(p_job public.repair_vendor_jobs) RETURNS app.b097_completions
LANGUAGE sql STABLE SET search_path=pg_catalog,pg_temp AS $$
 SELECT c.*
 FROM (
  SELECT x.* FROM app.b097_completions x
  WHERE x.org_id=(p_job).org_id AND x.ticket_id=(p_job).ticket_id AND x.reopened_at IS NOT NULL
  ORDER BY x.reopened_at DESC,x.id DESC LIMIT 1
 ) c
 JOIN public.repair_vendor_jobs original ON original.org_id=c.org_id AND original.ticket_id=c.ticket_id
  AND original.id=c.vendor_job_id AND original.vendor_contact_id=(p_job).vendor_contact_id
 WHERE c.vendor_job_id=(p_job).id OR (p_job).created_at>c.reopened_at
$$;
REVOKE ALL ON FUNCTION app.rm_reopen_for_job(public.repair_vendor_jobs) FROM PUBLIC,anon,authenticated,service_role;

-- B105 admits the current live, shared job. Only its own latest reopen
-- reason/date and the property's timezone cross this bearer gateway.
CREATE FUNCTION app.rm_reopen_vendor_facts(p_token_hash text,p_env_v2 boolean) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE j public.repair_vendor_jobs; c app.b097_completions; result jsonb;
BEGIN
 j:=app.b105_read_job(p_token_hash,p_env_v2);
 IF j.id IS NULL THEN RETURN NULL; END IF;
 c:=app.rm_reopen_for_job(j);
 IF c.id IS NULL THEN RETURN NULL; END IF;
 SELECT jsonb_build_object('date',c.reopened_at,'reason',c.reopen_reason,'timezone',p.timezone) INTO result
 FROM public.maintenance_tickets t
 JOIN public.properties p ON p.org_id=t.org_id AND p.id=t.property_id
 WHERE t.org_id=j.org_id AND t.id=j.ticket_id;
 RETURN result;
END $$;
REVOKE ALL ON FUNCTION app.rm_reopen_vendor_facts(text,boolean) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.rm_reopen_vendor_facts(text,boolean) TO service_role;

-- Tenant-only scalar: NULL outside a reopened turn; otherwise whether a new time is pending.
-- Existing tenant lease admission (session, live/sandbox,
-- primary/co-tenant) AND the ticket's lease must match. Neither the reason nor
-- the reopen timestamp ever crosses this gateway.
CREATE FUNCTION app.rm_reopen_tenant_pending(p_org uuid,p_live uuid,p_env text,p_session uuid,p_env_v2 boolean,p_lease uuid,p_ticket uuid)
RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE t public.maintenance_tickets; s record;
BEGIN
 IF p_org IS NULL OR p_ticket IS NULL
  OR current_setting('app.active_org_id',true) IS DISTINCT FROM p_org::text
  OR current_setting('app.env',true) IS DISTINCT FROM p_env
 THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 PERFORM app.b088_tenant_actor(p_org,p_live,p_env,p_session,p_lease,false);
 SELECT * INTO t FROM public.maintenance_tickets x WHERE x.org_id=p_org AND x.id=p_ticket AND x.lease_id=p_lease;
 IF t.id IS NULL OR NOT coalesce(app.tenant_owns_ticket(p_ticket),false) THEN
  RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 IF NOT app.b105_enabled(p_org,p_env_v2) OR t.status::text NOT IN ('in_progress','on_hold','assigned','open','triaged')
  OR NOT coalesce((SELECT c.reopened_at IS NOT NULL FROM app.b097_completions c
    WHERE c.org_id=p_org AND c.ticket_id=p_ticket ORDER BY c.closed_at DESC,c.id DESC LIMIT 1),false)
 THEN RETURN NULL; END IF;
 SELECT * INTO s FROM app.b088_time_state(p_org,p_ticket);
 RETURN s.state NOT IN ('agreed','informed');
END $$;
REVOKE ALL ON FUNCTION app.rm_reopen_tenant_pending(uuid,uuid,text,uuid,boolean,uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.rm_reopen_tenant_pending(uuid,uuid,text,uuid,boolean,uuid,uuid) TO service_role;

-- Compare the live CHECKs to their latest bodies (J7 and MGT-176) before extending them.
CREATE TEMP TABLE rm_reopen_expected_handoff(kind text,source_table text) ON COMMIT DROP;
CREATE TEMP TABLE rm_reopen_expected_center(kind text,b010_event_id uuid,neutral_source_id uuid,ticket_id uuid,
 job_id uuid,esign_notice_id uuid,b120_event_id uuid,m176_selection_id bigint) ON COMMIT DROP;
ALTER TABLE pg_temp.rm_reopen_expected_handoff ADD CONSTRAINT b120_handoff_events_kind_check CHECK(kind IN ('payment_confirmed','handover_published','repair_approval_requested',
 'payment_report_edited','payment_report_withdrawn','tenant_joined','dispatch_assigned','vendor_time_confirmed','vendor_acceptance_recorded','report_version_recorded'));
ALTER TABLE pg_temp.rm_reopen_expected_handoff ADD CONSTRAINT b120_handoff_events_source_table_check CHECK(source_table IN ('payments','handover_versions','b013_estimate_versions',
 'b117_report_changes','invitations','unit_bindings','repair_vendor_jobs','b088_time_responses','b119_vendor_acceptance_events',
 'owner_statements','b014_statement_versions'));
ALTER TABLE pg_temp.rm_reopen_expected_center ADD CONSTRAINT b028_center_events_kind_check CHECK(kind IN
 ('rent_due','rent_overdue','rent_manual','payment_confirmed','payment_rejected','payment_reversed','vendor_job_assigned',
 'esign_sign_requested','esign_signer_assigned','esign_objected','esign_identity_failed','esign_expired','esign_document_checked',
 'handover_published','repair_approval_requested','payment_report_edited','payment_report_withdrawn','tenant_joined','vendor_time_confirmed','vendor_acceptance_recorded','report_version_recorded','m176_payee_changed'));
ALTER TABLE pg_temp.rm_reopen_expected_center ADD CONSTRAINT b017_center_exact_source CHECK((m176_selection_id IS NOT NULL AND kind='m176_payee_changed'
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
DO $rm_reopen_constraints$
DECLARE c record;
BEGIN
 FOR c IN SELECT * FROM (VALUES
  ('app.b120_handoff_events'::regclass,'pg_temp.rm_reopen_expected_handoff'::regclass,'b120_handoff_events_kind_check'),
  ('app.b120_handoff_events'::regclass,'pg_temp.rm_reopen_expected_handoff'::regclass,'b120_handoff_events_source_table_check'),
  ('app.b028_center_events'::regclass,'pg_temp.rm_reopen_expected_center'::regclass,'b028_center_events_kind_check'),
  ('app.b028_center_events'::regclass,'pg_temp.rm_reopen_expected_center'::regclass,'b017_center_exact_source')
 ) AS checks(live_table,expected_table,name) LOOP
  IF (SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conrelid=c.live_table AND conname=c.name AND convalidated)
   IS DISTINCT FROM (SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conrelid=c.expected_table AND conname=c.name) THEN
   RAISE EXCEPTION 'RM-REOPEN preflight: % changed',c.name USING ERRCODE='23514';
  END IF;
 END LOOP;
END $rm_reopen_constraints$;
ALTER TABLE app.b120_handoff_events DROP CONSTRAINT b120_handoff_events_kind_check;
ALTER TABLE app.b120_handoff_events ADD CONSTRAINT b120_handoff_events_kind_check CHECK(kind IN ('payment_confirmed','handover_published','repair_approval_requested',
 'payment_report_edited','payment_report_withdrawn','tenant_joined','dispatch_assigned','vendor_time_confirmed','vendor_acceptance_recorded','report_version_recorded','vendor_case_reopened'));
ALTER TABLE app.b120_handoff_events DROP CONSTRAINT b120_handoff_events_source_table_check;
ALTER TABLE app.b120_handoff_events ADD CONSTRAINT b120_handoff_events_source_table_check CHECK(source_table IN ('payments','handover_versions','b013_estimate_versions',
 'b117_report_changes','invitations','unit_bindings','repair_vendor_jobs','b088_time_responses','b119_vendor_acceptance_events',
 'owner_statements','b014_statement_versions','b097_completions'));
ALTER TABLE app.b028_center_events DROP CONSTRAINT b028_center_events_kind_check;
ALTER TABLE app.b028_center_events ADD CONSTRAINT b028_center_events_kind_check CHECK(kind IN
 ('rent_due','rent_overdue','rent_manual','payment_confirmed','payment_rejected','payment_reversed','vendor_job_assigned',
 'esign_sign_requested','esign_signer_assigned','esign_objected','esign_identity_failed','esign_expired','esign_document_checked',
 'handover_published','repair_approval_requested','payment_report_edited','payment_report_withdrawn','tenant_joined','vendor_time_confirmed','vendor_acceptance_recorded','report_version_recorded','m176_payee_changed','vendor_case_reopened'));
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
 AND ((kind IN ('vendor_job_assigned','vendor_time_confirmed','vendor_acceptance_recorded','vendor_case_reopened') AND ticket_id IS NOT NULL AND job_id IS NOT NULL)
 OR (kind IN ('handover_published','repair_approval_requested','payment_report_edited','payment_report_withdrawn','tenant_joined','report_version_recorded') AND ticket_id IS NULL AND job_id IS NULL))))));
ALTER TABLE app.b120_handoff_events ADD COLUMN reopen_job_id uuid;
ALTER TABLE app.b120_handoff_events ADD CONSTRAINT rm_reopen_handoff_job_fk
 FOREIGN KEY(org_id,ticket_id,reopen_job_id) REFERENCES public.repair_vendor_jobs(org_id,ticket_id,id);
ALTER TABLE app.b120_handoff_events ADD CONSTRAINT rm_reopen_handoff_source CHECK(
 (kind='vendor_case_reopened' AND source_table='b097_completions' AND ticket_id IS NOT NULL AND reopen_job_id IS NOT NULL)
 OR (kind<>'vendor_case_reopened' AND source_table<>'b097_completions' AND reopen_job_id IS NULL));
ALTER TABLE app.b028_center_events ADD CONSTRAINT rm_reopen_center_source CHECK(
 kind<>'vendor_case_reopened' OR b120_event_id IS NOT NULL);

-- The same reopen date and case label feed bell, LINE and Email. No reopen reason is projected.
CREATE FUNCTION app.rm_reopen_bell_vars(p_org uuid,p_completion uuid)
RETURNS TABLE(reopened_date text,case_title text)
LANGUAGE sql STABLE SET search_path=pg_catalog,pg_temp AS $$
 SELECT to_char(c.reopened_at AT TIME ZONE p.timezone,'YYYY-MM-DD'),t.title
 FROM app.b097_completions c
 JOIN public.maintenance_tickets t ON t.org_id=c.org_id AND t.id=c.ticket_id
 JOIN public.properties p ON p.org_id=t.org_id AND p.id=t.property_id
 WHERE c.org_id=p_org AND c.id=p_completion AND c.reopened_at IS NOT NULL
$$;
REVOKE ALL ON FUNCTION app.rm_reopen_bell_vars(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;

-- Before/after prosrc MD5: f6cacad24352427071b0fda6ca6b5ef7 -> c29cfab0440e41354082e76a4acf3773.
CREATE OR REPLACE FUNCTION app.b097_staff_reopen(p_org uuid,p_live uuid,p_env text,p_session uuid,p_env_v2 boolean,
 p_ticket uuid,p_request uuid,p_reason text) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE target uuid; locked_switches int; locked_org int; locked_user int; t public.maintenance_tickets;
 c app.b097_completions; actor uuid; reason text; payload jsonb; prior app.b097_requests; answer jsonb; head uuid;
 now_at timestamptz;
BEGIN
 IF p_org IS NULL OR p_ticket IS NULL THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 -- Lock target only: the signed-in caller of this service connection. b026_account_staff decides below.
 target:=auth.uid();
 IF target IS NULL THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 IF p_request IS NOT NULL THEN
  PERFORM pg_advisory_xact_lock(hashtextextended('b097/request/'||p_org::text||'/'||p_request::text,0));
 END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('b097/ticket/'||p_org::text||'/'||p_ticket::text,0));
 SELECT count(*) INTO locked_switches FROM (SELECT 1 FROM public.platform_settings f
  WHERE f.key IN ('vendor_job_v3','vendor_link') ORDER BY f.key FOR SHARE) x;
 SELECT count(*) INTO locked_org FROM (SELECT 1 FROM public.organizations o WHERE o.id=p_org FOR SHARE) x;
 SELECT count(*) INTO locked_user FROM (SELECT 1 FROM auth.users u WHERE u.id=target FOR KEY SHARE) x;
 SELECT * INTO t FROM public.maintenance_tickets x WHERE x.org_id=p_org AND x.id=p_ticket FOR UPDATE;
 PERFORM 1 FROM public.repair_vendor_jobs x WHERE x.org_id=p_org AND x.ticket_id=p_ticket ORDER BY x.id FOR UPDATE;
 SELECT * INTO c FROM app.b097_completions x WHERE x.org_id=p_org AND x.ticket_id=p_ticket
  AND x.reopened_at IS NULL AND x.superseded_at IS NULL FOR UPDATE;
 SELECT h.current_version_id INTO head FROM app.b013_estimate_heads h WHERE h.org_id=p_org AND h.ticket_id=p_ticket FOR SHARE;
 -- The decision.
 actor:=app.b026_account_staff(p_org,p_live,p_env,p_session);
 IF actor IS DISTINCT FROM target OR locked_switches<>2 OR locked_org<>1 OR locked_user<>1 OR t.id IS NULL
  OR NOT app.b105_enabled(p_org,p_env_v2)
 THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 PERFORM public.b017_authorize(p_org,actor,p_session,'tickets.update',false);
 reason:=btrim(p_reason);
 IF p_request IS NULL OR reason IS NULL OR char_length(reason) NOT BETWEEN 1 AND 500
  OR reason ~ '[\x01-\x09\x0b-\x1f\x7f-\x9f  ]'
 THEN RETURN '{"status":"rejected_invalid"}'::jsonb; END IF;
 payload:=jsonb_build_object('reason',reason);
 SELECT * INTO prior FROM app.b097_requests r WHERE r.org_id=p_org AND r.request_id=p_request;
 IF FOUND THEN
  IF prior.kind='reopen' AND prior.actor_id=actor AND prior.ticket_id=p_ticket AND prior.payload=payload THEN
   RETURN prior.answer||'{"replayed":true}'::jsonb; END IF;
  RETURN '{"status":"rejected_conflict"}'::jsonb;
 END IF;
 -- Only the completion of the repair's current close (VEN-29) is reopened here; a staff close or a cancel is not.
 IF t.status::text<>'closed' OR c.id IS NULL OR t.closed_at IS DISTINCT FROM c.closed_at
 THEN RETURN '{"status":"rejected_state"}'::jsonb; END IF;
 now_at:=clock_timestamp();
 IF NOT app.b097_reopen_open(c,now_at) THEN RETURN '{"status":"rejected_expired"}'::jsonb; END IF;
 IF (head IS NOT NULL AND coalesce(app.b013_approvals_enabled(p_org),false))
  OR EXISTS(SELECT 1 FROM app.b026_vendor_estimates e WHERE e.org_id=p_org AND e.ticket_id=p_ticket) THEN
  IF NOT coalesce(app.b013_dispatch_allowed(p_org,head),false) THEN RETURN '{"status":"rejected_state"}'::jsonb; END IF;
 END IF;
 UPDATE app.b097_completions SET reopened_at=now_at,reopened_by=actor,reopen_reason=reason,reopen_request=p_request
  WHERE id=c.id;
 UPDATE public.maintenance_tickets SET status='in_progress'::public.ticket_status,closed_at=NULL,resolved_at=NULL,completed_on=NULL
  WHERE org_id=p_org AND id=p_ticket;
 INSERT INTO public.ticket_comments(org_id,ticket_id,author_user_id,status_from,status_to)
 VALUES (p_org,p_ticket,actor,'closed'::public.ticket_status,'in_progress'::public.ticket_status);
 INSERT INTO public.audit_log(org_id,actor_user_id,actor_role,table_name,row_id,action,event_type,old_row,new_row,reason,request_id)
 VALUES (p_org,actor,'staff','maintenance_tickets',p_ticket::text,'update','repair_reopened',
  jsonb_build_object('status','closed','completionId',c.id),jsonb_build_object('status','in_progress'),reason,p_request::text);
 answer:=jsonb_build_object('status','reopened','replayed',false);
 INSERT INTO app.b097_requests(org_id,request_id,kind,actor_id,ticket_id,payload,answer)
 VALUES (p_org,p_request,'reopen',actor,p_ticket,payload,answer);
 PERFORM app.b120_emit(p_org,'b097_completions',c.id,p_env_v2);
 RETURN answer;
END $$;
REVOKE ALL ON FUNCTION app.b097_staff_reopen(uuid,uuid,text,uuid,boolean,uuid,uuid,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b097_staff_reopen(uuid,uuid,text,uuid,boolean,uuid,uuid,text) TO service_role;

-- Before/after prosrc MD5: 19a5201a3b410d4fb033dd02da785511 -> 8b096ddd13f0d970a7405e2027879001.
CREATE OR REPLACE FUNCTION app.b120_emit(p_org uuid,p_source text,p_id uuid,p_env_v2 boolean) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE s record;k text;e uuid;l uuid;t uuid;u uuid;actor uuid;contact uuid;persona text;permission text;reopen_job uuid;
 dispatched public.repair_vendor_jobs; completion app.b097_completions; deferred_reopen boolean:=false;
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
   CASE WHEN k IN ('payment_confirmed','vendor_time_confirmed','vendor_acceptance_recorded','report_version_recorded') THEN 'handoff_result' ELSE 'handoff_action' END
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

-- Dispatch inserts the job before updating the ticket assignment. Check the
-- final assignment at commit in the same transaction.
CREATE FUNCTION app.rm_reopen_dispatch_bell() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 PERFORM app.b120_emit(NEW.org_id,'rm_reopen_dispatch',NEW.id,current_setting('app.b120_env_v2',true)='true');
 RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION app.rm_reopen_dispatch_bell() FROM PUBLIC,anon,authenticated,service_role;
CREATE CONSTRAINT TRIGGER rm_reopen_dispatch_bell
 AFTER INSERT ON public.repair_vendor_jobs DEFERRABLE INITIALLY DEFERRED
 FOR EACH ROW WHEN (NEW.scope='case_collaboration') EXECUTE FUNCTION app.rm_reopen_dispatch_bell();

-- Before/after prosrc MD5: f52e077e01e91485e5a021515944caa7 -> 32bd1aa1647041536502a22cd2e3469b.
CREATE OR REPLACE FUNCTION app.b120_bell_emit(p_org uuid,p_event uuid,p_env_v2 boolean) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE e app.b120_handoff_events; v_recipient app.b120_handoff_recipients; ce uuid;j uuid;
BEGIN
 IF app.b120_brand(p_org,p_env_v2) IS NOT TRUE
 OR NOT app.b120_flag(p_org,'notification_center_v2') THEN RETURN; END IF;
 SELECT * INTO e FROM app.b120_handoff_events WHERE org_id=p_org AND id=p_event AND created_tx_id=txid_current();
 IF NOT FOUND OR e.kind='payment_confirmed' THEN RETURN; END IF;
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

-- Before/after prosrc MD5: 1a5ffa774dbb5f39d43d4787926e5579 -> 031f46f7f26bda84da07e8fe7a735693.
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

-- Before/after prosrc MD5: 08c65a763b3cca8ce64e0a7d81afff11 -> 4d56abd7da77b31d6c328c573450533b.
CREATE OR REPLACE FUNCTION app.b064_center_vendor_account(p_session_hash text,p_org uuid,p_mark uuid DEFAULT NULL,p_cursor uuid DEFAULT NULL)
RETURNS TABLE(recipient_id uuid,kind text,occurred_at timestamptz,read_at timestamptz,continuation uuid,place text,unit_label text,org_timezone text,
 dest_kind text,dest_ref uuid,dest_lease uuid,dest_unit uuid,dest_room uuid,dest_property uuid,dest_month text)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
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
   WHERE ent.org_id=p_org AND ent.persona='vendor_job' AND e.kind IN ('vendor_job_assigned','vendor_time_confirmed','vendor_acceptance_recorded','vendor_case_reopened') AND e.job_id=ent.job_id AND e.ticket_id=ent.ticket_id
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
REVOKE ALL ON FUNCTION app.b064_center_vendor_account(text,uuid,uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b064_center_vendor_account(text,uuid,uuid,uuid) TO service_role;

-- Before/after prosrc MD5: de7abe8a66600d38b2e1643b00196e59 -> dff1aeaa409c213af61a9fb051efdd97.
CREATE OR REPLACE FUNCTION app.b120_bell_content(p_org uuid,p_recipients uuid[],p_vendor_hash text DEFAULT NULL)
RETURNS TABLE(recipient_id uuid,context jsonb) LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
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
  ELSIF e.kind='vendor_case_reopened' THEN
   SELECT jsonb_build_object('date',v.reopened_date,'case',v.case_title) INTO vars
    FROM app.rm_reopen_bell_vars(p_org,e.source_id) v;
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
REVOKE ALL ON FUNCTION app.b120_bell_content(uuid,uuid[],text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b120_bell_content(uuid,uuid[],text) TO service_role;

-- Before/after prosrc MD5: 88aac2189dcc1daa8b26b2f68dc4daf1 -> d8b6188b9f64b36a57ed9d6de7895ff8.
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
REVOKE ALL ON FUNCTION app.b120_deliverable(uuid,uuid,boolean) FROM PUBLIC,anon,authenticated,service_role;

-- Before/after prosrc MD5: bb42613b3611ac6037fee5d29e4878ab -> c3a9b34f7bc27a9affdb200510fa16da.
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
REVOKE ALL ON FUNCTION app.b120_context(uuid,uuid,boolean) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b120_context(uuid,uuid,boolean) TO service_role;

COMMIT;
