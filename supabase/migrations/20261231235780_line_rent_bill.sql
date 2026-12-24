-- PLT-55 / PLT-57: the rent sentence of the mails names the bill's month, and the amount is read again right before
-- sending. app.b037_prepare doesn't return the month and changes rows, so it can't be asked twice; it stays as it is.
-- TEN-68-AC1: the lease and the bill are for the message's link, which opens the bill that the message is about.
-- Read-only, for one company's own claim.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';
CREATE FUNCTION app.line_rent_bill(p_org uuid,p_claim uuid)
RETURNS TABLE(period_start text,amount_minor bigint,currency text,due_date text,lease_id uuid,invoice_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT i.period_start::text,i.balance_minor::bigint,i.currency::text,i.due_date::text,i.lease_id,i.id FROM app.b037_rent_push_claims c
 JOIN app.b010_source_events e ON e.id=c.event_id AND e.org_id=c.org_id
 JOIN public.invoices i ON i.id=e.invoice_id AND i.org_id=e.org_id
 WHERE c.org_id=p_org AND c.claim_id=p_claim AND c.kind IN ('rent_due','rent_overdue')
$$;
REVOKE ALL ON FUNCTION app.line_rent_bill(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.line_rent_bill(uuid,uuid) TO service_role;

-- TEN-68-AC1, the mail's link: one more key, `invoiceId`, in what the mail is written from. Who gets the mail, when, its
-- text, ownership and grants are unchanged.
DO $patch$
DECLARE fn regprocedure := 'app.b136_email_start(uuid,uuid,text)'::regprocedure; body text; amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> 'f2f7e4881f73335d52cb75c3bba7f8ba' THEN RAISE EXCEPTION 'reminder bill link preflight: b136_email_start changed'; END IF;
  amended := replace(body, $sql$'leaseId',l.id::text)$sql$, $sql$'leaseId',l.id::text,'invoiceId',i.id::text)$sql$);
  IF md5(amended) <> '136d6d7ea0ab59187a80467da29141d8' THEN RAISE EXCEPTION 'reminder bill link: b136_email_start patch failed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
END $patch$;

-- TEN-68-AC1 / MGT-204-AC7: a rent reminder goes to everybody who signed the lease, but its bill is addressed to one of them, and
-- the other can't read it. While bills of several months are open, app.signer_lease_bill names no month either, so this answers
-- for the one bill that a reminder to this person named: state, month, what is left and the due date. No number, line, addressed
-- person, payment, day, way or reason. "Not found", "not yours" and "not allowed" are the same empty answer.
--   Asked of: whoever app.signer_lease_bill answers (signed in, in this company, a signer of a running lease whose bill is
--     addressed to another), and who is the lease's co_tenant.
--   Which bill: one that this person was reminded of. app.b136_admit_rent decides who gets a rent reminder and stores it; the
--     stored row is asked, not the rule again.
--   One condition more than AC7, on purpose: the bill is addressed to nobody, or to somebody who signs this lease now. After a
--     change of the main tenant a bill of the one who left stays private to them, although the other was reminded of it then.
--     app.signer_lease_bill gives totals only; this names one bill, so please don't drop the condition to make the two alike.
--   state   due | partial | paid | reported (reports that wait cover all that the lease owes; no fact says which bill a smaller
--           one is for). A bill that was voided gives way to the newest one of its month, by the same rules.
--   balance_minor   never more than is owed. A credit is an open bill of its own with a negative balance: it counts for its
--           month. No answer when credits leave nothing of the month, when another month's credit leaves less of the whole, or
--           when a credit of the month is private to somebody who no longer signs.
CREATE FUNCTION app.signer_reminder_bill(p_org uuid,p_lease uuid,p_invoice uuid)
RETURNS TABLE(state text,month text,balance_minor bigint,due_on date)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 WITH mine AS (
  SELECT i.id,i.status::text AS status,i.balance_minor,i.paid_minor,i.due_date,i.created_at,to_char(coalesce(i.period_start,i.due_date),'YYYY-MM') AS ym
  FROM public.invoices i
  WHERE i.org_id=p_org AND i.lease_id=p_lease AND i.status IN ('open','partially_paid','paid','void','written_off')
   AND EXISTS (SELECT 1 FROM app.b136_rent_admissions a
     JOIN public.lease_parties lp ON lp.org_id=a.org_id AND lp.lease_id=i.lease_id AND lp.contact_id=a.contact_id AND lp.role='co_tenant'
     JOIN public.contacts c ON c.org_id=lp.org_id AND c.id=lp.contact_id AND c.user_id=auth.uid() AND c.is_tenant AND c.archived_at IS NULL
     WHERE a.org_id=i.org_id AND a.invoice_id=i.id AND (a.principal_id IS NULL OR a.principal_id=auth.uid()))
   AND (i.bill_to_contact_id IS NULL OR EXISTS (SELECT 1 FROM public.lease_parties o
     WHERE o.org_id=i.org_id AND o.lease_id=i.lease_id AND o.contact_id=i.bill_to_contact_id AND o.role IN ('primary','co_tenant')))
 ), credits AS (
  SELECT to_char(coalesce(i.period_start,i.due_date),'YYYY-MM') AS ym,sum(i.balance_minor) AS balance,
   bool_and(i.bill_to_contact_id IS NULL OR EXISTS (SELECT 1 FROM public.lease_parties o
     WHERE o.org_id=i.org_id AND o.lease_id=i.lease_id AND o.contact_id=i.bill_to_contact_id AND o.role IN ('primary','co_tenant'))) AS shared
  FROM public.invoices i
  WHERE i.org_id=p_org AND i.lease_id=p_lease AND i.status IN ('open','partially_paid') AND i.balance_minor<0 GROUP BY 1
 ), named AS (
  SELECT b.* FROM mine n JOIN mine b ON b.id=n.id OR (n.status IN ('void','written_off') AND b.ym=n.ym)
  WHERE n.id=p_invoice AND (b.status='paid' OR (b.status IN ('open','partially_paid') AND b.balance_minor>0))
  ORDER BY b.created_at DESC,b.id DESC LIMIT 1
 )
 SELECT CASE WHEN n.status='paid' THEN 'paid' WHEN d.pending_minor>=d.balance_minor THEN 'reported' WHEN n.paid_minor>0 THEN 'partial' ELSE 'due' END,
  n.ym,CASE WHEN n.status='paid' THEN 0 ELSE n.balance_minor+coalesce(c.balance,0) END::bigint,CASE WHEN n.status<>'paid' THEN n.due_date END
 FROM named n CROSS JOIN app.f20_lease_due(p_org,p_lease) d LEFT JOIN credits c ON c.ym=n.ym
 WHERE EXISTS (SELECT 1 FROM app.signer_lease_bill(p_org,p_lease))
  AND (n.status='paid' OR (coalesce(c.shared,true) AND n.balance_minor+coalesce(c.balance,0) BETWEEN 1 AND d.balance_minor))
$$;
REVOKE ALL ON FUNCTION app.signer_reminder_bill(uuid,uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.signer_reminder_bill(uuid,uuid,uuid) TO authenticated;
COMMIT;
