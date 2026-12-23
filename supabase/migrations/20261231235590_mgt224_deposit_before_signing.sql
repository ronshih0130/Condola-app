-- MGT-224 (CoS 2026-12-23): a deposit recorded while the lease waited for its signatures isn't billed again by the first bill.
-- The bill keeps which records it took off. A later record counts for the deposit on the bill first, so an earlier record that is
-- voided or lowered shows as open, and money paid on the bill is still asked for until it is recorded.
-- Additive: one private table and four functions for the server role. No existing function, row, policy or flag changes.
-- The app version before this one keeps working; it just doesn't write the table.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';

CREATE TABLE app.mgt224_bill_receipts (
 org_id uuid NOT NULL, lease_id uuid NOT NULL, invoice_id uuid NOT NULL, receipt_id uuid NOT NULL,
 -- What the record said when the bill was made. The record can change afterwards, the bill doesn't.
 amount_minor bigint NOT NULL CHECK (amount_minor>0),
 PRIMARY KEY (org_id,invoice_id,receipt_id),
 FOREIGN KEY (org_id,invoice_id) REFERENCES public.invoices(org_id,id),
 FOREIGN KEY (org_id,lease_id,receipt_id) REFERENCES app.deposit_receipt_heads(org_id,lease_id,receipt_id)
);
CREATE INDEX mgt224_bill_receipts_receipt ON app.mgt224_bill_receipts(org_id,lease_id,receipt_id);
ALTER TABLE app.mgt224_bill_receipts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON app.mgt224_bill_receipts FROM PUBLIC,anon,authenticated,service_role;

-- The deposit of a first bill that would be made now. Records that count: not voided, in the lease's currency.
CREATE FUNCTION app.mgt224_first_bill_deposit(p_org uuid,p_lease uuid,OUT agreed bigint,OUT paid bigint,OUT due bigint)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT l.deposit_amount_minor,r.paid,greatest(l.deposit_amount_minor-r.paid,0)
 FROM public.leases l CROSS JOIN LATERAL (SELECT coalesce(sum(x.amount_minor),0)::bigint AS paid
  FROM app.deposit_receipt_heads h JOIN app.deposit_receipts x ON (x.org_id,x.lease_id,x.receipt_id,x.id)=(h.org_id,h.lease_id,h.receipt_id,h.current_revision_id)
  WHERE h.org_id=l.org_id AND h.lease_id=l.id AND x.event_type='receipt' AND x.currency=l.currency) r
 WHERE l.org_id=p_org AND l.id=p_lease
$$;

