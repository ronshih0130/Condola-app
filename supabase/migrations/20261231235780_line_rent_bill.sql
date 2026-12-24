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
COMMIT;
