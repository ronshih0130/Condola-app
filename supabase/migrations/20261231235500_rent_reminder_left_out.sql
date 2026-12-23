-- MGT-216: the tenants of a lease who get no rent reminder mail because they haven't joined. Read only, for the staff
-- lease page. The switch, the recipients and the waiting report are the functions the reminder job itself uses.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- Empty when nobody on the lease could get a mail anyway: the switch or the company's own tenant mail is off, a payment
-- report waits, or the lease isn't running (ended, or the tenant's move-out day is over).
CREATE FUNCTION app.rent_reminder_mail_left_out(p_org uuid,p_lease uuid) RETURNS SETOF uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp AS $$
 SELECT lp.contact_id FROM public.lease_parties lp
  JOIN public.contacts c ON c.org_id=lp.org_id AND c.id=lp.contact_id AND c.archived_at IS NULL AND c.is_tenant
  JOIN public.leases l ON l.org_id=lp.org_id AND l.id=lp.lease_id AND l.status='active' AND l.terminated_on IS NULL
  JOIN public.organizations o ON o.id=lp.org_id AND coalesce(o.settings->>'email_tenant_rent_overdue','true')<>'false'
   AND (l.moved_out_on IS NULL OR l.moved_out_on>=(statement_timestamp() AT TIME ZONE o.timezone)::date)
 WHERE lp.org_id=p_org AND lp.lease_id=p_lease AND lp.role IN ('primary','co_tenant')
  AND app.rent_reminder_mail_on(p_org)
  AND NOT app.rent_reminder_mail_report_waiting(p_org,p_lease)
  AND lp.contact_id NOT IN (SELECT app.rent_reminder_mail_tenants(p_org,p_lease))
$$;
REVOKE ALL ON FUNCTION app.rent_reminder_mail_left_out(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.rent_reminder_mail_left_out(uuid,uuid) TO service_role;

COMMIT;