-- Called once by the writer of a first bill, in its transaction. That writer holds the lease FOR UPDATE and every receipt writer
-- takes it FOR SHARE, so no record can come between the amount on the bill and this list.
CREATE FUNCTION app.mgt224_bill_takes(p_org uuid,p_invoice uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE bill record; want bigint;
BEGIN
 SELECT i.lease_id,i.currency,(SELECT coalesce(sum(il.amount_minor),0) FROM public.invoice_lines il
   WHERE il.org_id=i.org_id AND il.invoice_id=i.id AND il.charge_type='deposit') AS deposit INTO bill
  FROM public.invoices i WHERE i.org_id=p_org AND i.id=p_invoice AND i.source='move_in' AND i.status<>'void' AND i.created_at=transaction_timestamp();
 IF NOT FOUND THEN RAISE EXCEPTION 'mgt224_not_a_new_first_bill' USING ERRCODE='23514'; END IF;
 PERFORM 1 FROM public.leases l WHERE l.org_id=p_org AND l.id=bill.lease_id FOR UPDATE;
 SELECT d.due INTO want FROM app.mgt224_first_bill_deposit(p_org,bill.lease_id) d;
 IF bill.deposit IS DISTINCT FROM want THEN RAISE EXCEPTION 'mgt224_deposit_changed' USING ERRCODE='40001'; END IF;
 INSERT INTO app.mgt224_bill_receipts(org_id,lease_id,invoice_id,receipt_id,amount_minor)
 SELECT p_org,bill.lease_id,p_invoice,x.receipt_id,x.amount_minor
 FROM app.deposit_receipt_heads h JOIN app.deposit_receipts x ON (x.org_id,x.lease_id,x.receipt_id,x.id)=(h.org_id,h.lease_id,h.receipt_id,h.current_revision_id)
 WHERE h.org_id=p_org AND h.lease_id=bill.lease_id AND x.event_type='receipt' AND x.currency=bill.currency;
END $$;

-- What these bills took off, as it was when each was made.
CREATE FUNCTION app.mgt224_paid_before(p_org uuid,p_invoices uuid[]) RETURNS TABLE(invoice_id uuid,amount_minor bigint)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT b.invoice_id,sum(b.amount_minor)::bigint FROM app.mgt224_bill_receipts b WHERE b.org_id=p_org AND b.invoice_id=ANY(p_invoices) GROUP BY b.invoice_id
$$;

-- Where the deposit of a lease stands. A bill counts whether it is paid or not, a voided one doesn't.
--  for_bill:   recorded since the bill, up to the deposit on it.
--  unrecorded: the rest of the deposit on the bill.
--  rest:       that bill has only the rest, because it took off earlier records.
--  open_minor: agreed, minus recorded, minus unrecorded: on no bill, and never billed by itself once a first bill was made.
CREATE FUNCTION app.mgt224_deposit_state(p_org uuid,p_lease uuid,OUT for_bill bigint,OUT unrecorded bigint,OUT open_minor bigint,OUT rest boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 WITH taken AS (
  SELECT DISTINCT b.receipt_id FROM app.mgt224_bill_receipts b JOIN public.invoices i ON i.org_id=b.org_id AND i.id=b.invoice_id
  WHERE b.org_id=p_org AND b.lease_id=p_lease AND i.status<>'void'
 ), recorded AS (
  SELECT coalesce(sum(x.amount_minor),0) AS total,coalesce(sum(x.amount_minor) FILTER (WHERE x.receipt_id NOT IN (SELECT receipt_id FROM taken)),0) AS later
  FROM app.deposit_receipt_heads h JOIN app.deposit_receipts x ON (x.org_id,x.lease_id,x.receipt_id,x.id)=(h.org_id,h.lease_id,h.receipt_id,h.current_revision_id)
  WHERE h.org_id=p_org AND h.lease_id=p_lease AND x.event_type='receipt'
 ), billed AS (
  SELECT coalesce(sum(il.amount_minor) FILTER (WHERE i.status NOT IN ('draft','void') AND il.charge_type='deposit'),0) AS deposit,
   coalesce(bool_or(i.status<>'draft' AND (i.source='move_in' OR il.charge_type IN ('rent','deposit'))),false) AS first_bill
  FROM public.invoices i LEFT JOIN public.invoice_lines il ON il.org_id=i.org_id AND il.invoice_id=i.id WHERE i.org_id=p_org AND i.lease_id=p_lease
 )
 SELECT least(r.later,b.deposit)::bigint,greatest(b.deposit-r.later,0)::bigint,
  CASE WHEN b.first_bill AND l.status NOT IN ('draft','pending_signature','cancelled') AND l.deposit_settled_at IS NULL
   THEN greatest(l.deposit_amount_minor-r.total-greatest(b.deposit-r.later,0),0) ELSE 0 END::bigint,
  b.deposit>0 AND EXISTS (SELECT 1 FROM taken)
 FROM public.leases l CROSS JOIN recorded r CROSS JOIN billed b WHERE l.org_id=p_org AND l.id=p_lease
$$;

REVOKE ALL ON FUNCTION app.mgt224_first_bill_deposit(uuid,uuid),app.mgt224_bill_takes(uuid,uuid),app.mgt224_paid_before(uuid,uuid[]),app.mgt224_deposit_state(uuid,uuid)
 FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.mgt224_first_bill_deposit(uuid,uuid),app.mgt224_bill_takes(uuid,uuid),app.mgt224_paid_before(uuid,uuid[]),app.mgt224_deposit_state(uuid,uuid)
 TO service_role;
COMMIT;
