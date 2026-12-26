-- Undo MGT-236-AC6. The old offset cannot reconstruct a restored rent entry after cash filled electricity.
-- Both versions return owner_share verbatim once sent. No stored share, bill, report entry or offset
-- is recalculated or removed, so even that entry is safe to keep. New increases can be wrong again.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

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

CREATE OR REPLACE FUNCTION app.b011_bill_share(l app.deposit_settlement_lines) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE src app.deposit_settlement_lines; prior jsonb:='[]'; answer jsonb; place bigint; taken bigint:=0;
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
 SELECT coalesce(sum(a.amount_minor),0) INTO place FROM public.payment_allocations a JOIN public.payments p ON p.org_id=a.org_id AND p.id=a.payment_id
  WHERE a.org_id=l.org_id AND a.invoice_id=l.source_invoice_id AND p.status='confirmed' AND NOT p.is_deposit AND p.confirmed_at<coalesce((SELECT v.sent_at
   FROM app.deposit_settlement_versions v WHERE v.settlement_id=l.settlement_id AND v.version_no=l.version_no),'infinity');
 SELECT prior||coalesce(jsonb_agg(jsonb_build_object('kind',b.kind,'amount',b.amount_minor::text) ORDER BY b.part),'[]')
  INTO answer FROM app.b011_bill_parts(l.org_id,l.source_invoice_id,place+taken,l.amount_minor-taken) b;
 RETURN answer;
END $$;

CREATE OR REPLACE FUNCTION app.b011_open_rent(p_settlement uuid,p_version integer) RETURNS TABLE(any_bill boolean,rent boolean)
LANGUAGE sql STABLE SECURITY DEFINER ROWS 1 SET search_path=pg_catalog,pg_temp AS $$
 SELECT count(*)>0,coalesce(bool_or(EXISTS (SELECT 1 FROM app.b011_bill_parts(i.org_id,i.id,i.paid_minor,i.balance_minor+i.deposit_settled_minor) b WHERE b.kind='rent')),false)
 FROM app.deposit_settlement_records h JOIN public.invoices i ON i.org_id=h.org_id AND i.lease_id=h.lease_id AND btrim(i.currency)=btrim(h.currency)
 WHERE h.id=p_settlement AND i.total_minor>0 AND i.balance_minor+i.deposit_settled_minor>0 AND i.status IN ('open','partially_paid','paid')
  AND NOT EXISTS (SELECT 1 FROM app.deposit_settlement_lines x WHERE x.settlement_id=h.id AND x.version_no=p_version AND x.removed_at IS NULL AND x.source_invoice_id=i.id)
$$;

CREATE OR REPLACE FUNCTION app.owner_report_unpaid_bills(p_org uuid, p_properties uuid[], p_currency text, p_until date) RETURNS TABLE (lines jsonb, paid text)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM app.expense_correction_admit(p_org, 'stmt.view');
  RETURN QUERY
    -- The open bills first, then who collects: once per lease.
    WITH open_bills AS MATERIALIZED (
      SELECT i.org_id, i.id, i.lease_id, i.deposit_settled_minor FROM public.leases le JOIN public.invoices i ON i.org_id = le.org_id AND i.lease_id = le.id
       WHERE le.org_id = p_org AND le.property_id = ANY (p_properties) AND i.currency::text = p_currency AND i.status IN ('open','partially_paid') AND i.due_date <= p_until),
    collected AS MATERIALIZED (
      SELECT b.lease_id FROM (SELECT DISTINCT o.lease_id FROM open_bills o) b
       WHERE coalesce((SELECT c.collector FROM app.m176_lease_collector(p_org, b.lease_id) c LIMIT 1), 'management') <> 'owner')
    SELECT (SELECT coalesce(jsonb_agg(jsonb_build_object('charge_type', l.charge_type, 'amount_minor', l.amount_minor::text, 'description', l.description) ORDER BY l.line_no, l.id), '[]'::jsonb)
              FROM public.invoice_lines l WHERE l.org_id = i.org_id AND l.invoice_id = i.id),
           (SELECT (coalesce(sum(a.amount_minor), 0) + i.deposit_settled_minor)::text FROM public.payment_allocations a JOIN public.payments p ON p.org_id = a.org_id AND p.id = a.payment_id
             WHERE a.org_id = i.org_id AND a.invoice_id = i.id AND p.status = 'confirmed' AND NOT p.is_deposit)
      FROM open_bills i JOIN collected c ON c.lease_id = i.lease_id;
END $$;

CREATE OR REPLACE FUNCTION app.deposit_settled_before(p_org uuid,p_invoice uuid,p_at timestamptz) RETURNS bigint
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 IF NOT app.deposit_report_reader(p_org) THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 RETURN coalesce((SELECT x.amount_minor FROM public.invoices i JOIN app.deposit_settlement_records h ON h.org_id=i.org_id AND h.lease_id=i.lease_id AND h.sent_version>0
   JOIN LATERAL (SELECT v.version_no FROM app.deposit_settlement_versions v WHERE v.settlement_id=h.id AND v.sent_at<p_at ORDER BY v.version_no DESC LIMIT 1) v ON true
   JOIN app.deposit_settlement_lines x ON x.settlement_id=h.id AND x.version_no=v.version_no AND x.removed_at IS NULL AND x.source_invoice_id=i.id
  WHERE i.org_id=p_org AND i.id=p_invoice),0);
END $$;

DROP FUNCTION app.b011_bill_cash(uuid,uuid,timestamptz);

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
COMMIT;
