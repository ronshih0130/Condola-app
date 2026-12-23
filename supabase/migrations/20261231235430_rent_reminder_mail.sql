-- Rent reminder mail: 3 days before the due date and on the first day overdue, for the companies listed in
-- platform_settings.rent_reminder_mail. Seeded off. It reuses the B-136 admissions (one per bill, kind and person) and the
-- B-028 attempts; rent_reminders_v2 stays as it is, so the older staff mails go on.
-- Three existing functions accept the new setting next to rent_reminders_v2; while it is off they answer as before.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

INSERT INTO public.platform_settings(key,value,description)
VALUES ('rent_reminder_mail','{"enabled":false,"allowed_org_ids":[]}'::jsonb,'Rent due and rent overdue Email to tenants')
ON CONFLICT (key) DO NOTHING;

-- A missing or malformed row is off. Brand 3.0, a live company and handoff_notifications_v3 come from b120_enabled.
CREATE FUNCTION app.rent_reminder_mail_on(p_org uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp AS $$
 SELECT (app.b120_enabled(p_org,current_setting('app.b120_env_v2',true)='true') IS TRUE
  AND EXISTS(SELECT 1 FROM public.platform_settings f WHERE f.key='rent_reminder_mail'
   AND f.value->'enabled'='true'::jsonb AND jsonb_typeof(f.value->'allowed_org_ids')='array'
   AND f.value->'allowed_org_ids' @> jsonb_build_array(p_org::text))) IS TRUE
$$;

-- WHO GETS THE MAIL: the only place that decides it (Ron 2026-12-22: each tenant on the lease). A tenant whose join was
-- cancelled, or who was only given a login and never joined, isn't one of them.
CREATE FUNCTION app.rent_reminder_mail_tenants(p_org uuid,p_lease uuid) RETURNS SETOF uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp AS $$
 SELECT lp.contact_id FROM public.lease_parties lp WHERE lp.org_id=p_org AND lp.lease_id=p_lease
  AND lp.role IN ('primary','co_tenant') AND app.mgt172_contact_joined(p_org,lp.contact_id)
$$;

-- A tenant's payment report that staff haven't confirmed or refused. Reports belong to the lease, not to one bill, so one
-- report, for any amount and by any tenant, holds back the reminders of every bill of the lease.
CREATE FUNCTION app.rent_reminder_mail_report_waiting(p_org uuid,p_lease uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp AS $$
 SELECT EXISTS(SELECT 1 FROM public.payments p WHERE p.org_id=p_org AND p.lease_id=p_lease
  AND p.source='tenant_portal' AND p.status='submitted')
$$;

-- Both rules for one planned reminder and person. app.b136_tenant_current asks when planning, claiming and right before a send.
CREATE FUNCTION app.rent_reminder_mail_allows(p_org uuid,p_event uuid,p_contact uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp AS $$
 SELECT EXISTS(SELECT 1 FROM app.b010_source_events e WHERE e.org_id=p_org AND e.id=p_event
  AND p_contact IN (SELECT app.rent_reminder_mail_tenants(p_org,e.lease_id))
  AND NOT app.rent_reminder_mail_report_waiting(p_org,e.lease_id))
$$;

-- Plans one bill for today. The bill's own due_date decides; this records who gets a mail and sends nothing.
-- Returns the number of mails, one per person. NULL: nothing was planned.
CREATE FUNCTION app.rent_reminder_mail_schedule(p_org uuid,p_invoice uuid,p_instant timestamptz) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET lock_timeout='2s' AS $$
DECLARE v_lease uuid; v_due date; v_today date; v_kind text; v_event uuid;
BEGIN
 IF p_instant IS NULL OR app.rent_reminder_mail_on(p_org) IS NOT TRUE THEN RETURN NULL; END IF;
 -- Same order as app.b010_schedule_rent: company, rules, lease, invoice.
 PERFORM 1 FROM public.organizations o WHERE o.id=p_org FOR SHARE;
 PERFORM 1 FROM public.reminder_rules r WHERE r.org_id=p_org AND r.event_type IN ('rent_due','rent_overdue') ORDER BY r.event_type FOR SHARE;
 SELECT i.lease_id INTO v_lease FROM public.invoices i WHERE i.id=p_invoice AND i.org_id=p_org;
 IF v_lease IS NULL THEN RETURN NULL; END IF;
 PERFORM 1 FROM public.leases l WHERE l.id=v_lease AND l.org_id=p_org FOR SHARE;
 PERFORM 1 FROM public.invoices i WHERE i.id=p_invoice AND i.org_id=p_org AND i.lease_id=v_lease FOR UPDATE;
 SELECT i.due_date,(p_instant AT TIME ZONE o.timezone)::date INTO v_due,v_today
  FROM public.invoices i JOIN public.organizations o ON o.id=i.org_id
  WHERE i.id=p_invoice AND i.org_id=p_org AND i.lease_id=v_lease;
 v_kind:=CASE v_today-v_due WHEN -3 THEN 'rent_due' WHEN 1 THEN 'rent_overdue' END;
 IF v_kind IS NULL OR NOT EXISTS(SELECT 1 FROM public.reminder_rules r WHERE r.org_id=p_org AND r.event_type=v_kind
   AND r.is_enabled AND (v_today-v_due)=ANY(r.offsets_days) AND 'email'=ANY(r.channels)) THEN RETURN NULL; END IF;
 IF app.rent_reminder_mail_report_waiting(p_org,v_lease) THEN RETURN NULL; END IF;
 INSERT INTO app.b010_source_events(org_id,lease_id,invoice_id,kind,occurrence_key,local_date)
  VALUES(p_org,v_lease,p_invoice,v_kind,v_due::text||':'||(v_today-v_due)::text,v_today)
  ON CONFLICT(org_id,kind,invoice_id,occurrence_key) WHERE invoice_id IS NOT NULL DO NOTHING RETURNING id INTO v_event;
 IF v_event IS NULL THEN RETURN NULL; END IF;
 -- Paid, ended, moved out, or already reminded by the older mails: nothing stays behind.
 IF app.b037_event_reason(p_org,v_event,p_instant) IS DISTINCT FROM 'eligible' THEN
  DELETE FROM app.b010_source_events e WHERE e.id=v_event; RETURN NULL; END IF;
 PERFORM app.b136_admit_rent(p_org,v_event,p_instant);
 RETURN (SELECT count(*) FROM app.b136_rent_admissions a JOIN app.b028_delivery_attempts d
  ON d.org_id=a.org_id AND d.source_kind='b136_rent' AND d.source_id=a.id AND d.channel='email'
  WHERE a.org_id=p_org AND a.event_id=v_event)::integer;
END $$;

-- Takes the next rent reminder and no other kind: every other attempt keeps its row, state and count.
CREATE FUNCTION app.rent_reminder_mail_claim(p_org uuid,p_ttl_seconds integer)
RETURNS TABLE(attempt_id uuid,token text,source_kind text,source_id uuid,recipient_key text,attempt integer)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET lock_timeout='2s' AS $$
DECLARE v_id uuid; v_token text;
BEGIN
 IF p_ttl_seconds IS NULL OR p_ttl_seconds NOT BETWEEN 1 AND 3600 THEN
  RAISE EXCEPTION 'Invalid delivery claim' USING ERRCODE='22023'; END IF;
 IF app.rent_reminder_mail_on(p_org) IS NOT TRUE OR app.b028_delivery_enabled(p_org) IS NOT TRUE THEN RETURN; END IF;
 -- Handed to the provider but never written down: the result is unknown, and it is never sent again.
 UPDATE app.b028_delivery_attempts x SET status='unknown',failure_code='b120_started_expired',
  claim_token_hash=NULL,claim_expires_at=NULL,updated_at=clock_timestamp()
  WHERE x.org_id=p_org AND x.source_kind='b136_rent' AND x.channel='email' AND x.status='claimed'
   AND x.claim_expires_at<=clock_timestamp() AND x.b120_provider_started_at IS NOT NULL;
 -- Taken up by a run that stopped before the hand-over: back in the queue. A reminder of an earlier day stays there.
 UPDATE app.b028_delivery_attempts x SET status='queued',claim_token_hash=NULL,claim_expires_at=NULL,updated_at=clock_timestamp()
  WHERE x.org_id=p_org AND x.source_kind='b136_rent' AND x.channel='email' AND x.status='claimed'
   AND x.claim_expires_at<=clock_timestamp() AND x.b120_provider_started_at IS NULL;
 SELECT a.id INTO v_id FROM app.b028_delivery_attempts a
  WHERE a.org_id=p_org AND a.source_kind='b136_rent' AND a.channel='email' AND a.suppression_reason IS NULL
   AND a.b120_provider_started_at IS NULL AND a.attempt<5
   -- A reminder counts only on its own local day, at most 25 hours in any time zone. Older rows stay queued and would
   -- each be checked again on every claim.
   AND a.status='queued' AND a.created_at>clock_timestamp()-interval '2 days'
   AND app.b136_email_claim_current(p_org,a.id,clock_timestamp()) IS TRUE
  ORDER BY a.created_at,a.id LIMIT 1 FOR UPDATE OF a SKIP LOCKED;
 IF v_id IS NULL THEN RETURN; END IF;
 v_token:=replace(gen_random_uuid()::text||gen_random_uuid()::text,'-','');
 RETURN QUERY UPDATE app.b028_delivery_attempts x SET status='claimed',attempt=x.attempt+1,
  claim_token_hash=encode(sha256(convert_to(v_token,'UTF8')),'hex'),
  claim_expires_at=clock_timestamp()+make_interval(secs=>p_ttl_seconds),
  provider_ref=NULL,failure_code=NULL,updated_at=clock_timestamp()
  WHERE x.id=v_id RETURNING x.id,v_token,x.source_kind,x.source_id,x.recipient_key,x.attempt;
END $$;

-- Gives back what a run took up and never handed over. What was started stays as it is: it is never sent again.
CREATE FUNCTION app.rent_reminder_mail_release(p_org uuid,p_attempts uuid[],p_tokens text[]) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET lock_timeout='2s' AS $$
DECLARE v_count integer;
BEGIN
 UPDATE app.b028_delivery_attempts x SET status='queued',claim_token_hash=NULL,claim_expires_at=NULL,updated_at=clock_timestamp()
  WHERE x.org_id=p_org AND x.source_kind='b136_rent' AND x.channel='email' AND x.status='claimed'
   AND x.b120_provider_started_at IS NULL
   AND EXISTS(SELECT 1 FROM unnest(p_attempts,p_tokens) AS g(id,token)
    WHERE g.id=x.id AND encode(sha256(convert_to(g.token,'UTF8')),'hex')=x.claim_token_hash);
 GET DIAGNOSTICS v_count=ROW_COUNT;
 RETURN v_count;
END $$;

-- The older overdue mail to a tenant never follows a reminder that was planned here, also after Brand 3.0 is turned off.
-- Runs after b010_fence_legacy_reminders, which waits for a plan of the same bill that isn't committed yet.
CREATE FUNCTION app.rent_reminder_mail_fence() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp AS $$
BEGIN
 IF EXISTS(SELECT 1 FROM app.b136_rent_admissions a WHERE a.org_id=NEW.org_id AND a.invoice_id=NEW.target_id AND a.kind='rent_overdue') THEN
  RAISE EXCEPTION 'Legacy reminder claim unavailable' USING ERRCODE='42501'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER rent_reminder_mail_fence BEFORE INSERT ON public.email_log
 FOR EACH ROW WHEN (NEW.kind='rent_overdue_tenant') EXECUTE FUNCTION app.rent_reminder_mail_fence();

REVOKE ALL ON FUNCTION app.rent_reminder_mail_on(uuid),app.rent_reminder_mail_tenants(uuid,uuid),
 app.rent_reminder_mail_report_waiting(uuid,uuid),app.rent_reminder_mail_allows(uuid,uuid,uuid),app.rent_reminder_mail_schedule(uuid,uuid,timestamptz),
 app.rent_reminder_mail_claim(uuid,integer),app.rent_reminder_mail_release(uuid,uuid[],text[]),app.rent_reminder_mail_fence() FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.rent_reminder_mail_schedule(uuid,uuid,timestamptz),app.rent_reminder_mail_claim(uuid,integer),
 app.rent_reminder_mail_release(uuid,uuid[],text[]) TO service_role;

-- Exact changes to the current bodies. A body that differs from the reviewed one stops the migration.
-- LINE stays with rent_reminders_v2: b136_v3_enabled and the LINE gates that use it are unchanged.
DO $rent_reminder_mail$
DECLARE t jsonb; v_oid oid; v_src text; v_def text;
BEGIN
 FOR t IN SELECT value FROM jsonb_array_elements(jsonb_build_array(
  jsonb_build_object('sig','app.b037_event_reason(uuid,uuid,timestamptz)',
   'pre','37762cc66269f8381c0ee4a17621afc8f675a3af250d6f8ece408906557f7620','edits',jsonb_build_array(jsonb_build_array(
    $x$IF v_env IS DISTINCT FROM 'live' OR NOT EXISTS($x$,
    $x$IF v_env IS DISTINCT FROM 'live' OR NOT (e.kind IN ('rent_due','rent_overdue') AND app.rent_reminder_mail_on(p_org)) AND NOT EXISTS($x$))),
  jsonb_build_object('sig','app.b136_tenant_current(uuid,uuid,uuid,uuid,timestamptz)',
   'pre','a6e77b8b3ff2acce604c44352a28e305c21a85bc03bf98c1a2e25b08c65d6ef5','edits',jsonb_build_array(jsonb_build_array(
    $x$SELECT app.b136_v3_enabled(p_org) IS TRUE$x$,
    $x$SELECT (app.b136_v3_enabled(p_org) IS TRUE OR (app.rent_reminder_mail_on(p_org) AND app.b028_delivery_enabled(p_org) IS TRUE))
  AND (NOT app.rent_reminder_mail_on(p_org) OR app.rent_reminder_mail_allows(p_org,p_event,p_contact))$x$))),
  jsonb_build_object('sig','app.b136_admit_rent(uuid,uuid,timestamptz)',
   'pre','e339128361ca6861ddfaa1da25e49a49ee0c443d4b291bb76a09a71833aa8dd7','edits',jsonb_build_array(
    jsonb_build_array($x$IF app.b136_v3_enabled(p_org) IS NOT TRUE THEN RETURN true; END IF;$x$,
     $x$IF app.b136_v3_enabled(p_org) IS NOT TRUE AND NOT app.rent_reminder_mail_on(p_org) THEN RETURN true; END IF;$x$),
    jsonb_build_array($x$  app.b136_line_available(p_org,c.id,c.user_id),$x$,
     $x$  (app.b136_v3_enabled(p_org) IS TRUE AND app.b136_line_available(p_org,c.id,c.user_id)),$x$)))
 )) LOOP
  v_oid:=(t->>'sig')::regprocedure;
  SELECT p.prosrc INTO v_src FROM pg_catalog.pg_proc p WHERE p.oid=v_oid;
  IF encode(sha256(convert_to(v_src,'UTF8')),'hex') IS DISTINCT FROM t->>'pre' THEN
   RAISE EXCEPTION 'rent_reminder_mail: % changed since review',t->>'sig' USING ERRCODE='23514'; END IF;
  v_def:=pg_get_functiondef(v_oid);
  FOR i IN 0..jsonb_array_length(t->'edits')-1 LOOP
   IF (length(v_def)-length(replace(v_def,t->'edits'->i->>0,'')))/length(t->'edits'->i->>0)<>1 THEN
    RAISE EXCEPTION 'rent_reminder_mail: % has an unexpected shape',t->>'sig' USING ERRCODE='23514'; END IF;
   v_def:=replace(v_def,t->'edits'->i->>0,t->'edits'->i->>1);
  END LOOP;
  EXECUTE v_def;
 END LOOP;
END $rent_reminder_mail$;

COMMIT;
