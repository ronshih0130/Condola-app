-- MGT-229: which tenants may not have received a payment reminder. The job writes one line per company and day when it is
-- through; a missing line means that it didn't run or broke off. The tenants are worked out when somebody of the company asks.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- One line per company and day, numbers only. A day without any reminder counts as through too.
CREATE TABLE app.rent_reminder_mail_runs (
 org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
 run_on date NOT NULL, -- the company's own calendar day, as in app.b010_source_events.local_date
 through_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 sent integer NOT NULL CHECK (sent>=0),
 failed integer NOT NULL CHECK (failed>=0), -- handed to the sender, not confirmed
 left_over integer NOT NULL CHECK (left_over>=0), -- bills beyond the limit of one run; nothing was planned for them
 PRIMARY KEY (org_id,run_on)
);
-- Since when the setting names the company: a day before that has no line because nothing was to be sent.
CREATE TABLE app.rent_reminder_mail_since (
 org_id uuid PRIMARY KEY REFERENCES public.organizations(id) ON DELETE CASCADE,
 since timestamptz NOT NULL DEFAULT clock_timestamp()
);
ALTER TABLE app.rent_reminder_mail_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.rent_reminder_mail_since ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON app.rent_reminder_mail_runs,app.rent_reminder_mail_since FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION app.rent_reminder_mail_named(p_value jsonb,p_org uuid) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path=pg_catalog AS $$
 SELECT (p_value->'enabled'='true'::jsonb AND jsonb_typeof(p_value->'allowed_org_ids')='array'
  AND p_value->'allowed_org_ids' @> jsonb_build_array(p_org::text)) IS TRUE
$$;
CREATE FUNCTION app.rent_reminder_mail_since_hook() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp AS $$
BEGIN
 INSERT INTO app.rent_reminder_mail_since(org_id) SELECT o.id FROM public.organizations o
  WHERE app.rent_reminder_mail_named(NEW.value,o.id) AND NOT (TG_OP='UPDATE' AND app.rent_reminder_mail_named(OLD.value,o.id))
  ON CONFLICT (org_id) DO UPDATE SET since=excluded.since;
 RETURN NULL;
END $$;
CREATE TRIGGER rent_reminder_mail_since AFTER INSERT OR UPDATE ON public.platform_settings
 FOR EACH ROW WHEN (NEW.key='rent_reminder_mail') EXECUTE FUNCTION app.rent_reminder_mail_since_hook();
INSERT INTO app.rent_reminder_mail_since(org_id) SELECT o.id FROM public.organizations o
 JOIN public.platform_settings f ON f.key='rent_reminder_mail' AND app.rent_reminder_mail_named(f.value,o.id);

-- Does this bill get a reminder on that day of the company, and which one? The rule for planning and for the list of
-- tenants who may not have received theirs. NULL: none.
CREATE FUNCTION app.rent_reminder_mail_bill(p_org uuid,p_invoice uuid,p_day date) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp AS $$
 SELECT k.kind FROM public.invoices i
  JOIN app.rent_reminder_mail_days(p_org) k ON k.days=p_day-i.due_date
  JOIN public.organizations o ON o.id=i.org_id
  JOIN public.leases l ON l.org_id=i.org_id AND l.id=i.lease_id AND l.status='active' AND l.terminated_on IS NULL
   AND (l.moved_out_on IS NULL OR l.moved_out_on>=greatest(p_day,(clock_timestamp() AT TIME ZONE o.timezone)::date))
  WHERE i.org_id=p_org AND i.id=p_invoice AND i.status IN ('open','partially_paid') AND i.balance_minor>0
   AND EXISTS(SELECT 1 FROM public.invoice_lines il WHERE il.org_id=i.org_id AND il.invoice_id=i.id AND il.charge_type='rent' AND il.amount_minor>0)
   AND NOT app.rent_reminder_mail_report_waiting(p_org,i.lease_id)
$$;

-- Planning asks that rule instead of its two parts. Everything after it stays, also the full check of the planned row.
DO $patch$
DECLARE fn regprocedure:='app.rent_reminder_mail_schedule(uuid,uuid,timestamptz)'::regprocedure; body text; amended text;
 old text:=$old$ SELECT k.kind INTO v_kind FROM app.rent_reminder_mail_days(p_org) k WHERE k.days=v_today-v_due;
 IF v_kind IS NULL THEN RETURN NULL; END IF;
 IF app.rent_reminder_mail_report_waiting(p_org,v_lease) THEN RETURN NULL; END IF;
