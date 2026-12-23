-- PLT-55 / G4: LINE messages somebody is waiting for are sent right after the save: a payment result (tenant), the
-- question about a visit time (tenant), a new job (vendor) and a confirmed visit time (vendor, tenant). A run every
-- 15 minutes asks again and writes the ends down. Nothing here sends. All send switches stay as they are.
--
-- Every message (a row of app.b120_handoff_deliveries) has exactly one end:
--   'sent'        LINE accepted it.
--   'withheld'    not sent ('line_not_sent', 'line_refused') or unclear ('line_unknown'). Staff read a line.
--   'suppressed'  not meant to go out. Closed silently, with the reason.
-- close_at says when that is at the latest. From then on every reader treats the message as over, whether or not
-- anybody has written the end down.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';

DO $preflight$
BEGIN
 IF to_regprocedure('app.b120_line_authorized(uuid,uuid,uuid,boolean)') IS NULL THEN
  RAISE EXCEPTION 'send at once: the pending drain is missing' USING ERRCODE='23514'; END IF;
END $preflight$;

-- Two new messages for the tenant and two new sources: a time agreed by phone, and a time inside the offered hours.
CREATE TEMP TABLE send_at_once_expected (
 kind text CONSTRAINT b120_handoff_events_kind_check CHECK(kind IN ('payment_confirmed','payment_rejected','handover_published','repair_approval_requested',
 'payment_report_edited','payment_report_withdrawn','tenant_joined','dispatch_assigned','vendor_time_confirmed','vendor_acceptance_recorded','report_version_recorded','vendor_case_reopened','visit_proposed')),
 source_table text CONSTRAINT b120_handoff_events_source_table_check CHECK(source_table IN ('payments','handover_versions','b013_estimate_versions',
 'b117_report_changes','invitations','unit_bindings','repair_vendor_jobs','b088_time_responses','b119_vendor_acceptance_events',
 'owner_statements','b014_statement_versions','b097_completions','b013_repair_appointments')),
 attempt_count int CONSTRAINT b033_push_reservations_attempt_count_check CHECK (attempt_count BETWEEN 0 AND 3)
) ON COMMIT DROP;
DO $constraints$
DECLARE c record;
BEGIN
 FOR c IN SELECT * FROM (VALUES ('app.b120_handoff_events'::regclass,'b120_handoff_events_kind_check'),
  ('app.b120_handoff_events','b120_handoff_events_source_table_check'),
  ('app.b033_push_reservations','b033_push_reservations_attempt_count_check')) v(tbl,name) LOOP
  IF (SELECT pg_get_constraintdef(oid) FROM pg_catalog.pg_constraint WHERE conrelid=c.tbl AND conname=c.name AND convalidated)
   IS DISTINCT FROM (SELECT pg_get_constraintdef(oid) FROM pg_catalog.pg_constraint
      WHERE conrelid='pg_temp.send_at_once_expected'::regclass AND conname=c.name) THEN
   RAISE EXCEPTION 'send at once: % changed',c.name USING ERRCODE='23514'; END IF;
 END LOOP;
END $constraints$;
ALTER TABLE app.b120_handoff_events DROP CONSTRAINT b120_handoff_events_kind_check;
ALTER TABLE app.b120_handoff_events ADD CONSTRAINT b120_handoff_events_kind_check CHECK(kind IN ('payment_confirmed','payment_rejected','handover_published','repair_approval_requested',
 'payment_report_edited','payment_report_withdrawn','tenant_joined','dispatch_assigned','vendor_time_confirmed','vendor_acceptance_recorded','report_version_recorded','vendor_case_reopened','visit_proposed',
 'visit_agreed','visit_agreed_in_slots'));
ALTER TABLE app.b120_handoff_events DROP CONSTRAINT b120_handoff_events_source_table_check;
ALTER TABLE app.b120_handoff_events ADD CONSTRAINT b120_handoff_events_source_table_check CHECK(source_table IN ('payments','handover_versions','b013_estimate_versions',
 'b117_report_changes','invitations','unit_bindings','repair_vendor_jobs','b088_time_responses','b119_vendor_acceptance_events',
 'owner_statements','b014_statement_versions','b097_completions','b013_repair_appointments',
 'b095_time_agreements','b118_slot_agreements'));

-- 1. What stands on a message and on its place at LINE -----------------------------------------------------------------

ALTER TABLE app.b120_handoff_deliveries
 ADD COLUMN close_at timestamptz,
 -- Were all switches on when the message was made? The app says it about its own ('on', 'off' or nothing), and app.line_now_row
 -- adds the company's and the platform's. Nothing counts as off. Later answers about the save read this, never today's switches.
 ADD COLUMN line_switch text DEFAULT CASE current_setting('app.line_switch',true) WHEN 'on' THEN 'on' WHEN 'off' THEN 'off' END,
 -- Has everything that is known at the save been checked? Nothing is sent before.
 ADD COLUMN checked boolean NOT NULL DEFAULT false,
 -- Rows of today were made while LINE was on for nobody. They are never sent.
 ADD COLUMN before_release boolean NOT NULL DEFAULT true,
 ADD COLUMN first_request_at timestamptz,
 ADD COLUMN next_try_at timestamptz,
 ADD COLUMN held_reason text CHECK(held_reason IN ('switch','settings','not_listed','month_limit','day_limit','budget','line_month','line_rate','line_person')),
 ADD COLUMN limited_at timestamptz,
 ADD COLUMN looked_at timestamptz;
ALTER TABLE app.b120_handoff_deliveries ALTER COLUMN before_release SET DEFAULT false;
-- The place at LINE keeps the tokens of its requests, so that a late yes from any of them counts, and the day on which
-- it was taken.
ALTER TABLE app.b033_push_reservations DROP CONSTRAINT b033_push_reservations_attempt_count_check;
ALTER TABLE app.b033_push_reservations
 ADD CONSTRAINT b033_push_reservations_attempt_count_check CHECK (attempt_count BETWEEN 0 AND 6),
 ADD COLUMN tokens uuid[] NOT NULL DEFAULT '{}',
 ADD COLUMN taken_on date DEFAULT (clock_timestamp() AT TIME ZONE 'Asia/Taipei')::date;
UPDATE app.b033_push_reservations SET taken_on=(created_at AT TIME ZONE 'Asia/Taipei')::date;
ALTER TABLE app.owner_payment_reminders ADD COLUMN line_quota_day date;

