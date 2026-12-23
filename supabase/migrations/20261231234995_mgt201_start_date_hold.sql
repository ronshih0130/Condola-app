-- MGT-201-AC8 (CoS, 2026-12-22; amends "decides this once" in MGT-185a-AC1): correcting the start date of an active imported
-- lease decides again whether its deposit goes on the first bill, by the same rule as at entry. Only while the lease has no bill
-- of any kind and no recorded deposit. A renewal, or a lease held because of earlier evidence, stays held.
-- app.mgt185a_stamp is otherwise unchanged; ownership and grants stay with CREATE OR REPLACE, and the trigger already fires on start_date.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $pre$
BEGIN
  IF (SELECT md5(prosrc) FROM pg_proc WHERE oid='app.mgt185a_stamp()'::regprocedure)
    IS DISTINCT FROM '7d696f288fe806d8f8a7991b8f497402' THEN RAISE EXCEPTION 'MGT-201 preflight: mgt185a_stamp changed'; END IF;
END $pre$;

-- A lease held although it started on or after its entry day was held by evidence.
CREATE FUNCTION app.mgt201_deposit_decides(p_org uuid, p_lease uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT coalesce((SELECT l.status='active' AND l.esign_status='imported'
      AND (l.deposit_hold IS NULL OR l.start_date < (l.created_at AT TIME ZONE o.timezone)::date)
      AND NOT EXISTS (SELECT FROM public.invoices i WHERE i.org_id=l.org_id AND i.lease_id=l.id)
      AND NOT EXISTS (SELECT FROM app.deposit_receipts r WHERE r.org_id=l.org_id AND r.lease_id=l.id)
      AND NOT app.mgt185a_renewal(l)
    FROM public.leases l JOIN public.organizations o ON o.id=l.org_id WHERE l.org_id=p_org AND l.id=p_lease), false)
$$;
REVOKE ALL ON FUNCTION app.mgt201_deposit_decides(uuid,uuid) FROM PUBLIC, anon, authenticated, service_role;

-- For the form and the save: the same answer as the trigger's, and whether a move-out settlement was sent (MGT-201-AC7).
CREATE FUNCTION app.mgt201_lease_facts(p_org uuid, p_lease uuid) RETURNS TABLE(deposit_decides boolean, settlement_sent boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT app.mgt201_deposit_decides(p_org,p_lease),
    EXISTS(SELECT FROM app.deposit_settlement_versions d WHERE d.org_id=p_org AND d.lease_id=p_lease)
$$;
REVOKE ALL ON FUNCTION app.mgt201_lease_facts(uuid,uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION app.mgt201_lease_facts(uuid,uuid) TO service_role;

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
    -- MGT-201-AC8. Without a hold, mgt185a_due below judges the new date against earlier leases, as at entry.
    IF NEW.start_date IS DISTINCT FROM OLD.start_date AND app.mgt201_deposit_decides(OLD.org_id,OLD.id) THEN
      NEW.deposit_hold := NULL;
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