$old$;
 new text:=$new$ v_kind:=app.rent_reminder_mail_bill(p_org,p_invoice,v_today);
 IF v_kind IS NULL THEN RETURN NULL; END IF;
$new$;
BEGIN
 SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid=fn;
 IF md5(body)<>'d9683ca580b5f52829ca45e0496232fa' THEN RAISE EXCEPTION 'reminders not sent preflight: % changed',fn; END IF;
 amended:=replace(body,old,new);
 IF length(amended)<>length(body)-length(old)+length(new) THEN RAISE EXCEPTION 'reminders not sent: % patch failed',fn; END IF;
 EXECUTE replace(pg_get_functiondef(fn),body,amended);
END $patch$;

-- The job is through for this company: on the day it began with the bills, also when the last mail went out after midnight.
-- If planning itself passed midnight, bills were left out as not of that day, so there is no line. The latest start of a day
-- counts. Lines are kept for 35 days.
CREATE FUNCTION app.rent_reminder_mail_through(p_org uuid,p_start timestamptz,p_planned timestamptz,p_sent integer,p_failed integer,p_left_over integer) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET lock_timeout='2s' AS $$
 DELETE FROM app.rent_reminder_mail_runs r USING public.organizations o WHERE o.id=p_org AND r.org_id=o.id AND r.run_on<(p_start AT TIME ZONE o.timezone)::date-35;
 INSERT INTO app.rent_reminder_mail_runs(org_id,run_on,sent,failed,left_over)
  SELECT o.id,(p_start AT TIME ZONE o.timezone)::date,p_sent,p_failed,p_left_over FROM public.organizations o
   WHERE o.id=p_org AND (p_planned AT TIME ZONE o.timezone)::date=(p_start AT TIME ZONE o.timezone)::date
  ON CONFLICT (org_id,run_on) DO UPDATE SET through_at=excluded.through_at,sent=excluded.sent,failed=excluded.failed,left_over=excluded.left_over
$$;

