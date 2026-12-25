-- PLT-55-AC15: the owner's LINE reminder may name a range of months when a report settles rent bills of several months.
-- Only the months in the answer change. Every check that stops a message stays: currency, language, rent-only bills,
-- the full amount covered, the switch, the recipient and the claim.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $patch$
DECLARE fn regprocedure := 'app.owner_payment_reminder_line_context(uuid,uuid,uuid,uuid)'::regprocedure; body text; amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> 'a75873d6285d5969607ad6af4b6ca619' THEN RAISE EXCEPTION 'owner reminder drift'; END IF;
  amended := replace(body, $old$ bill_month date;$old$,
    $new$ bill_month date; last_month date;$new$);
  amended := replace(amended, $old$ -- Ron 12/18 approved only a single-month TWD sentence; do not infer the
 -- month from paid_on or invent wording for multi-month/unallocatable reports.
$old$,
    $new$ -- The approved sentences are TWD only and name one month or a range (PLT-55-AC15).
 -- Do not infer the month from paid_on or invent wording for unallocatable reports.
$new$);
  amended := replace(amended, $old$  min(date_trunc('month',period_start))::date,coalesce$old$,
    $new$  min(date_trunc('month',period_start))::date,max(date_trunc('month',period_start))::date,coalesce$new$);
  amended := replace(amended, $old$non_rent_bills,bill_month,balance
$old$,
    $new$non_rent_bills,bill_month,last_month,balance
$new$);
  amended := replace(amended, $old$ IF month_count<>1 OR$old$,
    $new$ IF month_count<1 OR$new$);
  amended := replace(amended, $old$'propertyLabel',r.property_label,'month',extract(month FROM bill_month)::int,
  'amountMinor',r.amount_minor::text);$old$,
    $new$'propertyLabel',r.property_label,'amountMinor',r.amount_minor::text)
  -- An app version that knows only 'month' sends nothing for a range.
  ||CASE month_count WHEN 1 THEN jsonb_build_object('month',extract(month FROM bill_month)::int)
   ELSE jsonb_build_object('months',jsonb_build_object('from',to_char(bill_month,'YYYY-MM'),'to',to_char(last_month,'YYYY-MM'))) END;$new$);
  IF md5(amended) <> '266944689474962ecd169d66750fadd1' THEN RAISE EXCEPTION 'owner reminder patch failed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
END $patch$;

COMMIT;
