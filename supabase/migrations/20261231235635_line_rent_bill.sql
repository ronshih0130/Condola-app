-- PLT-55 / PLT-57: the rent sentence of the mails names the bill's month, and the amount is read again right before
-- sending. app.b037_prepare doesn't return the month and changes rows, so it can't be asked twice; it stays as it is.
-- Read-only, for one company's own claim.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';
CREATE FUNCTION app.line_rent_bill(p_org uuid,p_claim uuid)
RETURNS TABLE(period_start text,amount_minor bigint,currency text,due_date text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT i.period_start::text,i.balance_minor::bigint,i.currency::text,i.due_date::text FROM app.b037_rent_push_claims c
 JOIN app.b010_source_events e ON e.id=c.event_id AND e.org_id=c.org_id
 JOIN public.invoices i ON i.id=e.invoice_id AND i.org_id=e.org_id
 WHERE c.org_id=p_org AND c.claim_id=p_claim AND c.kind IN ('rent_due','rent_overdue')
$$;
REVOKE ALL ON FUNCTION app.line_rent_bill(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.line_rent_bill(uuid,uuid) TO service_role;
COMMIT;
