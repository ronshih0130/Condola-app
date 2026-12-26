-- Roll back the corresponding readers too. Sent shares and accounting entries stay as stored.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $check$
DECLARE fn regprocedure; body text;
BEGIN
  fn := 'app.b011_bill_part_guard()'::regprocedure;
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> 'f28643a85781d70083e311b584793ccc' THEN RAISE EXCEPTION 'deposit share: % differs from the reviewed text', fn; END IF;
  fn := 'app.b011_bill_parts(uuid,uuid,bigint,bigint)'::regprocedure;
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> 'da82427ac264b117b56dc66728810cb6' THEN RAISE EXCEPTION 'deposit share: % differs from the reviewed text', fn; END IF;
  fn := 'app.b011_bill_share(app.deposit_settlement_lines)'::regprocedure;
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> 'a8524094127e42332bce46a27d3713ea' THEN RAISE EXCEPTION 'deposit share: % differs from the reviewed text', fn; END IF;
  fn := 'app.b011_open_rent(uuid,integer)'::regprocedure;
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> '478b10f95ccfcf9559f08031e8c5158e' THEN RAISE EXCEPTION 'deposit share: % differs from the reviewed text', fn; END IF;
  fn := 'app.owner_report_unpaid_bills(uuid,uuid[],text,date)'::regprocedure;
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> '1eaf0c426370b05933bbd6a156da31fd' THEN RAISE EXCEPTION 'deposit share: % differs from the reviewed text', fn; END IF;
  fn := 'app.b011_bill_lines(uuid,uuid)'::regprocedure;
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> '89623567fa0726321785de09da03292b' THEN RAISE EXCEPTION 'deposit share: % differs from the reviewed text', fn; END IF;
  fn := 'app.b011_bill_history(uuid,uuid,timestamptz,jsonb)'::regprocedure;
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> 'd6a1b07b3e1aac83baad5e751a9b7c17' THEN RAISE EXCEPTION 'deposit share: % differs from the reviewed text', fn; END IF;
  fn := 'app.b011_bill_cash(uuid,uuid,timestamptz)'::regprocedure;
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> '21a5de97c9aefb053fd657617d94de9c' THEN RAISE EXCEPTION 'deposit share: % differs from the reviewed text', fn; END IF;
  fn := 'app.b011_income_parts(uuid,uuid)'::regprocedure;
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> 'fe16261639179dab6162a18fca1377ef' THEN RAISE EXCEPTION 'deposit share: % differs from the reviewed text', fn; END IF;
END $check$;

DROP TRIGGER b011_history_insert ON public.invoices;
DROP TRIGGER b011_history_update ON public.invoices;

CREATE OR REPLACE FUNCTION app.b011_bill_part_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_proc p WHERE p.oid='app.b011_open'::regproc AND pg_catalog.pg_get_userbyid(p.proowner)=current_user) THEN
  RAISE EXCEPTION 'Deposit settlement write unavailable' USING ERRCODE='42501';
 END IF;
 RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION app.b011_bill_parts(p_org uuid,p_invoice uuid,p_from bigint,p_amount bigint) RETURNS TABLE(part int,kind text,amount_minor bigint)
LANGUAGE sql STABLE SECURITY DEFINER ROWS 5 SET search_path=pg_catalog,pg_temp AS $$
 WITH charges AS (
  SELECT il.charge_type::text AS charge,il.amount_minor AS amount,il.line_no,il.id,
   il.charge_type='credit' AND il.description LIKE '沖銷電費%' AS power_credit
  FROM public.invoice_lines il WHERE il.org_id=p_org AND il.invoice_id=p_invoice
 ), credit AS (SELECT greatest(coalesce(-sum(c.amount) FILTER (WHERE c.power_credit),0),0) AS total FROM charges c
 ), netted AS (
  SELECT c.charge,c.line_no,c.id,coalesce(array_position(ARRAY['rent','add_on','late_fee','one_off','maintenance','utility','deposit','adjustment','credit'],c.charge),0) AS turn,
   greatest(c.amount,0)-CASE WHEN c.charge='utility' THEN least(greatest(c.amount,0),greatest(k.total-coalesce(sum(greatest(c.amount,0)) OVER (PARTITION BY c.charge
     ORDER BY c.line_no,c.id ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING),0),0)) ELSE 0 END AS amount
  FROM charges c CROSS JOIN credit k WHERE NOT c.power_credit
 ), placed AS (
  SELECT n.charge,n.amount,row_number() OVER w AS part,sum(n.amount) OVER w-n.amount AS before FROM netted n WINDOW w AS (ORDER BY n.turn,n.line_no,n.id)
 )
 SELECT p.part::int,CASE p.charge WHEN 'rent' THEN 'rent' WHEN 'utility' THEN 'utility' WHEN 'deposit' THEN 'none' ELSE 'other' END,
  (least(p.before+p.amount,p_from::numeric+p_amount)-greatest(p.before,p_from))::bigint
 FROM placed p WHERE least(p.before+p.amount,p_from::numeric+p_amount)>greatest(p.before,p_from) ORDER BY p.part
$$;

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

DROP FUNCTION app.b011_income_parts(uuid,uuid);
DROP FUNCTION app.b011_bill_cash(uuid,uuid,timestamptz);
DROP FUNCTION app.b011_bill_history(uuid,uuid,timestamptz,jsonb);
DROP FUNCTION app.b011_bill_lines(uuid,uuid);
ALTER TABLE public.invoices DROP COLUMN has_sent_deduction;

DO $check$
DECLARE fn regprocedure; body text;
BEGIN
  fn := 'app.b011_bill_part_guard()'::regprocedure;
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> '89308addebd00080a7f3b4e1142effa4' THEN RAISE EXCEPTION 'deposit share: % differs from the reviewed text', fn; END IF;
  fn := 'app.b011_bill_parts(uuid,uuid,bigint,bigint)'::regprocedure;
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> 'b561670054775cce86de48ba32ac9dfb' THEN RAISE EXCEPTION 'deposit share: % differs from the reviewed text', fn; END IF;
  fn := 'app.b011_bill_share(app.deposit_settlement_lines)'::regprocedure;
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> 'bfd8390bbc757a9d404d74db0c80398c' THEN RAISE EXCEPTION 'deposit share: % differs from the reviewed text', fn; END IF;
  fn := 'app.b011_open_rent(uuid,integer)'::regprocedure;
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> '130dc5bb48f80c1a54ed6c4bf8109d6b' THEN RAISE EXCEPTION 'deposit share: % differs from the reviewed text', fn; END IF;
  fn := 'app.owner_report_unpaid_bills(uuid,uuid[],text,date)'::regprocedure;
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> 'ce2abde1c2bf8f688ba890bf3aff63a9' THEN RAISE EXCEPTION 'deposit share: % differs from the reviewed text', fn; END IF;
END $check$;
COMMIT;
