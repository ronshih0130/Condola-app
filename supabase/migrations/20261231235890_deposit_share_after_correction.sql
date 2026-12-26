-- MGT-236-AC4/AC6/AC12. A sent deduction reserves its stored kinds.
-- The first send preserves the ordinary report order of all earlier payments.
-- Undo: scripts/rollback/20261231235890_deposit_share_after_correction.sql
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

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

-- Zero currently settled does not distinguish a withdrawal from an ordinary bill.
-- Capture the first positive write in the existing protected update. Use the
-- same owner check for direct writes of the marker, including the backfill.
ALTER TABLE public.invoices ADD COLUMN has_sent_deduction boolean NOT NULL DEFAULT false;
CREATE TRIGGER b011_history_insert BEFORE INSERT ON public.invoices FOR EACH ROW
 WHEN (NEW.has_sent_deduction) EXECUTE FUNCTION app.b011_bill_part_guard();
CREATE TRIGGER b011_history_update BEFORE UPDATE OF has_sent_deduction ON public.invoices FOR EACH ROW
 WHEN (NEW.has_sent_deduction IS DISTINCT FROM OLD.has_sent_deduction) EXECUTE FUNCTION app.b011_bill_part_guard();

CREATE OR REPLACE FUNCTION app.b011_bill_part_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_proc p WHERE p.oid='app.b011_open'::regproc AND pg_catalog.pg_get_userbyid(p.proowner)=current_user) THEN
  RAISE EXCEPTION 'Deposit settlement write unavailable' USING ERRCODE='42501';
 END IF;
 IF NEW.deposit_settled_minor>0 OR (TG_OP='UPDATE' AND OLD.has_sent_deduction) THEN
  NEW.has_sent_deduction:=true;
 END IF;
 RETURN NEW;
END $$;

UPDATE public.invoices i SET has_sent_deduction=true
FROM app.deposit_settlement_lines x JOIN app.deposit_settlement_versions v
 ON v.org_id=x.org_id AND v.settlement_id=x.settlement_id AND v.version_no=x.version_no
WHERE x.org_id=i.org_id AND x.source_invoice_id=i.id AND x.removed_at IS NULL AND x.amount_minor>0;

-- Extract the ordinary payment turn and credit netting once. Preserve the
-- original part numbers (including zero lines) and expose line IDs internally.
CREATE FUNCTION app.b011_bill_lines(p_org uuid,p_invoice uuid)
RETURNS TABLE(part int,line_id uuid,kind text,capacity bigint)
LANGUAGE sql STABLE SECURITY INVOKER ROWS 5 SET search_path=pg_catalog,pg_temp AS $$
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
 )
 SELECT (row_number() OVER (ORDER BY n.turn,n.line_no,n.id))::int,n.id,
   CASE n.charge WHEN 'rent' THEN 'rent' WHEN 'utility' THEN 'utility' WHEN 'deposit' THEN 'none' ELSE 'other' END,
   n.amount::bigint
 FROM netted n