-- What was sent, for asking again with exactly the same request: text and LINE address, encrypted by the app. Gone when
-- the end is written, when the LINE connection ends, and after 24 hours at the latest.
CREATE TABLE app.line_now_texts (
 claim_id uuid PRIMARY KEY REFERENCES app.b120_handoff_deliveries(claim_id) ON DELETE CASCADE,
 link_id uuid NOT NULL, sealed text NOT NULL CHECK(sealed ~ '^v1:[A-Za-z0-9_-]+$' AND length(sealed) BETWEEN 43 AND 16003),
 stored_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
ALTER TABLE app.line_now_texts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON app.line_now_texts FROM PUBLIC,anon,authenticated,service_role;

-- 'now': sent at once. 'ask': LINE isn't asked yet, but the person has to do something, so staff read a line.
-- 'inform': somebody is only told; over silently.
CREATE FUNCTION app.line_now_kind(p_kind text) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE SET search_path=pg_catalog,pg_temp AS $$
 SELECT CASE WHEN p_kind IN ('payment_confirmed','payment_rejected','visit_proposed','visit_agreed','visit_agreed_in_slots',
   'dispatch_assigned','vendor_time_confirmed') THEN 'now'
  WHEN p_kind IN ('repair_approval_requested','vendor_case_reopened','handover_published') THEN 'ask' ELSE 'inform' END
$$;

-- What a "visit time confirmed" message is about: the tenant's answer in the app, staff's record of a phone call, or a
-- time the vendor picked inside the hours the tenant offered.
CREATE FUNCTION app.b120_agreed_time(p_org uuid,p_source uuid)
RETURNS TABLE(org_id uuid,id uuid,appointment_id uuid,response text,occurred_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT r.org_id,r.id,r.appointment_id,r.response,r.occurred_at FROM app.b088_time_responses r WHERE r.org_id=p_org AND r.id=p_source
 UNION ALL
 SELECT g.org_id,g.id,g.appointment_id,'accepted',g.recorded_at FROM app.b095_time_agreements g
  WHERE g.org_id=p_org AND g.id=p_source AND g.actor_kind='staff'
 UNION ALL
 SELECT g.org_id,g.id,g.appointment_id,'accepted',g.recorded_at FROM app.b118_slot_agreements g WHERE g.org_id=p_org AND g.id=p_source
$$;
CREATE FUNCTION app.b120_visit_of(e app.b120_handoff_events) RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT CASE WHEN e.kind='visit_proposed' THEN e.source_id
  WHEN e.kind IN ('visit_agreed','visit_agreed_in_slots','vendor_time_confirmed')
   THEN (SELECT g.appointment_id FROM app.b120_agreed_time(e.org_id,e.source_id) g) END
$$;

-- When a message is over at the latest. A payment result: a day. Around a visit: two hours before it starts, so that
-- staff can still call; saved later than that: half an hour. Everything else: three days.
CREATE FUNCTION app.line_now_close_at(e app.b120_handoff_events) RETURNS timestamptz
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE v_start timestamptz;
BEGIN
 IF e.kind IN ('payment_confirmed','payment_rejected') THEN RETURN e.admitted_at+interval '24 hours'; END IF;
 IF app.line_now_kind(e.kind)='ask' THEN RETURN e.admitted_at; END IF;
 IF e.kind='dispatch_assigned' THEN
  RETURN coalesce((SELECT j.sharing_approved_at FROM public.repair_vendor_jobs j WHERE j.org_id=e.org_id AND j.id=e.source_id),e.admitted_at)
   +interval '72 hours';
 END IF;
 IF app.line_now_kind(e.kind)='now' THEN
  SELECT a.proposed_start INTO v_start FROM app.b013_repair_appointments a WHERE a.org_id=e.org_id AND a.id=app.b120_visit_of(e);
  IF v_start<e.admitted_at+interval '2 hours 30 minutes' THEN RETURN least(e.admitted_at+interval '30 minutes',v_start); END IF;
  RETURN least(v_start-interval '2 hours',e.admitted_at+interval '72 hours');
 END IF;
 RETURN e.admitted_at+interval '72 hours';
END $$;

UPDATE app.b120_handoff_deliveries d SET close_at=app.line_now_close_at(e)
 FROM app.b120_handoff_recipients h JOIN app.b120_handoff_events e ON e.org_id=h.org_id AND e.id=h.event_id
 WHERE h.org_id=d.org_id AND h.id=d.recipient_id;
ALTER TABLE app.b120_handoff_deliveries ALTER COLUMN close_at SET DEFAULT clock_timestamp()+interval '72 hours', ALTER COLUMN close_at SET NOT NULL;
-- For the runs that want every open message. They ask with the same words, (status||'')='pending'. A look at one message by its
-- number, with status='pending' beside it, can't use this index: it would read every open message to find the one.
CREATE INDEX b120_handoff_open_idx ON app.b120_handoff_deliveries(close_at) WHERE (status||'')='pending';
-- What was saved finds its events by its own number alone; the company is compared afterwards.
CREATE INDEX b120_handoff_events_source_idx ON app.b120_handoff_events(source_id);
CREATE INDEX b120_handoff_events_ticket_idx ON app.b120_handoff_events(ticket_id) WHERE ticket_id IS NOT NULL;

CREATE FUNCTION app.line_now_row() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 BEGIN
  SELECT coalesce(e.close_at,NEW.close_at),CASE WHEN NEW.line_switch='on' AND h.persona<>'staff'
    AND app.line_now_switch(h.org_id,h.persona,e.kind)<>'on' THEN 'off' ELSE NEW.line_switch END
   INTO STRICT NEW.close_at,NEW.line_switch FROM (SELECT y.org_id,y.persona,y.event_id FROM app.b120_handoff_recipients y WHERE y.id=NEW.recipient_id OFFSET 0) h
   CROSS JOIN LATERAL (SELECT y.org_id,y.kind,app.line_now_close_at(y) AS close_at FROM app.b120_handoff_events y WHERE y.id=h.event_id OFFSET 0) e
   WHERE h.org_id=NEW.org_id AND e.org_id=h.org_id;
 EXCEPTION WHEN query_canceled OR OTHERS THEN
  NEW.close_at:=clock_timestamp()+interval '72 hours';
  RAISE LOG 'line_now_close_at_skip sqlstate=%',SQLSTATE;
 END;
 RETURN NEW;
END $$;
CREATE TRIGGER line_now_row BEFORE INSERT ON app.b120_handoff_deliveries FOR EACH ROW EXECUTE FUNCTION app.line_now_row();

-- 2. Facts ---------------------------------------------------------------------------------------------------------------

-- 'company': one of the company's switches is off. 'ours': one of the platform's. They are read without a lock, because a
-- save asks too.
CREATE FUNCTION app.line_now_switch(p_org uuid,p_persona text,p_kind text) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 WITH needed(key) AS (SELECT unnest(ARRAY['handoff_notifications_v3','line_platform','line_push','notification_delivery_v2','line_'||p_persona||'_portal']
  || CASE WHEN p_kind IN ('payment_confirmed','payment_rejected') THEN ARRAY['payment_results_v2','line_rent_push']
   WHEN p_kind IN ('visit_proposed','visit_agreed','visit_agreed_in_slots') THEN ARRAY['tenant_visit','line_repair_push']
   WHEN p_kind='vendor_time_confirmed' THEN ARRAY['tenant_visit','line_repair_push','line_dispatch_push']
   WHEN p_kind IN ('dispatch_assigned','vendor_case_reopened') THEN ARRAY['line_dispatch_push']
   WHEN p_kind='repair_approval_requested' THEN ARRAY['repair_approvals','line_repair_push']
   WHEN p_kind='handover_published' THEN ARRAY['handover_records'] ELSE '{}'::text[] END))
 SELECT CASE WHEN EXISTS(SELECT 1 FROM needed k WHERE (o.feature_flags->k.key) IS DISTINCT FROM 'true'::jsonb) THEN 'company'
  WHEN EXISTS(SELECT 1 FROM needed k WHERE NOT EXISTS(SELECT 1 FROM public.platform_settings f WHERE f.key=k.key
   AND f.value->'enabled'='true'::jsonb AND jsonb_typeof(f.value->'allowed_org_ids')='array'
   AND f.value->'allowed_org_ids' @> jsonb_build_array(o.id::text))) THEN 'ours' ELSE 'on' END
 FROM public.organizations o WHERE o.id=p_org
$$;
CREATE FUNCTION app.line_now_listed(p_contact uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT EXISTS(SELECT 1 FROM public.platform_settings f WHERE f.key='line_push' AND jsonb_typeof(f.value->'allowed_contact_ids')='array'
  AND f.value->'allowed_contact_ids' @> to_jsonb(p_contact::text))
$$;

-- The LINE connection this person already had when the message was made. A newer one doesn't count, so an old message
-- never goes to it. said_no: the person answered the question about messages with no.
CREATE FUNCTION app.line_now_link(p_org uuid,p_contact uuid,p_persona text,p_since timestamptz,
 OUT link_id uuid,OUT channel_id uuid,OUT said_no boolean,OUT reachable boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT l.id,l.line_channel_id,l.status='linked' AND l.notification_opt_in IS FALSE AND l.consented_at IS NOT NULL,
  l.status='linked' AND l.persona IS NOT DISTINCT FROM p_persona AND l.is_friend IS TRUE AND l.notification_opt_in IS TRUE
   AND l.identity_verified_at IS NOT NULL AND EXISTS(SELECT 1 FROM app.b137_line_recipients x WHERE x.link_id=l.id)
 FROM public.line_account_links l WHERE l.org_id=p_org AND l.contact_id=p_contact AND l.status IN ('linked','blocked') AND l.unlinked_at IS NULL
  AND (l.persona=p_persona OR l.persona IS NULL) AND l.linked_at<=p_since AND app.b137_channel_active(p_org,l.line_channel_id)
 ORDER BY (l.persona IS NULL),l.linked_at DESC,l.id LIMIT 1
$$;

-- The one month a payment result is about, or nothing if it covers several months or none can be named. A report that isn't
-- accepted has no bills of its own: it counts for the month it stood on if the open bills of that month take all of it.
CREATE FUNCTION app.line_now_month(p_org uuid,p_payment uuid) RETURNS date
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT CASE p.status::text WHEN 'confirmed' THEN (SELECT CASE WHEN count(DISTINCT date_trunc('month',i.period_start))=1 THEN min(i.period_start) END
    FROM public.payment_allocations a JOIN public.invoices i ON i.org_id=a.org_id AND i.id=a.invoice_id
    WHERE a.org_id=p.org_id AND a.payment_id=p.id AND a.amount_minor>0)
  WHEN 'rejected' THEN (SELECT i.period_start FROM public.invoices i WHERE i.org_id=p.org_id AND i.id=p.rejected_row_invoice_id AND i.lease_id=p.lease_id
    AND p.amount_minor<=(SELECT sum(n.balance_minor) FROM public.invoices n WHERE n.org_id=i.org_id AND n.lease_id=i.lease_id AND n.currency=p.currency
     AND n.status IN ('open','partially_paid') AND date_trunc('month',n.period_start)=date_trunc('month',i.period_start))) END
 FROM public.payments p WHERE p.org_id=p_org AND p.id=p_payment
$$;

-- Two records of a visit are the same when time and job are the same. The record's number never counts.
CREATE FUNCTION app.line_now_same(p_org uuid,p_a uuid,p_b uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT EXISTS(SELECT 1 FROM app.b013_repair_appointments a JOIN app.b013_repair_appointments b ON b.org_id=a.org_id AND b.ticket_id=a.ticket_id
   AND b.repair_vendor_job_id=a.repair_vendor_job_id AND b.proposed_start=a.proposed_start AND b.proposed_end IS NOT DISTINCT FROM a.proposed_end
  WHERE a.org_id=p_org AND a.id=p_a AND b.id=p_b)
$$;
-- Was a different time, a cancellation, a reopening or a wish for another time recorded after this one (up to p_until)?
-- That is for good, also when the first time comes back later. So the history is read and not the state of today.
CREATE FUNCTION app.line_now_changed(p_org uuid,p_appointment uuid,p_until timestamptz DEFAULT 'infinity') RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT EXISTS(SELECT 1 FROM app.b013_repair_appointments a WHERE a.org_id=p_org AND a.id=p_appointment AND (
  EXISTS(SELECT 1 FROM app.b013_repair_appointments n WHERE n.org_id=a.org_id AND n.ticket_id=a.ticket_id
    AND (n.occurred_at,n.id)>(a.occurred_at,a.id) AND n.occurred_at<=p_until
    AND (n.event_kind='vendor_rejected' OR (n.event_kind='vendor_proposed' AND NOT app.line_now_same(p_org,a.id,n.id))
     OR (n.event_kind='company_confirmed' AND (n.confirmed_start IS DISTINCT FROM a.proposed_start OR n.confirmed_end IS DISTINCT FROM a.proposed_end))))
  OR EXISTS(SELECT 1 FROM app.b088_visit_events v WHERE v.org_id=a.org_id AND v.ticket_id=a.ticket_id
    AND v.reason IN ('authorisation_withdrawn','join_cancelled') AND v.occurred_at>=a.occurred_at AND v.occurred_at<=p_until)
  OR EXISTS(SELECT 1 FROM app.b097_completions c WHERE c.org_id=a.org_id AND c.ticket_id=a.ticket_id
    AND c.reopened_at>=a.occurred_at AND c.reopened_at<=p_until)
  OR EXISTS(SELECT 1 FROM app.b088_time_responses r WHERE r.org_id=a.org_id AND r.ticket_id=a.ticket_id
    AND r.response='change_requested' AND r.occurred_at>=a.occurred_at AND r.occurred_at<=p_until)))
$$;

-- Which tenant a payment result or a message about a visit is for. The one rule: making the message, the check before each
-- request and the staff line all ask here.
-- * A visit: whoever reported the repair, while they live there. app.b088_lives_there also decides whose answer the app
--   accepts, so nobody is asked who can't answer. It counts who is allowed to live there too, and a lease that is past its
--   end date while the tenant stays. Nobody else on the lease gets a copy.
-- * A payment: the payer, if the lease names them as a tenant or as somebody who may live there. Also after they have moved
--   out: whoever pays the last bill gets the result.
CREATE FUNCTION app.line_now_receiver(p_org uuid,p_kind text,p_lease uuid,p_ticket uuid,p_contact uuid) RETURNS boolean
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT coalesce(CASE WHEN p_kind IN ('payment_confirmed','payment_rejected') THEN EXISTS(SELECT 1 FROM public.lease_parties lp
   WHERE lp.org_id=p_org AND lp.lease_id=p_lease AND lp.contact_id=p_contact AND lp.role IN ('primary','co_tenant','occupant'))
  WHEN p_kind IN ('visit_proposed','visit_agreed','visit_agreed_in_slots') THEN (SELECT app.b088_lives_there(p_org,t.lease_id,p_contact)
   FROM public.maintenance_tickets t JOIN public.leases l ON l.org_id=t.org_id AND l.id=t.lease_id AND l.unit_id=t.unit_id
   WHERE t.org_id=p_org AND t.id=p_ticket AND t.reported_by_contact_id=p_contact) END,false)
$$;
-- A payment result goes only to the account that reported the payment. Nothing for a payment that staff recorded.
CREATE FUNCTION app.line_now_reported_by(p_org uuid,p_payment uuid) RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT p.submitted_by FROM (SELECT y.org_id,y.source,y.submitted_by FROM public.payments y WHERE y.id=p_payment OFFSET 0) p
  WHERE p.org_id=p_org AND p.source='tenant_portal'
$$;
-- Does the button of this message to a tenant lead to a page where they can read the matter? The app opens a payment on a lease that
-- runs or has ended, and a repair on a lease that runs. A repair stays with the lease it was reported on, also after a renewal.
CREATE FUNCTION app.line_now_opens(e app.b120_handoff_events) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT CASE WHEN e.kind IN ('payment_confirmed','payment_rejected') THEN EXISTS(SELECT 1 FROM public.payments p
    JOIN public.leases l ON l.org_id=p.org_id AND l.id=p.lease_id
    WHERE p.org_id=e.org_id AND p.id=e.source_id AND l.status IN ('pending_signature','active','ended'))
  WHEN e.kind IN ('visit_proposed','visit_agreed','visit_agreed_in_slots') THEN EXISTS(SELECT 1 FROM public.maintenance_tickets t
    JOIN public.leases l ON l.org_id=t.org_id AND l.id=t.lease_id
    WHERE t.org_id=e.org_id AND t.id=e.ticket_id AND l.status IN ('pending_signature','active'))
  ELSE true END
$$;
-- May LINE be asked for this person, by their part in the lease? Yes for everybody. Were it only for those who signed, this is
-- the one place to say so: then staff read the line instead.
CREATE FUNCTION app.line_now_writes_to(e app.b120_handoff_events,p_contact uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$ SELECT true $$;

-- Facts only: is the matter gone, is what the message asks for done, or isn't it this person's any more? Switches, consent
-- and LINE connections are no part of it. A visit that is only over isn't gone.
CREATE FUNCTION app.line_now_gone(p_claim uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE h app.b120_handoff_recipients; e app.b120_handoff_events; c public.contacts; v uuid; st record; v_today date;
BEGIN
 SELECT x.* INTO h FROM app.b120_handoff_deliveries d CROSS JOIN LATERAL (SELECT y.* FROM app.b120_handoff_recipients y WHERE y.id=d.recipient_id OFFSET 0) x
  WHERE d.claim_id=p_claim AND x.org_id=d.org_id;
 SELECT x.* INTO e FROM (SELECT y.* FROM app.b120_handoff_events y WHERE y.id=h.event_id OFFSET 0) x WHERE x.org_id=h.org_id;
 IF h.id IS NULL OR app.line_now_kind(e.kind)='inform' THEN RETURN false; END IF;
 SELECT * INTO c FROM public.contacts x WHERE x.org_id=h.org_id AND x.id=h.contact_id;
 -- Staff put a contact away and the lease still names it: a payment's result stays a matter they read a line about.
 IF NOT FOUND OR c.archived_at IS NOT NULL AND e.kind NOT IN ('payment_confirmed','payment_rejected') OR NOT (CASE h.persona WHEN 'tenant' THEN c.is_tenant WHEN 'owner' THEN c.is_owner ELSE c.is_vendor END) THEN RETURN true; END IF;
 -- A payment result stays the payer's matter while the lease names them, also when their join was cancelled and they have no account
 -- any more, and when somebody else's account is on this contact now: staff keep the line. Only of a payment that staff recorded
 -- nobody knows whose it was, so there another account is somebody else.
 IF NOT (e.kind IN ('payment_confirmed','payment_rejected') AND (c.user_id IS NULL
   OR app.line_now_reported_by(e.org_id,e.source_id) IS NOT NULL)) AND h.principal_id IS NOT NULL AND h.principal_id IS DISTINCT FROM (CASE h.persona WHEN 'vendor' THEN
   (SELECT a.user_id FROM app.b026_vendor_accounts a WHERE a.org_id=c.org_id AND a.contact_id=c.id) ELSE c.user_id END) THEN RETURN true; END IF;
 v_today:=(clock_timestamp() AT TIME ZONE (SELECT o.timezone FROM public.organizations o WHERE o.id=e.org_id))::date;

 IF e.kind IN ('payment_confirmed','payment_rejected') THEN
  RETURN NOT EXISTS(SELECT 1 FROM public.payments p WHERE p.org_id=e.org_id AND p.id=e.source_id AND p.payer_contact_id=c.id
    AND app.line_now_receiver(p.org_id,e.kind,p.lease_id,NULL,c.id) AND p.status::text=CASE e.kind WHEN 'payment_confirmed' THEN 'confirmed' ELSE 'rejected' END);
 ELSIF e.kind='dispatch_assigned' THEN
  RETURN NOT EXISTS(SELECT 1 FROM public.repair_vendor_jobs j JOIN public.maintenance_tickets t ON t.org_id=j.org_id AND t.id=j.ticket_id
   WHERE j.org_id=e.org_id AND j.id=e.source_id AND j.active AND j.revoked_at IS NULL AND j.expires_at>clock_timestamp()
    AND j.vendor_contact_id=c.id AND t.assigned_vendor_contact_id=c.id AND t.status NOT IN ('closed','cancelled')
    AND NOT EXISTS(SELECT 1 FROM app.b105_vendor_job_decisions x WHERE x.org_id=j.org_id AND x.vendor_job_id=j.id));
 ELSIF app.line_now_kind(e.kind)='now' THEN
  v:=app.b120_visit_of(e);
  IF v IS NULL OR app.line_now_changed(e.org_id,v) OR NOT EXISTS(SELECT 1 FROM app.b013_repair_appointments a
    JOIN public.repair_vendor_jobs j ON j.org_id=a.org_id AND j.id=a.repair_vendor_job_id
    JOIN public.maintenance_tickets t ON t.org_id=j.org_id AND t.id=j.ticket_id
   WHERE a.org_id=e.org_id AND a.id=v AND j.active AND j.revoked_at IS NULL AND j.expires_at>clock_timestamp()
    AND j.vendor_contact_id=t.assigned_vendor_contact_id AND t.status NOT IN ('closed','cancelled')
    AND CASE h.persona WHEN 'vendor' THEN j.vendor_contact_id=c.id ELSE app.line_now_receiver(t.org_id,e.kind,NULL,t.id,c.id) END) THEN RETURN true; END IF;
  SELECT * INTO st FROM app.b088_time_state(e.org_id,e.ticket_id);
  RETURN st.state IS DISTINCT FROM CASE e.kind WHEN 'visit_proposed' THEN 'question' ELSE 'agreed' END
   OR NOT app.line_now_same(e.org_id,v,st.appointment_id);
 ELSIF e.kind='repair_approval_requested' THEN
  RETURN NOT EXISTS(SELECT 1 FROM app.b013_estimate_versions x
   JOIN app.b013_estimate_heads eh ON eh.org_id=x.org_id AND eh.ticket_id=x.ticket_id AND eh.current_version_id=x.id
   JOIN public.property_owners po ON po.org_id=x.org_id AND po.id=x.designated_ownership_id AND po.owner_contact_id=c.id
   JOIN public.maintenance_tickets t ON t.org_id=x.org_id AND t.id=x.ticket_id
   WHERE x.org_id=e.org_id AND x.id=e.source_id AND x.requires_owner_decision AND t.status NOT IN ('closed','cancelled')
    AND po.effective_from<=v_today AND (po.effective_to IS NULL OR po.effective_to>v_today)
    AND NOT EXISTS(SELECT 1 FROM app.b013_estimate_decisions x2 WHERE x2.org_id=x.org_id AND x2.version_id=x.id)
    AND NOT EXISTS(SELECT 1 FROM app.b013_repair_emergencies x3 WHERE x3.org_id=x.org_id AND x3.version_id=x.id));
 ELSIF e.kind='vendor_case_reopened' THEN
  RETURN NOT EXISTS(SELECT 1 FROM public.repair_vendor_jobs j JOIN public.maintenance_tickets t ON t.org_id=j.org_id AND t.id=j.ticket_id
   JOIN app.b097_completions x ON x.org_id=e.org_id AND x.id=e.source_id
   WHERE j.org_id=e.org_id AND j.id=e.reopen_job_id AND j.active AND j.revoked_at IS NULL AND j.expires_at>clock_timestamp()
    AND j.vendor_contact_id=c.id AND t.assigned_vendor_contact_id=c.id AND t.status NOT IN ('closed','cancelled')
    AND NOT EXISTS(SELECT 1 FROM app.b013_repair_appointments a WHERE a.org_id=j.org_id AND a.ticket_id=j.ticket_id
     AND a.repair_vendor_job_id=j.id AND a.event_kind='vendor_proposed' AND a.occurred_at>=x.reopened_at));
 END IF;
 -- handover_published: until this tenant has replied to this version, or there is a newer one.
 RETURN NOT EXISTS(SELECT 1 FROM app.handover_versions x WHERE x.org_id=e.org_id AND x.id=e.source_id
   AND EXISTS(SELECT 1 FROM public.lease_parties lp WHERE lp.org_id=x.org_id AND lp.lease_id=x.lease_id AND lp.contact_id=c.id
    AND lp.role IN ('primary','co_tenant'))
   AND NOT EXISTS(SELECT 1 FROM app.handover_versions n WHERE n.org_id=x.org_id AND n.record_id=x.record_id AND n.revision>x.revision)
   AND NOT EXISTS(SELECT 1 FROM app.handover_replies r WHERE r.org_id=x.org_id AND r.version_id=x.id AND r.actor_kind='tenant'
    AND (r.actor_id=h.principal_id OR r.actor_id=c.user_id)));
END $$;

-- The same visit time again: does this person already have it ('already_told'), or is a message about it still open
-- ('already_open')? Told means that LINE accepted a message, or that the person made the time themselves. A different time,
-- a cancellation or a reopening in between ends that, and the person is told again.
CREATE FUNCTION app.line_now_told(p_claim uuid) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE h app.b120_handoff_recipients; e app.b120_handoff_events; v app.b013_repair_appointments; v_same uuid[]; v_told boolean; v_open boolean;
BEGIN
 SELECT x.* INTO h FROM app.b120_handoff_deliveries d CROSS JOIN LATERAL (SELECT y.* FROM app.b120_handoff_recipients y WHERE y.id=d.recipient_id OFFSET 0) x
  WHERE d.claim_id=p_claim AND x.org_id=d.org_id;
 SELECT x.* INTO e FROM (SELECT y.* FROM app.b120_handoff_events y WHERE y.id=h.event_id OFFSET 0) x WHERE x.org_id=h.org_id;
 SELECT * INTO v FROM app.b013_repair_appointments a WHERE a.org_id=e.org_id AND a.id=app.b120_visit_of(e);
 IF v.id IS NULL THEN RETURN NULL; END IF;
 SELECT array_agg(a.id) INTO v_same FROM app.b013_repair_appointments a WHERE a.org_id=v.org_id AND a.ticket_id=v.ticket_id
  AND a.event_kind='vendor_proposed' AND app.line_now_same(v.org_id,a.id,v.id)
  AND CASE WHEN (a.occurred_at,a.id)<(v.occurred_at,v.id) THEN NOT app.line_now_changed(v.org_id,a.id,v.occurred_at)
   ELSE NOT app.line_now_changed(v.org_id,v.id,a.occurred_at) END;
 -- Only rows whose own check is finished: of two that arrive together, the first one checked goes out.
 SELECT bool_or(d.status='sent'),bool_or(d.status='pending' AND d.checked AND d.close_at>clock_timestamp()) INTO v_told,v_open
  FROM (SELECT z.id,z.org_id,app.b120_visit_of(z) AS visit FROM app.b120_handoff_events z WHERE z.ticket_id=e.ticket_id
   AND app.line_now_kind(z.kind)='now' AND (z.kind='visit_proposed')=(e.kind='visit_proposed') OFFSET 0) x
  CROSS JOIN LATERAL (SELECT z.* FROM app.b120_handoff_recipients z WHERE z.event_id=x.id OFFSET 0) y
  CROSS JOIN LATERAL (SELECT z.* FROM app.b120_handoff_deliveries z WHERE z.org_id=y.org_id AND z.recipient_id=y.id OFFSET 0) d
  WHERE x.org_id=e.org_id AND y.org_id=x.org_id AND y.persona=h.persona AND y.contact_id=h.contact_id AND d.claim_id<>p_claim
   AND x.visit=ANY(v_same);
 IF e.kind<>'visit_proposed' THEN
  v_told:=coalesce(v_told,false)
   OR EXISTS(SELECT 1 FROM app.b095_time_agreements g WHERE g.org_id=e.org_id AND g.appointment_id=ANY(v_same) AND g.actor_kind='vendor')
   OR CASE h.persona WHEN 'tenant' THEN EXISTS(SELECT 1 FROM app.b088_time_responses r WHERE r.org_id=e.org_id
      AND r.appointment_id=ANY(v_same) AND r.response='accepted')
     ELSE EXISTS(SELECT 1 FROM app.b118_slot_agreements g WHERE g.org_id=e.org_id AND g.appointment_id=ANY(v_same)) END;
 END IF;
 RETURN CASE WHEN v_told THEN 'already_told' WHEN v_open THEN 'already_open' END;
END $$;

-- 3. The one list that decides the end -------------------------------------------------------------------------------------

-- Is this one of the messages of this file? Those that only inform keep their older way, except for their closing time.
CREATE FUNCTION app.line_now_claim(p_claim uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT EXISTS(SELECT 1 FROM (SELECT e.kind FROM app.b120_handoff_deliveries d
   CROSS JOIN LATERAL (SELECT x.org_id,x.event_id FROM app.b120_handoff_recipients x WHERE x.id=d.recipient_id OFFSET 0) h
   CROSS JOIN LATERAL (SELECT x.org_id,x.kind FROM app.b120_handoff_events x WHERE x.id=h.event_id OFFSET 0) e
  WHERE d.claim_id=p_claim AND h.org_id=d.org_id AND e.org_id=h.org_id OFFSET 0) w WHERE app.line_now_kind(w.kind)<>'inform')
$$;

-- The end an open message would get now. The first that fits counts. certain: it is written before close_at too.
-- asked: LINE may have the message. The staff line uses the same list.
CREATE FUNCTION app.line_now_end(p_claim uuid,OUT status text,OUT reason text,OUT certain boolean,OUT asked boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE d app.b120_handoff_deliveries; h app.b120_handoff_recipients; e app.b120_handoff_events; x app.b033_push_reservations;
 lk record; v_kind text; v_switch text; v_listed boolean; v_paid boolean; v_new boolean; v_line boolean; v_user uuid; v_archived boolean; v_by uuid; v_other boolean:=false; v_page boolean;
BEGIN
 -- Found by its number alone, as in app.line_now_waiting; the company is compared outside.
 SELECT * INTO STRICT d FROM app.b120_handoff_deliveries y WHERE y.claim_id=p_claim;
 SELECT z.* INTO STRICT h FROM (SELECT y.* FROM app.b120_handoff_recipients y WHERE y.id=d.recipient_id OFFSET 0) z WHERE z.org_id=d.org_id;
 SELECT z.* INTO STRICT e FROM (SELECT y.* FROM app.b120_handoff_events y WHERE y.id=h.event_id OFFSET 0) z WHERE z.org_id=h.org_id;
 SELECT z.* INTO x FROM (SELECT y.* FROM app.b033_push_reservations y WHERE y.claim_id=p_claim OFFSET 0) z WHERE z.org_id=d.org_id;
 v_kind:=app.line_now_kind(e.kind);
 -- A payment result of a company that sends LINE messages always ends with the message or with the staff line, unless the
 -- person said no. 'line_off': the messages were off when it was saved. Only then may the older Email of the result go out.
 v_paid:=e.kind IN ('payment_confirmed','payment_rejected');
 v_new:=NOT d.checked AND v_kind<>'inform';
 status:='suppressed'; certain:=true;
 asked:=coalesce(x.has_unknown OR x.status IN ('unknown','expired')
  OR (x.status='dispatching' AND x.started_at<=clock_timestamp()-interval '15 seconds'),false);
 -- 1. LINE's yes always wins.
 IF x.status='settled' THEN status:='sent'; RETURN; END IF;
 -- 2. The matter is gone or done, or it isn't this person's any more.
 IF app.line_now_gone(p_claim) THEN reason:='not_needed'; RETURN; END IF;
 IF v_paid THEN
  v_by:=app.line_now_reported_by(e.org_id,e.source_id);
  SELECT c.user_id,c.archived_at IS NOT NULL INTO v_user,v_archived FROM public.contacts c WHERE c.org_id=h.org_id AND c.id=h.contact_id;
  -- The contact is on somebody else's account now. What that person chose doesn't count for a payment they didn't report.
  v_other:=coalesce(v_by<>v_user,false);
 END IF;
 v_page:=app.line_now_opens(e);
 -- No page would open for a time from a phone call: silent, because they have just spoken with the tenant. If staff wrote down that
 -- they agreed it with somebody else (app.b088_staff_agree keeps both under one number), the line stays.
 IF e.kind='visit_agreed' AND NOT v_page AND NOT asked AND NOT EXISTS(SELECT 1 FROM app.b095_time_agreements g
   JOIN app.b088_visit_events v ON v.org_id=g.org_id AND v.ticket_id=g.ticket_id AND v.request_id=g.request_id AND v.reason='staff_recorded'
   WHERE g.org_id=e.org_id AND g.id=e.source_id AND v.actor_contact_id<>h.contact_id) THEN reason:='not_needed'; RETURN; END IF;
 IF h.persona<>'staff' THEN
  -- 3. The person said no. LINE's own setting is read on a live connection only: disconnecting sets it to no as well. The
  -- company's switch closes silently only what staff never read a line about, and never a payment result that was saved while it was on.
  IF NOT v_other AND NOT app.b120_category_allowed(d.org_id,h.persona,h.contact_id,h.preference_key) THEN reason:='turned_off'; RETURN; END IF;
  v_switch:=app.line_now_switch(d.org_id,h.persona,e.kind);
  IF v_paid AND v_new AND NOT d.before_release AND d.line_switch IS DISTINCT FROM 'on' THEN reason:='line_off'; RETURN; END IF;
  SELECT * INTO lk FROM app.line_now_link(d.org_id,h.contact_id,h.persona,e.admitted_at);
  IF lk.said_no AND NOT v_other THEN reason:='turned_off'; RETURN; END IF;
  IF v_switch='company' AND NOT asked AND d.held_reason IS NULL AND NOT v_paid THEN reason:='turned_off'; RETURN; END IF;
 END IF;
 -- 4. From before this release, or its Email was already filed.
 IF d.before_release OR d.status='email' THEN reason:='too_old'; RETURN; END IF;
 -- 5. What was known when the message was made. Asked once; a failure is repeated by the next run.
 v_listed:=app.line_now_listed(h.contact_id) AND app.line_now_writes_to(e,h.contact_id);
 IF v_new THEN
  IF d.line_switch IS DISTINCT FROM 'on' THEN reason:='turned_off'; RETURN; END IF;
  -- Somebody who uses the app but doesn't get LINE messages: staff read a line about a payment result, about the vendor's question
  -- and about a time the vendor picked. For a time from a phone call they have just spoken with the tenant. About somebody who
  -- hasn't joined the app, the repair page has its own sentence.
  v_line:=v_paid OR (e.kind IN ('visit_proposed','visit_agreed_in_slots') AND h.principal_id IS NOT NULL) OR (e.kind='visit_agreed' AND NOT v_page);
  IF NOT v_listed AND NOT v_line THEN reason:='not_allowed'; RETURN; END IF;
  IF lk.link_id IS NULL AND NOT v_line THEN reason:='not_connected'; RETURN; END IF;
  reason:=app.line_now_told(p_claim);
  IF reason IS NOT NULL THEN RETURN; END IF;
 END IF;
 -- 6. It only informs.
 IF v_kind='inform' THEN reason:='too_old'; certain:=false; RETURN; END IF;
 -- 7 and 8. Staff read a line. It is certain now if the company turned the messages off, if this person can't be reached
 -- any more (also because it isn't their account now, staff put the contact away, or no page would open), or if LINE isn't asked about this kind. While our own switch is off nothing is known about reaching anybody.
 status:='withheld';
 reason:=CASE WHEN asked THEN 'line_unknown' ELSE 'line_not_sent' END;
 certain:=v_kind='ask' OR (v_new AND NOT v_listed) OR v_switch='company' OR coalesce(x.status='expired',false)
  OR (v_switch='on' AND v_listed AND lk.reachable IS NOT TRUE)
  OR v_other OR NOT v_page OR (v_paid AND (v_archived OR (h.principal_id IS NOT NULL AND h.principal_id IS DISTINCT FROM v_user)));
END $$;

-- Writes an end down. A place at LINE that was never used is given back. One that LINE may have used stays counted. The
-- caller holds the row.
CREATE FUNCTION app.line_now_write(p_claim uuid,p_status text,p_reason text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE x app.b033_push_reservations;
BEGIN
 SELECT * INTO x FROM app.b033_push_reservations y WHERE y.claim_id=p_claim FOR UPDATE;
 IF x.status='reserved' AND NOT x.has_unknown THEN
  UPDATE app.b033_org_push_budgets SET reserved=reserved-1
   WHERE org_id=x.org_id AND line_channel_id=x.line_channel_id AND period_month=x.period_month;
  UPDATE public.line_push_usage SET reserved_count=reserved_count-1,updated_at=now()
   WHERE line_channel_id=x.line_channel_id AND period_month=x.period_month;
  UPDATE app.b033_push_reservations SET status='released',completed_at=clock_timestamp(),owner_token=NULL WHERE claim_id=p_claim;
 ELSIF x.status IN ('reserved','dispatching','unknown') THEN
  UPDATE app.b033_push_reservations SET status='expired',has_unknown=true,completed_at=clock_timestamp(),owner_token=NULL WHERE claim_id=p_claim;
 END IF;
 IF x.status IS DISTINCT FROM 'settled' THEN
  UPDATE public.deliveries SET status='failed',counts_toward_quota=false,
    error=CASE WHEN x.status IN ('dispatching','unknown','expired') OR x.has_unknown THEN 'line_unknown_possible_duplicate' ELSE 'line_failed' END
   WHERE org_id=x.org_id AND b033_claim_id=p_claim AND channel='line' AND status='queued';
 END IF;
 DELETE FROM app.line_now_texts WHERE claim_id=p_claim;
 UPDATE app.b120_handoff_deliveries SET status=p_status,reason=CASE WHEN p_status<>'sent' THEN p_reason END,checked=true,looked_at=clock_timestamp()
  WHERE claim_id=p_claim AND app.b120_handoff_deliveries.status IN ('pending','email');
END $$;

-- 4. At the save ---------------------------------------------------------------------------------------------------------

-- Runs when the save commits, so that it sees everything the save wrote. A failure here never fails the save: the message
-- stays unchecked, nothing goes out, and the next run asks again. Two saves about one repair wait for each other.
CREATE FUNCTION app.line_now_saved() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='2s' AS $$
DECLARE v record; v_ticket uuid;
BEGIN
 BEGIN
  IF NOT app.line_now_claim(NEW.claim_id) THEN RETURN NULL; END IF;
  SELECT e.ticket_id INTO v_ticket FROM (SELECT y.org_id,y.event_id FROM app.b120_handoff_recipients y WHERE y.id=NEW.recipient_id OFFSET 0) h
   CROSS JOIN LATERAL (SELECT y.org_id,y.ticket_id FROM app.b120_handoff_events y WHERE y.id=h.event_id OFFSET 0) e WHERE h.org_id=NEW.org_id AND e.org_id=h.org_id;
  IF v_ticket IS NOT NULL THEN PERFORM pg_advisory_xact_lock(hashtextextended(v_ticket::text,34)); END IF;
  PERFORM 1 FROM app.b120_handoff_deliveries d WHERE d.claim_id=NEW.claim_id AND d.status='pending' AND NOT d.checked FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT * INTO v FROM app.line_now_end(NEW.claim_id);
  IF v.certain THEN PERFORM app.line_now_write(NEW.claim_id,v.status,v.reason);
  ELSE UPDATE app.b120_handoff_deliveries SET checked=true WHERE claim_id=NEW.claim_id; END IF;
 EXCEPTION WHEN query_canceled OR OTHERS THEN RAISE LOG 'line_now_check_skip sqlstate=%',SQLSTATE;
 END;
 RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER line_now_saved AFTER INSERT ON app.b120_handoff_deliveries
 DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION app.line_now_saved();

-- The open messages with what they are about. Each one finds its person and its event by their numbers, one after the other
-- (OFFSET 0 keeps the steps apart). So the work grows with the number of open messages, whatever the statistics of the tables say.
-- The company is compared outside: beside the number it would let the planner read every event of the company for each message.
CREATE VIEW app.line_now_waiting AS
 SELECT d.claim_id,d.org_id,d.close_at,d.checked,d.before_release,d.first_request_at,d.next_try_at,d.limited_at,d.looked_at,
  h.contact_id,h.persona,e.kind,e.source_table,e.source_id,e.ticket_id,e.admitted_at
 FROM app.b120_handoff_deliveries d
 CROSS JOIN LATERAL (SELECT x.org_id,x.contact_id,x.persona,x.event_id FROM app.b120_handoff_recipients x
  WHERE x.id=d.recipient_id OFFSET 0) h
 CROSS JOIN LATERAL (SELECT x.org_id,x.kind,x.source_table,x.source_id,x.ticket_id,x.admitted_at FROM app.b120_handoff_events x
  WHERE x.id=h.event_id OFFSET 0) e
 WHERE (d.status||'')='pending' AND h.org_id=d.org_id AND e.org_id=h.org_id;
REVOKE ALL ON app.line_now_waiting FROM PUBLIC,anon,authenticated,service_role;

-- A save that changes a visit, a job or a payment closes the older open messages about it, also while a request is on its
-- way. If it can't, the next run does: what was recorded after the message still says so.
CREATE FUNCTION app.line_now_overtaken() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='1s' AS $$
DECLARE v_row jsonb:=to_jsonb(NEW); v_org uuid:=(to_jsonb(NEW)->>'org_id')::uuid; v_about uuid; v_claims uuid[]; v_claim uuid;
BEGIN
 -- This runs inside a person's save. It starts from what was saved, so it reads a few rows, however many messages wait.
 IF TG_TABLE_NAME='payments' THEN
  v_about:=(v_row->>'id')::uuid;
  SELECT array_agg(d.claim_id ORDER BY d.claim_id) INTO v_claims
   FROM (SELECT x.id,x.org_id,x.kind,x.source_table FROM app.b120_handoff_events x WHERE x.source_id=v_about OFFSET 0) e
   CROSS JOIN LATERAL (SELECT x.id,x.org_id FROM app.b120_handoff_recipients x WHERE x.event_id=e.id OFFSET 0) h
   CROSS JOIN LATERAL (SELECT x.* FROM app.b120_handoff_deliveries x WHERE x.org_id=h.org_id AND x.recipient_id=h.id OFFSET 0) d
   WHERE e.org_id=v_org AND e.source_table='payments' AND h.org_id=e.org_id AND d.status='pending' AND app.line_now_kind(e.kind)='now';
 ELSE
  v_about:=CASE TG_TABLE_NAME WHEN 'maintenance_tickets' THEN (v_row->>'id')::uuid ELSE (v_row->>'ticket_id')::uuid END;
  SELECT array_agg(d.claim_id ORDER BY d.claim_id) INTO v_claims
   FROM (SELECT x.id,x.org_id,x.kind FROM app.b120_handoff_events x WHERE x.ticket_id=v_about OFFSET 0) e
   CROSS JOIN LATERAL (SELECT x.id,x.org_id FROM app.b120_handoff_recipients x WHERE x.event_id=e.id OFFSET 0) h
   CROSS JOIN LATERAL (SELECT x.* FROM app.b120_handoff_deliveries x WHERE x.org_id=h.org_id AND x.recipient_id=h.id OFFSET 0) d
   WHERE e.org_id=v_org AND h.org_id=e.org_id AND d.status='pending' AND app.line_now_kind(e.kind)='now';
 END IF;
 FOREACH v_claim IN ARRAY coalesce(v_claims,'{}') LOOP
  BEGIN
   PERFORM pg_advisory_xact_lock(hashtextextended(v_claim::text,33));
   PERFORM 1 FROM app.b120_handoff_deliveries d WHERE d.claim_id=v_claim AND d.status='pending' FOR UPDATE;
   IF FOUND AND NOT EXISTS(SELECT 1 FROM app.b033_push_reservations x WHERE x.claim_id=v_claim AND x.status='settled')
    AND app.line_now_gone(v_claim) THEN PERFORM app.line_now_write(v_claim,'suppressed','not_needed'); END IF;
  EXCEPTION WHEN query_canceled OR OTHERS THEN RAISE LOG 'line_now_overtaken_skip sqlstate=%',SQLSTATE;
  END;
 END LOOP;
 RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER line_now_overtaken AFTER INSERT ON app.b013_repair_appointments
 DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION app.line_now_overtaken();
CREATE CONSTRAINT TRIGGER line_now_overtaken AFTER INSERT ON app.b088_time_responses
 DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION app.line_now_overtaken();
CREATE CONSTRAINT TRIGGER line_now_overtaken AFTER INSERT ON app.b088_visit_events
 DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION app.line_now_overtaken();
CREATE CONSTRAINT TRIGGER line_now_overtaken AFTER INSERT ON app.b095_time_agreements
 DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION app.line_now_overtaken();
CREATE CONSTRAINT TRIGGER line_now_overtaken AFTER INSERT ON app.b118_slot_agreements
 DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION app.line_now_overtaken();
CREATE CONSTRAINT TRIGGER line_now_overtaken AFTER INSERT ON app.b105_vendor_job_decisions
 DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION app.line_now_overtaken();
CREATE CONSTRAINT TRIGGER line_now_overtaken AFTER UPDATE OF reopened_at ON app.b097_completions
 DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.reopened_at IS DISTINCT FROM OLD.reopened_at) EXECUTE FUNCTION app.line_now_overtaken();
CREATE CONSTRAINT TRIGGER line_now_overtaken AFTER UPDATE OF active,revoked_at,vendor_contact_id ON public.repair_vendor_jobs
 DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION app.line_now_overtaken();
CREATE CONSTRAINT TRIGGER line_now_overtaken AFTER UPDATE OF status,assigned_vendor_contact_id ON public.maintenance_tickets
 DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION app.line_now_overtaken();
CREATE CONSTRAINT TRIGGER line_now_overtaken AFTER UPDATE OF status ON public.payments
 DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.status IS DISTINCT FROM OLD.status) EXECUTE FUNCTION app.line_now_overtaken();

-- What was sent isn't kept longer than the connection it was sent to.
CREATE FUNCTION app.line_now_unlinked() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 DELETE FROM app.line_now_texts WHERE link_id=NEW.id;
 RETURN NULL;
END $$;
CREATE TRIGGER line_now_unlinked AFTER UPDATE ON public.line_account_links FOR EACH ROW
 WHEN (NEW.status IS DISTINCT FROM 'linked' OR NEW.unlinked_at IS NOT NULL OR NEW.contact_id IS DISTINCT FROM OLD.contact_id
  OR NEW.login_identity_id IS DISTINCT FROM OLD.login_identity_id OR NEW.linked_at IS DISTINCT FROM OLD.linked_at)
 EXECUTE FUNCTION app.line_now_unlinked();

-- A cancelled join ends its open messages by itself (app.plt77_drop_notices) and gives back a place that was never used.
-- One that LINE may have used ends here with the message and stays counted. A late yes still counts.
-- A payment result usually has its end already (app.line_now_account_off, below). If a run held it at that moment, it gets the
-- end that was decided there here, in the same transaction: now the cancelling holds the message.
CREATE FUNCTION app.line_now_left() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE v record;
BEGIN
 BEGIN
  IF strpos(coalesce(current_setting('app.line_now_left',true),''),NEW.claim_id::text)>0 THEN
   SELECT * INTO v FROM app.line_now_end(NEW.claim_id);
   IF v.status IN ('sent','withheld') THEN
    IF EXISTS(SELECT 1 FROM app.b033_push_reservations x WHERE x.claim_id=NEW.claim_id AND x.status='dispatching') THEN v.reason:='line_unknown'; END IF;
    PERFORM app.line_now_write(NEW.claim_id,v.status,v.reason);
    UPDATE app.b120_handoff_deliveries SET status=v.status,reason=CASE WHEN v.status<>'sent' THEN v.reason END,checked=true,looked_at=clock_timestamp()
     WHERE claim_id=NEW.claim_id;
    RETURN NULL;
   END IF;
  END IF;
  IF app.line_now_claim(NEW.claim_id) THEN
   UPDATE app.b033_push_reservations SET status='expired',has_unknown=true,completed_at=clock_timestamp(),owner_token=NULL
    WHERE claim_id=NEW.claim_id AND status IN ('dispatching','unknown'); END IF;
 EXCEPTION WHEN query_canceled OR OTHERS THEN RAISE LOG 'line_now_left_skip sqlstate=%',SQLSTATE;
 END;
 RETURN NULL;
END $$;
CREATE TRIGGER line_now_left AFTER UPDATE OF status ON app.b120_handoff_deliveries FOR EACH ROW
 WHEN (NEW.reason='join_cancelled' AND OLD.status='pending') EXECUTE FUNCTION app.line_now_left();

-- The account goes off the contact when a join is cancelled. A payment result that still waits gets its end here, before the
-- person's settings and connection are taken away: LINE isn't asked any more, and staff read the line. Every other end is
-- written by app.plt77_drop_notices, right after this.
CREATE FUNCTION app.line_now_account_off() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE r record; v record; v_held boolean;
BEGIN
 FOR r IN SELECT w.claim_id FROM app.line_now_waiting w WHERE w.org_id=NEW.org_id AND w.contact_id=NEW.id AND w.kind IN ('payment_confirmed','payment_rejected')
  ORDER BY w.claim_id LOOP
  BEGIN
   -- A run may hold the message now. This waits for nobody: it only notes for this transaction that the message ends with the
   -- staff line. Whether the person said no can still be read here, and not any more when the connection is gone. If the message
   -- is free when the cancelling closes the others, app.line_now_left writes the end. If it is still held, the next run does.
   v_held:=NOT pg_try_advisory_xact_lock(hashtextextended(r.claim_id::text,33));
   IF NOT v_held THEN
    PERFORM 1 FROM app.b120_handoff_deliveries d WHERE d.claim_id=r.claim_id AND d.status='pending' FOR UPDATE SKIP LOCKED;
    v_held:=NOT FOUND;
   END IF;
   SELECT * INTO v FROM app.line_now_end(r.claim_id);
   IF v_held AND v.certain AND v.status='withheld' THEN
    PERFORM set_config('app.line_now_left',concat_ws(' ',nullif(current_setting('app.line_now_left',true),''),r.claim_id),true);
   ELSIF NOT v_held AND v.certain AND v.status IN ('sent','withheld') THEN
    -- A request that is on its way may arrive. A late yes from LINE still counts.
    PERFORM app.line_now_write(r.claim_id,v.status,CASE WHEN EXISTS(SELECT 1 FROM app.b033_push_reservations x WHERE x.claim_id=r.claim_id AND x.status='dispatching')
     THEN 'line_unknown' ELSE v.reason END);
   END IF;
  EXCEPTION WHEN query_canceled OR OTHERS THEN RAISE LOG 'line_now_account_off_skip sqlstate=%',SQLSTATE;
  END;
 END LOOP;
 RETURN NULL;
END $$;
CREATE TRIGGER line_now_account_off AFTER UPDATE OF user_id ON public.contacts FOR EACH ROW
 WHEN (OLD.user_id IS NOT NULL AND NEW.user_id IS DISTINCT FROM OLD.user_id) EXECUTE FUNCTION app.line_now_account_off();

-- 5. The run: close, then send ----------------------------------------------------------------------------------------------

-- One cheap question before anything else: is there an open message, one that is over by time, or an old text to delete?
CREATE FUNCTION app.line_now_due() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT EXISTS(SELECT 1 FROM app.b120_handoff_deliveries d WHERE (d.status||'')='pending' AND d.close_at<=clock_timestamp())
  OR EXISTS(SELECT 1 FROM (SELECT x.kind FROM app.line_now_waiting x OFFSET 0) w WHERE app.line_now_kind(w.kind)<>'inform')
  OR EXISTS(SELECT 1 FROM app.line_now_texts t WHERE t.stored_at<=clock_timestamp()-interval '24 hours')
$$;

-- Writes the ends down: first of what is past close_at, then of open messages whose end is certain, longest unseen first.
-- Never sends. Runs with every switch off, for every company and kind. p_hold: the app's own reason why it can't send now
-- ('switch' or 'settings'); it is noted on what stays open, and staff read the line. One bad row doesn't stop the others.
CREATE FUNCTION app.line_now_close(p_limit integer DEFAULT 200,p_hold text DEFAULT NULL,p_org uuid DEFAULT NULL) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='1s' AS $$
DECLARE r record; v record; v_n integer:=0;
BEGIN
 IF p_hold IS NOT NULL AND p_hold NOT IN ('switch','settings') THEN RAISE EXCEPTION 'line now hold' USING ERRCODE='22023'; END IF;
 DELETE FROM app.line_now_texts WHERE stored_at<=clock_timestamp()-interval '24 hours';
 FOR r IN SELECT w.* FROM (SELECT x.*,x.close_at<=clock_timestamp() AS over FROM app.line_now_waiting x WHERE p_org IS NULL OR x.org_id=p_org OFFSET 0) w
  WHERE w.over OR app.line_now_kind(w.kind)<>'inform'
  ORDER BY w.over DESC,CASE WHEN w.over THEN w.close_at END,w.looked_at NULLS FIRST,w.claim_id
  LIMIT greatest(1,least(coalesce(p_limit,200),500)) LOOP
  BEGIN
   CONTINUE WHEN NOT pg_try_advisory_xact_lock(hashtextextended(r.claim_id::text,33));
   PERFORM 1 FROM app.b120_handoff_deliveries d WHERE d.claim_id=r.claim_id AND d.status='pending' FOR UPDATE SKIP LOCKED;
   CONTINUE WHEN NOT FOUND;
   -- LINE can still answer this one.
   CONTINUE WHEN EXISTS(SELECT 1 FROM app.b033_push_reservations x WHERE x.claim_id=r.claim_id AND x.status='dispatching'
    AND x.started_at>clock_timestamp()-interval '15 seconds');
   SELECT * INTO v FROM app.line_now_end(r.claim_id);
   IF v.certain OR r.close_at<=clock_timestamp() THEN
    PERFORM app.line_now_write(r.claim_id,v.status,v.reason);
    v_n:=v_n+1;
   ELSE
    UPDATE app.b120_handoff_deliveries SET checked=true,looked_at=clock_timestamp(),
      held_reason=coalesce(p_hold,CASE WHEN app.line_now_switch(r.org_id,r.persona,r.kind)<>'on' THEN 'switch'
       WHEN NOT app.line_now_listed(r.contact_id) THEN 'not_listed' END,held_reason)
     WHERE claim_id=r.claim_id;
   END IF;
  EXCEPTION WHEN query_canceled OR OTHERS THEN
   RAISE LOG 'line_now_close_skip sqlstate=%',SQLSTATE;
   BEGIN
    -- Its own check raises an error every time. When its time is over it still ends, with the line.
    UPDATE app.b120_handoff_deliveries d SET looked_at=clock_timestamp(),
      status=CASE WHEN d.close_at<=clock_timestamp() THEN 'withheld' ELSE d.status END,
      reason=CASE WHEN d.close_at<=clock_timestamp() THEN CASE WHEN EXISTS(SELECT 1 FROM app.b033_push_reservations x WHERE x.claim_id=d.claim_id
       AND (x.has_unknown OR x.status IN ('dispatching','unknown','expired'))) THEN 'line_unknown' ELSE 'line_not_sent' END ELSE d.reason END
     WHERE d.claim_id=r.claim_id AND d.status='pending';
   EXCEPTION WHEN query_canceled OR OTHERS THEN RAISE LOG 'line_now_close_failed sqlstate=%',SQLSTATE;
   END;
  END;
 END LOOP;
 RETURN v_n;
END $$;

-- The company turned something off: its messages end now, so that turning it on again sends none of them.
CREATE FUNCTION app.line_now_company_switch() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 BEGIN
  IF EXISTS(SELECT 1 FROM app.b120_handoff_deliveries d WHERE d.org_id=NEW.id AND (d.status||'')='pending') THEN
   PERFORM app.line_now_close(200,NULL,NEW.id); END IF;
 EXCEPTION WHEN query_canceled OR OTHERS THEN RAISE LOG 'line_now_company_switch_skip sqlstate=%',SQLSTATE;
 END;
 RETURN NULL;
END $$;
CREATE TRIGGER line_now_company_switch AFTER UPDATE OF feature_flags ON public.organizations FOR EACH ROW
 WHEN (NEW.feature_flags IS DISTINCT FROM OLD.feature_flags) EXECUTE FUNCTION app.line_now_company_switch();

-- What to send now: nearest close_at first, but whatever LINE answered with "too many" comes after all others, the one that
-- has waited longest first. needs_place: false for a repeat whose place is still counted.
CREATE FUNCTION app.line_now_next(p_limit integer DEFAULT 200)
RETURNS TABLE(claim_id uuid,org_id uuid,contact_id uuid,channel_id uuid,needs_place boolean)
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT w.claim_id,w.org_id,w.contact_id,o.channel_id,w.needs_place
 FROM (SELECT y.*,x.claim_id IS NULL OR x.status='released' AS needs_place FROM app.line_now_waiting y
   LEFT JOIN LATERAL (SELECT z.* FROM app.b033_push_reservations z WHERE z.claim_id=y.claim_id OFFSET 0) x ON x.org_id=y.org_id
  WHERE y.checked AND NOT y.before_release AND y.close_at>clock_timestamp() AND (y.next_try_at IS NULL OR y.next_try_at<=clock_timestamp())
   AND coalesce(x.attempt_count,0)<6 AND NOT coalesce(x.status='dispatching' AND x.started_at>clock_timestamp()-interval '15 seconds',false)
   AND app.line_now_kind(y.kind)='now'
  ORDER BY y.limited_at NULLS FIRST,y.close_at,y.claim_id LIMIT greatest(1,least(coalesce(p_limit,200),500))) w
 LEFT JOIN LATERAL app.line_now_link(w.org_id,w.contact_id,w.persona,w.admitted_at) o ON true
 ORDER BY w.limited_at NULLS FIRST,w.close_at,w.claim_id
$$;

-- The messages of one thing that was just saved, before their first request. The company comes from the message itself.
CREATE FUNCTION app.line_now_of(p_source text,p_id uuid) RETURNS TABLE(claim_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 -- It starts from what was saved, as app.line_now_overtaken does.
 SELECT d.claim_id
 FROM (SELECT p.org_id,'payments'::text AS source_table,p.id AS source_id FROM public.payments p WHERE p_source='payment' AND p.id=p_id
  UNION ALL SELECT j.org_id,'repair_vendor_jobs',j.id FROM public.repair_vendor_jobs j WHERE p_source='vendor_job' AND j.id=p_id
  UNION ALL SELECT a.org_id,'b013_repair_appointments',a.id FROM app.b013_repair_appointments a WHERE p_source='visit' AND a.id=p_id
  UNION ALL SELECT r.org_id,'b088_time_responses',r.id FROM app.b088_time_responses r WHERE p_source='visit' AND r.appointment_id=p_id
  UNION ALL SELECT g.org_id,'b095_time_agreements',g.id FROM app.b095_time_agreements g WHERE p_source='visit' AND g.appointment_id=p_id
  UNION ALL SELECT g.org_id,'b118_slot_agreements',g.id FROM app.b118_slot_agreements g WHERE p_source='visit' AND g.appointment_id=p_id) s
 CROSS JOIN LATERAL (SELECT x.id,x.org_id,x.kind,x.source_table,x.admitted_at FROM app.b120_handoff_events x
  WHERE x.source_id=s.source_id OFFSET 0) e
 CROSS JOIN LATERAL (SELECT x.id,x.org_id FROM app.b120_handoff_recipients x WHERE x.event_id=e.id OFFSET 0) h
 CROSS JOIN LATERAL (SELECT x.* FROM app.b120_handoff_deliveries x WHERE x.org_id=h.org_id AND x.recipient_id=h.id OFFSET 0) d
 WHERE e.org_id=s.org_id AND e.source_table=s.source_table AND h.org_id=e.org_id AND d.status='pending' AND d.checked AND d.first_request_at IS NULL AND d.next_try_at IS NULL AND d.close_at>clock_timestamp()
  AND app.line_now_kind(e.kind)='now'
 ORDER BY e.admitted_at,d.claim_id LIMIT 25
$$;

-- Notes why messages wait. From then on staff read a line.
CREATE FUNCTION app.line_now_hold(p_claims uuid[],p_reason text) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='1s' AS $$
 UPDATE app.b120_handoff_deliveries SET held_reason=p_reason
 WHERE claim_id=ANY(p_claims) AND status='pending' AND checked AND close_at>clock_timestamp() AND app.line_now_claim(claim_id)
$$;

-- May this message go out now? Under its lock, before the text is made and again before the request. Whatever is certain is
-- written here. 'first': nothing was sent yet. 'again': send exactly what is stored.
CREATE FUNCTION app.line_now_look(p_claim uuid,p_env_v2 boolean) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='2s' AS $$
DECLARE d app.b120_handoff_deliveries; h app.b120_handoff_recipients; e app.b120_handoff_events; x app.b033_push_reservations; v record; v_hold text;
BEGIN
 PERFORM pg_advisory_xact_lock(hashtextextended(p_claim::text,33));
 SELECT * INTO d FROM app.b120_handoff_deliveries y WHERE y.claim_id=p_claim FOR UPDATE;
 IF NOT FOUND OR d.status<>'pending' THEN RETURN 'ended'; END IF;
 SELECT * INTO STRICT h FROM app.b120_handoff_recipients y WHERE y.org_id=d.org_id AND y.id=d.recipient_id;
 SELECT * INTO STRICT e FROM app.b120_handoff_events y WHERE y.org_id=h.org_id AND y.id=h.event_id;
 IF app.line_now_kind(e.kind)<>'now' THEN RETURN 'later'; END IF;
 PERFORM set_config('app.b120_env_v2',coalesce(p_env_v2,false)::text,true),
  set_config('app.active_org_id',coalesce(nullif(current_setting('app.active_org_id',true),''),d.org_id::text),true);
 SELECT * INTO x FROM app.b033_push_reservations y WHERE y.claim_id=p_claim FOR UPDATE;
 IF x.status='dispatching' AND x.started_at>clock_timestamp()-interval '15 seconds' THEN RETURN 'busy'; END IF;
 SELECT * INTO v FROM app.line_now_end(p_claim);
 IF v.certain OR d.close_at<=clock_timestamp() THEN PERFORM app.line_now_write(p_claim,v.status,v.reason); RETURN 'ended'; END IF;
 UPDATE app.b120_handoff_deliveries SET checked=true,looked_at=clock_timestamp() WHERE claim_id=p_claim;
 v_hold:=CASE WHEN app.line_now_switch(d.org_id,h.persona,e.kind)<>'on' THEN 'switch' WHEN NOT app.line_now_listed(h.contact_id) THEN 'not_listed'
  WHEN app.b120_line_authorized(d.org_id,h.id,p_claim,p_env_v2) IS NOT TRUE THEN 'switch' END;
 IF v_hold IS NOT NULL THEN UPDATE app.b120_handoff_deliveries SET held_reason=v_hold WHERE claim_id=p_claim; RETURN 'held'; END IF;
 IF d.next_try_at>clock_timestamp() OR x.attempt_count>=6 THEN RETURN 'later'; END IF;
 IF EXISTS(SELECT 1 FROM app.line_now_texts t WHERE t.claim_id=p_claim) THEN RETURN 'again'; END IF;
 -- LINE may have it, and what was sent isn't here any more: it can't be asked again.
 IF v.asked THEN PERFORM app.line_now_write(p_claim,v.status,v.reason); RETURN 'ended'; END IF;
 RETURN 'first';
END $$;

-- Look, and hand out what the app needs: whom it is for, and for a repeat the stored request.
CREATE FUNCTION app.line_now_prepare(p_claim uuid,p_env_v2 boolean)
RETURNS TABLE(state text,org_id uuid,recipient_id uuid,kind text,persona text,contact_id uuid,link_id uuid,channel_id uuid,sealed text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='2s' AS $$
#variable_conflict use_column
DECLARE v_state text:=app.line_now_look(p_claim,p_env_v2);
BEGIN
 RETURN QUERY SELECT v_state,d.org_id,h.id,e.kind,h.persona,h.contact_id,l.link_id,l.channel_id,t.sealed
  FROM (SELECT y.claim_id,y.org_id,y.recipient_id FROM app.b120_handoff_deliveries y WHERE y.claim_id=p_claim OFFSET 0) d
  CROSS JOIN LATERAL (SELECT y.id,y.org_id,y.event_id,y.persona,y.contact_id FROM app.b120_handoff_recipients y WHERE y.id=d.recipient_id OFFSET 0) h
  CROSS JOIN LATERAL (SELECT y.org_id,y.kind,y.admitted_at FROM app.b120_handoff_events y WHERE y.id=h.event_id OFFSET 0) e
  LEFT JOIN LATERAL app.line_now_link(d.org_id,h.contact_id,h.persona,e.admitted_at) l ON v_state IN ('first','again')
  LEFT JOIN LATERAL (SELECT y.sealed FROM app.line_now_texts y WHERE y.claim_id=d.claim_id OFFSET 0) t ON v_state='again'
  WHERE h.org_id=d.org_id AND e.org_id=h.org_id;
END $$;

-- Everything in one transaction just before the request: look again, take a place, write down that a request leaves and
-- what it contains. 'go': the app may ask LINE, with the message's own key. No place: which limit it was.
CREATE FUNCTION app.line_now_start(p_claim uuid,p_token uuid,p_limit integer,p_env_v2 boolean,p_link uuid,p_sealed text) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='2s' AS $$
DECLARE d app.b120_handoff_deliveries; h app.b120_handoff_recipients; e app.b120_handoff_events; lk record; rv record; v_state text; v_hold text; v_total integer;
BEGIN
 IF p_token IS NULL THEN RAISE EXCEPTION 'line now token' USING ERRCODE='22023'; END IF;
 -- A join that is being cancelled holds the person. Wait for it first, then look: nothing goes to that account afterwards.
 PERFORM 1 FROM public.contacts c WHERE c.id=(SELECT x.contact_id FROM app.b120_handoff_deliveries y JOIN app.b120_handoff_recipients x ON x.org_id=y.org_id AND x.id=y.recipient_id
  WHERE y.claim_id=p_claim) FOR KEY SHARE;
 v_state:=app.line_now_look(p_claim,p_env_v2);
 IF v_state NOT IN ('first','again') THEN RETURN v_state; END IF;
 SELECT * INTO d FROM app.b120_handoff_deliveries y WHERE y.claim_id=p_claim;
 SELECT * INTO h FROM app.b120_handoff_recipients y WHERE y.org_id=d.org_id AND y.id=d.recipient_id;
 SELECT * INTO e FROM app.b120_handoff_events y WHERE y.org_id=h.org_id AND y.id=h.event_id;
 SELECT * INTO lk FROM app.line_now_link(d.org_id,h.contact_id,h.persona,e.admitted_at);
 -- The connection or the message changed since the text was made. The next run starts from there.
 IF d.notification_id IS NULL OR lk.link_id IS DISTINCT FROM p_link OR (v_state='first' AND p_sealed IS NULL) THEN RETURN 'later'; END IF;
 SELECT * INTO rv FROM app.b033_push_reserve(lk.channel_id,p_claim,d.org_id,d.notification_id,p_limit);
 IF rv.status IS NULL THEN
  SELECT u.pushed_count+u.reserved_count INTO v_total FROM public.line_push_usage u
   WHERE u.line_channel_id=lk.channel_id AND u.period_month=date_trunc('month',clock_timestamp() AT TIME ZONE 'Asia/Taipei')::date;
  v_hold:=CASE WHEN v_total>=p_limit THEN 'month_limit' WHEN v_total IS NULL THEN 'budget' ELSE 'day_limit' END;
  IF v_hold='month_limit' THEN
   PERFORM app.b033_quota_alert_once(lk.channel_id,date_trunc('month',clock_timestamp() AT TIME ZONE 'Asia/Taipei')::date); END IF;
 ELSIF rv.status='line_budget' THEN v_hold:='budget';
 END IF;
 IF v_hold IS NOT NULL THEN UPDATE app.b120_handoff_deliveries SET held_reason=v_hold WHERE claim_id=p_claim; RETURN v_hold; END IF;
 IF rv.pushed_count+rv.reserved_count>=p_limit THEN PERFORM app.b033_quota_alert_once(lk.channel_id,rv.period_month); END IF;
 v_state:=app.b033_push_start(p_claim,p_token);
 IF v_state<>'dispatching' THEN RETURN CASE v_state WHEN 'busy' THEN 'busy' ELSE 'later' END; END IF;
 INSERT INTO public.deliveries(org_id,notification_id,recipient_contact_id,line_account_link_id,line_channel_id,channel,provider,status,error,counts_toward_quota,b033_claim_id)
  VALUES(d.org_id,d.notification_id,h.contact_id,p_link,lk.channel_id,'line','line_captured','queued','line_dispatching',false,p_claim)
  ON CONFLICT(b033_claim_id,channel) WHERE b033_claim_id IS NOT NULL DO UPDATE SET status='queued',error='line_dispatching',counts_toward_quota=false;
 INSERT INTO app.line_now_texts(claim_id,link_id,sealed) SELECT p_claim,p_link,p_sealed WHERE p_sealed IS NOT NULL ON CONFLICT(claim_id) DO NOTHING;
 RETURN 'go';
END $$;

-- What was stored for a repeat can't be read. LINE may have the message, so no other request is made and it ends here.
CREATE FUNCTION app.line_now_unreadable(p_claim uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='2s' AS $$
DECLARE v record;
BEGIN
 PERFORM pg_advisory_xact_lock(hashtextextended(p_claim::text,33));
 PERFORM 1 FROM app.b120_handoff_deliveries d WHERE d.claim_id=p_claim AND d.status='pending' FOR UPDATE;
 IF NOT FOUND OR NOT app.line_now_claim(p_claim) OR NOT EXISTS(SELECT 1 FROM app.line_now_texts t WHERE t.claim_id=p_claim)
  OR EXISTS(SELECT 1 FROM app.b033_push_reservations x WHERE x.claim_id=p_claim AND x.status='dispatching'
   AND x.started_at>clock_timestamp()-interval '15 seconds') THEN RETURN; END IF;
 SELECT * INTO v FROM app.line_now_end(p_claim);
 PERFORM app.line_now_write(p_claim,v.status,v.reason);
END $$;

-- LINE's answer to one request. 'accepted' counts whenever it comes, also after the end was written. 'refused': LINE says
-- not to repeat it. 'unclear': LINE may have it. The three "too many" and the two "not started" weren't taken by LINE: the
-- place is given back, unless an earlier answer was unclear, and the next run asks again with the same key.
CREATE FUNCTION app.line_now_answer(p_claim uuid,p_token uuid,p_answer text) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='2s' AS $$
DECLARE d app.b120_handoff_deliveries; x app.b033_push_reservations;
BEGIN
 IF p_token IS NULL OR p_answer IS NULL OR p_answer NOT IN ('accepted','refused','unclear','line_month','line_rate','line_person','switch','settings') THEN
  RAISE EXCEPTION 'line now answer' USING ERRCODE='22023'; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(p_claim::text,33));
 SELECT * INTO d FROM app.b120_handoff_deliveries y WHERE y.claim_id=p_claim FOR UPDATE;
 SELECT * INTO x FROM app.b033_push_reservations y WHERE y.claim_id=p_claim FOR UPDATE;
 IF d.claim_id IS NULL OR x.claim_id IS NULL THEN RETURN 'ended'; END IF;
 IF p_answer='accepted' THEN
  IF app.b033_push_settle(p_claim,p_token) THEN
   UPDATE public.deliveries SET status='sent',error=NULL,counts_toward_quota=true,sent_at=clock_timestamp()
    WHERE org_id=d.org_id AND b033_claim_id=p_claim AND channel='line' AND status IN ('queued','failed','skipped');
   PERFORM app.b120_sent(d.org_id,p_claim);
   DELETE FROM app.line_now_texts WHERE claim_id=p_claim;
  END IF;
  RETURN (SELECT y.status FROM app.b120_handoff_deliveries y WHERE y.claim_id=p_claim);
 END IF;
 IF d.status<>'pending' OR x.status<>'dispatching' OR x.owner_token IS DISTINCT FROM p_token THEN RETURN 'ended'; END IF;
 IF p_answer='unclear' THEN
  PERFORM app.b033_push_unknown(p_claim,p_token);
  UPDATE public.deliveries SET error='line_unknown' WHERE org_id=d.org_id AND b033_claim_id=p_claim AND channel='line' AND status='queued';
  UPDATE app.b120_handoff_deliveries SET limited_at=NULL WHERE claim_id=p_claim;
  RETURN 'unclear';
 END IF;
 IF p_answer='refused' THEN
  IF x.has_unknown THEN PERFORM app.line_now_write(p_claim,'withheld','line_unknown');
  ELSE
   PERFORM app.b033_push_release(p_claim,p_token);
   PERFORM app.line_now_write(p_claim,'withheld','line_refused');
  END IF;
  RETURN 'withheld';
 END IF;
 IF x.has_unknown THEN
  UPDATE app.b033_push_reservations SET status='unknown',completed_at=clock_timestamp(),owner_token=NULL,attempt_count=attempt_count-1 WHERE claim_id=p_claim;
 ELSE
  PERFORM app.b033_push_release(p_claim,p_token);
  UPDATE app.b033_push_reservations SET attempt_count=attempt_count-1 WHERE claim_id=p_claim;
 END IF;
 -- Not again in this run. If no request ever reached LINE, its 24 hours haven't begun.
 UPDATE app.b120_handoff_deliveries SET held_reason=p_answer,next_try_at=clock_timestamp()+interval '5 minutes',
   limited_at=CASE WHEN p_answer LIKE 'line\_%' THEN coalesce(limited_at,clock_timestamp()) ELSE limited_at END,
   first_request_at=CASE WHEN p_answer IN ('switch','settings') AND x.attempt_count=1 AND limited_at IS NULL THEN NULL ELSE first_request_at END
  WHERE claim_id=p_claim;
 RETURN 'held';
END $$;

-- 6. Functions that exist already ----------------------------------------------------------------------------------------

DO $fresh$
BEGIN
 IF (SELECT md5(p.prosrc) FROM pg_catalog.pg_proc p WHERE p.oid='app.b120_repair_fresh(app.b120_handoff_events)'::regprocedure)
   IS DISTINCT FROM '15652697f15d2909eba7bcd778286176' THEN
  RAISE EXCEPTION 'send at once: b120_repair_fresh changed' USING ERRCODE='23514'; END IF;
END $fresh$;
-- How old a message may get stands on the message itself (close_at). Nothing is closed as stale beside it.
CREATE OR REPLACE FUNCTION app.b120_repair_fresh(e app.b120_handoff_events) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$ BEGIN RETURN true; END $$;

-- Open, from this release, and checked. Every sender asks this through app.b120_recipient_current.
CREATE FUNCTION app.line_now_open(p_org uuid,p_recipient uuid) RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT coalesce((SELECT d.close_at>clock_timestamp() AND NOT d.before_release
   AND CASE WHEN app.line_now_claim(d.claim_id) THEN d.checked AND NOT app.line_now_gone(d.claim_id) ELSE true END
  FROM app.b120_handoff_deliveries d WHERE d.org_id=p_org AND d.recipient_id=p_recipient),false)
$$;

-- The bodies below stay as they are except for the named lines. Each one is compared before and after.
DO $patch$
DECLARE fn regprocedure; body text; amended text;
BEGIN
 fn:='app.b120_emit(uuid,text,uuid,boolean)'::regprocedure;
 SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid=fn;
 IF md5(body)<>'49bff4cb7db41f7bf5c67ce0706b290f' THEN RAISE EXCEPTION 'send at once: b120_emit changed' USING ERRCODE='23514'; END IF;
 amended:=replace(replace(replace(replace(replace(replace(body,$q$(status='confirmed' OR (status='rejected' AND rejected_row_invoice_id IS NOT NULL))$q$,
  $q$status IN ('confirmed','rejected')$q$),$q$ ELSIF p_source='b119_vendor_acceptance_events' THEN$q$,
  $q$ ELSIF p_source='b095_time_agreements' THEN
  -- A time agreed by phone and recorded by staff. The vendor isn't told of a time the vendor recorded.
  SELECT g.ticket_id,g.actor_user_id,j.vendor_contact_id INTO s FROM app.b095_time_agreements g
  JOIN public.repair_vendor_jobs j ON j.org_id=g.org_id AND j.id=g.vendor_job_id
  WHERE g.org_id=p_org AND g.id=p_id AND g.actor_kind='staff';
  IF NOT FOUND THEN RETURN NULL; END IF;
  k:='vendor_time_confirmed';t:=s.ticket_id;contact:=s.vendor_contact_id;persona:='vendor';actor:=s.actor_user_id;
 ELSIF p_source IN ('b118_slot_agreements','visit_agreed_by_phone') THEN
  -- The tenant's side: the vendor picked a time inside the hours the tenant offered, or staff recorded a phone call.
  -- A tenant who has just accepted in the app isn't told.
  IF NOT app.b120_enabled(p_org,p_env_v2) THEN RETURN NULL; END IF;
  SELECT mt.id AS ticket_id,mt.lease_id,mt.reported_by_contact_id,x.actor_id INTO s
  FROM (SELECT g.appointment_id,NULL::uuid AS actor_id FROM app.b118_slot_agreements g
    WHERE p_source='b118_slot_agreements' AND g.org_id=p_org AND g.id=p_id
   UNION ALL SELECT g.appointment_id,g.actor_user_id FROM app.b095_time_agreements g
    WHERE p_source='visit_agreed_by_phone' AND g.org_id=p_org AND g.id=p_id AND g.actor_kind='staff') x
  JOIN app.b013_repair_appointments a ON a.org_id=p_org AND a.id=x.appointment_id
  JOIN public.maintenance_tickets mt ON mt.org_id=a.org_id AND mt.id=a.ticket_id
  CROSS JOIN LATERAL app.b088_time_state(a.org_id,a.ticket_id) st
  WHERE st.state='agreed' AND st.appointment_id=a.id AND mt.lease_id IS NOT NULL AND mt.reported_by_contact_id IS NOT NULL;
  IF NOT FOUND THEN RETURN NULL; END IF;
  k:=CASE p_source WHEN 'b118_slot_agreements' THEN 'visit_agreed_in_slots' ELSE 'visit_agreed' END;
  -- One phone record tells two people. Both messages keep it as their source.
  IF p_source='visit_agreed_by_phone' THEN p_source:='b095_time_agreements'; END IF;
  t:=s.ticket_id;l:=s.lease_id;contact:=s.reported_by_contact_id;persona:='tenant';actor:=s.actor_id;
 ELSIF p_source='b119_vendor_acceptance_events' THEN$q$),$q$(k='visit_proposed' OR EXISTS$q$,
  $q$(app.line_now_receiver(p_org,k,l,t,c.id) OR k='handover_published' AND EXISTS$q$),$q$WHEN k IN ('payment_confirmed','payment_rejected','vendor_time_confirmed',$q$,
  $q$WHEN k IN ('payment_confirmed','payment_rejected','visit_agreed','visit_agreed_in_slots','vendor_time_confirmed',$q$),$q$c.archived_at IS NULL AND (actor$q$,
  $q$(c.archived_at IS NULL OR k IN ('payment_confirmed','payment_rejected')) AND (actor$q$),$q$-- The existing tenant visit question remains the in-app surface.
 IF k<>'visit_proposed' THEN$q$,
  $q$-- For the tenant the repair page already shows the question and the agreed time.
 IF k NOT IN ('visit_proposed','visit_agreed','visit_agreed_in_slots') THEN$q$);
 IF md5(amended)<>'6b53a711d3490e5624c01638f7f06ca3' THEN RAISE EXCEPTION 'send at once: b120_emit patch failed' USING ERRCODE='23514'; END IF;
 EXECUTE replace(pg_catalog.pg_get_functiondef(fn),body,amended);

 fn:='app.b120_source_hook()'::regprocedure;
 SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid=fn;
 IF md5(body)<>'1c1b3e4cbb29f3fb07a866ee788c5aa1' THEN RAISE EXCEPTION 'send at once: b120_source_hook changed' USING ERRCODE='23514'; END IF;
 -- A report that isn't accepted has its result also if it stands on no bill; then the save says that it refuses this report.
 -- A report that is closed as the same payment doesn't say so, and sends nothing.
 amended:=replace(body,$q$
     AND NEW.rejected_row_invoice_id IS NOT NULL$q$,$q$
     AND (NEW.rejected_row_invoice_id IS NOT NULL OR current_setting('app.payment_refused',true)=NEW.id::text)$q$);
 IF md5(amended)<>'f2b19758e94c6bd9314539b7247e88f3' THEN RAISE EXCEPTION 'send at once: b120_source_hook patch failed' USING ERRCODE='23514'; END IF;
 EXECUTE replace(pg_catalog.pg_get_functiondef(fn),body,amended);

 fn:='app.b120_bell_emit(uuid,uuid,boolean)'::regprocedure;
 SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid=fn;
 IF md5(body)<>'a77a06814e29967b25a42cd5739f0282' THEN RAISE EXCEPTION 'send at once: b120_bell_emit changed' USING ERRCODE='23514'; END IF;
 amended:=replace(body,$q$app.b088_time_responses tr$q$,
  $q$app.b120_agreed_time(p_org,e.source_id) tr$q$);
 IF md5(amended)<>'49faac34c9d0713807667379e63d54e8' THEN RAISE EXCEPTION 'send at once: b120_bell_emit patch failed' USING ERRCODE='23514'; END IF;
 EXECUTE replace(pg_catalog.pg_get_functiondef(fn),body,amended);

 fn:='app.b120_bell_content(uuid,uuid[],text)'::regprocedure;
 SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid=fn;
 IF md5(body)<>'dff1aeaa409c213af61a9fb051efdd97' THEN RAISE EXCEPTION 'send at once: b120_bell_content changed' USING ERRCODE='23514'; END IF;
 amended:=replace(replace(body,$q$app.b088_time_responses tr$q$,
  $q$app.b120_agreed_time(p_org,e.source_id) tr$q$),$q$'address',p.address_display)$q$,
  $q$'address',p.address_display,'property',p.name)$q$);
 IF md5(amended)<>'4115d7d8450358ec32e4f5893f494233' THEN RAISE EXCEPTION 'send at once: b120_bell_content patch failed' USING ERRCODE='23514'; END IF;
 EXECUTE replace(pg_catalog.pg_get_functiondef(fn),body,amended);

 fn:='app.b120_recipient_current(uuid,uuid,boolean,boolean)'::regprocedure;
 SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid=fn;
 IF md5(body)<>'479db07c28f863238f2e8e48228f1948' THEN RAISE EXCEPTION 'send at once: b120_recipient_current changed' USING ERRCODE='23514'; END IF;
 amended:=replace(replace(replace(replace(replace(replace(replace(body,$q$ AND p.rejected_row_invoice_id IS NOT NULL)$q$,
  $q$)$q$),$q$app.b088_time_responses tr$q$,
  $q$app.b120_agreed_time(p_org,e.source_id) tr$q$),$q$(e.kind<>'visit_proposed' AND NOT EXISTS$q$,
  $q$(e.kind NOT IN ('visit_proposed','visit_agreed','visit_agreed_in_slots')
   AND NOT app.line_now_receiver(p_org,e.kind,e.lease_id,e.ticket_id,c.id) AND NOT EXISTS$q$),$q$ELSIF e.kind='visit_proposed' THEN$q$,
  $q$ELSIF e.kind IN ('visit_proposed','visit_agreed','visit_agreed_in_slots') THEN$q$),$q$AND a.id=e.source_id AND st.state='question' AND st.appointment_id=a.id$q$,
  $q$AND a.id=app.b120_visit_of(e) AND st.appointment_id=a.id
     AND st.state=CASE e.kind WHEN 'visit_proposed' THEN 'question' ELSE 'agreed' END$q$),$q$ IF p_outbound AND app.b120_repair_fresh(e) IS NOT TRUE THEN RETURN false; END IF;
 IF p_outbound AND e.admitted_at <$q$,
  $q$ -- The one gate before anything goes out: open, checked, from this release, and still needed.
 IF p_outbound AND app.line_now_open(p_org,p_recipient) IS NOT TRUE THEN RETURN false; END IF;
 IF p_outbound AND app.line_now_kind(e.kind)='inform' AND e.admitted_at <$q$),$q$ IF e.kind='payment_confirmed' THEN
$q$,
  $q$ -- Before sending, a visit is compared by time, job and person (app.line_now_gone), never by the record's number.
 IF p_outbound AND e.kind IN ('visit_proposed','visit_agreed','visit_agreed_in_slots','vendor_time_confirmed') THEN
  RETURN app.b088_enabled(p_org,p_env_v2) AND (r.persona<>'vendor' OR app.vendor_dispatch_enabled(p_org))
   AND EXISTS(SELECT 1 FROM app.b013_repair_appointments a JOIN public.repair_vendor_jobs j ON j.org_id=a.org_id AND j.id=a.repair_vendor_job_id
    WHERE a.org_id=p_org AND a.id=app.b120_visit_of(e) AND j.active AND j.scope='case_collaboration' AND j.sharing_approved_at IS NOT NULL);
 END IF;
 IF e.kind='payment_confirmed' THEN
$q$);
 IF md5(amended)<>'8a5990937105ac6111264d997d79c8ac' THEN RAISE EXCEPTION 'send at once: b120_recipient_current patch failed' USING ERRCODE='23514'; END IF;
 EXECUTE replace(pg_catalog.pg_get_functiondef(fn),body,amended);

 fn:='app.b120_deliverable(uuid,uuid,boolean)'::regprocedure;
 SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid=fn;
 IF md5(body)<>'24863251984f741c6a43f718cf050044' THEN RAISE EXCEPTION 'send at once: b120_deliverable changed' USING ERRCODE='23514'; END IF;
 amended:=replace(replace(replace(replace(replace(replace(replace(body,$q$  SELECT p.amount_minor,p.currency,min(i.period_start) AS period_start,
   count(DISTINCT to_char(i.period_start,'YYYY-MM')) AS months INTO s
   FROM public.payments p JOIN public.payment_allocations a ON a.org_id=p.org_id AND a.payment_id=p.id
   JOIN public.invoices i ON i.org_id=a.org_id AND i.id=a.invoice_id
   WHERE p.org_id=p_org AND p.id=e.source_id AND a.amount_minor>0 GROUP BY p.id,p.amount_minor,p.currency;
  IF NOT FOUND OR s.currency<>'TWD' OR s.period_start IS NULL OR s.months<>1
$q$,
  $q$  -- Several months, or none that can be named: the sentence without a month.
  SELECT p.amount_minor,p.currency INTO s FROM public.payments p WHERE p.org_id=p_org AND p.id=e.source_id;
  IF NOT FOUND OR s.currency<>'TWD'
$q$),$q$  SELECT i.period_start INTO s FROM public.payments p
  JOIN public.invoices i ON i.org_id=p.org_id AND i.id=p.rejected_row_invoice_id AND i.lease_id=p.lease_id
  WHERE p.org_id=p_org AND p.id=e.source_id AND p.status='rejected';
  IF NOT FOUND OR s.period_start IS NULL THEN RETURN false; END IF;
$q$,
  $q$  IF NOT EXISTS(SELECT 1 FROM public.payments p WHERE p.org_id=p_org AND p.id=e.source_id AND p.status='rejected') THEN RETURN false; END IF;
$q$),$q$app.b088_time_responses tr$q$,
  $q$app.b120_agreed_time(p_org,e.source_id) tr$q$),$q$OR e.kind IN ('visit_proposed','dispatch_assigned'$q$,
  $q$OR e.kind IN ('visit_proposed','visit_agreed','visit_agreed_in_slots','dispatch_assigned'$q$),$q$ ELSIF e.kind='handover_published' THEN$q$,
  $q$ ELSIF e.kind IN ('visit_agreed','visit_agreed_in_slots') THEN
  SELECT ARRAY[to_char(a.proposed_start AT TIME ZONE p.timezone,'YYYY-MM-DD'),
   to_char(a.proposed_start AT TIME ZONE p.timezone,'HH24:MI'),p.name] INTO required
  FROM app.b013_repair_appointments a JOIN public.maintenance_tickets t ON t.org_id=a.org_id AND t.id=a.ticket_id
  JOIN public.properties p ON p.org_id=t.org_id AND p.id=t.property_id WHERE a.org_id=p_org AND a.id=app.b120_visit_of(e);
 ELSIF e.kind='handover_published' THEN$q$),$q$'vendor_acceptance_recorded','visit_proposed') AND NOT$q$,
  $q$'vendor_acceptance_recorded','visit_proposed','visit_agreed','visit_agreed_in_slots') AND NOT$q$),$q$ IF locale='zh-TW' AND email IS NOT NULL AND app.b028_delivery_enabled(p_org) THEN RETURN true; END IF;$q$,
  $q$ -- Whether LINE reaches this person is looked at when it is sent, and nobody gets an Email instead.
 IF app.line_now_kind(e.kind)<>'inform' THEN RETURN true; END IF;
 IF locale='zh-TW' AND email IS NOT NULL AND app.b028_delivery_enabled(p_org) THEN RETURN true; END IF;$q$);
 IF md5(amended)<>'4b24fe773881dad9a671d1835a7dd839' THEN RAISE EXCEPTION 'send at once: b120_deliverable patch failed' USING ERRCODE='23514'; END IF;
 EXECUTE replace(pg_catalog.pg_get_functiondef(fn),body,amended);

 -- The words of a message: found by its own number, then the person and the event by theirs, and the company is compared after that.
 -- With statistics from the first message ever, a search by company and number together reads every message of the company.
 fn:='app.b129_handoff_labels(uuid,uuid,boolean)'::regprocedure;
 SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid=fn;
 IF md5(body)<>'f0eb8958b4d9aaa47c1a68e46d0c03d6' THEN RAISE EXCEPTION 'send at once: b129_handoff_labels changed' USING ERRCODE='23514'; END IF;
 amended:=replace(replace(body,$q$     FROM app.b120_handoff_deliveries d
     JOIN app.b120_handoff_recipients r ON r.org_id=d.org_id AND r.id=d.recipient_id
     JOIN app.b120_handoff_events e ON e.org_id=r.org_id AND e.id=r.event_id
$q$,
  $q$     FROM (SELECT x.* FROM app.b120_handoff_deliveries x WHERE x.claim_id=p_claim OFFSET 0) d
     CROSS JOIN LATERAL (SELECT x.* FROM app.b120_handoff_recipients x WHERE x.id=d.recipient_id OFFSET 0) r
     CROSS JOIN LATERAL (SELECT x.* FROM app.b120_handoff_events x WHERE x.id=r.event_id OFFSET 0) e
$q$),$q$WHERE d.org_id=p_org AND d.claim_id=p_claim AND$q$,
  $q$WHERE d.org_id=p_org AND r.org_id=d.org_id AND e.org_id=r.org_id AND$q$);
 IF md5(amended)<>'67eaea596d58b1298dfad74898ca1425' THEN RAISE EXCEPTION 'send at once: b129_handoff_labels patch failed' USING ERRCODE='23514'; END IF;
 EXECUTE replace(pg_catalog.pg_get_functiondef(fn),body,amended);

 fn:='app.b120_context(uuid,uuid,boolean)'::regprocedure;
 SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid=fn;
 IF md5(body)<>'1aeff3eb5b941aec9fd2d3f34077b832' THEN RAISE EXCEPTION 'send at once: b120_context changed' USING ERRCODE='23514'; END IF;
 amended:=replace(replace(replace(replace(replace(body,$q$  -- Bill period, not the date the tenant happened to pay. A multi-month allocation
  -- cannot truthfully use this singular-month approved sentence and stays unsent.
  SELECT p.amount_minor,p.currency,min(i.period_start) AS period_start,
   count(DISTINCT to_char(i.period_start,'YYYY-MM')) AS months INTO s
  FROM public.payments p JOIN public.payment_allocations a ON a.org_id=p.org_id AND a.payment_id=p.id
  JOIN public.invoices i ON i.org_id=a.org_id AND i.id=a.invoice_id
  WHERE p.org_id=p_org AND p.id=e.source_id AND a.amount_minor>0
  GROUP BY p.id,p.amount_minor,p.currency;
  vars:=jsonb_build_object('month',extract(month FROM s.period_start)::text,'amount_minor',s.amount_minor::text);
  dest:='/t/pay?lease='||e.lease_id||'&payment='||e.source_id||'&month='||to_char(s.period_start,'YYYY-MM');
$q$,
  $q$  -- Bill period, not the date the tenant happened to pay. Without one month the sentence names none.
  SELECT p.amount_minor,app.line_now_month(p_org,p.id) AS period_start INTO s FROM public.payments p WHERE p.org_id=p_org AND p.id=e.source_id;
  vars:=jsonb_strip_nulls(jsonb_build_object('month',extract(month FROM s.period_start)::text,'amount_minor',s.amount_minor::text));
  dest:='/t/pay?lease='||e.lease_id||'&payment='||e.source_id||coalesce('&month='||to_char(s.period_start,'YYYY-MM'),'');
$q$),$q$  SELECT i.period_start INTO s FROM public.payments p
  JOIN public.invoices i ON i.org_id=p.org_id AND i.id=p.rejected_row_invoice_id AND i.lease_id=p.lease_id
  WHERE p.org_id=p_org AND p.id=e.source_id AND p.status='rejected';
  IF NOT FOUND OR s.period_start IS NULL THEN RETURN NULL; END IF;
  vars:=jsonb_build_object('month',extract(month FROM s.period_start)::text);
  dest:='/t/pay?lease='||e.lease_id||'&payment='||e.source_id||'&month='||to_char(s.period_start,'YYYY-MM');
$q$,
  $q$  SELECT app.line_now_month(p_org,p.id) AS period_start INTO s FROM public.payments p WHERE p.org_id=p_org AND p.id=e.source_id AND p.status='rejected';
  IF NOT FOUND THEN RETURN NULL; END IF;
  vars:=jsonb_strip_nulls(jsonb_build_object('month',extract(month FROM s.period_start)::text));
  dest:='/t/pay?lease='||e.lease_id||'&payment='||e.source_id||coalesce('&month='||to_char(s.period_start,'YYYY-MM'),'');
$q$),$q$app.b088_time_responses tr$q$,
  $q$app.b120_agreed_time(p_org,e.source_id) tr$q$),$q$ ELSIF e.kind='handover_published' THEN$q$,
  $q$ ELSIF e.kind IN ('visit_agreed','visit_agreed_in_slots') THEN
  SELECT jsonb_build_object('date',to_char(a.proposed_start AT TIME ZONE p.timezone,'YYYY-MM-DD'),
   'time',to_char(a.proposed_start AT TIME ZONE p.timezone,'HH24:MI'),'property',p.name) INTO vars
  FROM app.b013_repair_appointments a JOIN public.maintenance_tickets t ON t.org_id=a.org_id AND t.id=a.ticket_id
  JOIN public.properties p ON p.org_id=t.org_id AND p.id=t.property_id WHERE a.org_id=p_org AND a.id=app.b120_visit_of(e);
  dest:='/t/repair?id='||e.ticket_id;
 ELSIF e.kind='handover_published' THEN$q$),$q$'vendor_acceptance_recorded','visit_proposed') OR$q$,
  $q$'vendor_acceptance_recorded','visit_proposed','visit_agreed','visit_agreed_in_slots') OR$q$);
 IF md5(amended)<>'b7d54b88bb1c1116317430c0fcc94fc1' THEN RAISE EXCEPTION 'send at once: b120_context patch failed' USING ERRCODE='23514'; END IF;
 EXECUTE replace(pg_catalog.pg_get_functiondef(fn),body,amended);

 fn:='app.b033_push_reserve(uuid,uuid,uuid,uuid,integer)'::regprocedure;
 SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid=fn;
 IF md5(body)<>'b0046a470b42b142462909465b32dc16' THEN RAISE EXCEPTION 'send at once: b033_push_reserve changed' USING ERRCODE='23514'; END IF;
 amended:=replace(replace(replace(replace(body,$q$ v_push int; v_reserved int; v_deadline timestamptz;$q$,
  $q$ v_push int; v_reserved int; v_deadline timestamptz; v_now app.b120_handoff_deliveries%ROWTYPE; v_again boolean:=false;$q$),$q$ IF EXISTS(SELECT 1 FROM app.b033_push_fallbacks WHERE claim_id=p_claim) THEN
$q$,
  $q$ -- Sent right after the save: the place ends with the message, and 23 h 45 min after it was first taken at the latest,
 -- because LINE knows the message's key for 24 hours.
 SELECT d.* INTO v_now FROM app.b120_handoff_deliveries d WHERE d.org_id=p_org AND d.claim_id=p_claim AND d.notification_id=p_notification
  AND app.line_now_claim(p_claim);
 IF v_now.claim_id IS NOT NULL THEN v_deadline:=least(v_now.close_at,clock_timestamp()+interval '23 hours 45 minutes'); END IF;
 IF EXISTS(SELECT 1 FROM app.b033_push_fallbacks WHERE claim_id=p_claim) THEN
$q$),$q$  RETURN QUERY SELECT u.period_month,v_res.status,u.pushed_count,u.reserved_count FROM public.line_push_usage u
   WHERE u.line_channel_id=p_channel AND u.period_month=v_res.period_month;
  RETURN;
$q$,
  $q$  -- Given back because LINE said "too many" or a switch went off: it takes a new place, with the same key.
  v_again:=v_res.status='released' AND NOT v_res.has_unknown AND v_now.status='pending';
  IF NOT v_again THEN
   RETURN QUERY SELECT u.period_month,v_res.status,u.pushed_count,u.reserved_count FROM public.line_push_usage u
    WHERE u.line_channel_id=p_channel AND u.period_month=v_res.period_month;
   RETURN;
  END IF;
$q$),$q$ INSERT INTO app.b033_push_reservations(claim_id,line_channel_id,org_id,notification_id,period_month,notification_deadline)
  VALUES(p_claim,p_channel,p_org,p_notification,v_month,v_deadline);
$q$,
  $q$ IF v_now.claim_id IS NOT NULL AND v_now.first_request_at IS NULL THEN
  UPDATE app.b120_handoff_deliveries d SET close_at=v_deadline WHERE d.org_id=p_org AND d.claim_id=p_claim AND d.close_at>v_deadline;
 END IF;
 IF v_again THEN
  -- The key's 24 hours began with the first request. They don't begin again.
  UPDATE app.b033_push_reservations r SET status='reserved',period_month=v_month,completed_at=NULL,owner_token=NULL,started_at=NULL,
    notification_deadline=v_deadline,taken_on=(clock_timestamp() AT TIME ZONE 'Asia/Taipei')::date,
    retry_until=CASE WHEN v_now.first_request_at IS NULL THEN clock_timestamp()+interval '24 hours' ELSE r.retry_until END
   WHERE r.claim_id=p_claim;
 ELSE
  INSERT INTO app.b033_push_reservations(claim_id,line_channel_id,org_id,notification_id,period_month,notification_deadline)
   VALUES(p_claim,p_channel,p_org,p_notification,v_month,v_deadline);
 END IF;
$q$);
 IF md5(amended)<>'abb246e2e779dfe173a15d83cbe53648' THEN RAISE EXCEPTION 'send at once: b033_push_reserve patch failed' USING ERRCODE='23514'; END IF;
 EXECUTE replace(pg_catalog.pg_get_functiondef(fn),body,amended);

 fn:='app.b033_push_start(uuid,uuid)'::regprocedure;
 SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid=fn;
 IF md5(body)<>'979159a485ec7d52160b058f0188642f' THEN RAISE EXCEPTION 'send at once: b033_push_start changed' USING ERRCODE='23514'; END IF;
 amended:=replace(replace(replace(body,$q$DECLARE r app.b033_push_reservations%ROWTYPE;$q$,
  $q$DECLARE r app.b033_push_reservations%ROWTYPE; v_now app.b120_handoff_deliveries%ROWTYPE;$q$),$q$ IF r.attempt_count>=3 THEN RETURN 'unknown'; END IF;
$q$,
  $q$ SELECT d.* INTO v_now FROM app.b120_handoff_deliveries d WHERE d.org_id=r.org_id AND d.claim_id=p_claim AND app.line_now_claim(p_claim);
 -- Sent right after the save: six requests, and none before its time.
 IF v_now.next_try_at>clock_timestamp() THEN RETURN 'busy'; END IF;
 IF r.attempt_count>=(CASE WHEN v_now.claim_id IS NULL THEN 3 ELSE 6 END) THEN RETURN 'unknown'; END IF;
$q$),$q$  attempt_count=attempt_count+1,completed_at=NULL WHERE claim_id=p_claim;
$q$,
  $q$  attempt_count=attempt_count+1,completed_at=NULL,tokens=tokens||p_owner WHERE claim_id=p_claim;
 IF v_now.claim_id IS NOT NULL THEN
  UPDATE app.b120_handoff_deliveries d SET first_request_at=coalesce(d.first_request_at,clock_timestamp()),
    next_try_at=(SELECT coalesce(min(t.at),'infinity') FROM unnest(ARRAY[interval '15 minutes',interval '1 hour',interval '4 hours',
      interval '12 hours',interval '23 hours']) s(step) CROSS JOIN LATERAL (SELECT coalesce(d.first_request_at,clock_timestamp())+s.step AS at) t
     WHERE t.at>clock_timestamp())
   WHERE d.claim_id=p_claim;
 END IF;
$q$);
 IF md5(amended)<>'eff136124ed6b3a3d2deaf3216284303' THEN RAISE EXCEPTION 'send at once: b033_push_start patch failed' USING ERRCODE='23514'; END IF;
 EXECUTE replace(pg_catalog.pg_get_functiondef(fn),body,amended);

 fn:='app.b033_push_settle(uuid,uuid)'::regprocedure;
 SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid=fn;
 IF md5(body)<>'bfedc32c697c4eb35278ab1f6d26d3c0' THEN RAISE EXCEPTION 'send at once: b033_push_settle changed' USING ERRCODE='23514'; END IF;
 amended:=replace(body,$q$ IF NOT FOUND OR r.status<>'dispatching' OR r.owner_token IS DISTINCT FROM p_owner THEN RETURN false; END IF;$q$,
  $q$ IF NOT FOUND THEN RETURN false; END IF;
 -- A message sent right after the save takes a late yes from any of its requests, whatever was written down since. Its
 -- place is still counted then, so it is counted as used once.
 IF (r.status='dispatching' AND r.owner_token=p_owner) IS NOT TRUE
  AND (p_owner=ANY(r.tokens) AND r.status IN ('dispatching','unknown','expired') AND app.line_now_claim(p_claim)) IS NOT TRUE THEN RETURN false; END IF;$q$);
 IF md5(amended)<>'6bfd727dda8ba834d5c3bf9106c509e1' THEN RAISE EXCEPTION 'send at once: b033_push_settle patch failed' USING ERRCODE='23514'; END IF;
 EXECUTE replace(pg_catalog.pg_get_functiondef(fn),body,amended);

 fn:='app.b033_push_expire(uuid)'::regprocedure;
 SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid=fn;
 IF md5(body)<>'fec3fdf992bd697c4ce2f91375d7c43a' THEN RAISE EXCEPTION 'send at once: b033_push_expire changed' USING ERRCODE='23514'; END IF;
 amended:=replace(body,$q$  AND app.f14_reservation_allowed(p_org,x.claim_id,x.notification_id,nullif(current_setting('app.f14_line_events',true),'')::jsonb)
$q$,
  $q$  AND app.f14_reservation_allowed(p_org,x.claim_id,x.notification_id,nullif(current_setting('app.f14_line_events',true),'')::jsonb)
  -- app.line_now_close ends these. Here they would take up the page and block the rent messages behind them.
  AND NOT app.line_now_claim(x.claim_id)
$q$);
 IF md5(amended)<>'e50af7a1099580ba2c85c9df9e61253e' THEN RAISE EXCEPTION 'send at once: b033_push_expire patch failed' USING ERRCODE='23514'; END IF;
 EXECUTE replace(pg_catalog.pg_get_functiondef(fn),body,amended);

 fn:='app.b120_expire(uuid,boolean)'::regprocedure;
 SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid=fn;
 IF md5(body)<>'fa0d97fe408d7989dfd65c6fe60f0562' THEN RAISE EXCEPTION 'send at once: b120_expire changed' USING ERRCODE='23514'; END IF;
 amended:=replace(body,$q$  AND app.b120_authorized(p_org,d.recipient_id,p_env_v2) ORDER BY$q$,
  $q$  AND NOT app.line_now_claim(x.claim_id) -- app.line_now_close ends these.
  AND app.b120_authorized(p_org,d.recipient_id,p_env_v2) ORDER BY$q$);
 IF md5(amended)<>'8ab1f90fd6f03b72c760861320eb94b8' THEN RAISE EXCEPTION 'send at once: b120_expire patch failed' USING ERRCODE='23514'; END IF;
 EXECUTE replace(pg_catalog.pg_get_functiondef(fn),body,amended);

 fn:='app.b120_push_fallback(uuid,uuid,uuid,uuid,text,uuid)'::regprocedure;
 SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid=fn;
 IF md5(body)<>'897cdf3d14f8b2be92ccb2c45d5dfc69' THEN RAISE EXCEPTION 'send at once: b120_push_fallback changed' USING ERRCODE='23514'; END IF;
 amended:=replace(body,$q$ SELECT * INTO d FROM app.b120_handoff_deliveries WHERE org_id=p_org AND claim_id=p_claim AND notification_id=p_notification;
$q$,
  $q$ -- Sent right after the save: there is no Email. Only LINE's own no to the request that is running ends the message.
 IF app.line_now_claim(p_claim) THEN
  IF p_owner IS NOT NULL AND p_reason='line_failed' AND EXISTS(SELECT 1 FROM app.b033_push_reservations x WHERE x.claim_id=p_claim
   AND x.org_id=p_org AND x.notification_id=p_notification AND x.line_channel_id=p_channel) THEN
   PERFORM app.line_now_answer(p_claim,p_owner,'refused'); END IF;
  RETURN QUERY SELECT 'disabled'::text,NULL::uuid,NULL::text; RETURN;
 END IF;
 SELECT * INTO d FROM app.b120_handoff_deliveries WHERE org_id=p_org AND claim_id=p_claim AND notification_id=p_notification;
$q$);
 IF md5(amended)<>'ca5c9cb6ceff4b6ed4a15fca136d0b5b' THEN RAISE EXCEPTION 'send at once: b120_push_fallback patch failed' USING ERRCODE='23514'; END IF;
 EXECUTE replace(pg_catalog.pg_get_functiondef(fn),body,amended);

 fn:='app.b120_email(uuid,uuid,boolean,text)'::regprocedure;
 SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid=fn;
 IF md5(body)<>'37ec279ac7ed39e997c1b37bd47c686d' THEN RAISE EXCEPTION 'send at once: b120_email changed' USING ERRCODE='23514'; END IF;
 amended:=replace(body,$q$ IF NOT FOUND OR d.status='sent' OR EXISTS$q$,
  $q$ IF NOT FOUND OR d.status='sent' OR app.line_now_claim(d.claim_id) OR EXISTS$q$);
 IF md5(amended)<>'c07f2c17c6ebcaab7b750dbe9f46d64d' THEN RAISE EXCEPTION 'send at once: b120_email patch failed' USING ERRCODE='23514'; END IF;
 EXECUTE replace(pg_catalog.pg_get_functiondef(fn),body,amended);

 fn:='app.b120_withhold(uuid,uuid,boolean)'::regprocedure;
 SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid=fn;
 IF md5(body)<>'536c6c5d3c3cdc1781c922a362345b17' THEN RAISE EXCEPTION 'send at once: b120_withhold changed' USING ERRCODE='23514'; END IF;
 amended:=replace(body,$q$ UPDATE app.b120_handoff_deliveries SET status='withheld',reason='b120_context_unavailable',attempted_at=clock_timestamp()
  WHERE org_id=p_org AND recipient_id=p_recipient AND status='pending';$q$,
  $q$ -- No sentence fits. For a message sent right after the save that is its end: staff read the line.
 PERFORM app.line_now_write(d.claim_id,'withheld',(SELECT CASE WHEN x.asked THEN 'line_unknown' ELSE 'line_not_sent' END FROM app.line_now_end(d.claim_id) x))
  FROM app.b120_handoff_deliveries d WHERE d.org_id=p_org AND d.recipient_id=p_recipient AND d.status='pending' AND app.line_now_claim(d.claim_id);
 UPDATE app.b120_handoff_deliveries SET status='withheld',reason='b120_context_unavailable',attempted_at=clock_timestamp()
  WHERE org_id=p_org AND recipient_id=p_recipient AND status='pending';$q$);
 IF md5(amended)<>'f8ba6e1c926c92caa15821471165d3c7' THEN RAISE EXCEPTION 'send at once: b120_withhold patch failed' USING ERRCODE='23514'; END IF;
 EXECUTE replace(pg_catalog.pg_get_functiondef(fn),body,amended);

 fn:='app.b120_withhold(uuid,uuid,boolean,text)'::regprocedure;
 SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid=fn;
 IF md5(body)<>'cc77da6ae447535e34219660a9654714' THEN RAISE EXCEPTION 'send at once: b120_withhold changed' USING ERRCODE='23514'; END IF;
 amended:=replace(body,$q$ UPDATE app.b120_handoff_deliveries SET status='withheld',reason=p_reason,attempted_at=clock_timestamp()
  WHERE org_id=p_org AND recipient_id=p_recipient AND status='pending';$q$,
  $q$ -- No sentence fits. For a message sent right after the save that is its end: staff read the line.
 PERFORM app.line_now_write(d.claim_id,'withheld',(SELECT CASE WHEN x.asked THEN 'line_unknown' ELSE 'line_not_sent' END FROM app.line_now_end(d.claim_id) x))
  FROM app.b120_handoff_deliveries d WHERE d.org_id=p_org AND d.recipient_id=p_recipient AND d.status='pending' AND app.line_now_claim(d.claim_id);
 UPDATE app.b120_handoff_deliveries SET status='withheld',reason=p_reason,attempted_at=clock_timestamp()
  WHERE org_id=p_org AND recipient_id=p_recipient AND status='pending';$q$);
 IF md5(amended)<>'2fbe48eb06ce6729ab836c8b8e83d75c' THEN RAISE EXCEPTION 'send at once: b120_withhold patch failed' USING ERRCODE='23514'; END IF;
 EXECUTE replace(pg_catalog.pg_get_functiondef(fn),body,amended);

 fn:='app.b120_legacy_email_allowed(uuid,uuid,boolean)'::regprocedure;
 SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid=fn;
 IF md5(body)<>'415fcfca2fa4931fae0c3a586db3b03b' THEN RAISE EXCEPTION 'send at once: b120_legacy_email_allowed changed' USING ERRCODE='23514'; END IF;
 amended:=replace(body,$q$ WHEN a.source_kind='b028_event' AND a.channel='email' AND app.b120_enabled(p_org,p_env_v2) AND EXISTS($q$,
  $q$ -- A message sent right after the save never becomes an Email: not after it has ended, and not after the company turned
 -- the messages off. A payment result has the older Email only if the company's LINE messages were off when it was saved.
 WHEN a.source_kind='b028_event' AND EXISTS(
   SELECT 1 FROM app.b028_notification_events ne JOIN app.b028_notification_event_recipients nr
    ON nr.org_id=ne.org_id AND nr.event_id=ne.id AND nr.recipient_key=a.recipient_key
   JOIN app.b120_handoff_events he ON he.org_id=ne.org_id AND he.kind=ne.kind AND he.source_id=ne.source_row_id
    AND he.source_table=ne.source_row_table AND app.line_now_kind(he.kind)<>'inform'
   JOIN app.b120_handoff_recipients hr ON hr.org_id=he.org_id AND hr.event_id=he.id AND hr.persona=nr.persona
    AND (hr.contact_id=nr.contact_id OR hr.member_id=nr.member_id)
   JOIN app.b120_handoff_deliveries hd ON hd.org_id=hr.org_id AND hd.recipient_id=hr.id
   WHERE ne.org_id=p_org AND ne.id=a.source_id AND hd.reason IS DISTINCT FROM 'line_off')
  THEN false
 WHEN a.source_kind='b028_event' AND a.channel='email' AND app.b120_enabled(p_org,p_env_v2) AND EXISTS($q$);
 IF md5(amended)<>'e126a7061a69037e989a9bb758436890' THEN RAISE EXCEPTION 'send at once: b120_legacy_email_allowed patch failed' USING ERRCODE='23514'; END IF;
 EXECUTE replace(pg_catalog.pg_get_functiondef(fn),body,amended);

 fn:='app.b120_pending(uuid,boolean,integer)'::regprocedure;
 SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid=fn;
 IF md5(body)<>'aed9d936e2bdd651e1c6b4fd4f170a14' THEN RAISE EXCEPTION 'send at once: b120_pending changed' USING ERRCODE='23514'; END IF;
 amended:=replace(body,$q$ WHERE x.org_id=p_org AND x.status='pending' AND r.persona<>'staff'
$q$,
  $q$ WHERE x.org_id=p_org AND x.status='pending' AND x.close_at>clock_timestamp() AND r.persona<>'staff'
$q$);
 IF md5(amended)<>'b345632765f90007b1a82f73c82b6c92' THEN RAISE EXCEPTION 'send at once: b120_pending patch failed' USING ERRCODE='23514'; END IF;
 EXECUTE replace(pg_catalog.pg_get_functiondef(fn),body,amended);

 fn:='app.f14_suppress_handoff_queue(uuid,boolean,jsonb)'::regprocedure;
 SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid=fn;
 IF md5(body)<>'ccd8ac18e5ec839498d009733c61ce94' THEN RAISE EXCEPTION 'send at once: f14_suppress_handoff_queue changed' USING ERRCODE='23514'; END IF;
 amended:=replace(replace(body,$q$  WHERE x.org_id=p_org AND x.status='pending' AND h.persona<>'staff'
$q$,
  $q$  WHERE x.org_id=p_org AND x.status='pending' AND x.close_at>clock_timestamp() AND h.persona<>'staff'
$q$),$q$  WHERE d.org_id=p_org AND d.status='pending' AND h.persona<>'staff'
$q$,
  $q$  WHERE d.org_id=p_org AND d.status='pending' AND h.persona<>'staff' AND app.line_now_kind(e.kind)='inform'
$q$);
 IF md5(amended)<>'23a38e5f1537bafdfc2ce5a95632e9c2' THEN RAISE EXCEPTION 'send at once: f14_suppress_handoff_queue patch failed' USING ERRCODE='23514'; END IF;
 EXECUTE replace(pg_catalog.pg_get_functiondef(fn),body,amended);

 fn:='app.f14_suppress_line_claim(uuid,uuid,uuid)'::regprocedure;
 SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid=fn;
 IF md5(body)<>'9647d8704bc7216f1e977f6ffc194059' THEN RAISE EXCEPTION 'send at once: f14_suppress_line_claim changed' USING ERRCODE='23514'; END IF;
 amended:=replace(body,$q$ IF v_owned=0 THEN v_notification:=p_notification; END IF;
$q$,
  $q$ -- A message sent right after the save has its own end (app.line_now_close).
 IF app.line_now_claim(p_claim) THEN RETURN; END IF;
 IF v_owned=0 THEN v_notification:=p_notification; END IF;
$q$);
 IF md5(amended)<>'c418f1fab5ab219c86e86f12628e9b62' THEN RAISE EXCEPTION 'send at once: f14_suppress_line_claim patch failed' USING ERRCODE='23514'; END IF;
 EXECUTE replace(pg_catalog.pg_get_functiondef(fn),body,amended);

 fn:='app.f14_suppress_expiring_pushes(uuid,jsonb)'::regprocedure;
 SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid=fn;
 IF md5(body)<>'854aa8c571af18ff2510991119c90372' THEN RAISE EXCEPTION 'send at once: f14_suppress_expiring_pushes changed' USING ERRCODE='23514'; END IF;
 amended:=replace(body,$q$   AND NOT app.f14_reservation_allowed(p_org,z.claim_id,z.notification_id,p_allowed)
$q$,
  $q$   AND NOT app.f14_reservation_allowed(p_org,z.claim_id,z.notification_id,p_allowed)
   AND NOT app.line_now_claim(z.claim_id) -- app.line_now_close ends these.
$q$);
 IF md5(amended)<>'f5ef641f3b47d0f213f9b07f2f8f1a35' THEN RAISE EXCEPTION 'send at once: f14_suppress_expiring_pushes patch failed' USING ERRCODE='23514'; END IF;
 EXECUTE replace(pg_catalog.pg_get_functiondef(fn),body,amended);

 fn:='app.line_pending_items(uuid,timestamptz)'::regprocedure;
 SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid=fn;
 IF md5(body)<>'c511e6d51c986a054d334a5ccc1b0250' THEN RAISE EXCEPTION 'send at once: line_pending_items changed' USING ERRCODE='23514'; END IF;
 amended:=replace(replace(replace(replace(body,$q$'payment_rejected','visit_proposed','handover_published')$q$,
  $q$'payment_rejected','visit_proposed','visit_agreed','visit_agreed_in_slots','handover_published')$q$),$q$d.claim_id,d.notification_id,d.status,d.status='pending',$q$,
  $q$d.claim_id,d.notification_id,d.status,d.status='pending' AND d.close_at>transaction_timestamp(),$q$),$q$   WHEN e.conflicting THEN 'conflict'
$q$,
  $q$   WHEN e.conflicting THEN 'conflict'
   -- Over by time. app.line_now_close writes the end down.
   WHEN e.lane='handoff' AND e.st='pending' AND NOT e.active THEN 'terminal'
$q$),$q$         OR (e.reason='first_release_event_denied' AND$q$,
  $q$         OR (e.lane='handoff' AND e.err='line_unknown_possible_duplicate' AND e.ds='failed' AND e.failed_evidence)
         OR (e.reason='first_release_event_denied' AND$q$);
 IF md5(amended)<>'428340c686e7c6f982704d85bd4f2711' THEN RAISE EXCEPTION 'send at once: line_pending_items patch failed' USING ERRCODE='23514'; END IF;
 EXECUTE replace(pg_catalog.pg_get_functiondef(fn),body,amended);

 fn:='app.owner_payment_reminder_line_reserve(uuid,uuid,uuid,uuid,jsonb,integer)'::regprocedure;
 SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid=fn;
 IF md5(body)<>'26a56ee7ddb4cb5f3e8392c65815bf6e' THEN RAISE EXCEPTION 'send at once: owner_payment_reminder_line_reserve changed' USING ERRCODE='23514'; END IF;
 amended:=replace(replace(replace(body,$q$  PERFORM app.b033_quota_alert_once(v_channel,v_month);
  RETURN 'retry';$q$,
  $q$  -- The day's limit isn't the month's: only the month's is reported.
  IF EXISTS(SELECT 1 FROM public.line_push_usage u WHERE u.line_channel_id=v_channel AND u.period_month=v_month
   AND u.pushed_count+u.reserved_count>=p_limit) THEN PERFORM app.b033_quota_alert_once(v_channel,v_month); END IF;
  RETURN 'retry';$q$),$q$  UPDATE public.line_push_usage u SET reserved_count=u.reserved_count-1,updated_at=now()
$q$,
  $q$  UPDATE public.line_push_usage u SET reserved_count=u.reserved_count-1,day_count=greatest(u.day_count-1,0),updated_at=now()
$q$),$q$  line_quota_month=v_month,line_quota_unknown=false,$q$,
  $q$  line_quota_month=v_month,line_quota_day=(clock_timestamp() AT TIME ZONE 'Asia/Taipei')::date,line_quota_unknown=false,$q$);
 IF md5(amended)<>'c614e92f86a0852503ae267c31858ab5' THEN RAISE EXCEPTION 'send at once: owner_payment_reminder_line_reserve patch failed' USING ERRCODE='23514'; END IF;
 EXECUTE replace(pg_catalog.pg_get_functiondef(fn),body,amended);

 fn:='app.owner_payment_reminder_finish(uuid,uuid,uuid,text)'::regprocedure;
 SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid=fn;
 IF md5(body)<>'0f4b5bb4b17c0a864ef9131e17424771' THEN RAISE EXCEPTION 'send at once: owner_payment_reminder_finish changed' USING ERRCODE='23514'; END IF;
 amended:=replace(replace(body,$q$quota_settled boolean:=false;$q$,
  $q$quota_settled boolean:=false; given_back boolean:=p_outcome IN ('pre_send_failure','suppressed');$q$),$q$  IF NOT FOUND THEN RAISE EXCEPTION 'owner reminder quota usage missing'; END IF;
$q$,
  $q$  IF NOT FOUND THEN RAISE EXCEPTION 'owner reminder quota usage missing'; END IF;
  -- Nothing went out, so the place counts for its day no more. After an unclear answer it stays counted.
  IF given_back AND NOT r.line_quota_unknown THEN
   UPDATE public.line_push_usage u SET day_count=greatest(u.day_count-1,0)
    WHERE u.line_channel_id=r.line_quota_channel_id AND u.period_month=r.line_quota_month AND u.usage_day=r.line_quota_day;
  END IF;
$q$);
 IF md5(amended)<>'5c313242a8968e27ceffcee038e6971e' THEN RAISE EXCEPTION 'send at once: owner_payment_reminder_finish patch failed' USING ERRCODE='23514'; END IF;
 EXECUTE replace(pg_catalog.pg_get_functiondef(fn),body,amended);
END $patch$;

-- Written in the transaction that records the agreed time. A failure here never fails that record. Whether this person
-- has the time already is decided when the save commits (app.line_now_told).
CREATE FUNCTION app.b120_time_agreed() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE v_source text;
BEGIN
 FOREACH v_source IN ARRAY CASE TG_TABLE_NAME WHEN 'b118_slot_agreements' THEN ARRAY['b118_slot_agreements']
  ELSE ARRAY['b095_time_agreements','visit_agreed_by_phone'] END LOOP
  BEGIN
   PERFORM app.b120_emit(NEW.org_id,v_source,NEW.id,current_setting('app.b120_env_v2',true)='true');
  EXCEPTION WHEN query_canceled OR OTHERS THEN RAISE LOG 'b120_time_agreed_skip sqlstate=%',SQLSTATE;
  END;
 END LOOP;
 RETURN NULL;
END $$;
CREATE TRIGGER b120_phone_time_agreed AFTER INSERT ON app.b095_time_agreements
FOR EACH ROW WHEN (NEW.actor_kind='staff') EXECUTE FUNCTION app.b120_time_agreed();
CREATE TRIGGER b120_slot_time_agreed AFTER INSERT ON app.b118_slot_agreements
FOR EACH ROW EXECUTE FUNCTION app.b120_time_agreed();

-- 7. The staff line ------------------------------------------------------------------------------------------------------

-- PLT-55-AC16 and AC16c: what a tenant, owner or vendor didn't get by LINE ('refused') or may not have got ('unclear').
-- Why stays here. A written end is read as it stands, whatever a switch or the connection says today. For an open message
-- the same list as for closing decides, and it shows only if LINE was asked or something held it back. The caller names
-- payments, repairs or versions of a handover record of one company, and may show the name.
CREATE FUNCTION app.line_now_staff_note(p_org uuid,p_source text,p_ids uuid[])
RETURNS TABLE(about_id uuid,state text,person text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
#variable_conflict use_column
DECLARE r record; v record; v_kinds text[];
BEGIN
 v_kinds:=CASE p_source WHEN 'payment' THEN ARRAY['payment_confirmed','payment_rejected'] WHEN 'visit' THEN ARRAY['visit_agreed','visit_agreed_in_slots']
  WHEN 'question' THEN ARRAY['visit_proposed'] WHEN 'approval' THEN ARRAY['repair_approval_requested']
  WHEN 'reopened' THEN ARRAY['vendor_case_reopened'] WHEN 'handover' THEN ARRAY['handover_published'] END;
 IF v_kinds IS NULL OR p_ids IS NULL OR cardinality(p_ids)>50 THEN RETURN; END IF;
 FOR r IN
  -- Each payment or repair finds its messages by its own number, one step after the other. The company is compared at the end.
  SELECT w.about,c.display_name,d.*
  FROM (SELECT DISTINCT i AS about FROM unnest(p_ids) i) w
  CROSS JOIN LATERAL (SELECT y.id,y.org_id,y.source_id,y.admitted_at,app.b120_visit_of(y) AS visit FROM app.b120_handoff_events y
    WHERE p_source IN ('payment','handover') AND y.source_id=w.about AND y.kind=ANY(v_kinds)
   UNION ALL SELECT y.id,y.org_id,y.source_id,y.admitted_at,app.b120_visit_of(y) FROM app.b120_handoff_events y
    WHERE p_source NOT IN ('payment','handover') AND y.ticket_id=w.about AND y.kind=ANY(v_kinds) OFFSET 0) e
  CROSS JOIN LATERAL (SELECT y.id,y.org_id,y.persona,y.contact_id FROM app.b120_handoff_recipients y WHERE y.event_id=e.id OFFSET 0) h
  CROSS JOIN LATERAL (SELECT y.* FROM app.b120_handoff_deliveries y WHERE y.org_id=h.org_id AND y.recipient_id=h.id OFFSET 0) d
  CROSS JOIN LATERAL (SELECT y.org_id,y.display_name FROM public.contacts y WHERE y.id=h.contact_id OFFSET 0) c
  WHERE e.org_id=p_org AND h.org_id=e.org_id AND c.org_id=h.org_id AND h.persona<>'staff' AND NOT d.before_release
   AND (d.status='pending' OR (d.status='withheld' AND d.reason IN ('line_unknown','line_refused','line_not_sent')))
   AND CASE WHEN p_source='payment' THEN e.admitted_at>clock_timestamp()-interval '14 days' AND NOT app.line_now_reported(p_org,e.source_id,e.admitted_at)
    -- Until the visit begins.
    WHEN p_source IN ('visit','question') THEN EXISTS(SELECT 1 FROM app.b013_repair_appointments a WHERE a.org_id=p_org AND a.id=e.visit AND a.proposed_start>clock_timestamp())
    ELSE true END
  ORDER BY e.admitted_at,d.claim_id
 LOOP
  IF r.status='pending' THEN
   CONTINUE WHEN NOT r.checked;
   SELECT * INTO v FROM app.line_now_end(r.claim_id);
   CONTINUE WHEN v.status<>'withheld' OR NOT (v.asked OR r.held_reason IS NOT NULL OR r.close_at<=clock_timestamp());
   state:=CASE WHEN v.asked THEN 'unclear' ELSE 'refused' END;
  ELSE
   CONTINUE WHEN app.line_now_gone(r.claim_id);
   state:=CASE WHEN r.reason='line_unknown' THEN 'unclear' ELSE 'refused' END;
  END IF;
  -- A later message about the same time arrived.
  CONTINUE WHEN app.line_now_told(r.claim_id)='already_told';
  about_id:=r.about; person:=r.display_name;
  RETURN NEXT;
 END LOOP;
END $$;

-- Is the payment line over? When a later report for the same bill was decided, or when the tenant reports again and the
-- lease has only this one open bill.
CREATE FUNCTION app.line_now_reported(p_org uuid,p_payment uuid,p_since timestamptz) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 WITH p AS (SELECT * FROM public.payments x WHERE x.org_id=p_org AND x.id=p_payment),
 bills AS (SELECT a.invoice_id FROM public.payment_allocations a WHERE a.org_id=p_org AND a.payment_id=p_payment AND a.amount_minor>0
  UNION SELECT p.rejected_row_invoice_id FROM p WHERE p.rejected_row_invoice_id IS NOT NULL),
 open_bills AS (SELECT i.id FROM public.invoices i JOIN p ON i.org_id=p.org_id AND i.lease_id=p.lease_id WHERE i.status IN ('open','partially_paid'))
 SELECT EXISTS(SELECT 1 FROM public.payments n JOIN p ON n.org_id=p.org_id AND n.lease_id=p.lease_id AND n.id<>p.id AND n.submitted_at>p_since
  WHERE (n.status IN ('confirmed','rejected') AND (n.rejected_row_invoice_id IN (SELECT b.invoice_id FROM bills b)
     OR EXISTS(SELECT 1 FROM public.payment_allocations a JOIN bills b ON b.invoice_id=a.invoice_id WHERE a.org_id=n.org_id AND a.payment_id=n.id AND a.amount_minor>0)))
   OR (n.source='tenant_portal' AND n.payer_contact_id=p.payer_contact_id AND (SELECT count(*) FROM open_bills)=1
    AND (SELECT o.id FROM open_bills o) IN (SELECT b.invoice_id FROM bills b)))
$$;

-- 8. The limit of one day ---------------------------------------------------------------------------------------------------

-- Optional, next to the monthly one: platform_settings line_push {"daily_limit": N}. All LINE lanes take their place in
-- the month through this one row, so all of them count. No setting: no daily limit. A setting that can't be read refuses
-- everything.
ALTER TABLE public.line_push_usage ADD COLUMN usage_day date, ADD COLUMN day_count integer NOT NULL DEFAULT 0;
CREATE FUNCTION app.line_push_day_limit() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE today date:=(clock_timestamp() AT TIME ZONE 'Asia/Taipei')::date; day_limit jsonb;
BEGIN
 NEW.day_count:=CASE WHEN OLD.usage_day=today THEN OLD.day_count ELSE 0 END+1;
 NEW.usage_day:=today;
 SELECT f.value->'daily_limit' INTO day_limit FROM public.platform_settings f WHERE f.key='line_push';
 IF day_limit IS NULL THEN RETURN NEW; END IF;
 IF day_limit::text!~'^[0-9]{1,4}$' THEN RETURN NULL; END IF;
 IF NEW.day_count>day_limit::text::integer THEN RETURN NULL; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER line_push_day_limit BEFORE UPDATE ON public.line_push_usage
FOR EACH ROW WHEN (NEW.reserved_count>OLD.reserved_count) EXECUTE FUNCTION app.line_push_day_limit();

-- A place that is given back counts for its day no more. Only a place that was taken today lowers today's count.
CREATE FUNCTION app.line_push_day_back() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 UPDATE public.line_push_usage u SET day_count=greatest(u.day_count-1,0)
  WHERE u.line_channel_id=OLD.line_channel_id AND u.period_month=OLD.period_month AND u.usage_day=OLD.taken_on;
 RETURN NULL;
END $$;
CREATE TRIGGER line_push_day_back AFTER UPDATE OF status ON app.b033_push_reservations
FOR EACH ROW WHEN (NEW.status='released' AND OLD.status<>'released') EXECUTE FUNCTION app.line_push_day_back();

-- 9. Messages from before this release --------------------------------------------------------------------------------------

-- LINE was on for nobody, so none of these is ever sent. An Email that was already filed for one of them doesn't go out.
WITH filed AS (
 UPDATE app.b120_handoff_deliveries d SET status='suppressed',reason='too_old',checked=true
  WHERE d.status='email' AND app.line_now_claim(d.claim_id)
   AND EXISTS(SELECT 1 FROM app.b028_delivery_attempts a WHERE a.id=d.email_attempt_id AND a.status='queued')
 RETURNING d.email_attempt_id)
UPDATE app.b028_delivery_attempts a SET status='failed',failure_code='too_old',updated_at=clock_timestamp()
 FROM filed WHERE a.id=filed.email_attempt_id AND a.status='queued';

REVOKE ALL ON FUNCTION app.line_now_kind(text), app.b120_agreed_time(uuid,uuid), app.b120_visit_of(app.b120_handoff_events), app.line_now_reported_by(uuid,uuid), app.line_now_opens(app.b120_handoff_events),
 app.line_now_close_at(app.b120_handoff_events), app.line_now_month(uuid,uuid), app.line_now_row(), app.line_now_switch(uuid,text,text), app.line_now_listed(uuid),
 app.line_now_link(uuid,uuid,text,timestamptz), app.line_now_same(uuid,uuid,uuid), app.line_now_changed(uuid,uuid,timestamptz),
 app.line_now_receiver(uuid,text,uuid,uuid,uuid), app.line_now_writes_to(app.b120_handoff_events,uuid),
 app.line_now_gone(uuid), app.line_now_told(uuid), app.line_now_claim(uuid), app.line_now_end(uuid), app.line_now_write(uuid,text,text),
 app.line_now_saved(), app.line_now_overtaken(), app.line_now_unlinked(), app.line_now_left(), app.line_now_account_off(), app.line_now_due(), app.line_now_close(integer,text,uuid),
 app.line_now_company_switch(), app.line_now_next(integer), app.line_now_of(text,uuid), app.line_now_hold(uuid[],text),
 app.line_now_look(uuid,boolean), app.line_now_prepare(uuid,boolean), app.line_now_start(uuid,uuid,integer,boolean,uuid,text),
 app.line_now_unreadable(uuid), app.line_now_answer(uuid,uuid,text), app.line_now_open(uuid,uuid), app.b120_repair_fresh(app.b120_handoff_events), app.b120_time_agreed(),
 app.line_now_staff_note(uuid,text,uuid[]), app.line_now_reported(uuid,uuid,timestamptz), app.line_push_day_limit(), app.line_push_day_back()
 FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.line_now_due(), app.line_now_close(integer,text,uuid), app.line_now_next(integer), app.line_now_of(text,uuid),
 app.line_now_hold(uuid[],text), app.line_now_prepare(uuid,boolean), app.line_now_start(uuid,uuid,integer,boolean,uuid,text),
 app.line_now_unreadable(uuid), app.line_now_answer(uuid,uuid,text), app.line_now_staff_note(uuid,text,uuid[]) TO service_role;
COMMIT;
