-- For each bill, confirmations and sent deductions fill open rent, electricity and other charges in time order, and a reduction releases that deduction's last fills first.
-- MGT-236-AC4/AC6/AC12. Replace the 20261231235860 definitions and the 20261231235850 unpaid-bill reader in place.
-- No stored amounts, owners or existing privileges change. Undo: scripts/rollback/20261231235890_deposit_share_after_correction.sql
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $check$
DECLARE fn regprocedure; body text;
BEGIN
  fn := 'app.b011_bill_share(app.deposit_settlement_lines)'::regprocedure;
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> 'bfd8390bbc757a9d404d74db0c80398c' THEN RAISE EXCEPTION 'deposit share: % differs from the reviewed text', fn; END IF;
  fn := 'app.b011_open_rent(uuid,integer)'::regprocedure;
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> '130dc5bb48f80c1a54ed6c4bf8109d6b' THEN RAISE EXCEPTION 'deposit share: % differs from the reviewed text', fn; END IF;
  fn := 'app.owner_report_unpaid_bills(uuid,uuid[],text,date)'::regprocedure;
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> 'ce2abde1c2bf8f688ba890bf3aff63a9' THEN RAISE EXCEPTION 'deposit share: % differs from the reviewed text', fn; END IF;
  fn := 'app.deposit_settled_before(uuid,uuid,timestamptz)'::regprocedure;
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> '2dbb83e9025cb19fcc7ae4e566fa0103' THEN RAISE EXCEPTION 'deposit share: % differs from the reviewed text', fn; END IF;
END $check$;

-- Cash by kind immediately before a send (infinity for a draft). Only cash stays used across receipts.
-- The latest sent version at each confirmation reserves its actual share then, even if a later version
-- removes the bill. Look up the version BEFORE looking for its line, so removal means no reservation.
-- b011_bill_parts at zero gives the capacities net of electricity credits. A bill charging a deposit
-- itself cannot be taken (b011_bill_takeable). This helper runs only inside the existing definers.
CREATE FUNCTION app.b011_bill_cash(p_org uuid,p_invoice uuid,p_at timestamptz)
RETURNS TABLE(kind text,capacity numeric,paid numeric)
LANGUAGE plpgsql STABLE SECURITY INVOKER ROWS 3 SET search_path=pg_catalog,pg_temp AS $$
DECLARE
 kinds text[]:=ARRAY['rent','utility','other'];
 amounts numeric[]; used numeric[]:=ARRAY[0,0,0]::numeric[];
 receipt record; reserved numeric; rest numeric; part numeric;
BEGIN
 SELECT ARRAY[coalesce(sum(b.amount_minor) FILTER (WHERE b.kind='rent'),0),
              coalesce(sum(b.amount_minor) FILTER (WHERE b.kind='utility'),0),
              coalesce(sum(b.amount_minor) FILTER (WHERE b.kind='other'),0)]
 INTO amounts FROM app.b011_bill_parts(p_org,p_invoice,0,9223372036854775807) b;

 FOR receipt IN
  SELECT a.amount_minor,app.b011_bill_share(x) AS share
  FROM public.invoices i
  JOIN public.payment_allocations a ON a.org_id=i.org_id AND a.invoice_id=i.id
  JOIN public.payments p ON p.org_id=a.org_id AND p.id=a.payment_id AND p.lease_id=i.lease_id AND p.currency=i.currency
  LEFT JOIN app.deposit_settlement_records h ON h.org_id=i.org_id AND h.lease_id=i.lease_id AND h.sent_version>0
  LEFT JOIN app.deposit_settlement_lines x ON x.org_id=i.org_id AND x.source_invoice_id=i.id
   AND x.settlement_id=h.id AND x.removed_at IS NULL AND x.version_no=(
    SELECT v.version_no FROM app.deposit_settlement_versions v
    WHERE v.org_id=i.org_id AND v.settlement_id=h.id AND v.sent_at<p.confirmed_at ORDER BY v.version_no DESC LIMIT 1)
  WHERE i.org_id=p_org AND i.id=p_invoice AND p.status='confirmed' AND NOT p.is_deposit AND p.confirmed_at<=p_at -- confirmation wins a tie, as in deposit_settled_before
  ORDER BY p.confirmed_at,p.id,a.id
 LOOP
  rest:=receipt.amount_minor;
  FOR j IN 1..3 LOOP
   SELECT coalesce(sum((s.value->>'amount')::numeric),0) INTO reserved
   FROM jsonb_array_elements(receipt.share) s WHERE s.value->>'kind'=kinds[j];
   part:=least(rest,greatest(0,amounts[j]-used[j]-reserved));
   used[j]:=used[j]+part;
   rest:=rest-part;
   EXIT WHEN rest=0;
  END LOOP;
 END LOOP;
 RETURN QUERY SELECT * FROM unnest(kinds,amounts,used);
END $$;
REVOKE ALL ON FUNCTION app.b011_bill_cash(uuid,uuid,timestamptz) FROM PUBLIC,anon,authenticated,service_role;