-- The tenants and bills whose reminder isn't confirmed as handed over, from the job's start one hour ago or earlier until the
-- end of the third day after it. `through`: the job was through that day. Each function is asked once per bill or tenant,
-- on rows already found by plain columns, so its cost doesn't depend on the statistics of the tables.
CREATE FUNCTION app.rent_reminder_mail_missing(p_org uuid,p_now timestamptz)
RETURNS TABLE(run_on date,through boolean,kind text,invoice_id uuid,lease_id uuid,contact_id uuid)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp AS $$
DECLARE v_zone text; v_since timestamptz;
BEGIN
 IF p_now IS NULL OR app.rent_reminder_mail_on(p_org) IS NOT TRUE OR app.b028_events_flag(p_org,'notification_delivery_v2') IS NOT TRUE THEN RETURN; END IF;
 SELECT o.timezone INTO v_zone FROM public.organizations o
  WHERE o.id=p_org AND coalesce(o.settings->>'email_tenant_rent_overdue','true')<>'false';
 SELECT greatest(s.since,(SELECT max(t.became_on_at) FROM app.b120_admission_epochs t WHERE t.org_id=p_org),
   (SELECT max(t.became_on_at) FROM app.b028_delivery_on_transitions t WHERE t.org_id=p_org))
  INTO v_since FROM app.rent_reminder_mail_since s WHERE s.org_id=p_org;
 IF v_zone IS NULL OR v_since IS NULL THEN RETURN; END IF;
 -- A zone the database doesn't know: the job has no bills there either. Reading its whole list of zones would cost 15 ms.
 BEGIN PERFORM p_now AT TIME ZONE v_zone; EXCEPTION WHEN invalid_parameter_value THEN RETURN; END;
 RETURN QUERY
 WITH starts AS MATERIALIZED ( -- The job starts at 01:00 UTC (wrangler.jsonc); its result is final an hour later.
  SELECT (s.at AT TIME ZONE v_zone)::date AS day
   FROM (SELECT ((p_now AT TIME ZONE 'UTC')::date-n+time '01:00') AT TIME ZONE 'UTC' AS at FROM generate_series(0,5) n) s
   WHERE s.at+interval '1 hour'<=p_now AND s.at>v_since AND (s.at AT TIME ZONE v_zone)::date>=(p_now AT TIME ZONE v_zone)::date-3
 ), days AS MATERIALIZED (
  SELECT s.day,r.org_id IS NOT NULL AS done,coalesce(r.left_over,0) AS left_over
   FROM starts s LEFT JOIN app.rent_reminder_mail_runs r ON r.org_id=p_org AND r.run_on=s.day
 ), bills AS MATERIALIZED (
  SELECT d.*,i.id,i.due_date FROM days d CROSS JOIN app.rent_reminder_mail_days(p_org) k
   JOIN public.invoices i ON i.org_id=p_org AND i.due_date=d.day-k.days AND i.status IN ('open','partially_paid') AND i.balance_minor>0
 ), due AS MATERIALIZED (
  SELECT b.*,app.rent_reminder_mail_bill(p_org,b.id,b.day) AS kind FROM bills b
 ), people AS MATERIALIZED (
  SELECT d.*,i.lease_id AS lease,c.id AS contact,e.id AS event,a.id AS admission
   FROM due d JOIN public.invoices i ON i.org_id=p_org AND i.id=d.id
   JOIN public.lease_parties lp ON lp.lease_id=i.lease_id AND lp.org_id=p_org AND lp.role IN ('primary','co_tenant')
   JOIN public.contacts c ON c.id=lp.contact_id AND c.org_id=p_org AND c.is_tenant AND c.archived_at IS NULL AND nullif(btrim(c.email::text),'') IS NOT NULL
   LEFT JOIN app.b010_source_events e ON e.org_id=p_org AND e.kind=d.kind AND e.invoice_id=d.id AND e.occurrence_key=d.due_date::text||':'||(d.day-d.due_date)::text
   LEFT JOIN app.b136_rent_admissions a ON a.org_id=p_org AND a.invoice_id=d.id AND a.kind=d.kind AND a.contact_id=c.id
    AND a.event_id=e.id AND a.email_planned AND a.suppression_reason IS NULL
   WHERE d.kind IS NOT NULL
    -- The older mail went to this tenant instead.
    AND NOT EXISTS(SELECT 1 FROM public.email_log x WHERE x.org_id=p_org AND x.kind='rent_overdue_tenant' AND x.target_id=d.id AND x.threshold=d.day-d.due_date)
 )
 SELECT p.day,p.done,p.kind,p.id,p.lease,p.contact FROM people p
  WHERE CASE
    -- Planned: who was to get it then, without a mail the sender took or a LINE message that arrived.
    WHEN p.event IS NOT NULL THEN p.admission IS NOT NULL
     AND NOT EXISTS(SELECT 1 FROM app.b028_delivery_attempts t WHERE t.org_id=p_org AND t.source_kind='b136_rent' AND t.source_id=p.admission
      AND t.recipient_key='tenant:'||p.contact::text AND t.channel='email' AND t.status IN ('accepted','captured'))
     AND NOT EXISTS(SELECT 1 FROM app.b037_rent_push_claims l WHERE l.org_id=p_org AND l.event_id=p.event AND l.recipient_contact_id=p.contact AND l.state='sent')
    -- Not planned: a job that didn't get that far. When it was through, the bill had no reminder to get, unless staff had
    -- their older mail about it: planning passes over such a bill, so a second start can't make up for the first one.
    -- On a day without trouble the bill was planned before that mail and stands in the branch above.
    ELSE (NOT p.done OR p.left_over>0 OR EXISTS(SELECT 1 FROM public.email_log x WHERE x.org_id=p_org
      AND x.kind='rent_overdue_admin' AND x.target_id=p.id AND x.threshold=p.day-p.due_date)) AND app.mgt172_contact_joined(p_org,p.contact) END
   AND app.b120_category_allowed(p_org,'tenant',p.contact,'handoff_action') IS TRUE;
END $$;

REVOKE ALL ON FUNCTION app.rent_reminder_mail_named(jsonb,uuid),app.rent_reminder_mail_since_hook(),app.rent_reminder_mail_bill(uuid,uuid,date),
 app.rent_reminder_mail_through(uuid,timestamptz,timestamptz,integer,integer,integer),app.rent_reminder_mail_missing(uuid,timestamptz) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.rent_reminder_mail_through(uuid,timestamptz,timestamptz,integer,integer,integer),app.rent_reminder_mail_missing(uuid,timestamptz) TO service_role;

COMMIT;
