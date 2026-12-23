-- MGT-201 (CoS, 2026-12-22): correcting an imported lease's start date to before the day it was entered holds its deposit,
-- the same rule as at entry (MGT-185a): such a deposit is never billed by itself. A hold already set stays, whatever the new date.
-- app.mgt185a_stamp is otherwise unchanged; ownership and grants stay with CREATE OR REPLACE, and the trigger already fires on start_date.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $pre$
BEGIN
  IF (SELECT md5(prosrc) FROM pg_proc WHERE oid='app.mgt185a_stamp()'::regprocedure)
    IS DISTINCT FROM '7d696f288fe806d8f8a7991b8f497402' THEN RAISE EXCEPTION 'MGT-201 preflight: mgt185a_stamp changed'; END IF;
END $pre$;

CREATE OR REPLACE FUNCTION app.mgt185a_stamp() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE held boolean;
BEGIN
  IF TG_OP='INSERT' THEN
    SELECT NEW.start_date < (transaction_timestamp() AT TIME ZONE o.timezone)::date
      OR NEW.previous_lease_id IS NOT NULL INTO STRICT held FROM public.organizations o WHERE o.id=NEW.org_id;
  ELSE
    NEW.deposit_hold := OLD.deposit_hold;
    held := OLD.deposit_hold IS NOT NULL;
    -- MGT-201: a corrected start date is judged against the day the lease was entered.
    IF NOT held AND NEW.start_date IS DISTINCT FROM OLD.start_date THEN
      SELECT NEW.start_date < (OLD.created_at AT TIME ZONE o.timezone)::date INTO STRICT held FROM public.organizations o WHERE o.id=NEW.org_id;
    END IF;
    -- Both monthly writers take the physical lease lock before writing.
    -- Never acquire their request or monthly key in reverse order.
    held := held OR app.mgt185a_due(NEW) OR app.mgt185a_unanswered(NEW,false);
  END IF;
  -- Discard all caller input, including a forged 'billed' state.
  NEW.deposit_hold := CASE WHEN held THEN app.mgt185a_coverage(NEW) END;
  RETURN NEW;
END $$;
COMMIT;