CREATE OR REPLACE FUNCTION app.b011_bill_share(l app.deposit_settlement_lines) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE src app.deposit_settlement_lines; prior jsonb:='[]'; answer jsonb; cutoff timestamptz; taken bigint:=0;
BEGIN
 IF l.source_invoice_id IS NULL OR l.owner_share IS NOT NULL THEN RETURN l.owner_share; END IF;
 SELECT * INTO src FROM app.deposit_settlement_lines x WHERE x.id=l.copied_from_line_id AND x.source_invoice_id=l.source_invoice_id;
 IF src.id IS NOT NULL THEN
  prior:=app.b011_bill_share(src); taken:=src.amount_minor;
  IF l.amount_minor<=taken THEN
   SELECT coalesce(jsonb_agg(jsonb_build_object('kind',q.kind,'amount',least(q.amount,l.amount_minor-q.before)::text) ORDER BY q.ord) FILTER (WHERE q.before<l.amount_minor),'[]') INTO answer
   FROM (SELECT p.ord,p.part->>'kind' AS kind,(p.part->>'amount')::bigint AS amount,
     coalesce(sum((p.part->>'amount')::bigint) OVER (ORDER BY p.ord ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING),0) AS before
    FROM jsonb_array_elements(prior) WITH ORDINALITY p(part,ord)) q;
   RETURN answer;
  END IF;
 END IF;
 -- Keep the copied prefix intact. Append only the increase, skipping cash and the retained
 -- share separately in each kind. The ordered pieces are also the undo order for a later cut.
 SELECT coalesce((SELECT v.sent_at FROM app.deposit_settlement_versions v
  WHERE v.org_id=l.org_id AND v.settlement_id=l.settlement_id AND v.version_no=l.version_no),'infinity') INTO cutoff;
 WITH room AS (
  SELECT b.kind,CASE b.kind WHEN 'rent' THEN 1 WHEN 'utility' THEN 2 ELSE 3 END AS turn,
   greatest(0,b.capacity-b.paid-coalesce((SELECT sum((s.value->>'amount')::numeric)
    FROM jsonb_array_elements(prior) s WHERE s.value->>'kind'=b.kind),0)) AS free
  FROM app.b011_bill_cash(l.org_id,l.source_invoice_id,cutoff) b
 ), pieces AS (
  SELECT kind,turn,least(free,l.amount_minor-taken-coalesce(sum(free) OVER (ORDER BY turn ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING),0)) AS amount
  FROM room
 )
 SELECT prior||coalesce(jsonb_agg(jsonb_build_object('kind',kind,'amount',amount::text) ORDER BY turn) FILTER (WHERE amount>0),'[]')
 INTO answer FROM pieces;
 RETURN answer;
END $$;

-- AC3a. A draft omitting this bill releases the entire deduction, but cash keeps its kind.
CREATE OR REPLACE FUNCTION app.b011_open_rent(p_settlement uuid,p_version integer) RETURNS TABLE(any_bill boolean,rent boolean)
LANGUAGE sql STABLE SECURITY DEFINER ROWS 1 SET search_path=pg_catalog,pg_temp AS $$
 SELECT count(*)>0,coalesce(bool_or(EXISTS (SELECT 1 FROM app.b011_bill_cash(i.org_id,i.id,'infinity') b
  WHERE b.kind='rent' AND b.paid<b.capacity)),false)
 FROM app.deposit_settlement_records h JOIN public.invoices i ON i.org_id=h.org_id AND i.lease_id=h.lease_id AND btrim(i.currency)=btrim(h.currency)
 WHERE h.id=p_settlement AND i.total_minor>0 AND i.balance_minor+i.deposit_settled_minor>0 AND i.status IN ('open','partially_paid','paid')
  AND NOT EXISTS (SELECT 1 FROM app.deposit_settlement_lines x WHERE x.settlement_id=h.id AND x.version_no=p_version AND x.removed_at IS NULL AND x.source_invoice_id=i.id)
$$;

