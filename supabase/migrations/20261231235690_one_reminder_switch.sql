-- TEN-65: one switch, 「輪到我」 on the notifications page, decides whether a tenant gets payment reminders, before the due date
-- and after it, by Email and in LINE. It counts for the companies in platform_settings.rent_reminder_mail; for every other
-- company nothing changes. No stored choice is read, changed or removed here.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $patch$
DECLARE p record; body text; amended text;
BEGIN
 FOR p IN SELECT * FROM (VALUES
  -- AC3: that switch stands on the notifications page, so the reminders are on only for a company that also has the bell.
  ('app.rent_reminder_mail_on(uuid)'::regprocedure,'0cf623158545e39770b78dc2f9ee442a','c110c7cb11f0a82df2a77291ebb07362',
   $old$   AND f.value->'allowed_org_ids' @> jsonb_build_array(p_org::text))) IS TRUE$old$,
   $new$   AND f.value->'allowed_org_ids' @> jsonb_build_array(p_org::text))
  AND EXISTS(SELECT 1 FROM public.organizations o JOIN public.platform_settings f ON f.key='notification_center_v2'
   WHERE o.id=p_org AND o.feature_flags->'notification_center_v2'='true'::jsonb AND f.value->'enabled'='true'::jsonb
   AND jsonb_typeof(f.value->'allowed_org_ids')='array' AND f.value->'allowed_org_ids' @> jsonb_build_array(p_org::text))) IS TRUE$new$),
  -- AC1: the older choice (app.b010_tenant_due_preferences) isn't asked for a company whose reminders are on.
  ('app.b037_recipient_reason(uuid,uuid,uuid)'::regprocedure,'4712f93ccc219e5a0c93cf76adb6089f','6ce6a12a96b72c16bbb8b9f7314f7ae3',
   $old$(e.kind<>'rent_due' OR ct.user_id IS NULL OR$old$,
   $new$(e.kind<>'rent_due' OR app.rent_reminder_mail_on(p_org) OR ct.user_id IS NULL OR$new$),
  -- AC1: nor for the names on the staff lease page.
  ('app.rent_reminder_mail_left_out(uuid,uuid)'::regprocedure,'edfe33bfe8749566c6347e12780b6924','b845210d5a7f4529b00674b8bf6eb592',
   $old$
      -- TEN-65-AC1 (one switch decides): the older switch goes away here, with the job's own reading of it.
      OR (EXISTS(SELECT 1 FROM app.b010_tenant_due_preferences pref WHERE pref.org_id=c.org_id AND pref.user_id=c.user_id AND pref.due_enabled=false)
       AND NOT EXISTS(SELECT 1 FROM app.rent_reminder_mail_days(p_org) k WHERE k.kind='rent_overdue'))$old$,
   $new$$new$)) AS t(fn,before,after,old,new) LOOP
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid=p.fn;
  IF md5(body)<>p.before THEN RAISE EXCEPTION 'one reminder switch preflight: % changed',p.fn; END IF;
  amended:=replace(body,p.old,p.new);
  IF md5(amended)<>p.after THEN RAISE EXCEPTION 'one reminder switch: % patch failed',p.fn; END IF;
  EXECUTE replace(pg_get_functiondef(p.fn),body,amended);
 END LOOP;
END $patch$;
-- AC2: the tenant's pages ask whether the older switch still counts.
GRANT EXECUTE ON FUNCTION app.rent_reminder_mail_on(uuid) TO service_role;

-- MGT-216-AC5: the months of this lease with a bill the reminders are about: open, with something left to pay and with a rent
-- line, as app.b037_event_reason asks for each reminder. The month of a bill without one is NULL.
CREATE FUNCTION app.rent_reminder_mail_months(p_org uuid,p_lease uuid) RETURNS SETOF text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp AS $$
 SELECT DISTINCT to_char(i.period_start,'YYYY-MM') FROM public.invoices i
  WHERE i.org_id=p_org AND i.lease_id=p_lease AND i.status IN ('open','partially_paid') AND i.balance_minor>0
   AND EXISTS(SELECT 1 FROM public.invoice_lines il WHERE il.org_id=i.org_id AND il.invoice_id=i.id AND il.charge_type='rent' AND il.amount_minor>0)
$$;
REVOKE ALL ON FUNCTION app.rent_reminder_mail_months(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.rent_reminder_mail_months(uuid,uuid) TO service_role;

COMMIT;
