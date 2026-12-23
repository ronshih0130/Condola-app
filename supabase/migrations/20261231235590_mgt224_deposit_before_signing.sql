-- MGT-224 (CoS 2026-12-23): a deposit recorded while the lease waited for its signatures isn't billed again by the first bill.
-- The bill keeps which records it took off. A later record tells whether an earlier one was recorded
-- again or the money paid on the bill was recorded, so a part is never called open while the bill still brings it.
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

-- Where the deposit of a lease stands. A bill counts whether it is paid or not, a voided one doesn't. Once a first bill was made,
-- unrecorded + open_minor is always what is agreed minus everything recorded, so nobody is asked for more than that.
--  unrecorded: still comes with the bill: first what is unpaid of the deposit on it, then what was paid on it and not recorded since.
--  for_bill:   the rest of the deposit on the bill.
--  open_minor: on no bill, and never billed by itself.
--  rest:       that bill has only the rest, because it took off earlier records.
--  gap:        what is left of those earlier records' part that was voided or lowered and not recorded again.
CREATE FUNCTION app.mgt224_deposit_state(p_org uuid,p_lease uuid,OUT for_bill bigint,OUT unrecorded bigint,OUT open_minor bigint,OUT rest boolean,OUT gap bigint)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE billed bigint; unpaid bigint; first_bill boolean; paid_at timestamptz; missing bigint; live boolean; for_paid bigint:=0; part bigint; r record;
BEGIN
 SELECT greatest(l.deposit_amount_minor-coalesce(sum(x.amount_minor),0),0),l.status NOT IN ('draft','pending_signature','cancelled') AND l.deposit_settled_at IS NULL
  INTO missing,live FROM public.leases l
  LEFT JOIN app.deposit_receipt_heads h ON h.org_id=l.org_id AND h.lease_id=l.id
  LEFT JOIN app.deposit_receipts x ON (x.org_id,x.lease_id,x.receipt_id,x.id)=(h.org_id,h.lease_id,h.receipt_id,h.current_revision_id) AND x.event_type='receipt'
  WHERE l.org_id=p_org AND l.id=p_lease GROUP BY l.id;
 IF NOT FOUND THEN RETURN; END IF;
 -- A payment covers the deposit last, so what could be either counts as unpaid deposit.
 SELECT coalesce(sum(b.deposit),0),coalesce(sum(least(b.deposit,greatest(b.balance_minor,0))),0),coalesce(bool_or(b.is_first),false),min(b.paid_at)
  INTO billed,unpaid,first_bill,paid_at
 FROM (SELECT i.balance_minor,i.status<>'draft' AND (i.source='move_in' OR d.is_first) AS is_first,CASE WHEN i.status IN ('draft','void') THEN 0 ELSE d.deposit END AS deposit,
   CASE WHEN i.status NOT IN ('draft','void') AND d.deposit>0 THEN (SELECT min(p.confirmed_at) FROM public.payment_allocations a
     JOIN public.payments p ON p.org_id=a.org_id AND p.id=a.payment_id AND p.status='confirmed' WHERE a.org_id=i.org_id AND a.invoice_id=i.id) END AS paid_at
  FROM public.invoices i CROSS JOIN LATERAL (SELECT coalesce(sum(il.amount_minor) FILTER (WHERE il.charge_type='deposit'),0) AS deposit,
    coalesce(bool_or(il.charge_type IN ('rent','deposit')),false) AS is_first FROM public.invoice_lines il WHERE il.org_id=i.org_id AND il.invoice_id=i.id) d
  WHERE i.org_id=p_org AND i.lease_id=p_lease) b;
 -- Every record since the bill, in order. It stands for an earlier one that was voided or lowered by then when nothing was paid on the
 -- bill yet, or when it is more than the bill still waits for. Otherwise it is the money paid on the bill.
 gap:=0; rest:=false;
 FOR r IN WITH taken AS (
   SELECT b.receipt_id,max(b.amount_minor) AS amount FROM app.mgt224_bill_receipts b JOIN public.invoices i ON i.org_id=b.org_id AND i.id=b.invoice_id
   WHERE b.org_id=p_org AND b.lease_id=p_lease AND i.status<>'void' GROUP BY b.receipt_id)
  SELECT t.amount AS taken,CASE x.event_type WHEN 'receipt' THEN x.amount_minor ELSE 0 END AS amount,
   -- An earlier record counts from its last change, a later one from the day it was made.
   CASE WHEN t.receipt_id IS NULL THEN f.created_at ELSE x.created_at END AS at
  FROM app.deposit_receipt_heads h
  JOIN app.deposit_receipts x ON (x.org_id,x.lease_id,x.receipt_id,x.id)=(h.org_id,h.lease_id,h.receipt_id,h.current_revision_id)
  JOIN app.deposit_receipts f ON f.org_id=h.org_id AND f.lease_id=h.lease_id AND f.receipt_id=h.receipt_id AND f.revision_no=1
  LEFT JOIN taken t ON t.receipt_id=h.receipt_id
  WHERE h.org_id=p_org AND h.lease_id=p_lease ORDER BY 3,x.id LOOP
  IF r.taken IS NOT NULL THEN
   rest:=billed>0; gap:=gap+greatest(r.taken-r.amount,0); CONTINUE;
  END IF;
  part:=0;
  IF gap>0 AND (paid_at IS NULL OR r.at<paid_at OR r.amount>billed-for_paid) THEN part:=least(gap,r.amount); gap:=gap-part; END IF;
  r.amount:=r.amount-part; part:=least(r.amount,billed-for_paid);
  for_paid:=for_paid+part; gap:=greatest(gap-(r.amount-part),0);
 END LOOP;
 unrecorded:=least(unpaid,missing);
 unrecorded:=unrecorded+least(greatest(billed-unpaid-for_paid,0),missing-unrecorded);
 for_bill:=billed-unrecorded;
 open_minor:=CASE WHEN first_bill AND live THEN missing-unrecorded ELSE 0 END;
END $$;

-- What these bills took off, as it was when each was made. No row once that part was voided or lowered and not recorded again: then
-- nobody is told any more that it was paid before the signing.
CREATE FUNCTION app.mgt224_paid_before(p_org uuid,p_invoices uuid[]) RETURNS TABLE(invoice_id uuid,amount_minor bigint)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT b.invoice_id,sum(b.amount_minor)::bigint FROM app.mgt224_bill_receipts b WHERE b.org_id=p_org AND b.invoice_id=ANY(p_invoices)
 GROUP BY b.invoice_id,b.lease_id HAVING (SELECT s.gap FROM app.mgt224_deposit_state(p_org,b.lease_id) s)=0
$$;

REVOKE ALL ON FUNCTION app.mgt224_first_bill_deposit(uuid,uuid),app.mgt224_bill_takes(uuid,uuid),app.mgt224_paid_before(uuid,uuid[]),app.mgt224_deposit_state(uuid,uuid)
 FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.mgt224_first_bill_deposit(uuid,uuid),app.mgt224_bill_takes(uuid,uuid),app.mgt224_paid_before(uuid,uuid[]),app.mgt224_deposit_state(uuid,uuid)
 TO service_role;
COMMIT;