-- MGT-228-AC8. Keep the paid total and original lines for older clients. For a bill with
-- settlement history also tell the preview how much rent is still due, capped by the balance.
CREATE OR REPLACE FUNCTION app.owner_report_unpaid_bills(p_org uuid, p_properties uuid[], p_currency text, p_until date) RETURNS TABLE (lines jsonb, paid text)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM app.expense_correction_admit(p_org, 'stmt.view');
  RETURN QUERY
    -- The open bills first, then who collects: once per lease.
    WITH open_bills AS MATERIALIZED (
      SELECT i.org_id, i.id, i.lease_id, i.deposit_settled_minor, i.balance_minor FROM public.leases le JOIN public.invoices i ON i.org_id = le.org_id AND i.lease_id = le.id
       WHERE le.org_id = p_org AND le.property_id = ANY (p_properties) AND i.currency::text = p_currency AND i.status IN ('open','partially_paid') AND i.due_date <= p_until),
    collected AS MATERIALIZED (
      SELECT b.lease_id FROM (SELECT DISTINCT o.lease_id FROM open_bills o) b
       WHERE coalesce((SELECT c.collector FROM app.m176_lease_collector(p_org, b.lease_id) c LIMIT 1), 'management') <> 'owner')
    SELECT (SELECT coalesce(jsonb_agg(jsonb_build_object('charge_type', l.charge_type, 'amount_minor', l.amount_minor::text, 'description', l.description)
              || CASE WHEN r.open_rent IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('open_rent_minor',r.open_rent::text) END ORDER BY l.line_no, l.id), '[]'::jsonb)
              FROM public.invoice_lines l WHERE l.org_id = i.org_id AND l.invoice_id = i.id),
           (SELECT (coalesce(sum(a.amount_minor), 0) + i.deposit_settled_minor)::text FROM public.payment_allocations a JOIN public.payments p ON p.org_id = a.org_id AND p.id = a.payment_id
             WHERE a.org_id = i.org_id AND a.invoice_id = i.id AND p.status = 'confirmed' AND NOT p.is_deposit)
      FROM open_bills i JOIN collected c ON c.lease_id = i.lease_id
      LEFT JOIN LATERAL (
        SELECT greatest(0,least(i.balance_minor,b.capacity-b.paid-coalesce((
          SELECT sum((s.value->>'amount')::numeric) FROM jsonb_array_elements(app.b011_bill_share(x)) s
           WHERE s.value->>'kind'='rent'),0))) AS open_rent
        FROM app.deposit_settlement_records h
        LEFT JOIN app.deposit_settlement_lines x ON x.org_id=h.org_id AND x.settlement_id=h.id
          AND x.version_no=h.sent_version AND x.removed_at IS NULL AND x.source_invoice_id=i.id
        CROSS JOIN LATERAL app.b011_bill_cash(i.org_id,i.id,'infinity') b
        WHERE h.org_id=i.org_id AND h.lease_id=i.lease_id AND b.kind='rent'
          AND EXISTS (SELECT 1 FROM app.deposit_settlement_lines a WHERE a.org_id=h.org_id
            AND a.settlement_id=h.id AND a.version_no<=h.sent_version AND a.source_invoice_id=i.id AND a.removed_at IS NULL)
      ) r ON true;
END $$;

CREATE OR REPLACE FUNCTION app.deposit_settled_before(p_org uuid,p_invoice uuid,p_at timestamptz) RETURNS bigint
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 IF NOT app.deposit_report_reader(p_org) THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 -- A real confirmation always has a timestamp. With no cutoff, return the last
 -- inclusion of the bill, even if withdrawn: the reports use this only to
 -- select the bill order, never as a reservation at a receipt.
 IF p_at IS NULL THEN
  RETURN coalesce((SELECT x.amount_minor
   FROM public.invoices i JOIN app.deposit_settlement_records h ON h.org_id=i.org_id AND h.lease_id=i.lease_id
   JOIN app.deposit_settlement_lines x ON x.org_id=i.org_id AND x.settlement_id=h.id AND x.source_invoice_id=i.id
   WHERE i.org_id=p_org AND i.id=p_invoice AND x.version_no<=h.sent_version AND x.removed_at IS NULL
   ORDER BY x.version_no DESC LIMIT 1),0);
 END IF;
 RETURN coalesce((SELECT x.amount_minor FROM public.invoices i JOIN app.deposit_settlement_records h ON h.org_id=i.org_id AND h.lease_id=i.lease_id AND h.sent_version>0
   JOIN LATERAL (SELECT v.version_no FROM app.deposit_settlement_versions v WHERE v.settlement_id=h.id AND v.sent_at<p_at ORDER BY v.version_no DESC LIMIT 1) v ON true
   JOIN app.deposit_settlement_lines x ON x.settlement_id=h.id AND x.version_no=v.version_no AND x.removed_at IS NULL AND x.source_invoice_id=i.id
  WHERE i.org_id=p_org AND i.id=p_invoice),0);
END $$;

DO $check$
DECLARE fn regprocedure; body text;
BEGIN
  fn := 'app.b011_bill_share(app.deposit_settlement_lines)'::regprocedure;
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> '052fe5ad2b5ae4403d7c4f7347022c78' THEN RAISE EXCEPTION 'deposit share: % differs from the reviewed text', fn; END IF;
  fn := 'app.b011_open_rent(uuid,integer)'::regprocedure;
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> 'ac4dc7e508fc5f90e207fc548418313a' THEN RAISE EXCEPTION 'deposit share: % differs from the reviewed text', fn; END IF;
  fn := 'app.owner_report_unpaid_bills(uuid,uuid[],text,date)'::regprocedure;
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> '1992a6c859d5b438907ac628d7ad3924' THEN RAISE EXCEPTION 'deposit share: % differs from the reviewed text', fn; END IF;
  fn := 'app.deposit_settled_before(uuid,uuid,timestamptz)'::regprocedure;
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> '1cdf79a08ae1c92642ad751a5ae2a2b0' THEN RAISE EXCEPTION 'deposit share: % differs from the reviewed text', fn; END IF;
  fn := 'app.b011_bill_cash(uuid,uuid,timestamptz)'::regprocedure;
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> '59ade2ded746c6043b511d75aec914d8' THEN RAISE EXCEPTION 'deposit share: % differs from the reviewed text', fn; END IF;
END $check$;
COMMIT;
