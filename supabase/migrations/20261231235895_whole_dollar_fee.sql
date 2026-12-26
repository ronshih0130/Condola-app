-- MGT-59-AC4, MGT-236-AC12. Twin of managementFeeBig. The report freezes one displayed
-- unit in minor units. No key means the original rounding to a minor unit.
-- deposit_report_back subtracts two fees by the terms of the report that took them. What that report took back itself is in its rent already, so it
-- isn't subtracted there a second time: rounded to dollars that would return a dollar too much or too little.
-- Undo: scripts/rollback/20261231235895_whole_dollar_fee.sql
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $change$
DECLARE fn regprocedure := 'app.deposit_report_fee(jsonb,numeric)'::regprocedure; body text; amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> '8e8df28effce18180698318995667153' THEN RAISE EXCEPTION 'whole dollar fee: app.deposit_report_fee differs from the reviewed text'; END IF;
  amended := $body$
 -- The numerator is in ten-thousandths of a minor unit. Use integer division even
 -- for large rents just below a tie, where numeric division can lose the fraction.
 WITH terms AS (
  SELECT p_rule->>'kind' AS kind, p_rule->>'hybrid_mode' AS mode,
   p_rent * coalesce((p_rule->>'percent_bp')::numeric,0) AS pct,
   coalesce((p_rule->>'fixed_amount_minor')::numeric,0) AS fixed,
   coalesce((p_rule->>'minimum_minor')::numeric,0) AS minimum,
   coalesce((p_rule->>'rounding')::numeric,1) AS unit
 )
 SELECT CASE
  WHEN kind='fixed' THEN fixed
  WHEN kind='hybrid' AND mode='percent_with_minimum' AND pct<=minimum*10000 THEN minimum
  WHEN kind='hybrid' AND mode='greater_of' AND pct<=fixed*10000 THEN fixed
  WHEN kind='percent' OR (kind='hybrid' AND mode IN ('percent_with_minimum','greater_of','fixed_plus_percent')) THEN
   (SELECT div(n.half, unit*10000) - CASE WHEN mod(n.half, unit*10000)<0 THEN 1 ELSE 0 END FROM (SELECT
     pct + CASE WHEN kind='hybrid' AND mode='fixed_plus_percent' THEN fixed*10000 ELSE 0 END + unit*5000 AS half) n) * unit
  ELSE 0 END
 FROM terms
$body$;
  IF md5(amended) <> 'da8389ad61471a7e0c59ca9833c5af76' THEN RAISE EXCEPTION 'whole dollar fee: unexpected replacement text'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
  IF (SELECT prosrc FROM pg_catalog.pg_proc WHERE oid = fn) IS DISTINCT FROM amended THEN
    RAISE EXCEPTION 'whole dollar fee: app.deposit_report_fee was not changed as reviewed';
  END IF;
END $change$;

DO $back$
DECLARE fn regprocedure := 'app.deposit_report_back(uuid,uuid,uuid)'::regprocedure; body text; amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> 'c653739ca1a48988f1646b6421f11411' THEN RAISE EXCEPTION 'whole dollar fee: app.deposit_report_back differs from the reviewed text'; END IF;
  amended := body;
  amended := replace(amended, $a$c.owner_contact_id=o.id),0) AS taken
$a$, $b$c.owner_contact_id=o.id),0) AS taken,
   coalesce((SELECT -sum(h.amount_minor) FROM app.deposit_report_held(p_org,e.id,o.id) h WHERE h.statement_id=first.statement_id),0) AS own
$b$);
  amended := replace(amended, $a$coalesce(sum(b.amount) OVER$a$, $b$coalesce(sum(b.amount-b.own) OVER$b$);
  amended := replace(amended, $a$coalesce(d.rent,0)-p.earlier-p.taken AS rent_from$a$, $b$coalesce(d.rent,0)-p.earlier-(p.taken-p.own) AS rent_from$b$);
  IF md5(amended) <> 'dd3b4e3f0598d0afb8d11668bda65244' THEN RAISE EXCEPTION 'whole dollar fee: unexpected replacement text'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
  IF (SELECT prosrc FROM pg_catalog.pg_proc WHERE oid = fn) IS DISTINCT FROM amended THEN
    RAISE EXCEPTION 'whole dollar fee: app.deposit_report_back was not changed as reviewed';
  END IF;
END $back$;
COMMIT;