$$;
REVOKE ALL ON FUNCTION app.b011_bill_lines(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;

CREATE OR REPLACE FUNCTION app.b011_bill_parts(p_org uuid,p_invoice uuid,p_from bigint,p_amount bigint) RETURNS TABLE(part int,kind text,amount_minor bigint)
LANGUAGE sql STABLE SECURITY DEFINER ROWS 5 SET search_path=pg_catalog,pg_temp AS $$
 WITH placed AS (
  SELECT b.*,sum(b.capacity) OVER (ORDER BY b.part)-b.capacity AS before
  FROM app.b011_bill_lines(p_org,p_invoice) b
 )
 SELECT p.part,p.kind,(least(p.before+p.capacity,p_from::numeric+p_amount)-greatest(p.before,p_from))::bigint
 FROM placed p WHERE least(p.before+p.capacity,p_from::numeric+p_amount)>greatest(p.before,p_from) ORDER BY p.part
$$;

-- The server calls this only on the RLS-visible, marked bills of its session.
-- No tenant or authenticated caller can fetch the history of another payer.
-- A first send in progress has no sent version yet. All its payments keep
-- report turn. A tie goes to confirmation, as in deposit_settled_before.
CREATE FUNCTION app.b011_bill_history(p_org uuid,p_invoice uuid,p_at timestamptz,p_turns jsonb)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 WITH versions AS MATERIALIZED (
  SELECT v.version_no,v.sent_at,x.id AS line_id
  FROM public.invoices i JOIN app.deposit_settlement_records h ON h.org_id=i.org_id AND h.lease_id=i.lease_id
  JOIN app.deposit_settlement_versions v ON v.org_id=h.org_id AND v.settlement_id=h.id AND v.version_no<=h.sent_version
  LEFT JOIN app.deposit_settlement_lines x ON x.org_id=h.org_id AND x.settlement_id=h.id AND x.version_no=v.version_no
    AND x.source_invoice_id=i.id AND x.removed_at IS NULL
  WHERE i.org_id=p_org AND i.id=p_invoice AND v.sent_at<p_at
 ), first_send AS (
  SELECT coalesce(min(sent_at) FILTER (WHERE line_id IS NOT NULL),'infinity') AS at FROM versions
 ), cash AS (
  SELECT a.id,a.amount_minor,p.confirmed_at,p.id AS payment_id,p.paid_on,
    coalesce((p_turns->>p.id::text)::date,p.bill_turn_on,p.report_month,p.paid_on) AS turn,
    p.confirmed_at<=f.at AS ordinary,r.created_at AS undone
  FROM public.invoices i CROSS JOIN first_send f
  JOIN public.payment_allocations a ON a.org_id=i.org_id AND a.invoice_id=i.id
  JOIN public.payments p ON p.org_id=a.org_id AND p.id=a.payment_id AND p.lease_id=i.lease_id AND p.currency=i.currency
  LEFT JOIN public.ledger_transactions r ON p.status='reversed' AND r.org_id=p.org_id AND r.reverses_transaction_id=p.ledger_transaction_id
  WHERE i.org_id=p_org AND i.id=p_invoice AND NOT p.is_deposit AND p.confirmed_at<=p_at
    AND (p.status='confirmed' OR (p.status='reversed' AND (r.created_at>f.at OR r.created_at>p_at)))
 ), events AS (
  SELECT c.ordinary,c.turn,c.paid_on,c.confirmed_at AS at,c.payment_id,c.id,false AS undo,
    jsonb_build_object('id',c.id,'amount',c.amount_minor::text,'ordinary',c.ordinary,'share',coalesce(app.b011_bill_share(x),'[]'::jsonb)) AS event
  FROM cash c LEFT JOIN app.deposit_settlement_lines x ON x.org_id=p_org AND x.id=(
    SELECT v.line_id FROM versions v WHERE v.sent_at<c.confirmed_at ORDER BY v.version_no DESC LIMIT 1)
  UNION ALL
  SELECT false,NULL,NULL,c.undone,c.payment_id,c.id,true,jsonb_build_object('id',c.id,'reverse',true)
  FROM cash c WHERE c.undone<=p_at
 )
 SELECT jsonb_build_object('receipts',coalesce((SELECT jsonb_agg(e.event ORDER BY e.ordinary DESC,
    CASE WHEN e.ordinary THEN e.turn END,CASE WHEN e.ordinary THEN e.paid_on END,e.at,e.undo,e.payment_id,e.id)
    FROM events e),'[]'::jsonb),
   'current',coalesce((SELECT app.b011_bill_share(x) FROM app.deposit_settlement_lines x
     WHERE x.org_id=p_org AND x.id=(SELECT v.line_id FROM versions v ORDER BY v.version_no DESC LIMIT 1)),'[]'::jsonb))
$$;
REVOKE ALL ON FUNCTION app.b011_bill_history(uuid,uuid,timestamptz,jsonb) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b011_bill_history(uuid,uuid,timestamptz,jsonb) TO service_role;

-- SQL counterpart of placeBill. Cash persists per line. A reversal frees
-- just its own allocations. For every other event reserve the stored kinds
-- afresh, consuming the lines of each kind in ordinary payment order.
CREATE FUNCTION app.b011_bill_cash(p_org uuid,p_invoice uuid,p_at timestamptz)
RETURNS TABLE(part int,line_id uuid,kind text,capacity bigint,paid bigint,by_allocation jsonb,ordinary_starts jsonb)
LANGUAGE plpgsql STABLE SECURITY INVOKER ROWS 5 SET search_path=pg_catalog,pg_temp AS $$
DECLARE
 ids uuid[]; kinds text[]; amounts bigint[]; used bigint[]; payments jsonb[];
 starts jsonb:='{}'; prior numeric:=0;
 receipt jsonb; held jsonb; key text; rest bigint; skip bigint; take bigint;
BEGIN
 SELECT array_agg(b.line_id ORDER BY b.part),array_agg(b.kind ORDER BY b.part),array_agg(b.capacity ORDER BY b.part)
 INTO ids,kinds,amounts FROM app.b011_bill_lines(p_org,p_invoice) b;
 IF ids IS NULL THEN RETURN; END IF;
 used:=array_fill(0::bigint,ARRAY[cardinality(ids)]);
 payments:=array_fill('{}'::jsonb,ARRAY[cardinality(ids)]);
 FOR receipt IN SELECT value FROM jsonb_array_elements(app.b011_bill_history(p_org,p_invoice,p_at,'{}')->'receipts')
 LOOP
  key:=receipt->>'id';
  IF receipt ? 'reverse' THEN
   FOR j IN 1..cardinality(ids) LOOP
    used[j]:=used[j]-coalesce((payments[j]->>key)::bigint,0);
    payments[j]:=payments[j]-key;
   END LOOP;
   CONTINUE;
  END IF;
  rest:=(receipt->>'amount')::bigint;
  -- Keep the original interval on income's raw (pre-credit) lines for
  -- pre-send cash. Later receipts and reversals cannot change that interval.
  IF (receipt->>'ordinary')::boolean THEN
   starts:=starts||jsonb_build_object(key,prior);
   prior:=prior+rest;
  END IF;
  SELECT coalesce(jsonb_object_agg(s.k,s.total),'{}') INTO held FROM (
   SELECT value->>'kind' AS k,sum((value->>'amount')::bigint) AS total
   FROM jsonb_array_elements(receipt->'share') GROUP BY 1) s;
  FOR j IN 1..cardinality(ids) LOOP
   skip:=least(amounts[j]-used[j],coalesce((held->>kinds[j])::bigint,0));
   IF skip>0 THEN held:=jsonb_set(held,ARRAY[kinds[j]],to_jsonb((held->>kinds[j])::bigint-skip)); END IF;
   take:=least(rest,amounts[j]-used[j]-skip);
   IF take>0 THEN
    payments[j]:=payments[j]||jsonb_build_object(key,take);
    used[j]:=used[j]+take;
    rest:=rest-take;
   END IF;
   EXIT WHEN rest=0;
  END LOOP;
 END LOOP;
 RETURN QUERY SELECT u.n::int,u.id,u.k,u.cap,u.cash,u.pieces,starts
 FROM unnest(ids,kinds,amounts,used,payments) WITH ORDINALITY u(id,k,cap,cash,pieces,n);
END $$;
REVOKE ALL ON FUNCTION app.b011_bill_cash(uuid,uuid,timestamptz) FROM PUBLIC,anon,authenticated,service_role;

-- One call per distinct marked bill, before income recognition, totals and LIMIT.
CREATE FUNCTION app.b011_income_parts(p_org uuid,p_invoice uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 IF NOT app.deposit_report_reader(p_org) THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 IF NOT EXISTS (SELECT 1 FROM public.invoices i WHERE i.org_id=p_org AND i.id=p_invoice AND i.has_sent_deduction) THEN
  RETURN NULL;
 END IF;
 RETURN (SELECT jsonb_build_object('starts',b.ordinary_starts,'cash',jsonb_object_agg(b.line_id,b.by_allocation))
   FROM app.b011_bill_cash(p_org,p_invoice,'infinity') b GROUP BY b.ordinary_starts);
END $$;
REVOKE ALL ON FUNCTION app.b011_income_parts(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.b011_income_parts(uuid,uuid) TO authenticated,service_role;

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
 WITH available AS (
  SELECT b.part,b.kind,b.capacity-b.paid AS space,
   coalesce((SELECT sum((s.value->>'amount')::bigint) FROM jsonb_array_elements(prior) s WHERE s.value->>'kind'=b.kind),0) AS held
  FROM app.b011_bill_cash(l.org_id,l.source_invoice_id,cutoff) b
 ), room AS (
  SELECT part,kind,greatest(0,space-greatest(0,held-(sum(space) OVER (PARTITION BY kind ORDER BY part)-space))) AS free
  FROM available
 ), pieces AS (
  SELECT kind,part,least(free,l.amount_minor-taken-(sum(free) OVER (ORDER BY part)-free)) AS amount FROM room
 )
 SELECT prior||coalesce(jsonb_agg(jsonb_build_object('kind',kind,'amount',amount::text) ORDER BY part) FILTER (WHERE amount>0),'[]')
 INTO answer FROM pieces;
 RETURN answer;
END $$;

-- AC3a: a draft omitting the bill releases the entire deduction, never the cash.
CREATE OR REPLACE FUNCTION app.b011_open_rent(p_settlement uuid,p_version integer) RETURNS TABLE(any_bill boolean,rent boolean)
LANGUAGE sql STABLE SECURITY DEFINER ROWS 1 SET search_path=pg_catalog,pg_temp AS $$
 SELECT count(*)>0,coalesce(bool_or(CASE WHEN i.has_sent_deduction THEN
  EXISTS (SELECT 1 FROM app.b011_bill_cash(i.org_id,i.id,'infinity') b WHERE b.kind='rent' AND b.paid<b.capacity)
 ELSE EXISTS (SELECT 1 FROM app.b011_bill_parts(i.org_id,i.id,i.paid_minor,i.balance_minor+i.deposit_settled_minor) b WHERE b.kind='rent') END),false)
 FROM app.deposit_settlement_records h JOIN public.invoices i ON i.org_id=h.org_id AND i.lease_id=h.lease_id AND btrim(i.currency)=btrim(h.currency)
 WHERE h.id=p_settlement AND i.total_minor>0 AND i.balance_minor+i.deposit_settled_minor>0 AND i.status IN ('open','partially_paid','paid')
  AND NOT EXISTS (SELECT 1 FROM app.deposit_settlement_lines x WHERE x.settlement_id=h.id AND x.version_no=p_version AND x.removed_at IS NULL AND x.source_invoice_id=i.id)
$$;

-- AC8: keep the return contract. Only marked bills need their ID for replay.
CREATE OR REPLACE FUNCTION app.owner_report_unpaid_bills(p_org uuid, p_properties uuid[], p_currency text, p_until date) RETURNS TABLE (lines jsonb, paid text)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM app.expense_correction_admit(p_org, 'stmt.view');
  RETURN QUERY
    -- The open bills first, then who collects: once per lease.
    WITH open_bills AS MATERIALIZED (
      SELECT i.org_id, i.id, i.lease_id, i.deposit_settled_minor, i.has_sent_deduction FROM public.leases le JOIN public.invoices i ON i.org_id = le.org_id AND i.lease_id = le.id
       WHERE le.org_id = p_org AND le.property_id = ANY (p_properties) AND i.currency::text = p_currency AND i.status IN ('open','partially_paid') AND i.due_date <= p_until),
    collected AS MATERIALIZED (
      SELECT b.lease_id FROM (SELECT DISTINCT o.lease_id FROM open_bills o) b
       WHERE coalesce((SELECT c.collector FROM app.m176_lease_collector(p_org, b.lease_id) c LIMIT 1), 'management') <> 'owner')
    SELECT (SELECT coalesce(jsonb_agg(CASE WHEN i.has_sent_deduction THEN
              jsonb_build_object('charge_type', l.charge_type, 'amount_minor', l.amount_minor::text, 'description', l.description, 'sent_bill_id', i.id)
              ELSE jsonb_build_object('charge_type', l.charge_type, 'amount_minor', l.amount_minor::text, 'description', l.description) END ORDER BY l.line_no, l.id), '[]'::jsonb)
              FROM public.invoice_lines l WHERE l.org_id = i.org_id AND l.invoice_id = i.id),
           (SELECT (coalesce(sum(a.amount_minor), 0) + i.deposit_settled_minor)::text FROM public.payment_allocations a JOIN public.payments p ON p.org_id = a.org_id AND p.id = a.payment_id
             WHERE a.org_id = i.org_id AND a.invoice_id = i.id AND p.status = 'confirmed' AND NOT p.is_deposit)
      FROM open_bills i JOIN collected c ON c.lease_id = i.lease_id;
END $$;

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
COMMIT;
