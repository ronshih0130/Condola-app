-- MGT-216: the tenants of a lease who get no rent reminder mail, and why. Read only, for the staff lease page. The switches,
-- the reminder days, the recipients, the waiting report and LINE are read by the functions the reminder job itself uses.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- WHEN A MAIL GOES OUT: days from the due date, as far as the company's own reminder rules have them on for Email.
CREATE FUNCTION app.rent_reminder_mail_days(p_org uuid) RETURNS TABLE(kind text,days integer)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp AS $$
 SELECT k.kind,k.days FROM (VALUES ('rent_due',-3),('rent_overdue',1)) k(kind,days)
  JOIN public.reminder_rules r ON r.org_id=p_org AND r.event_type=k.kind AND r.is_enabled
   AND k.days=ANY(r.offsets_days) AND 'email'=ANY(r.channels)
$$;
REVOKE ALL ON FUNCTION app.rent_reminder_mail_days(uuid) FROM PUBLIC,anon,authenticated,service_role;

-- The reminder job reads its days from there. The same days, rules and locks as before.
DO $patch$
DECLARE fn regprocedure := 'app.rent_reminder_mail_schedule(uuid,uuid,timestamptz)'::regprocedure; body text; amended text;
BEGIN
 SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid=fn;
 IF md5(body)<>'6cb9a661c645b53b8df28afb3d72e1bc' THEN RAISE EXCEPTION 'rent reminder left out preflight: rent_reminder_mail_schedule changed'; END IF;
 amended:=replace(body,$old$ v_kind:=CASE v_today-v_due WHEN -3 THEN 'rent_due' WHEN 1 THEN 'rent_overdue' END;
 IF v_kind IS NULL OR NOT EXISTS(SELECT 1 FROM public.reminder_rules r WHERE r.org_id=p_org AND r.event_type=v_kind
   AND r.is_enabled AND (v_today-v_due)=ANY(r.offsets_days) AND 'email'=ANY(r.channels)) THEN RETURN NULL; END IF;$old$,$new$ SELECT k.kind INTO v_kind FROM app.rent_reminder_mail_days(p_org) k WHERE k.days=v_today-v_due;
 IF v_kind IS NULL THEN RETURN NULL; END IF;$new$);
 IF md5(amended)<>'d9683ca580b5f52829ca45e0496232fa' THEN RAISE EXCEPTION 'rent reminder left out: rent_reminder_mail_schedule patch failed'; END IF;
 EXECUTE replace(pg_get_functiondef(fn),body,amended);
END $patch$;

-- WHO GETS NO REMINDER MAIL, AND WHY: one row per main tenant or co-tenant. Empty while the company's reminders don't run
-- (the reminders, the deliveries or its own tenant mail are off, or no reminder day is set), while a payment report waits,
-- and when the lease isn't running. The reasons, one per person in this order:
--  not_joined  isn't one of the job's recipients;
--  turned_off  turned off the notifications (both mails), or only the older switch, which stops the mail before the due
--              date, while the company sends no other one. Both are set by the tenant's own session only;
--  no_email    has no address. `line_bound`: may still get the reminder in LINE, see app.rent_reminder_line_reaches.
CREATE FUNCTION app.rent_reminder_mail_left_out(p_org uuid,p_lease uuid) RETURNS TABLE(contact_id uuid,reason text,line_bound boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp AS $$
 SELECT x.id,x.reason,x.reason='no_email' AND app.b136_line_bound(p_org,x.id,x.user_id) FROM (
  SELECT c.id,c.user_id,CASE
    WHEN c.id NOT IN (SELECT app.rent_reminder_mail_tenants(p_org,p_lease)) THEN 'not_joined'
    WHEN app.b120_category_allowed(p_org,'tenant',c.id,'handoff_action') IS NOT TRUE
      -- TEN-65-AC1 (one switch decides): the older switch goes away here, with the job's own reading of it.
      OR (EXISTS(SELECT 1 FROM app.b010_tenant_due_preferences pref WHERE pref.org_id=c.org_id AND pref.user_id=c.user_id AND pref.due_enabled=false)
       AND NOT EXISTS(SELECT 1 FROM app.rent_reminder_mail_days(p_org) k WHERE k.kind='rent_overdue')) THEN 'turned_off'
    WHEN nullif(btrim(c.email::text),'') IS NULL THEN 'no_email' END AS reason
   FROM public.contacts c
   JOIN public.leases l ON l.org_id=c.org_id AND l.id=p_lease AND l.status='active' AND l.terminated_on IS NULL
   JOIN public.organizations o ON o.id=c.org_id AND coalesce(o.settings->>'email_tenant_rent_overdue','true')<>'false'
    AND (l.moved_out_on IS NULL OR l.moved_out_on>=(statement_timestamp() AT TIME ZONE o.timezone)::date)
   WHERE c.org_id=p_org AND c.archived_at IS NULL AND c.is_tenant
    AND EXISTS(SELECT 1 FROM public.lease_parties lp WHERE lp.org_id=c.org_id AND lp.lease_id=l.id AND lp.contact_id=c.id AND lp.role IN ('primary','co_tenant'))
    AND app.rent_reminder_mail_on(p_org) AND app.b028_events_flag(p_org,'notification_delivery_v2')
    AND EXISTS(SELECT 1 FROM app.rent_reminder_mail_days(p_org))
    AND NOT app.rent_reminder_mail_report_waiting(p_org,p_lease)) x
 WHERE x.reason IS NOT NULL
$$;

-- Whether the reminder job would send this tenant the rent reminder in LINE. The job's own two checks, with their short
-- locks, so not for a read-only transaction.
CREATE FUNCTION app.rent_reminder_line_reaches(p_org uuid,p_contact uuid) RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp AS $$
 SELECT EXISTS(SELECT 1 FROM public.contacts c WHERE c.org_id=p_org AND c.id=p_contact
  AND app.b136_v3_enabled(p_org) IS TRUE AND app.b136_line_available(p_org,c.id,c.user_id) IS TRUE)
$$;
REVOKE ALL ON FUNCTION app.rent_reminder_mail_left_out(uuid,uuid),app.rent_reminder_line_reaches(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.rent_reminder_mail_left_out(uuid,uuid),app.rent_reminder_line_reaches(uuid,uuid) TO service_role;

COMMIT;
