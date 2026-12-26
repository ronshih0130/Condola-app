-- Undo as migration owner after stopping issuance by the new app. An older calculator
-- cannot reproduce the fee of a report that recorded its displayed unit.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

LOCK TABLE public.owner_statements, app.owner_statement_details IN SHARE MODE;
DO $check$
BEGIN
  IF EXISTS (SELECT 1 FROM public.owner_statements WHERE fee_rule_snapshot ? 'rounding')
     OR EXISTS (SELECT 1 FROM app.owner_statement_details WHERE (detail->'fee_rule') ? 'rounding') THEN
    RAISE EXCEPTION 'whole dollar fee: a report already uses the new rounding';
  END IF;
END $check$;

DO $undo$
DECLARE fn regprocedure := 'app.deposit_report_fee(jsonb,numeric)'::regprocedure; body text; amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> 'da8389ad61471a7e0c59ca9833c5af76' THEN RAISE EXCEPTION 'whole dollar fee: app.deposit_report_fee differs from the reviewed text'; END IF;
  amended := $body$
 SELECT CASE WHEN r.kind='fixed' THEN r.fixed WHEN r.kind='percent' THEN r.percent WHEN r.kind='hybrid' THEN CASE r.mode
   WHEN 'percent_with_minimum' THEN greatest(r.percent,r.minimum) WHEN 'greater_of' THEN greatest(r.percent,r.fixed) WHEN 'fixed_plus_percent' THEN r.fixed+r.percent ELSE 0 END ELSE 0 END
 FROM (SELECT p_rule->>'kind' AS kind,p_rule->>'hybrid_mode' AS mode,floor(p_rent*coalesce((p_rule->>'percent_bp')::numeric,0)/10000+0.5) AS percent,
  coalesce((p_rule->>'fixed_amount_minor')::numeric,0) AS fixed,coalesce((p_rule->>'minimum_minor')::numeric,0) AS minimum) r
$body$;
  IF md5(amended) <> '8e8df28effce18180698318995667153' THEN RAISE EXCEPTION 'whole dollar fee: unexpected replacement text'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
  IF (SELECT prosrc FROM pg_catalog.pg_proc WHERE oid = fn) IS DISTINCT FROM amended THEN
    RAISE EXCEPTION 'whole dollar fee: app.deposit_report_fee was not changed as reviewed';
  END IF;
END $undo$;

DO $back$
DECLARE fn regprocedure := 'app.deposit_report_back(uuid,uuid,uuid)'::regprocedure; body text; amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> 'dd3b4e3f0598d0afb8d11668bda65244' THEN RAISE EXCEPTION 'whole dollar fee: app.deposit_report_back differs from the reviewed text'; END IF;
  amended := body;
  amended := replace(amended, $a$c.owner_contact_id=o.id),0) AS taken,
   coalesce((SELECT -sum(h.amount_minor) FROM app.deposit_report_held(p_org,e.id,o.id) h WHERE h.statement_id=first.statement_id),0) AS own
$a$, $b$c.owner_contact_id=o.id),0) AS taken
$b$);
  amended := replace(amended, $a$coalesce(sum(b.amount-b.own) OVER$a$, $b$coalesce(sum(b.amount) OVER$b$);
  amended := replace(amended, $a$coalesce(d.rent,0)-p.earlier-(p.taken-p.own) AS rent_from$a$, $b$coalesce(d.rent,0)-p.earlier-p.taken AS rent_from$b$);
  IF md5(amended) <> 'c653739ca1a48988f1646b6421f11411' THEN RAISE EXCEPTION 'whole dollar fee: unexpected replacement text'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
  IF (SELECT prosrc FROM pg_catalog.pg_proc WHERE oid = fn) IS DISTINCT FROM amended THEN
    RAISE EXCEPTION 'whole dollar fee: app.deposit_report_back was not changed as reviewed';
  END IF;
END $back$;
COMMIT;
