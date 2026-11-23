-- Version 20261123100001.
-- B-124 S2 fix-forward (#301 follow-up; MGT-157-AC6, CAP-M-09). Staging and the 11/23 pinned
-- list already applied 20261121210000_b124_s2_bill_stop.sql, so this file does not edit that
-- migration. Review blocker on merge SHA 237df472: b124_invoice_stop_guard skipped every
-- role other than authenticated, anon and service_role, so any SECURITY DEFINER body (or a
-- direct write as the owner role) could enter void / written_off without going through
-- app.b124_stop_bill. The registry requires that those statuses are reached only through the
-- writer in the same transaction, and never left.
--
-- This CREATE OR REPLACE keeps the same trigger (BEFORE UPDATE OF status), owner, grants,
-- search_path and error codes. Same-status updates still pass. Leaving void / written_off is
-- still rejected (23514 Bill status locked) for every role. Entering them is allowed only when
-- a matching app.b124_invoice_stops row for this invoice, org, kind and txid_current() already
-- exists in the same transaction (the writer inserts that row immediately before the UPDATE).
-- AC6 is unchanged, and is tightened at the database for (3): unpaid invoices stay payable;
-- nothing auto-voids them, and a void now requires a same-transaction writer stop row. The
-- ordinary fd83ea8a status writes (open / partially_paid / paid, including fn_invoice_recalc)
-- never enter or leave void / written_off, so they still succeed. Zero outbound.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- B-124 S2 guard fix-forward begin
DO $b124$
DECLARE
  v_oid oid;
  v_owner oid;
  v_trig text;
BEGIN
  IF to_regprocedure('app.b124_invoice_stop_guard()') IS NULL THEN
    RAISE EXCEPTION 'B-124 S2 fix-forward: app.b124_invoice_stop_guard() is missing';
  END IF;
  v_oid := to_regprocedure('app.b124_invoice_stop_guard()')::oid;
  SELECT p.proowner INTO v_owner FROM pg_catalog.pg_proc p WHERE p.oid = v_oid;
  IF v_owner IS DISTINCT FROM (SELECT r.oid FROM pg_catalog.pg_roles r WHERE r.rolname = current_user) THEN
    RAISE EXCEPTION 'B-124 S2 fix-forward: guard owner % is not the applying role', v_owner::regrole;
  END IF;
  SELECT pg_get_triggerdef(t.oid) INTO v_trig
    FROM pg_catalog.pg_trigger t
    JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
   WHERE t.tgname = 'b124_invoice_stop_guard' AND n.nspname = 'public' AND c.relname = 'invoices'
     AND NOT t.tgisinternal;
  IF v_trig IS DISTINCT FROM
      'CREATE TRIGGER b124_invoice_stop_guard BEFORE UPDATE OF status ON public.invoices FOR EACH ROW EXECUTE FUNCTION app.b124_invoice_stop_guard()'
  THEN
    RAISE EXCEPTION 'B-124 S2 fix-forward: unexpected trigger definition %', v_trig;
  END IF;
END
$b124$;

CREATE OR REPLACE FUNCTION app.b124_invoice_stop_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NEW.status IS NOT DISTINCT FROM OLD.status THEN RETURN NEW; END IF;
  IF OLD.status::text IN ('void', 'written_off') THEN
    RAISE EXCEPTION 'Bill status locked' USING ERRCODE = '23514';
  END IF;
  IF NEW.status::text IN ('void', 'written_off') THEN
    IF NOT EXISTS (
      SELECT 1 FROM app.b124_invoice_stops s
       WHERE s.invoice_id = NEW.id
         AND s.org_id = NEW.org_id
         AND s.kind IS NOT DISTINCT FROM NEW.status::text
         AND s.tx_id = txid_current()
    ) THEN
      RAISE EXCEPTION 'Bill stop unavailable' USING ERRCODE = '42501';
    END IF;
  END IF;
  RETURN NEW;
END
$$;

-- Owner EXECUTE only, same as the S2 original (no application-role grant).
REVOKE ALL ON FUNCTION app.b124_invoice_stop_guard() FROM PUBLIC, anon, authenticated, service_role;

DO $b124$
DECLARE
  v_trig text;
  v_owner oid;
BEGIN
  SELECT p.proowner INTO v_owner FROM pg_catalog.pg_proc p
   WHERE p.oid = to_regprocedure('app.b124_invoice_stop_guard()');
  IF v_owner IS DISTINCT FROM (SELECT r.oid FROM pg_catalog.pg_roles r WHERE r.rolname = current_user) THEN
    RAISE EXCEPTION 'B-124 S2 fix-forward: guard owner changed to %', v_owner::regrole;
  END IF;
  SELECT pg_get_triggerdef(t.oid) INTO v_trig
    FROM pg_catalog.pg_trigger t
    JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
   WHERE t.tgname = 'b124_invoice_stop_guard' AND n.nspname = 'public' AND c.relname = 'invoices'
     AND NOT t.tgisinternal;
  IF v_trig IS DISTINCT FROM
      'CREATE TRIGGER b124_invoice_stop_guard BEFORE UPDATE OF status ON public.invoices FOR EACH ROW EXECUTE FUNCTION app.b124_invoice_stop_guard()'
  THEN
    RAISE EXCEPTION 'B-124 S2 fix-forward: trigger changed to %', v_trig;
  END IF;
END
$b124$;
-- B-124 S2 guard fix-forward end

COMMIT;
