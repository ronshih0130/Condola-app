-- TEN-65-AC4. Read only, two numbers and nothing else, for one company (:partner = its id), before rent reminder mails go on.
-- turned_off: the people who turned the older switch off, also those who have left. Not 0: the mails stay off, and the numbers
-- go to the CoS. of_them_renting_now: those among them who are a tenant on a running lease today.
BEGIN READ ONLY;
SELECT count(*) AS turned_off,
       count(*) FILTER (WHERE EXISTS (
         SELECT 1 FROM public.contacts c
           JOIN public.lease_parties lp ON lp.org_id = c.org_id AND lp.contact_id = c.id AND lp.role IN ('primary','co_tenant')
           JOIN public.leases l ON l.org_id = lp.org_id AND l.id = lp.lease_id
           JOIN public.organizations o ON o.id = l.org_id
          WHERE c.org_id = p.org_id AND c.user_id = p.user_id AND c.is_tenant AND c.archived_at IS NULL
            AND l.status = 'active' AND l.terminated_on IS NULL
            AND (l.moved_out_on IS NULL OR l.moved_out_on >= (now() AT TIME ZONE o.timezone)::date))) AS of_them_renting_now
  FROM app.b010_tenant_due_preferences p
 WHERE p.org_id = :'partner'::uuid AND NOT p.due_enabled;
COMMIT;
